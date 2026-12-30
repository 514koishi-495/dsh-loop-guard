import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const digest = text => createHash('sha256').update(text).digest('hex');
export function atomicWrite(file, data, legacyTemporary) {
  const temp = legacyTemporary ?? file + '.' + randomUUID() + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temp, data, { flag: legacyTemporary ? 'w' : 'wx', mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch {}
    throw error;
  }
}

export async function atomicWriteAsync(file, data) {
  const temp=file+'.'+randomUUID()+'.tmp';
  try {
    await fs.promises.mkdir(path.dirname(file),{recursive:true});
    await fs.promises.writeFile(temp,data,{flag:'wx',mode:0o600});
    await fs.promises.rename(temp,file);
  } finally { try { await fs.promises.unlink(temp); } catch {} }
}

// One writer per host profile. A delta contains replacement rows, never additive
// charges. A crash after checkpoint rename but before cleanup is idempotent.
export class LedgerStore {
  constructor(file) {
    this.file = file;
    this.side = file + '.delta';
    this.rows = new Map();
    this.stats = { checkpoints: 0, updates: 0, bytes: 0 };
  }
  read(apply) {
    if (!fs.existsSync(this.file)) {
      if (fs.existsSync(this.side)) throw Error('Orphaned delta');
      return;
    }
    const raw = fs.readFileSync(this.file, 'utf8');
    const state = JSON.parse(raw.replace(/^\uFEFF/, ''));
    this.base = digest(raw);
    this.baseBytes = Buffer.byteLength(raw);
    this.merged = state.merged;
    delete state.merged;
    if (fs.existsSync(this.side)) {
      const { checksum, data } = JSON.parse(fs.readFileSync(this.side, 'utf8'));
      if (!data || data.version !== 1 || !Array.isArray(data.rows) || digest(JSON.stringify(data)) !== checksum) throw Error('Invalid delta');
      if (this.merged === checksum) this.stale = true;
      else {
        if (data.base !== this.base) throw Error('Checkpoint mismatch');
        this.rows = new Map(data.rows);
        if (this.rows.size !== data.rows.length) throw Error('Duplicate delta');
        apply(state, this.rows);
        this.pending = checksum;
      }
    }
    return state;
  }
  checkpoint(state) {
    const merged = this.pending ?? this.merged;
    const raw = JSON.stringify(merged ? { ...state, merged } : state);
    const hash = digest(raw);
    if (hash !== this.base) {
      atomicWrite(this.file, raw);
      this.baseBytes = Buffer.byteLength(raw);
      this.stats.checkpoints++; this.stats.bytes += this.baseBytes;
      this.base = hash;
    }
    this.rows.clear();
    if (this.pending || this.stale) {
      this.merged = merged;
      this.pending = undefined;
      // The main file now supersedes this exact delta, even if cleanup fails.
      try { fs.unlinkSync(this.side); this.stale = false; } catch (e) { this.stale = e.code !== 'ENOENT'; }
    }
  }
  update(changes, snapshot) {
    if (!this.base || this.baseBytes < 512) return this.checkpoint(snapshot());
    for (const [id, row] of changes) this.rows.set(id, row);
    if (this.rows.size > 32) return this.checkpoint(snapshot());
    const data = { version: 1, base: this.base, rows: [...this.rows] };
    const checksum = digest(JSON.stringify(data));
    if (checksum === this.pending) return;
    const raw = JSON.stringify({ checksum, data });
    if (Buffer.byteLength(raw) > 1024 * 1024) return this.checkpoint(snapshot());
    atomicWrite(this.side, raw);
    this.pending = checksum;
    this.stats.updates++; this.stats.bytes += Buffer.byteLength(raw);
  }
}

export function restoreTasks(state, rows) {
  const indices = new Map(state.tasks.map((row, i) => [row.id, i]));
  for (const [id, task] of rows) {
    const index = indices.get(id);
    if (index == null || task.id !== id || state.tasks[index].root !== task.root) throw Error('Unknown task');
    state.tasks[index] = task;
  }
}
export function taskRow(t) {
  return { ...t, members: [...t.members], running: undefined, lastTick: undefined };
}
export function restoreDaily(state, rows) {
  const summary = rows.get(null);
  const day = summary && Object.hasOwn(state.days, summary.key) && state.days[summary.key];
  if (!day || !day.rows) throw Error('Unknown day');
  for (const name of ['totalInput', 'cached', 'uncached', 'output', 'cost']) {
    const value = summary[name];
    if (!Number.isFinite(value) || value < 0 || value < day[name]) throw Error('Invalid totals');
    day[name] = value;
  }
  day.rows = Object.assign(Object.create(null), day.rows);
  for (const [id, row] of rows) {
    if (id === null) continue;
    if (typeof id !== 'string' || !row || !Number.isFinite(row.input) || row.input < 0) throw Error('Invalid row');
    day.rows[id] = row;
  }
}
