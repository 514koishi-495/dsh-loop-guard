import { randomUUID } from 'node:crypto';
import { classify, fingerprint, safeTarget, approvalPreview, resultStatus } from './execution-policy.js';
import { ACTIVE, deny, errorResult } from './task-state.js';
import { noteResult } from './task-continuity.js';

export class OperationController {
  constructor(runtime) { this.runtime=runtime; this.calls=new Map(); this.pending=new Map(); this.executing=new Map(); this.tokens=new WeakMap(); this.symbolTokens=new Map(); }
  check(exec) {
    if (exec.signal?.aborted) return deny('调用已取消，不能继续审批或执行。');
    const t = this.runtime.observeAgent(exec.agent); if (t) this.runtime.clock(t);
    const reason = this.runtime.reason(t); if (reason) { if (t && ACTIVE.has(t.state)) this.runtime.stop(t, reason); return deny(reason); }
    if (typeof exec.callId !== 'string' || !exec.callId || !exec.name) return deny('缺少可靠的工具调用身份。');
    if (typeof exec.agent?.cancel !== 'function') return deny('宿主未提供可靠的任务取消能力。');
    if (this.runtime.progressWatch.blocked(t, exec.agent.session.id)) return deny('当前先回复用户进展，暂不执行工具。请根据已有结果简短答复，不再调用工具。', 'LOOP_GUARD_REPLY_FIRST');
    if (t.maxCalls > 0 && t.calls >= t.maxCalls && !this.calls.get(this.key(exec))?.admitted) { this.runtime.stop(t, '任务工具调用次数达到上限。'); return deny(t.reason, 'LOOP_GUARD_CALL_LIMIT'); }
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
    const t = this.runtime.current(exec.agent.session.id), key = this.key(exec), hash = fingerprint(exec);
    const previous = this.calls.get(key);
    if (previous) return previous.hash === hash && !previous.executed ? undefined : deny('调用身份已使用或参数已经变化。');
    if ([...this.pending.values()].some(p => p.key === key)) return deny('该调用正在等待审批，不能重复提交。');
    const policy = classify(exec, t.workspace);
    if (this.runtime.operationApproval === 'host' || !policy.approval) return undefined;
    if (exec.signal?.aborted) return { kind: 'cancel' };
    // Never keep raw command, file content or request text in this pending record.
    const request = { id: randomUUID(), key, task: t.id, session: exec.agent.session.id, callId: exec.callId, hash, tool: exec.name, target: safeTarget(policy.target), changes: policy.changes?.map(c => ({ kind: c.kind, path: safeTarget(c.path) })), reason: policy.reason, category: policy.category, preview: approvalPreview(exec.arguments), at: this.runtime.wall(), decided: false };
    const accepted = await new Promise(resolve => {
        const finish = allow => {
          if (request.decided) return;
          this.runtime.clock(t); request.decided = true; this.pending.delete(request.id); exec.signal?.removeEventListener('abort', abort);
          if (allow && ACTIVE.has(t.state)) this.calls.set(key, { hash, task: t.id, approved: true, executed: false, policy });
          this.runtime.clock(t); resolve(allow); this.runtime.saveTask(t);
        };
        const abort = () => finish(false); request.finish = finish;
        this.runtime.clock(t); this.pending.set(request.id, request); exec.signal?.addEventListener('abort', abort, { once: true }); this.runtime.clock(t);
        if (exec.signal?.aborted) finish(false);
    });
    return accepted ? undefined : deny('本次操作未获批准或已取消。', 'LOOP_GUARD_APPROVAL');
  }
  finalGuard(exec, legacyJudge) {
    try {
      const blocked = this.check(exec); if (blocked) return blocked;
      const key = this.key(exec), t = this.runtime.current(exec.agent.session.id), hash = fingerprint(exec), existing = this.calls.get(key);
      if (existing?.executed || existing && existing.hash !== hash) return deny('调用已消费或参数发生变化。');
      // Re-resolve paths after human approval to detect symlink/workspace changes.
      const policy = classify(exec, t.workspace);
      if (this.runtime.operationApproval === 'strict' && policy.approval && (!existing?.approved || existing.policy.target !== policy.target || existing.policy.category !== policy.category)) return deny('请在插件面板批准这一次具体操作。', 'LOOP_GUARD_APPROVAL');
      if (existing?.admitted) return undefined;
      if (t.maxCalls > 0 && t.calls >= t.maxCalls) { this.runtime.stop(t, '任务工具调用次数达到上限。'); return deny(t.reason, 'LOOP_GUARD_CALL_LIMIT'); }
      const legacy = legacyJudge?.(exec); if (legacy) { t.protectionStop = true; this.runtime.stop(t, legacy.reason); return legacy; }
      t.calls++;
      t.memberCalls ||= Object.create(null); t.memberCalls[exec.agent.session.id] = (Object.hasOwn(t.memberCalls, exec.agent.session.id) ? Number(t.memberCalls[exec.agent.session.id]) || 0 : 0) + 1;
      this.calls.set(key, { hash, task: t.id, session: exec.agent.session.id, callId: exec.callId, token: exec.token, approved: existing?.approved || false, policy, admitted: true, executed: false }); this.runtime.saveTask(t);
      if (this.runtime.error) { this.runtime.stop(t, this.runtime.error); return deny(this.runtime.error); }
      return undefined;
    } catch { return deny('执行护栏无法完成安全判定，本次操作已拒绝。'); }
  }
  async execute(exec, next) {
    const call = this.calls.get(this.key(exec)), t = call && this.runtime.tasks.get(call.task);
    if (t) this.runtime.clock(t);
    if (exec.signal?.aborted || !call?.admitted || call.executed || !t || fingerprint(exec) !== call.hash || this.runtime.reason(t) || this.runtime.progressWatch.blocked(t, exec.agent.session.id) || this.runtime.budgetReason?.(exec.agent.session.id)) return errorResult('调用未通过最终执行检查。');
    call.executed = true; t.executed++;
    this.runtime.onExecuting?.(exec);
    const started = this.runtime.now(), upstream = exec.signal, abort = new AbortController();
    const record = { callId: exec.callId, session: exec.agent.session.id, tool: exec.name, target: safeTarget(call.policy.target), category: call.policy.category, at: this.runtime.wall(), status: 'running', durationMs: 0 };
    call.record = record;
    t.records.push(record); t.records = t.records.slice(-200);
    this.executing.set(this.key(exec), { task: t.id, session: exec.agent.session.id, abort });
    exec.signal = upstream ? AbortSignal.any([upstream, abort.signal]) : abort.signal; this.runtime.saveTask(t);
    try {
      const failure = this.runtime.reason(t);
      if (failure) { record.status = 'failed'; this.runtime.stop(t, failure); return errorResult(failure); }
      return await next();
    }
    catch (error) { record.status = 'failed'; throw error; }
    finally {
      if (record.status === 'running') record.status = 'unknown';
      record.finishedAt = this.runtime.wall(); record.durationMs = Math.max(0, this.runtime.now() - started);
      exec.signal = upstream; this.executing.delete(this.key(exec)); this.runtime.clock(t); this.runtime.dirty.add(t);
    }
  }
  result(exec, result) {
    const call = this.calls.get(this.key(exec)), t = call && this.runtime.tasks.get(call.task);
    if (!t) { if (typeof exec.token === 'symbol') this.symbolTokens.delete(exec.token); return; }
    const record = call.record;
    if (record) {
      record.status = resultStatus(exec.name, result); record.finishedAt = this.runtime.wall();
      noteResult(t, record, result, () => fingerprint({ agent: exec.agent, name: exec.name, arguments: exec.arguments }));
    }
    const value = result?.value;
    if (!result?.isError && value && typeof value.jobId === 'string' && ['background', 'promoted'].includes(value.kind)) {
      let job = t.jobs.find(j => j.id === value.jobId);
      if (!job) { job = { id: value.jobId, owner: exec.agent.session.id, status: 'unknown', verified: false }; t.jobs.push(job); }
      // A foreground timeout is NOT authorization for detached work.
      if (this.runtime.operationApproval === 'strict' && value.kind === 'promoted' && call.policy?.category !== 'background') {
        this.runtime.killJob(job);
        this.runtime.stop(t, '命令超时转入后台，未获后台批准，已请求停止；请核对作业状态。');
      }
    }
    delete call.record; delete call.policy;
    this.runtime.maybeComplete(t); this.runtime.saveTask(t);
  }
  releaseTask(task) { for(const [key,call] of this.calls) if(call.task===task.id&&!this.executing.has(key)) { this.calls.delete(key); if(typeof call.token==='symbol')this.symbolTokens.delete(call.token); } }
}
