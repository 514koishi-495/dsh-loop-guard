import fs from 'node:fs';
import path from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { randomUUID } from 'node:crypto';
import { ProcessHealth } from './process-health.js';

const MB = 1024 * 1024;
const numeric = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
const failure = code => Object.assign(new Error(code), { code });

// Only explicitly registered background operations enter this gate. No global fetch patch.
export class BackgroundRequests {
  constructor(now = () => performance.now()) { this.now = now; this.entries = new Map(); this.closed = false; }
  run(key, operation, { timeoutMs = 10000 } = {}) {
    if (this.closed) return Promise.reject(failure('CLOSED'));
    if (!/^[a-z][a-z0-9._-]{0,47}$/.test(key) || typeof operation !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 240000) return Promise.reject(failure('INVALID_REQUEST'));
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= 16) {
        const old = [...this.entries].find(([, value]) => !value.busy && value.until <= this.now());
        if (!old) return Promise.reject(failure('CAPACITY'));
        this.entries.delete(old[0]);
      }
      entry = { failures: 0, until: 0, busy: false, code: '' }; this.entries.set(key, entry);
    }
    // A non-cooperating operation keeps its slot even after timeout: never launch duplicates.
    if (entry.busy) return entry.result;
    if (entry.until > this.now()) return Promise.reject(failure('COOLDOWN'));
    const controller = new AbortController(); entry.controller = controller; entry.busy = true;
    let timer, finished = false, resultDone = false;
    const work = Promise.resolve().then(() => { if (controller.signal.aborted) throw failure('CLOSED'); return operation(controller.signal); });
    const cleanup = () => { if (finished && resultDone) { entry.busy = false; entry.controller = undefined; entry.result = undefined; } };
    void work.then(() => { finished = true; cleanup(); }, () => { finished = true; cleanup(); });
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(failure(this.closed ? 'CLOSED' : 'TIMEOUT')), { once: true });
      timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    });
    entry.result = Promise.race([work, aborted]).then(value => {
      entry.failures = 0; entry.until = 0; entry.code = ''; return value;
    }, error => {
      entry.failures = Math.min(10, entry.failures + 1);
      entry.until = this.now() + Math.min(300000, 15000 * 2 ** (entry.failures - 1));
      entry.code = ['TIMEOUT', 'CLOSED', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND'].includes(error?.code) ? error.code : 'REQUEST_FAILED';
      throw failure(entry.code);
    }).finally(() => { clearTimeout(timer); resultDone = true; cleanup(); });
    return entry.result;
  }
  snapshot() {
    const entries = [...this.entries.values()];
    return { registered: entries.length, inflight: entries.filter(e => e.busy).length, cooling: entries.filter(e => e.until > this.now()).length, failures: entries.reduce((sum, e) => sum + e.failures, 0) };
  }
  close() { this.closed = true; for (const entry of this.entries.values()) entry.controller?.abort(); this.entries.clear(); }
}

function readProcess() {
  const memory = process.memoryUsage(), types = Object.create(null);
  const resources = process.getActiveResourcesInfo?.() || [];
  for (const type of resources) if (/^[a-zA-Z0-9_]{1,48}$/.test(type)) types[type] = (types[type] || 0) + 1;
  return { at: Date.now(), uptime: process.uptime(), ...memory, heapLimit: getHeapStatistics().heap_size_limit, resources: resources.length, types };
}

// Project both live and disk data to numbers and bounded resource-type counters only.
function sampleOf(raw) {
  const sample = Object.fromEntries(['at', 'uptime', 'rss', 'heapUsed', 'external', 'arrayBuffers', 'heapLimit', 'resources'].map(key => [key, numeric(raw[key])]));
  sample.types = Object.fromEntries(Object.entries(raw.types || {}).filter(([key, count]) => /^[a-zA-Z0-9_]{1,48}$/.test(key) && Number.isSafeInteger(count) && count >= 0).slice(0, 32));
  return sample;
}

