import { LedgerStore, restoreDaily } from './ledger-store.js';
import { randomUUID } from 'node:crypto';
import { createRequestSecurity, sameOrigin, readJson } from './request-security.js';

export const GUARD_HUB = Symbol.for('dsh.loopGuard.state.v1');
const positive = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
const validLimit = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e15;
const reasons = {
  LOOP_GUARD_DAILY_BUDGET: '今天的跨会话预算已用完，后续工作工具已暂停。',
  LOOP_GUARD_BUDGET_EXHAUSTED: '本轮预算已到上限。',
  LOOP_GUARD_SESSION_BUDGET: '当前会话的累计预算已到上限。',
  LOOP_GUARD_FAMILY_BUDGET: '当前会话与子代理的总预算已到上限。',
  LOOP_GUARD_REPEAT: '相同工具调用反复出现，已暂停继续重复。',
  LOOP_GUARD_SAME_ERROR: '同一个错误反复出现，建议先处理错误原因。',
  LOOP_GUARD_CYCLE: '工具调用正在来回循环。',
  LOOP_GUARD_SKELETON: '工具参数虽有变化，执行的操作仍在重复。',
  LOOP_GUARD_SOFT_LANDING: '预算已到上限，目前仅保留收尾能力。',
  LOOP_GUARD_SETTLE_REQUIRED: '长时间持续输出但没有执行工作，已提醒收尾。',
};

