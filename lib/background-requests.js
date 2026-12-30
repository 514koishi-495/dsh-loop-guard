import { performance } from 'node:perf_hooks';
const failure = code => Object.assign(new Error(code), { code });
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
