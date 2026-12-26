import { randomUUID } from 'node:crypto';
import { LedgerStore, restoreTasks, taskRow } from './ledger-store.js';
import { performance } from 'node:perf_hooks';
import { classify, fingerprint, workspacePath, safeTarget, behaviorPrompt, approvalPreview, resultStatus } from './execution-policy.js';
import { createRequestSecurity, sameOrigin, readJson, sendJson } from './request-security.js';
import { ProgressWatch } from './progress-watch.js';
import { initContinuity, observeEvent, rememberInput, outline, restoreOutline, goalClosed, noteResult, mark as markProgress } from './task-continuity.js';

const ACTIVE = new Set(['running', 'waiting-approval']);
const TERMINAL_JOBS = new Set(['completed', 'failed', 'killed', 'finished', 'succeeded']);
const isFinished = j => TERMINAL_JOBS.has(j.status) || j.manuallyConfirmed === true;
const TASK_EVENTS = new Set(['job/registered', 'job/settled', 'turn/start', 'turn/end']);
const deny = (reason, code = 'LOOP_GUARD_EXECUTION') => ({ kind: 'deny', reason, info: { name: 'LoopGuard', code, reason } });
const errorResult = reason => ({ isError: true, content: [{ type: 'text', text: reason }], error: { message: reason, info: { name: 'LoopGuard', code: 'LOOP_GUARD_EXECUTION' } } });
const boundedInteger = (value, minimum, maximum) => Number.isSafeInteger(value) && value >= minimum && value <= maximum;