export class DailyLedger {
  constructor({ file, persist = true, now = () => Date.now(), timeZone, limitOverride, costEnabled = true } = {}) {
    this.file = file; this.persist = persist && !!file; this.now = now; this.timeZone = timeZone;
    this.limitOverride = limitOverride; this.error = ''; this.state = { version: 1, startedAt: now(), revision: 0, limit: 0, days: {} };
    this.costEnabled = costEnabled;
    if (this.persist) {
      try {
        this.store = new LedgerStore(file);
        const saved = this.store.read(restoreDaily);
        if (!saved) return;
        if (saved.version !== 1 || !saved.days || typeof saved.days !== 'object' || Array.isArray(saved.days)) throw new Error('invalid daily ledger');
        if (Object.hasOwn(saved, 'limit') && !validLimit(saved.limit)) throw new Error('invalid daily limit');
        this.state.startedAt = positive(saved.startedAt) || now(); this.state.limit = saved.limit ?? 0;
        if (Number.isSafeInteger(saved.revision) && saved.revision >= 0) this.state.revision = saved.revision;
        for (const key of Object.keys(saved.days).filter(key => /^\d{4}-\d{2}-\d{2}$/.test(key)).sort().slice(-8)) {
          const day = saved.days[key];
          if (!day || !Number.isFinite(day.totalInput) || day.totalInput < 0 || !day.rows || Array.isArray(day.rows) || typeof day.rows !== 'object') throw new Error('invalid daily entry');
          const rows = Object.create(null);
          for (const [id, row] of Object.entries(day.rows).slice(-500)) if (row && typeof row === 'object') rows[id] = { input: positive(row.input), cached: positive(row.cached), uncached: positive(row.uncached), output: positive(row.output), cost: positive(row.cost), seq: positive(row.seq), child: row.child === true };
          this.state.days[key] = { totalInput: positive(day.totalInput), cached: positive(day.cached), uncached: positive(day.uncached), output: positive(day.output), cost: positive(day.cost), rows };
        }
        this.savedKey = this.store.rows.get(null)?.key ?? Object.keys(this.state.days).sort().at(-1);
      } catch { this.loadError = true; this.error = '每日账本无法读取，旧计数不可确认；请先检查备份并修复后重启。'; }
    }
  }
  key() {
    try { const parts = (this.formatter ??= new Intl.DateTimeFormat('en-CA', { timeZone: this.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })).formatToParts(this.now()); return ['year', 'month', 'day'].map(key => parts.find(part => part.type === key).value).join('-'); }
    catch { const d = new Date(this.now()); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  }
  today(key = this.key()) {
    if (!Object.hasOwn(this.state.days, key)) this.state.days[key] = { totalInput: 0, cached: 0, uncached: 0, output: 0, cost: 0, rows: Object.create(null) };
    const keep = new Set([...Object.keys(this.state.days).filter(day => day !== key).sort().slice(-7), key]);
    for (const old of Object.keys(this.state.days)) if (!keep.has(old)) delete this.state.days[old];
    return this.state.days[key];
  }
  limit() { return this.limitOverride === undefined ? this.state.limit : positive(this.limitOverride); }
  setLimit(value, revision = this.state.revision) {
    if (revision !== this.state.revision) throw new Error('每日额度已在其他窗口修改，请重新读取。');
    if (this.error) throw new Error(this.error);
    if (this.limitOverride !== undefined) throw new Error('每日预算由设置或环境变量指定，请从原设置修改。');
    if (!validLimit(value)) throw new Error('请输入不小于零的整数。');
    const staged = { ...this.state, limit: value, revision: revision + 1 };
    this.save(staged);
    if (this.error) throw new Error(this.error);
    this.state = staged;
  }
  tripped() { return this.limit() > 0 && this.today().totalInput >= this.limit(); }
  record({ id, seq, input, cached, uncached, output, cost = 0, child = false }) {
    const date = this.key(), day = this.today(date);
    let compact = date !== this.savedKey;
    const key = String(id).slice(0, 256);
    let row = Object.hasOwn(day.rows, key) ? day.rows[key] : undefined;
    if (row && positive(seq) > 0 && positive(seq) <= row.seq) return false;
    if (!row) {
      while (Object.keys(day.rows).length >= (day.rows._other ? 500 : 499)) {
        compact = true;
        const oldest = Object.keys(day.rows).find(value => value !== '_other');
        const previous = day.rows[oldest]; delete day.rows[oldest];
        const other = day.rows._other || { input: 0, cached: 0, uncached: 0, output: 0, cost: 0, seq: 0, child: false };
        for (const field of ['input', 'cached', 'uncached', 'output', 'cost']) other[field] += positive(previous?.[field]);
        day.rows._other = other;
      }
      row = day.rows[key] = { input: 0, cached: 0, uncached: 0, output: 0, cost: 0, seq: 0, child: !!child };
    }
    for (const [field, value] of Object.entries({ input, cached, uncached, output, cost })) {
      row[field] += positive(value); const total = field === 'input' ? 'totalInput' : field; day[total] += positive(value);
    }
    row.seq = Math.max(row.seq, positive(seq));
    if (this.persist && !this.loadError && !this.error) {
      if (compact || this.limit() && day.totalInput >= this.limit()) this.save();
      else {
        try {
          const { totalInput, cached, uncached, output, cost } = day;
          this.store.update([[null, { key: date, totalInput, cached, uncached, output, cost }], [key, row]], () => this.state);
        } catch { this.error = '每日增量记录无法保存，保护已暂停。'; }
      }
    }
    return true;
  }
  flush() {
    if (this.store?.pending) this.save();
  }
  save(state = this.state) {
    if (!this.persist || this.loadError || this.error) return;
    try {
      this.store.checkpoint(state);
      const key = this.key();
      this.savedKey = Object.hasOwn(state.days, key) ? key : undefined;
    } catch { this.error = '每日账本保存失败，保护已暂停。'; }
  }
  snapshot() {
    const day = this.today();
    return { revision: this.state.revision, day: this.key(), startedAt: this.state.startedAt, totalInput: day.totalInput, cached: day.cached, uncached: day.uncached, output: day.output, ...(this.costEnabled ? { estimatedCostCny: day.cost } : {}), limit: this.limit(), limitLocked: this.limitOverride !== undefined, tripped: this.tripped(), error: this.error,
      ranking: Object.entries(day.rows).sort((a, b) => b[1].input - a[1].input).slice(0, 8).map(([id, row]) => ({ id, label: id === '_other' ? '其他会话合计' : (row.child ? '子代理 ' : '会话 ') + id.slice(-8), input: row.input, cached: row.cached, ...(this.costEnabled ? { estimatedCostCny: row.cost } : {}) })) };
  }
}

export function createGuardFeatures(options) {
  const daily = new DailyLedger(options), denials = [], recent = new Map(), blocked = new Map();
  const instance = randomUUID(); let nextId = 0;
  function recordCall(id, tool, verdict, settlement = false) {
    const history = recent.get(id) || []; history.push({ tool: String(tool || '').slice(0, 64), at: daily.now() }); if (history.length > 8) history.shift(); recent.set(id, history);
    while (recent.size > 500) recent.delete(recent.keys().next().value);
    if (!verdict || verdict.kind !== 'deny') { if (!settlement && tool) blocked.delete(id); return; }
    const code = String(verdict.info?.code || 'LOOP_GUARD_DENIED');
    const evidence = verdict.evidence && Number.isFinite(verdict.evidence.observed) && Number.isFinite(verdict.evidence.limit) ? { observed: verdict.evidence.observed, limit: verdict.evidence.limit } : undefined;
    const old = blocked.get(id);
    if (old?.code === code) { old.count++; return; }
    const notice = { id: instance + ':' + (++nextId), at: daily.now(), sessionId: id, code, message: reasons[code] || '执行护栏暂停了异常或超出配额的调用，请查看运行状态。', tool: String(tool || '').slice(0, 64), count: 1, ...(evidence ? { evidence } : {}) };
    blocked.set(id, notice); denials.push(notice); if (denials.length > 30) denials.shift();
    while (blocked.size > 500) blocked.delete(blocked.keys().next().value);
  }
  const paused = id => {
    if (daily.tripped()) return { blocked: true, code: 'LOOP_GUARD_DAILY_BUDGET', message: reasons.LOOP_GUARD_DAILY_BUDGET };
    const value = blocked.get(id);
    return value && value.code !== 'LOOP_GUARD_DAILY_BUDGET' ? { blocked: true, code: value.code, message: value.message } : { blocked: false };
  };
  const hub = { paused };
  return { daily, hub, security: createRequestSecurity(), recordCall, humanTurn(id) { blocked.delete(id); }, snapshot(id = '') { return { daily: daily.snapshot(), notices: denials.filter(value => !id || value.sessionId === id).slice(-8).map(value => ({ ...value })), recentTools: (recent.get(id) || []).map(value => ({ ...value })) }; } };
}

export function sameOriginRequest(req) {
  return sameOrigin(req, req.method !== 'GET');
}

export async function handleFeatureRequest(req, res, features) {
  const send = (status, body) => { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(body)); };
  if (!sameOriginRequest(req)) { send(403, { ok: false, error: '请从当前 DeepSeek 窗口操作。' }); return; }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/api/loop-guard/details') { send(200, { ok: true, csrf: features.security.token, ...features.snapshot((url.searchParams.get('sessionId') || '').slice(0, 256)) }); return; }
  if (req.method !== 'POST' || url.pathname !== '/api/loop-guard/daily-limit') { send(405, { ok: false, error: 'method-not-allowed' }); return; }
  if (!features.security.valid(req)) { send(403, { ok: false, error: '确认请求已过期，请刷新面板。' }); return; }
  try {
    if (!String(req.headers?.['content-type'] || '').startsWith('application/json')) { send(415, { ok: false, error: 'application/json required' }); return; }
    const input = await readJson(req, 4096); features.daily.setLimit(input.limit, input.revision ?? 0);
    send(200, { ok: true, daily: features.daily.snapshot() });
  } catch (error) { send(features.daily.error ? 503 : 400, { ok: false, error: String(error.message || error) }); }
}
