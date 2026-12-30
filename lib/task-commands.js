import { fingerprint, workspacePath } from './execution-policy.js';
import { ACTIVE, isFinished, boundedInteger } from './task-state.js';

export function taskAction(runtime, input) {
  const id = input.sessionId; if (typeof id !== 'string' || !id || id.length > 256) throw new Error('缺少会话。');
  let t = runtime.current(id);
  if (t) runtime.clock(t);
  if (input.taskId !== (t?.id || null)) throw new Error('任务已变化，请刷新面板。');
  if (input.action === 'approve' || input.action === 'reject') {
    const p = runtime.pending.get(input.requestId);
    if (!p || p.task !== t?.id || p.hash !== input.fingerprint) throw new Error('这条审批已取消、已处理或不属于当前任务。请刷新审批状态；旧按钮不能恢复已结束的调用。');
    p.finish(input.action === 'approve'); return;
  }
  if (input.action === 'stop') { runtime.stop(t, '用户从插件面板停止任务。'); return; }
  if (runtime.error || runtime.healthReason?.()) throw new Error(runtime.error || runtime.healthReason());
  if (t && id !== t.root) throw new Error('请在主会话操作，子代理共享主任务额度。');
  if (input.action === 'recover' || input.action === 'cancel-recovery') {
    if (!t) throw new Error('未找到中断的任务。');
    if (input.action === 'cancel-recovery') { runtime.recoveries.delete(t); return; }
    const blocked = runtime.recoveryBlock(t);
    if (blocked) throw new Error(blocked);
    runtime.recoveries.add(t);
    return;
  }
  if (input.action === 'refresh-jobs' || input.action === 'stop-job') {
    if (!t || t.state !== 'stopped') throw new Error('原任务状态已变化，请刷新。');
    runtime.refreshJobs(t);
    let failed = false;
    if (input.action === 'stop-job') {
      const job = t.jobs.find(j => j.id === input.jobId && j.owner === input.owner);
      failed = !job || input.confirmed !== true || isFinished(job) || !runtime.stoppableJobs.has(job) || !runtime.killJob(job, true);
    }
    runtime.save();
    if (runtime.error) throw new Error(runtime.error);
    if (failed) throw new Error('未能确认作业仍在运行且属于原任务，或停止请求失败。请重新核对。');
    return;
  }
  if (input.action === 'confirm-job') {
    const job = t?.jobs.find(j => j.id === input.jobId && j.owner === input.owner);
    if (!job || !['stopped', 'stopping'].includes(t.state) || input.confirmed !== true) throw new Error('请先停止任务并核对后台作业。');
    runtime.refreshJobs(t);
    if (job.status !== 'unknown' || isFinished(job) || !(runtime.wall() - job.unknownSince >= 30000)) throw new Error('作业状态已变化或仍在复核，请刷新。');
    job.manuallyConfirmed = true; job.confirmedAt = runtime.wall();
    runtime.maybeComplete(t); runtime.save();
    if (runtime.error) throw new Error(runtime.error);
    return;
  }
  if (input.action === 'start' || input.action === 'extend') {
    if (input.revision !== (t?.revision ?? 0)) throw new Error('额度已在其他窗口修改，请重新读取。');
    if (!Number.isFinite(input.minutes) || input.workspace !== undefined && typeof input.workspace !== 'string') throw new Error('额度或工作区格式无效。');
    const maxMs = Math.round(input.minutes * 60000), maxCalls = input.maxCalls;
    if (!(input.minutes === 0 || boundedInteger(maxMs, 1000, 86400000)) || !boundedInteger(maxCalls, 0, 10000)) throw new Error('额度不在允许范围内。');
    if (input.action === 'start') {
      if (t && (ACTIVE.has(t.state) || t.state === 'stopping' || !t.jobs.every(isFinished))) throw new Error('请先停止并核对原任务的运行资源。');
      runtime.newTask(id, { workspace: input.workspace ?? runtime.workspace, maxMs, maxCalls });
      return;
    }
    if (!t || !ACTIVE.has(t.state)) throw new Error('任务已经结束，请重新开始。');
    if (maxMs && maxMs <= t.elapsedMs || maxCalls && maxCalls <= t.calls) throw new Error('新上限必须高于已使用额度，0 表示不限。');
    const workspace = input.workspace === undefined ? t.workspace : input.workspace ? workspacePath(input.workspace) : '';
    if (workspace !== t.workspace && ([...runtime.executing.values(), ...runtime.pending.values()].some(c => c.task === t.id) || !t.jobs.every(isFinished))) throw new Error('请等待当前操作和审批结束后再更换工作区。');
    const update = { workspace, maxMs, maxCalls, revision: t.revision + 1 };
    const staged = new Map(runtime.tasks);
    staged.set(t.id, { ...t, ...update });
    runtime.save(staged);
    if (runtime.error) throw new Error(runtime.error);
    Object.assign(t, update);
    return;
  }
  throw new Error('未知操作。');
}
