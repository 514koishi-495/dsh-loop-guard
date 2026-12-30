import { LedgerStore, restoreDaily } from './ledger-store.js';
const positive = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
const validLimit = value => Number.isSafeInteger(value) && value >= 0 && value <= 1e15;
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