export class BackgroundHealth {
  constructor({ file, persist = true, read = readProcess, readProcesses, warn = () => {} } = {}) {
    this.file = file; this.persist = persist && Boolean(file); this.read = read; this.warn = warn;
    this.processes = new ProcessHealth(readProcesses);
    this.maintenance = []; this.contiguous = 0;
    this.samples = []; this.previous = []; this.requests = new BackgroundRequests(); this.notified = new Map();
    this.storageError = ''; this.sampleError = ''; this.warnings = []; this.closed = false; this.pendingWrite = null;
    if (this.persist && fs.existsSync(file)) {
      try {
        if (fs.statSync(file).size > 65536) throw Error('size');
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (saved.version !== 1 || !Array.isArray(saved.samples)) throw Error('format');
        this.previous = saved.samples.slice(-60).map(sampleOf);
      } catch { this.storageError = '健康记录无法读取，原文件已保留；本次仅在内存中监测。'; this.persist = false; }
    }
  }
  notify(warnings, at) {
    if (this.closed) return;
    for (const notice of warnings) {
      const last = this.notified.get(notice.code);
      if (last != null && at >= last && at - last < 15 * 60000) continue;
      this.notified.set(notice.code, at);
      try { this.warn(notice.text); } catch {}
    }
  }
  sample() {
    if (this.closed) return;
    try {
      const next = sampleOf(this.read()); this.sampleError = '';
      const gap = next.at - this.samples.at(-1)?.at;
      this.contiguous = gap > 0 && gap <= 90000 ? Math.min(60, this.contiguous + 1) : 1;
      this.samples.push(next); if (this.samples.length > 60) this.samples.shift();
      const recent = this.samples.slice(-3), baseline = this.contiguous >= 16 && this.samples.at(-16);
      const sustained = test => this.contiguous >= 3 && recent.every(test);
      const warnings = [];
      this.maintenance = next.uptime >= 48 * 3600 ? ['宿主已连续运行两天以上，可在空闲时保存工作并正常重开。'] : [];
      if (sustained(s => s.rss >= 1536 * MB || s.heapLimit > 0 && s.heapUsed / s.heapLimit >= 0.85)) warnings.push({ code: 'MEMORY', text: '内存指标连续偏高，建议保存工作后检查。' });
      if (baseline && sustained(s => s.rss >= baseline.rss + 256 * MB && s.rss >= baseline.rss * 1.5)) warnings.push({ code: 'GROWTH', text: '最近约十五分钟内存持续增长；这不足以确认泄漏。' });
      if (baseline && sustained(s => s.resources >= baseline.resources + 500 && s.resources >= baseline.resources * 2)) warnings.push({ code: 'RESOURCES', text: '活动资源数量持续增长，建议检查后台请求。' });
      this.warnings = warnings.map(item => ({ ...item, level: 'warning' }));
      this.notify(this.warnings, next.at);
      this.processes.poll(next.at)?.then(() => this.notify(this.processes.warnings, next.at));
      if (this.samples.length === 1 || ++this.writeTicks >= 5) { this.writeTicks = 0; void this.flush(); }
    } catch { this.sampleError = '健康采样暂时失败，执行保护继续工作。'; }
  }
  start(ctx) {
    this.sample(); const timer = setInterval(() => this.sample(), 60000); timer.unref?.();
    ctx.effect?.(() => () => { clearInterval(timer); void this.close(); }, 'loop-guard: background health');
  }
  snapshot() {
    const warnings = [...this.warnings, ...this.processes.warnings].map(value => ({ ...value }));
    const error = this.sampleError || this.storageError;
    const level = warnings.length || error ? 'warning' : this.processes.error ? 'partial' : this.maintenance.length ? 'maintenance' : 'normal';
    return { processes: this.processes.snapshot(), maintenance: [...this.maintenance], level, enabled: true, intervalSeconds: 60, latest: this.samples.length ? sampleOf(this.samples.at(-1)) : null, sampleCount: this.samples.length, trend: this.samples.map(s => ({ at: s.at, rss: s.rss, heapUsed: s.heapUsed, resources: s.resources })), previous: this.previous.length ? sampleOf(this.previous.at(-1)) : null, warnings, error, requests: this.requests.snapshot() };
  }
  async flush() {
    if (!this.persist || !this.samples.length) return;
    // One outstanding write at most, even if storage becomes slow.
    if (this.pendingWrite) return this.pendingWrite;
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    const data = JSON.stringify({ version: 1, samples: this.samples.map(({ types, ...sample }) => sample), requests: this.requests.snapshot() });
    this.pendingWrite = (async () => {
      try {
        await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
        await fs.promises.writeFile(temporary, data, { flag: 'wx', mode: 0o600 });
        await fs.promises.rename(temporary, this.file); this.storageError = '';
      } catch { this.storageError = '健康记录无法保存，监测仍在内存中继续。'; }
      finally { try { await fs.promises.unlink(temporary); } catch {} this.pendingWrite = null; }
    })();
    return this.pendingWrite;
  }
  async close() { this.closed = true; this.requests.close(); this.processes.close(); await this.processes.pending; await this.pendingWrite; await this.flush(); }
}
