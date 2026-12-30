import { LedgerStore, restoreTasks, taskRow } from './ledger-store.js';
import { ACTIVE, TERMINAL_JOBS, boundedInteger } from './task-state.js';
import { initContinuity } from './task-continuity.js';
export class TaskStore {
  constructor(runtime) { this.runtime=runtime; this.dirty=new Set(); }
  load() {
    if (!this.runtime.persist) return;
    try {
      this.store = new LedgerStore(this.runtime.file);
      const saved = this.store.read(restoreTasks);
      if (!saved) return;
      if (saved.version !== 1 || !Array.isArray(saved.tasks)) throw new Error('invalid task ledger');
      for (const row of saved.tasks.slice(-200)) {
        if (typeof row.id !== 'string' || typeof row.root !== 'string' || !Array.isArray(row.members) || !row.members.every(id => typeof id === 'string' && id.length > 0) || !row.members.includes(row.root) || !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0 || !['running', 'waiting-approval', 'stopping', 'stopped', 'completed'].includes(row.state) || !boundedInteger(row.calls, 0, 1000000) || !boundedInteger(row.maxCalls, 0, 10000) || !(row.maxMs === 0 || boundedInteger(row.maxMs, 1000, 86400000))) throw new Error('invalid task entry');
        if (!Array.isArray(row.records) || !Array.isArray(row.progress) || !Array.isArray(row.jobs) || !row.records.every(r => r && typeof r === 'object' && typeof r.tool === 'string') || !row.jobs.every(j => j && typeof j === 'object' && typeof j.id === 'string' && typeof j.owner === 'string' && (TERMINAL_JOBS.has(j.status) || ['running', 'stopping', 'unknown'].includes(j.status)))) throw new Error('invalid task records');
        const interrupted = ACTIVE.has(row.state) || row.state === 'stopping';
        const task = { ...row, members: new Set(row.members), running: new Set(), lastTick: this.runtime.now(), records: (row.records || []).slice(-200).map(r => r.status === 'running' ? { ...r, status: 'unknown' } : r), progress: (row.progress || []).slice(-20), jobs: row.jobs || [], state: interrupted ? 'stopped' : row.state, reason: interrupted ? '运行时已重启，原任务未自动恢复；先核对后台作业再继续。' : row.reason };
        task.revision = Number.isSafeInteger(row.revision) ? row.revision : 0;
        task.preservingJobs = false;
        initContinuity(task);
        this.runtime.progressWatch.cancel(task);
        this.runtime.tasks.set(task.id, task); for (const id of task.members) this.runtime.sessions.set(id, task.id);
      }
    } catch { this.loadError = true; this.runtime.error = '任务账本损坏，保护已暂停。请检查备份；不会静默清零。'; }
  }
  save(source = this.runtime.tasks, changes) {
    if (!this.runtime.persist || this.loadError || this.writeError) return;
    try {
      if (!this.store) this.store = new LedgerStore(this.runtime.file);
      if (this.store.file !== this.runtime.file) throw Error('Unexpected ledger location');
      const snapshot = () => ({ version: 1, tasks: Array.from(source.values(), taskRow) });
      if (changes) this.store.update(Array.from(changes, t => [t.id, taskRow(t)]), snapshot);
      else this.store.checkpoint(snapshot());
      this.dirty.clear();
    } catch { this.writeError = true; this.runtime.error = '任务账本无法保存，保护已暂停。请检查磁盘和目录权限。'; }
  }
  saveTask(t) {
    if (!this.runtime.persist || !ACTIVE.has(t.state) && t.state !== 'stopping') return this.runtime.save();
    this.dirty.add(t);
    this.runtime.save(this.runtime.tasks, this.dirty);
  }
}