export class ExecutionGuard {
  constructor({ file, persist = true, maxMs = 1800000, maxCalls = 0, operationApproval = 'host', progressMinutes = 10, messageFactory, workspace = '', helperToolsDirectory = '', chinese = false, now = () => performance.now(), wall = () => Date.now() } = {}) {
    this.file = file; this.persist = !!file && persist; this.maxMs = maxMs; this.maxCalls = maxCalls;
    this.workspace = ''; this.helperToolsDirectory = typeof helperToolsDirectory === 'string' ? helperToolsDirectory.trim() : ''; this.chinese = chinese; this.now = now; this.wall = wall;
    this.tasks = new Map(); this.sessions = new Map(); this.agents = new Map(); this.pending = new Map();
    this.recoveries = new WeakSet();
    this.stoppableJobs = new WeakSet();
    this.calls = new Map(); this.executing = new Map(); this.security = createRequestSecurity();
    if (!['host', 'strict'].includes(operationApproval)) throw new Error('未知的工具审批模式。');
    this.operationApproval = operationApproval;
    this.progressWatch = new ProgressWatch(this, { minutes: progressMinutes, ...(messageFactory ? { messageFactory } : {}) });
    this.tokens = new WeakMap(); this.symbolTokens = new Map();
    this.ready = false; this.error = ''; this.webReady = false; this.jobs = undefined;
    if (workspace) { try { this.workspace = workspacePath(workspace); } catch { this.error = '配置的工作区无法解析，请在面板重新设置。'; } }
    this.dirty = new Set();
    this.load();
  }
  load() {
    if (!this.persist) return;
    try {
      this.store = new LedgerStore(this.file);
      const saved = this.store.read(restoreTasks);
      if (!saved) return;
      if (saved.version !== 1 || !Array.isArray(saved.tasks)) throw new Error('invalid task ledger');
      for (const row of saved.tasks.slice(-200)) {
        if (typeof row.id !== 'string' || typeof row.root !== 'string' || !Array.isArray(row.members) || !row.members.every(id => typeof id === 'string' && id.length > 0) || !row.members.includes(row.root) || !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0 || !['running', 'waiting-approval', 'stopping', 'stopped', 'completed'].includes(row.state) || !boundedInteger(row.calls, 0, 1000000) || !boundedInteger(row.maxCalls, 0, 10000) || !(row.maxMs === 0 || boundedInteger(row.maxMs, 1000, 86400000))) throw new Error('invalid task entry');
        if (!Array.isArray(row.records) || !Array.isArray(row.progress) || !Array.isArray(row.jobs) || !row.records.every(r => r && typeof r === 'object' && typeof r.tool === 'string') || !row.jobs.every(j => j && typeof j === 'object' && typeof j.id === 'string' && typeof j.owner === 'string' && (TERMINAL_JOBS.has(j.status) || ['running', 'stopping', 'unknown'].includes(j.status)))) throw new Error('invalid task records');
        const interrupted = ACTIVE.has(row.state) || row.state === 'stopping';
        const task = { ...row, members: new Set(row.members), running: new Set(), lastTick: this.now(), records: (row.records || []).slice(-200).map(r => r.status === 'running' ? { ...r, status: 'unknown' } : r), progress: (row.progress || []).slice(-20), jobs: row.jobs || [], state: interrupted ? 'stopped' : row.state, reason: interrupted ? '运行时已重启，原任务未自动恢复；先核对后台作业再继续。' : row.reason };
        task.revision = Number.isSafeInteger(row.revision) ? row.revision : 0;
        task.preservingJobs = false;
        initContinuity(task);
        this.progressWatch.cancel(task);
        this.tasks.set(task.id, task); for (const id of task.members) this.sessions.set(id, task.id);
      }
    } catch { this.loadError = true; this.error = '任务账本损坏，保护已暂停。请检查备份；不会静默清零。'; }
  }
  save(source = this.tasks, changes) {
    if (!this.persist || this.loadError || this.writeError) return;
    try {
      if (!this.store) this.store = new LedgerStore(this.file);
      if (this.store.file !== this.file) throw Error('Unexpected ledger location');
      const snapshot = () => ({ version: 1, tasks: Array.from(source.values(), taskRow) });
      if (changes) this.store.update(Array.from(changes, t => [t.id, taskRow(t)]), snapshot);
      else this.store.checkpoint(snapshot());
      this.dirty.clear();
    } catch { this.writeError = true; this.error = '任务账本无法保存，保护已暂停。请检查磁盘和目录权限。'; }
  }
  saveTask(t) {
    if (!this.persist || !ACTIVE.has(t.state) && t.state !== 'stopping') return this.save();
    this.dirty.add(t);
    this.save(this.tasks, this.dirty);
  }
  current(id) { return this.tasks.get(this.sessions.get(id)); }
  releaseCalls(t) {
    for (const [key, call] of this.calls) if (call.task === t.id && !this.executing.has(key)) {
      this.calls.delete(key);
      if (typeof call.token === 'symbol') this.symbolTokens.delete(call.token);
    }
    for (const id of t.members) this.agents.delete(id);
  }
  newTask(root, { workspace = this.workspace, maxMs = this.maxMs, maxCalls = this.maxCalls } = {}) {
    if (!(maxMs === 0 || boundedInteger(maxMs, 1000, 86400000)) || !boundedInteger(maxCalls, 0, 10000)) throw new Error('额度不在允许范围内。');
    if (workspace) workspace = workspacePath(workspace);
    const staged = new Map(this.tasks);
    const old = staged.size >= 200 && [...staged.values()].find(t => !ACTIVE.has(t.state) && t.state !== 'stopping' && t.jobs.every(isFinished));
    if (old) staged.delete(old.id);
    if (staged.size >= 200) throw new Error('任务记录已满，请先结束运行中的任务。');
    const t = { id: randomUUID(), revision: 0, root, members: new Set([root]), running: new Set(), state: 'running', reason: '', createdAt: this.wall(), elapsedMs: 0, lastTick: this.now(), lastProgress: 0, calls: 0, executed: 0, maxMs, maxCalls, workspace, records: [], progress: [], jobs: [] };
    initContinuity(t);
    this.progressWatch.init(t);
    staged.set(t.id, t);
    this.save(staged);
    if (this.error) throw new Error(this.error);
    if (old) {
      for (const member of old.members) if (this.sessions.get(member) === old.id) {
        this.sessions.delete(member);
        if (member !== root) this.agents.delete(member);
      }
    }
    this.tasks = staged;
    this.sessions.set(root, t.id);
    this.onNewTask?.(t);
    return t;
  }
  attach(session, create = false) {
    const id = session?.id; if (typeof id !== 'string' || !id) return undefined;
    const existing = this.current(id); if (existing) return existing;
    const parent = session.header?.origin === 'subagent' ? session.header?.parentSession : undefined;
    if (parent) {
      const t = this.current(parent); if (!t) return undefined;
      this.sessions.set(id, t.id); t.members.add(id); t.parents ||= Object.create(null); t.parents[id] = parent; return t;
    }
    return this.current(id) || (create ? this.newTask(id) : undefined);
  }
  observeAgent(agent) {
    const id = agent?.session?.id;
    if (typeof id !== 'string') return undefined;
    const task = this.attach(agent.session);
    if (task && (ACTIVE.has(task.state) || task.state === 'stopping')) this.agents.set(id, agent);
    return task;
  }
  preStep(payload) {
    const t = this.observeAgent(payload?.agent);
    if (t && ACTIVE.has(t.state)) { this.clock(t); t.running.add(payload.agent.session.id); this.clock(t); }
    if (t && ACTIVE.has(t.state) && t.maxCalls > 0 && t.calls >= t.maxCalls) this.stop(t, '任务工具调用次数达到上限。');
    const tokenReason = this.budgetReason?.(payload?.agent?.session?.id, payload?.turn);
    if (t && ACTIVE.has(t.state) && tokenReason) this.stop(t, tokenReason);
    const reason = this.reason(t);
    if (reason || typeof payload?.agent?.cancel !== 'function') return { kind: 'reject' };
    if (!this.progressWatch.beforeStep(t, payload)) return { kind: 'reject' };
    return undefined;
  }
  recoveryBlock(t) {
    if (!t || t.state !== 'stopped' || t.running.size || t.preservingJobs || !t.jobs.every(isFinished) ||
        [...this.executing.values(), ...this.pending.values()].some(c => c.task === t.id)) return '请先核对并结束原任务的操作和后台作业。';
    if (goalClosed(t)) return 'DSH 目标已完成、暂停或受阻，请先核对目标。';
    if (t.protectionStop || t.replyWatch?.checkpoint?.kind === 'final') return '任务已触发保护或收尾，不能直接恢复。';
    if (t.maxMs && t.elapsedMs >= t.maxMs || t.maxCalls && t.calls >= t.maxCalls) return '原任务额度已用完。';
    if (!this.ready || !this.webReady) return '护栏尚未就绪。';
    return this.error || this.healthReason?.() || this.budgetReason?.(t.root) || '';
  }
  userInput(agent, message) {
    if (message?.source?.kind !== 'user' || agent?.session?.header?.origin === 'subagent') return;
    this.observeAgent(agent);
    const old = this.current(agent.session.id);
    if (old && old.root !== agent.session.id) return;
    const settled = old && old.state === 'stopped' && !old.running.size && ![...this.executing.values()].some(c => c.task === old.id) && old.jobs.every(isFinished);
    if (old && this.recoveries.delete(old)) {
      const blocked = this.recoveryBlock(old);
      if (blocked) { old.reason = blocked; this.save(); return; }
      Object.assign(old, { state: 'running', rootCompleted: false, recovered: true, reason: '', lastTick: this.now() });
      delete old.finishedAt;
      this.progressWatch.init(old);
      this.progressWatch.advance(old);
    } else if (!old || old.state === 'completed' || this.operationApproval === 'host' && settled) {
      // A corrupt ledger or failed write blocks preStep, without breaking the host inbox event.
      try { this.newTask(agent.session.id); } catch (e) { if (!this.error) throw e; }
    } else if (ACTIVE.has(old.state)) {
      old.rootCompleted = false;
      this.progressWatch.userInput(old);
    }
    const task = this.current(agent.session.id);
    if (task && task.root === agent.session.id && ACTIVE.has(task.state)) {
      this.agents.set(agent.session.id, agent);
      rememberInput(task, message);
      if (task.recovered) this.saveTask(task);
    }
  }
  sessionEvent(session, event) {
    this.progressWatch.durable(session, event);
    if (['goal/change', 'todo/write', 'user/message'].includes(event?.type)) {
      const task = this.current(session.id);
      if (task?.root === session.id && ACTIVE.has(task.state) && observeEvent(task, event)) {
        if (event.type === 'goal/change' && goalClosed(task)) this.progressWatch.closeGoal(task);
        this.saveTask(task);
      }
      return;
    }
    if (!TASK_EVENTS.has(event?.type)) return;
    const t = this.attach(session); if (!t) return;
    this.clock(t);
    if (event.type === 'job/registered') {
      const data = event.data, candidates = [...this.calls.entries()].filter(([key, c]) => c.session === session.id && c.callId === data?.toolCall?.callId && this.executing.has(key));
      const call = candidates.length === 1 ? candidates[0][1] : undefined;
      if (data?.owner === session.id && typeof data.jobId === 'string' && call?.task === t.id && call.executed) {
        let job = t.jobs.find(j => j.id === data.jobId);
        if (!job) { job = { id: data.jobId, owner: session.id }; t.jobs.push(job); }
        Object.assign(job, { callId: data.toolCall.callId, verified: true, status: 'running' });
        if (Number.isSafeInteger(data.startedAt)) job.startedAt = data.startedAt;
        if (!ACTIVE.has(t.state) && !t.preservingJobs) this.killJob(job);
      }
    }
    if (event.type === 'job/settled') {
      const data = event.data, job = t.jobs.find(j => j.id === data?.jobId && j.owner === data?.owner && j.callId === data?.toolCall?.callId);
      if (job && !isFinished(job)) {
        job.uncertainSettlement = data.producerReported !== true;
        job.status = !job.uncertainSettlement && TERMINAL_JOBS.has(data.status) ? data.status : 'unknown';
        if (job.uncertainSettlement) job.unknownSince ??= this.wall();
        if (isFinished(job)) markProgress(t);
      }
    }
    if (event.type === 'turn/start' && ACTIVE.has(t.state)) { t.running.add(session.id); this.clock(t); }
    if (event.type === 'turn/end') {
      t.running.delete(session.id);
      const checkpoint = this.progressWatch.turnEnd(t, session, event);
      if (!checkpoint && session.id === t.root) {
        if (event.data?.reason?.kind === 'completed' && ACTIVE.has(t.state)) t.rootCompleted = !this.progressWatch.hasHuman(t);
        else if (ACTIVE.has(t.state)) this.stop(t, '运行轮次未完成，任务已暂停。');
      }
      this.maybeComplete(t);
    }
    this.saveTask(t);
  }
  waiting(t) {
    const waits = [...this.pending.values()].filter(p => p.task === t.id && !p.decided);
    const hasJobs = t.jobs.some(j => !isFinished(j));
    return waits.length > 0 && !hasJobs && ![...this.executing.values()].some(c => c.task === t.id) &&
      [...t.running].every(id => waits.some(p => p.session === id));
  }
  clock(t) {
    const at = this.now(), delta = Math.max(0, at - t.lastTick); t.lastTick = at;
    if (t.state === 'running' || t.state === 'stopping' && t.preservingJobs) t.elapsedMs += delta;
    if (ACTIVE.has(t.state)) t.state = this.waiting(t) ? 'waiting-approval' : 'running';
  }
  reason(t) {
    if (this.error) return this.error;
    const health = this.healthReason?.(); if (health) return health;
    if (!this.ready || !this.webReady) return '所需的最终守卫、提示或审批面板服务不可用，执行保护未就绪。';
    if (!t) return '无法确定用户任务归属。请从插件面板明确开始新任务。';
    if (!ACTIVE.has(t.state)) return t.reason || '任务已结束，请从插件面板开始新任务。';
    if (t.maxMs > 0 && t.elapsedMs >= t.maxMs) return '任务运行时间达到上限，已停止新增操作。';
    return '';
  }
  tick() {
    const health = this.error || this.healthReason?.();
    for (const t of this.tasks.values()) {
      this.clock(t);
      if (this.refreshJobs(t)) this.dirty.add(t);
      if (t.preservingJobs && (health || t.maxMs && t.elapsedMs >= t.maxMs)) this.stop(t, health || '任务运行时间达到上限。');
      if (ACTIVE.has(t.state) && (health || t.maxMs > 0 && t.elapsedMs >= t.maxMs || t.maxCalls > 0 && t.calls >= t.maxCalls && ![...this.executing.values()].some(c => c.task === t.id))) this.stop(t, health || (t.maxMs > 0 && t.elapsedMs >= t.maxMs ? '任务运行时间达到上限。' : '任务工具调用次数达到上限。'));
      this.progressWatch.tick(t);
      if (ACTIVE.has(t.state) && t.elapsedMs - t.lastProgress >= 60000) {
        t.lastProgress = t.elapsedMs;
        const done = t.records.filter(r => r.status === 'succeeded').length, failed = t.records.filter(r => r.status === 'failed').length;
        t.progress.push({ at: this.wall(), text: `已用 ${Math.floor(t.elapsedMs / 60000)} 分钟，调用 ${t.calls}${t.maxCalls ? '/' + t.maxCalls : ''} 次；记录内成功 ${done}、失败 ${failed}。` });
        t.progress = t.progress.slice(-20); this.dirty.add(t);
      }
      this.maybeComplete(t);
    }
    if (this.persist && this.now() - (this.lastCheckpoint || 0) >= 5000) {
      this.lastCheckpoint = this.now();
      for (const t of this.tasks.values()) if (ACTIVE.has(t.state) || t.state === 'stopping') this.dirty.add(t);
    }
    if (this.persist && this.dirty.size) this.save(this.tasks, this.dirty);
    else this.dirty.clear();
  }
  refreshJobs(t) {
    let changed = false;
    for (const job of t.jobs) {
      if (isFinished(job)) continue;
      const before = job.status;
      let view;
      try { if (job.verified) view = this.jobs?.get(job.id, job.owner); } catch {}
      const owned = this.ownsJob(job, view);
      this.stoppableJobs.delete(job);
      if (owned && view.id === job.id && view.status === 'running' && t.members.has(job.owner) && typeof this.jobs?.kill === 'function') {
        this.stoppableJobs.add(job);
      }
      // A forced failure without producer confirmation can leave an orphan.
      if (!owned || job.uncertainSettlement && view.status === 'failed') job.status = 'unknown';
      else if (TERMINAL_JOBS.has(view.status) || ['running', 'stopping'].includes(view.status)) job.status = view.status;
      else job.status = 'unknown';
      if (job.status === 'unknown') {
        if (job.unknownSince == null) { job.unknownSince = this.wall(); changed = true; }
      } else delete job.unknownSince;
      if (isFinished(job)) { job.uncertainSettlement = false; markProgress(t); }
      if (job.status !== before) changed = true;
    }
    return changed;
  }
  ownsJob(job, view) {
    return job.verified === true && view?.owner === job.owner && (view.id === undefined || view.id === job.id) &&
      (job.startedAt == null || view.startedAt === job.startedAt) &&
      (view.toolCall?.callId == null || view.toolCall.callId === job.callId);
  }
  killJob(job, explicit = false) {
    try {
      this.stoppableJobs.delete(job);
      const view = job.verified && this.jobs?.get(job.id, job.owner);
      if (!this.ownsJob(job, view) || typeof this.jobs?.kill !== 'function' ||
          explicit && (view.id !== job.id || view.status !== 'running')) throw new Error('Unverified job ownership');
      const result = this.jobs.kill(job.id, job.owner, 'loop-guard task stopped');
      if (result === 'already-finished') return false;
      // kill() may synchronously publish a terminal event. Never overwrite it.
      if (!TERMINAL_JOBS.has(job.status) && !job.uncertainSettlement) job.status = 'stopping';
      return true;
    } catch { if (!isFinished(job)) job.status = 'unknown'; return false; }
  }
  maybeComplete(t) {
    if (t.rootCompleted && t.running.size === 0 && ![...this.executing.values()].some(c => c.task === t.id) && ![...this.pending.values()].some(p => p.task === t.id) && t.jobs.every(isFinished) && ACTIVE.has(t.state)) {
      t.state = 'completed'; t.finishedAt = this.wall(); t.reason = '运行已结束；任务语义是否完成请结合最终回复核对。'; this.releaseCalls(t); this.save();
    }
    if (t.state === 'stopping' && t.running.size === 0 && ![...this.executing.values()].some(c => c.task === t.id) && t.jobs.every(isFinished)) { t.preservingJobs = false; t.state = 'stopped'; this.releaseCalls(t); this.save(); }
  }
  stop(t, reason, { preserveJobs = false } = {}) {
    if (!t || !(ACTIVE.has(t.state) || t.state === 'stopping' && t.preservingJobs && !preserveJobs)) return;
    this.clock(t);
    t.preservingJobs = preserveJobs && !t.jobs.every(isFinished) && !(t.maxMs && t.elapsedMs >= t.maxMs);
    t.state = 'stopping'; t.reason = reason; t.finishedAt = this.wall();
    this.flushUsage?.();
    this.progressWatch.cancel(t);
    for (const p of this.pending.values()) if (p.task === t.id) p.finish(false);
    for (const id of t.members) {
      try { this.agents.get(id)?.cancel({ kind: 'hook', reason }, { keepInbox: true }); } catch { t.reason += ' 部分代理取消失败。'; }
    }
    for (const c of this.executing.values()) if (c.task === t.id) c.abort.abort(new Error(reason));
    if (!t.preservingJobs) for (const job of t.jobs) if (!isFinished(job)) this.killJob(job);
    this.maybeComplete(t); this.save();
  }
  check(exec) {
    if (exec.signal?.aborted) return deny('调用已取消，不能继续审批或执行。');
    const t = this.observeAgent(exec.agent); if (t) this.clock(t);
    const reason = this.reason(t); if (reason) { if (t && ACTIVE.has(t.state)) this.stop(t, reason); return deny(reason); }
    if (typeof exec.callId !== 'string' || !exec.callId || !exec.name) return deny('缺少可靠的工具调用身份。');
    if (typeof exec.agent?.cancel !== 'function') return deny('宿主未提供可靠的任务取消能力。');
    if (this.progressWatch.blocked(t, exec.agent.session.id)) return deny('当前先回复用户进展，暂不执行工具。请根据已有结果简短答复，不再调用工具。', 'LOOP_GUARD_REPLY_FIRST');
    if (t.maxCalls > 0 && t.calls >= t.maxCalls && !this.calls.get(this.key(exec))?.admitted) { this.stop(t, '任务工具调用次数达到上限。'); return deny(t.reason, 'LOOP_GUARD_CALL_LIMIT'); }
    return undefined;
  }
  key(exec) {
    const token = exec.token; let identity;
    if (token && (typeof token === 'object' || typeof token === 'function')) { identity = this.tokens.get(token); if (!identity) { identity = randomUUID(); this.tokens.set(token, identity); } }
    else if (typeof token === 'symbol') { identity = this.symbolTokens.get(token); if (!identity) { identity = randomUUID(); this.symbolTokens.set(token, identity); } }
    else identity = token === undefined ? exec.callId : String(token);
    return `${exec.agent?.session?.id}\0${identity}`;
  }
  async prepare(exec) {
    const blocked = this.check(exec); if (blocked) return blocked;
    const t = this.current(exec.agent.session.id), key = this.key(exec), hash = fingerprint(exec);
    const previous = this.calls.get(key);
    if (previous) return previous.hash === hash && !previous.executed ? undefined : deny('调用身份已使用或参数已经变化。');
    if ([...this.pending.values()].some(p => p.key === key)) return deny('该调用正在等待审批，不能重复提交。');
    const policy = classify(exec, t.workspace);
    if (this.operationApproval === 'host' || !policy.approval) return undefined;
    if (exec.signal?.aborted) return { kind: 'cancel' };
    // Never keep raw command, file content or request text in this pending record.
    const request = { id: randomUUID(), key, task: t.id, session: exec.agent.session.id, callId: exec.callId, hash, tool: exec.name, target: safeTarget(policy.target), changes: policy.changes?.map(c => ({ kind: c.kind, path: safeTarget(c.path) })), reason: policy.reason, category: policy.category, preview: approvalPreview(exec.arguments), at: this.wall(), decided: false };
    const accepted = await new Promise(resolve => {
      const finish = allow => {
        if (request.decided) return;
        this.clock(t); request.decided = true; this.pending.delete(request.id); exec.signal?.removeEventListener('abort', abort);
        if (allow && ACTIVE.has(t.state)) this.calls.set(key, { hash, task: t.id, approved: true, executed: false, policy });
        this.clock(t); resolve(allow); this.saveTask(t);
      };
      const abort = () => finish(false); request.finish = finish;
      this.clock(t); this.pending.set(request.id, request); exec.signal?.addEventListener('abort', abort, { once: true }); this.clock(t);
      if (exec.signal?.aborted) finish(false);
    });
    return accepted ? undefined : deny('本次操作未获批准或已取消。', 'LOOP_GUARD_APPROVAL');
  }
  finalGuard(exec, legacyJudge) {
    try {
      const blocked = this.check(exec); if (blocked) return blocked;
      const key = this.key(exec), t = this.current(exec.agent.session.id), hash = fingerprint(exec), existing = this.calls.get(key);
      if (existing?.executed || existing && existing.hash !== hash) return deny('调用已消费或参数发生变化。');
      // Re-resolve paths after human approval to detect symlink/workspace changes.
      const policy = classify(exec, t.workspace);
      if (this.operationApproval === 'strict' && policy.approval && (!existing?.approved || existing.policy.target !== policy.target || existing.policy.category !== policy.category)) return deny('请在插件面板批准这一次具体操作。', 'LOOP_GUARD_APPROVAL');
      if (existing?.admitted) return undefined;
      if (t.maxCalls > 0 && t.calls >= t.maxCalls) { this.stop(t, '任务工具调用次数达到上限。'); return deny(t.reason, 'LOOP_GUARD_CALL_LIMIT'); }
      const legacy = legacyJudge?.(exec); if (legacy) { t.protectionStop = true; this.stop(t, legacy.reason); return legacy; }
      t.calls++;
      t.memberCalls ||= Object.create(null); t.memberCalls[exec.agent.session.id] = (Object.hasOwn(t.memberCalls, exec.agent.session.id) ? Number(t.memberCalls[exec.agent.session.id]) || 0 : 0) + 1;
      this.calls.set(key, { hash, task: t.id, session: exec.agent.session.id, callId: exec.callId, token: exec.token, approved: existing?.approved || false, policy, admitted: true, executed: false }); this.saveTask(t);
      if (this.error) { this.stop(t, this.error); return deny(this.error); }
      return undefined;
    } catch { return deny('执行护栏无法完成安全判定，本次操作已拒绝。'); }
  }
  async execute(exec, next) {
    const call = this.calls.get(this.key(exec)), t = call && this.tasks.get(call.task);
    if (t) this.clock(t);
    if (exec.signal?.aborted || !call?.admitted || call.executed || !t || fingerprint(exec) !== call.hash || this.reason(t) || this.progressWatch.blocked(t, exec.agent.session.id) || this.budgetReason?.(exec.agent.session.id)) return errorResult('调用未通过最终执行检查。');
    call.executed = true; t.executed++;
    this.onExecuting?.(exec);
    const started = this.now(), upstream = exec.signal, abort = new AbortController();
    const record = { callId: exec.callId, session: exec.agent.session.id, tool: exec.name, target: safeTarget(call.policy.target), category: call.policy.category, at: this.wall(), status: 'running', durationMs: 0 };
    call.record = record;
    t.records.push(record); t.records = t.records.slice(-200);
    this.executing.set(this.key(exec), { task: t.id, session: exec.agent.session.id, abort });
    exec.signal = upstream ? AbortSignal.any([upstream, abort.signal]) : abort.signal; this.saveTask(t);
    try {
      const failure = this.reason(t);
      if (failure) { record.status = 'failed'; this.stop(t, failure); return errorResult(failure); }
      return await next();
    }
    catch (error) { record.status = 'failed'; throw error; }
    finally {
      if (record.status === 'running') record.status = 'unknown';
      record.finishedAt = this.wall(); record.durationMs = Math.max(0, this.now() - started);
      exec.signal = upstream; this.executing.delete(this.key(exec)); this.clock(t); this.dirty.add(t);
    }
  }
  result(exec, result) {
    const call = this.calls.get(this.key(exec)), t = call && this.tasks.get(call.task);
    if (!t) { if (typeof exec.token === 'symbol') this.symbolTokens.delete(exec.token); return; }
    const record = call.record;
    if (record) {
      record.status = resultStatus(exec.name, result); record.finishedAt = this.wall();
      noteResult(t, record, result, () => fingerprint({ agent: exec.agent, name: exec.name, arguments: exec.arguments }));
    }
    const value = result?.value;
    if (!result?.isError && value && typeof value.jobId === 'string' && ['background', 'promoted'].includes(value.kind)) {
      let job = t.jobs.find(j => j.id === value.jobId);
      if (!job) { job = { id: value.jobId, owner: exec.agent.session.id, status: 'unknown', verified: false }; t.jobs.push(job); }
      // A foreground timeout is NOT authorization for detached work.
      if (this.operationApproval === 'strict' && value.kind === 'promoted' && call.policy?.category !== 'background') {
        this.killJob(job);
        this.stop(t, '命令超时转入后台，未获后台批准，已请求停止；请核对作业状态。');
      }
    }
    delete call.record; delete call.policy;
    this.maybeComplete(t); this.saveTask(t);
  }
  action(input) {
    const id = input.sessionId; if (typeof id !== 'string' || !id || id.length > 256) throw new Error('缺少会话。');
    let t = this.current(id);
    if (t) this.clock(t);
    if (input.taskId !== (t?.id || null)) throw new Error('任务已变化，请刷新面板。');
    if (input.action === 'approve' || input.action === 'reject') {
      const p = this.pending.get(input.requestId);
      if (!p || p.task !== t?.id || p.hash !== input.fingerprint) throw new Error('这条审批已取消、已处理或不属于当前任务。请刷新审批状态；旧按钮不能恢复已结束的调用。');
      p.finish(input.action === 'approve'); return;
    }
    if (input.action === 'stop') { this.stop(t, '用户从插件面板停止任务。'); return; }
    if (this.error || this.healthReason?.()) throw new Error(this.error || this.healthReason());
    if (t && id !== t.root) throw new Error('请在主会话操作，子代理共享主任务额度。');
    if (input.action === 'recover' || input.action === 'cancel-recovery') {
      if (!t) throw new Error('未找到中断的任务。');
      if (input.action === 'cancel-recovery') { this.recoveries.delete(t); return; }
      const blocked = this.recoveryBlock(t);
      if (blocked) throw new Error(blocked);
      this.recoveries.add(t);
      return;
    }
    if (input.action === 'refresh-jobs' || input.action === 'stop-job') {
      if (!t || t.state !== 'stopped') throw new Error('原任务状态已变化，请刷新。');
      this.refreshJobs(t);
      let failed = false;
      if (input.action === 'stop-job') {
        const job = t.jobs.find(j => j.id === input.jobId && j.owner === input.owner);
        failed = !job || input.confirmed !== true || isFinished(job) || !this.stoppableJobs.has(job) || !this.killJob(job, true);
      }
      this.save();
      if (this.error) throw new Error(this.error);
      if (failed) throw new Error('未能确认作业仍在运行且属于原任务，或停止请求失败。请重新核对。');
      return;
    }
    if (input.action === 'confirm-job') {
      const job = t?.jobs.find(j => j.id === input.jobId && j.owner === input.owner);
      if (!job || !['stopped', 'stopping'].includes(t.state) || input.confirmed !== true) throw new Error('请先停止任务并核对后台作业。');
      this.refreshJobs(t);
      if (job.status !== 'unknown' || isFinished(job) || !(this.wall() - job.unknownSince >= 30000)) throw new Error('作业状态已变化或仍在复核，请刷新。');
      job.manuallyConfirmed = true; job.confirmedAt = this.wall();
      this.maybeComplete(t); this.save();
      if (this.error) throw new Error(this.error);
      return;
    }
    if (input.action === 'start' || input.action === 'extend') {
      if (input.revision !== (t?.revision ?? 0)) throw new Error('额度已在其他窗口修改，请重新读取。');
      if (!Number.isFinite(input.minutes) || input.workspace !== undefined && typeof input.workspace !== 'string') throw new Error('额度或工作区格式无效。');
      const maxMs = Math.round(input.minutes * 60000), maxCalls = input.maxCalls;
      if (!(input.minutes === 0 || boundedInteger(maxMs, 1000, 86400000)) || !boundedInteger(maxCalls, 0, 10000)) throw new Error('额度不在允许范围内。');
      if (input.action === 'start') {
        if (t && (ACTIVE.has(t.state) || t.state === 'stopping' || !t.jobs.every(isFinished))) throw new Error('请先停止并核对原任务的运行资源。');
        this.newTask(id, { workspace: input.workspace ?? this.workspace, maxMs, maxCalls });
        return;
      }
      if (!t || !ACTIVE.has(t.state)) throw new Error('任务已经结束，请重新开始。');
      if (maxMs && maxMs <= t.elapsedMs || maxCalls && maxCalls <= t.calls) throw new Error('新上限必须高于已使用额度，0 表示不限。');
      const workspace = input.workspace === undefined ? t.workspace : input.workspace ? workspacePath(input.workspace) : '';
      if (workspace !== t.workspace && ([...this.executing.values(), ...this.pending.values()].some(c => c.task === t.id) || !t.jobs.every(isFinished))) throw new Error('请等待当前操作和审批结束后再更换工作区。');
      const update = { workspace, maxMs, maxCalls, revision: t.revision + 1 };
      const staged = new Map(this.tasks);
      staged.set(t.id, { ...t, ...update });
      this.save(staged);
      if (this.error) throw new Error(this.error);
      Object.assign(t, update);
      return;
    }
    throw new Error('未知操作。');
  }
  snapshot(id) {
    const t = this.current(id);
    const error = this.error || this.healthReason?.() || '';
    return { enabled: true, ready: this.ready && this.webReady && !error, error,
      defaults: { minutes: this.maxMs / 60000, maxCalls: this.maxCalls, workspace: this.workspace, chinese: this.chinese, operationApproval: this.operationApproval, progressMinutes: this.progressWatch.limitMs / 60000 },
      replyWatch: this.progressWatch.snapshot(t),
      task: t ? { ...t, replyWatch: undefined, members: [...t.members],
        continuity: undefined, outline: id === t.root ? outline(t) : undefined,
        recovery: id === t.root && t.state === 'stopped' ? { armed: this.recoveries.has(t), blocked: this.recoveryBlock(t) } : undefined,
        jobs: t.jobs.map(j => ({ ...j,
          canStop: id === t.root && t.state === 'stopped' && !isFinished(j) && j.status === 'running' && this.stoppableJobs.has(j),
          canConfirm: id === t.root && ['stopping', 'stopped'].includes(t.state) && !isFinished(j) && j.status === 'unknown' && this.wall() - j.unknownSince >= 30000 })),
        memberUsage: [...t.members].map(member => ({ id: member, parent: t.parents?.[member] || (member === t.root ? null : t.root), calls: t.memberCalls?.[member] || 0, ...this.memberUsage?.(member) })),
        remaining: { ms: t.maxMs ? Math.max(0, t.maxMs - t.elapsedMs) : null, calls: t.maxCalls ? Math.max(0, t.maxCalls - t.calls) : null },
        warnings: ACTIVE.has(t.state) && (t.maxMs > 0 && t.elapsedMs >= t.maxMs * .8 || t.maxCalls > 0 && t.calls >= t.maxCalls * .8) ? ['任务额度已使用至少 80%，请及时核对剩余工作。'] : [],
        running: undefined, lastTick: undefined, current: t.records.filter(r => r.status === 'running'),
        pending: [...this.pending.values()].filter(p => p.task === t.id).map(({ finish, decided, ...p }) => p),
        unverified: '仅记录可观察到的调用与结果；命令内部的全部文件改动和模型思考不能由此证明。' } : null };
  }
  async handle(req, res, features) {
    if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '请从当前 DeepSeek 窗口操作。' });
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/loop-guard/execution') {
      return sendJson(res, 200, { ok: true, csrf: this.security.token, ...this.snapshot((url.searchParams.get('sessionId') || '').slice(0, 256)), background: this.backgroundHealth?.snapshot() || { enabled: false } });
    }
    if (req.method !== 'POST' || url.pathname !== '/api/loop-guard/task-action') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    if (!this.security.valid(req)) return sendJson(res, 403, { ok: false, error: '确认请求已过期，请刷新当前窗口。' });
    try {
      const input = await readJson(req);
      this.action(input);
      if (this.error) throw new Error(this.error);
      return sendJson(res, 200, { ok: true, ...this.snapshot(input.sessionId) });
    } catch (e) { return sendJson(res, this.error ? 503 : 400, { ok: false, error: String(e.message || e) }); }
  }
  bind(ctx, legacyJudge) {
    const install = holder => {
      const tools = holder.tools ?? holder.reflect?.get?.('tools'), prompt = holder.systemPrompt ?? holder.reflect?.get?.('systemPrompt');
      if (typeof tools?.guard !== 'function' || typeof prompt?.context !== 'function') return;
      const dispose = tools.guard(exec => this.finalGuard(exec, legacyJudge));
      const disposePrompt = prompt.context({ name: 'loop-guard:execution-boundaries', order: 950, required: true, interpolate: false, text: ({ agent }) => behaviorPrompt(this.current(agent?.session?.id), this.chinese, this.helperToolsDirectory, { platform: process.platform, operationApproval: this.operationApproval, progressMinutes: this.progressWatch.limitMs / 60000 }) });
      this.ready = true;
      holder.effect?.(() => () => { this.ready = false; dispose?.(); disposePrompt?.(); }, 'loop-guard: execution services');
    };
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools', 'systemPrompt'], install);
      ctx.inject(['jobs'], holder => { this.jobs = holder.jobs ?? holder.reflect?.get?.('jobs'); holder.effect?.(() => () => { this.jobs = undefined; }, 'loop-guard: jobs'); });
    } else { install(ctx); this.jobs = ctx.jobs; }
    ctx.on('agent/inbox/inserted', ({ agent, message }) => this.userInput(agent, message));
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') { this.observeAgent(agent); return; }
      const id = agent?.session?.id, t = this.current(id);
      if (!t || this.agents.get(id) !== agent) return;
      this.clock(t); t.running.delete(id); this.progressWatch.pump(t); this.maybeComplete(t);
    });
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.session?.id;
      if (this.agents.get(id) === agent) this.agents.delete(id);
    });
    ctx.on('agent/assistant-stream', ({ agent, frame }) => this.progressWatch.stream(agent, frame));
    ctx.on('agent/request', async ({ agent, turn, step }, next) => {
      const config = await next();
      const id = agent?.session?.id, task = this.current(id);
      if (task) this.clock(task);
      const reason = this.reason(task) || this.budgetReason?.(id, turn);
      if (reason) {
        if (task && ACTIVE.has(task.state)) this.stop(task, reason);
        throw new Error(reason);
      }
      const watch = task.replyWatch, dispatch = watch?.checkpoint?.dispatch;
      if (id === task.root && dispatch && dispatch.turn === turn && dispatch.step === step && (dispatch.revision !== watch.userRevision || watch.checkpoint.superseded || goalClosed(task))) {
        watch.skippedTurn = turn;
        agent.cancel({ kind: 'hook', reason: 'loop-guard newer input' }, { keepInbox: true });
        throw new Error('已收到新指令，取消旧的自动请求。');
      }
      return this.progressWatch.requestConfig(agent, config);
    });
    ctx.on('session/created', session => restoreOutline(this.attach(session), session));
    ctx.on('session/event', (session, event) => this.sessionEvent(session, event));
    ctx.on('tools/execute', (exec, next) => this.execute(exec, next));
    ctx.on('tools/result', (exec, result) => this.result(exec, result));
    const timer = setInterval(() => this.tick(), 250); timer.unref?.();
    ctx.effect?.(() => () => { clearInterval(timer); for (const t of this.tasks.values()) this.stop(t, '执行护栏已卸载。', { preserveJobs: !!t.preservingJobs }); if (this.store?.pending || this.dirty.size) this.save(); }, 'loop-guard: task clock');
  }
}
