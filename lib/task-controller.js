import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { workspacePath } from './execution-policy.js';
import { createRequestSecurity } from './request-security.js';
import { ProgressWatch } from './progress-watch.js';
import { initContinuity, observeEvent, rememberInput, goalClosed, mark as markProgress } from './task-continuity.js';

import { OperationController } from './operation-controller.js';
import { JobController } from './job-controller.js';
import { TaskStore } from './task-store.js';
import { taskAction } from './task-commands.js';
import { taskSnapshot, handleExecutionRequest } from './panel-api.js';
import { bindExecutionHost } from './execution-host.js';
import { ACTIVE, TERMINAL_JOBS, isFinished, TASK_EVENTS, boundedInteger } from './task-state.js';
export class TaskController {
  constructor({ file, persist = true, maxMs = 1800000, maxCalls = 0, operationApproval = 'host', progressMinutes = 10, messageFactory, workspace = '', helperToolsDirectory = '', chinese = false, now = () => performance.now(), wall = () => Date.now() } = {}) {
    this.file = file; this.persist = !!file && persist; this.maxMs = maxMs; this.maxCalls = maxCalls;
    this.workspace = ''; this.helperToolsDirectory = typeof helperToolsDirectory === 'string' ? helperToolsDirectory.trim() : ''; this.chinese = chinese; this.now = now; this.wall = wall;
    this.tasks = new Map(); this.sessions = new Map(); this.agents = new Map();
    this.operations = new OperationController(this); this.backgroundJobs = new JobController(this); this.persistence = new TaskStore(this);
    this.recoveries = new WeakSet();

    this.security = createRequestSecurity();
    if (!['host', 'strict'].includes(operationApproval)) throw new Error('未知的工具审批模式。');
    this.operationApproval = operationApproval;
    this.progressWatch = new ProgressWatch(this, { minutes: progressMinutes, ...(messageFactory ? { messageFactory } : {}) });

    this.ready = false; this.error = ''; this.webReady = false;
    if (workspace) { try { this.workspace = workspacePath(workspace); } catch { this.error = '配置的工作区无法解析，请在面板重新设置。'; } }

    this.load();
  }

  current(id) { return this.tasks.get(this.sessions.get(id)); }
  releaseCalls(t) {
    this.operations.releaseTask(t);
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

  check(...args) { return this.operations.check(...args); }
  key(...args) { return this.operations.key(...args); }
  prepare(...args) { return this.operations.prepare(...args); }
  finalGuard(...args) { return this.operations.finalGuard(...args); }
  execute(...args) { return this.operations.execute(...args); }
  result(...args) { return this.operations.result(...args); }
  refreshJobs(...args) { return this.backgroundJobs.refreshJobs(...args); }
  ownsJob(...args) { return this.backgroundJobs.ownsJob(...args); }
  killJob(...args) { return this.backgroundJobs.killJob(...args); }
  load(...args) { return this.persistence.load(...args); }
  save(...args) { return this.persistence.save(...args); }
  saveTask(...args) { return this.persistence.saveTask(...args); }
  action(input) { return taskAction(this,input); }
  snapshot(id) { return taskSnapshot(this,id); }
  handle(req,res) { return handleExecutionRequest(this,req,res); }
  bind(ctx,judge) { return bindExecutionHost(this,ctx,judge); }
  get calls() { return this.operations.calls; }
  get pending() { return this.operations.pending; }
  get executing() { return this.operations.executing; }
  get tokens() { return this.operations.tokens; }
  get symbolTokens() { return this.operations.symbolTokens; }
  get store() { return this.persistence.store; }
  get dirty() { return this.persistence.dirty; }
  get loadError() { return this.persistence.loadError; }
  get writeError() { return this.persistence.writeError; }
  get jobs() { return this.backgroundJobs.service; }
  set jobs(value) { this.backgroundJobs.service=value; }
  get stoppableJobs() { return this.backgroundJobs.stoppableJobs; }
}
