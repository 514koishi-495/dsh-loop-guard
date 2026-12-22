import { randomUUID } from 'node:crypto';

let createMessage;
try { ({ createUserMessage: createMessage } = await import('@deepseek-ai/dsh-llm')); } catch { /* No model wakeup without the host message API. */ }

const LIVE = new Set(['running', 'waiting-approval']);
const CHECKPOINT = new Set(['waiting-tool', 'settling', 'queued', 'replying', 'delivered']);
const TERMINAL = new Set(['completed', 'failed', 'killed', 'finished', 'succeeded']);
const SOURCE = 'loop-guard-progress';
const text = value => typeof value === 'string' && value.trim().length > 0;
const visibleChunk = chunk => chunk?.type === 'text-delta' && text(chunk.text) || chunk?.type === 'block-end' && chunk.block?.type === 'text' && text(chunk.block.text);

// Timed progress within one task. Never starts another task or polls a second model.
export class ProgressWatch {
  constructor(guard, { minutes = 10, messageFactory = createMessage, settleMs = 15000, replyMs = 60000 } = {}) {
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > 1440) throw new Error('进展回复间隔不在允许范围内。');
    this.guard = guard; this.limitMs = minutes * 60000; this.messageFactory = messageFactory;
    this.settleMs = settleMs; this.replyMs = replyMs;
  }
  init(t) { t.replyWatch = { since: this.guard.now(), sinceAt: this.guard.wall(), lastReplyAt: null, nextReportElapsed: this.limitMs, userRevision: 0, checkpoint: null, restore: t.replyWatch?.restore ?? null }; }
  userInput(t) {
    const w = t.replyWatch; if (!w) return;
    w.since = this.guard.now(); w.sinceAt = this.guard.wall(); w.userRevision++;
    if (CHECKPOINT.has(w.checkpoint?.phase)) w.checkpoint.superseded = true;
  }
  noteReply(t, turn) {
    const w = t.replyWatch; if (!w) return;
    w.since = this.guard.now(); w.sinceAt = w.lastReplyAt = this.guard.wall();
    const c = w.checkpoint;
    if (c?.phase === 'replying' && turn === c.turn) c.hasReply = true;
  }
  stream(agent, frame) {
    const t = this.guard.current(agent?.session?.id);
    if (t && agent.session.id === t.root && frame?.type === 'chunk' && visibleChunk(frame.chunk)) this.noteReply(t, frame.turn ?? t.replyWatch?.checkpoint?.turn);
  }
  durable(session, event) {
    const t = this.guard.current(session?.id);
    if (!t || session.id !== t.root || event.type !== 'assistant/message') return;
    if (Number.isFinite(event.time) && event.time < t.createdAt) return;
    if (event.data?.message?.content?.some(block => block.type === 'text' && text(block.text))) this.noteReply(t, event.data.turn);
  }
  blocked(t, sessionId) { const c = t?.replyWatch?.checkpoint; return CHECKPOINT.has(c?.phase) && c.phase !== 'waiting-tool' && (c.kind === 'final' || sessionId === t.root); }
  interrupt(t) {
    const g = this.guard, c = t.replyWatch.checkpoint;
    c.phase = 'settling'; c.started = g.now();
    for (const p of g.pending.values()) if (p.task === t.id && (c.kind === 'final' || p.session === t.root)) p.finish(false);
    for (const id of t.members) if (c.kind === 'final' || id === t.root) { try { g.agents.get(id)?.cancel({ kind: 'hook', reason: 'loop-guard progress checkpoint ' + c.id }, { keepInbox: true }); } catch {} }
    if (c.kind === 'final') {
      for (const call of g.executing.values()) if (call.task === t.id) call.abort.abort(new Error('本轮正在收尾。'));
      for (const job of t.jobs) if (!TERMINAL.has(job.status)) g.killJob(job);
    }
    this.pump(t);
  }
  begin(t, kind = 'periodic') {
    const g = this.guard, w = t.replyWatch;
    const c = w.checkpoint = { id: randomUUID(), kind, phase: 'settling', at: g.wall(), started: g.now(), revision: w.userRevision, hasReply: false, requests: 0, notice: kind === 'final' ? '本轮即将达到时间上限，正在收尾答复；本轮不会自动续开。' : '到了进展汇报时间，正在暂停新增操作，先给你简短答复。' };
    if (this.limitMs) w.nextReportElapsed = (Math.floor(t.elapsedMs / this.limitMs) + 1) * this.limitMs;
    t.rootCompleted = false; g.save();
    if (kind === 'periodic' && [...g.executing.values()].some(call => call.task === t.id)) {
      c.phase = 'waiting-tool';
      const running = t.records.filter(r => r.status === 'running').map(r => r.tool).slice(0, 3).join('、');
      c.notice = '到了进展汇报时间。当前工具仍在执行' + (running ? '（' + running + '）' : '') + '，将在下一个安全边界先回复；当前工作未因定时汇报而取消。';
      g.save(); return;
    }
    this.interrupt(t);
  }
  fail(t, message) {
    const c = t.replyWatch?.checkpoint;
    if (!c || !CHECKPOINT.has(c.phase)) return;
    c.phase = 'failed';
    const ok = t.records.filter(r => r.status === 'succeeded').length, failed = t.records.filter(r => r.status === 'failed').length;
    c.notice = message + ` 已观察到成功 ${ok} 次、失败 ${failed} 次工具操作；这不是模型完成情况的判断。`;
    this.guard.stop(t, message); this.guard.save();
  }
  message(t, kind) {
    const c = t.replyWatch.checkpoint;
    return this.messageFactory({ source: { kind: SOURCE, taskId: t.id, checkpointId: c.id, action: kind }, content: [{ type: 'text', text: kind === 'report'
      ? 'The user requested periodic progress replies within one bounded autonomous task. Give a short visible reply in the user’s language: what is known to be done, what remains or is blocked, and the immediate next step. Use only existing conversation and tool evidence. Do not use tools, research, delegate, or claim unverified results. If the user never specified an actionable task, say what needs clarification rather than inventing work. ' + (c.kind === 'final' ? 'This task window is ending: explain the result or unfinished items, then stop. Do not promise automatic continuation.' : 'Finish this brief reply now; the guard will continue the original task automatically, without another approval.')
      : 'The required progress reply has finished. Continue only the original explicitly authorized unfinished task, without asking for another approval already granted by DSH. Do not invent a task or expand its scope. If it is already complete, give the result and stop. New user instructions take priority.' }] });
  }
  pump(t) {
    const g = this.guard, c = t.replyWatch?.checkpoint;
    if (!c || !LIVE.has(t.state)) return;
    if (c.phase === 'settling') {
      if (c.superseded) { c.phase = 'superseded'; g.save(); return; }
      if ((c.kind === 'final' ? t.running.size : t.running.has(t.root)) || [...g.executing.values()].some(call => call.task === t.id && (c.kind === 'final' || call.session === t.root)) || c.kind === 'final' && t.jobs.some(j => !TERMINAL.has(j.status))) return;
      const root = g.agents.get(t.root);
      if (!this.messageFactory || typeof root?.followup !== 'function') { this.fail(t, '宿主未提供可用的自动回复入口，任务已暂停；请查看进展记录。'); return; }
      c.phase = 'queued'; c.notice = c.kind === 'final' ? '正在生成本轮收尾答复，随后停止。' : '正在优先生成进展答复，无需审批。'; g.save();
      try { root.followup(this.message(t, 'report')); } catch { this.fail(t, '未能请求进展答复，任务已暂停。'); }
    } else if (c.phase === 'delivered') {
      if ((c.kind === 'final' ? t.running.size : t.running.has(t.root)) || [...g.executing.values()].some(call => call.task === t.id && (c.kind === 'final' || call.session === t.root))) return;
      c.phase = c.superseded ? 'superseded' : 'done'; g.save();
      if (c.kind === 'final') {
        t.state = 'stopped'; t.finishedAt = g.wall(); t.reason = '本轮已收尾并给出答复，未自动续开；未完成项请查看回复。';
        c.notice = t.reason; g.releaseCalls(t); g.save(); return;
      }
      if (c.superseded) return;
      try { g.agents.get(t.root)?.followup(this.message(t, 'resume')); }
      catch { c.phase = 'failed'; c.notice = '进展已回复，但自动继续失败；请查看当前任务。'; g.stop(t, c.notice); }
    }
  }
  tick(t) {
    if (!this.limitMs || !LIVE.has(t.state)) return;
    if (!t.replyWatch) this.init(t);
    const c = t.replyWatch.checkpoint, now = this.guard.now();
    const finalDue = t.maxMs > 0 && t.elapsedMs >= t.maxMs - Math.min(90000, t.maxMs * .1);
    if (CHECKPOINT.has(c?.phase)) {
      if (finalDue && c.kind !== 'final') { c.kind = 'final'; if (c.phase === 'waiting-tool') { this.interrupt(t); return; } }
      if (c.phase === 'waiting-tool') return;
      if (c.phase === 'settling' && now - c.started >= this.settleMs) this.fail(t, '原操作尚未确认停止，未另开模型请求；任务已暂停。');
      else if (now - c.started >= this.settleMs + this.replyMs) this.fail(t, '进展答复没有在限定时间内完成，已停止继续消耗。');
      else this.pump(t);
    } else if ((finalDue || this.limitMs > 0 && t.elapsedMs >= t.replyWatch.nextReportElapsed) && (t.running.size || [...this.guard.executing.values()].some(call => call.task === t.id))) this.begin(t, finalDue ? 'final' : 'periodic');
  }
  beforeStep(t, payload) {
    const c = t?.replyWatch?.checkpoint;
    if (!CHECKPOINT.has(c?.phase)) return true;
    const human = payload.messages?.some(m => m.source?.kind === 'user');
    if (human || c.superseded) { c.phase = 'superseded'; return true; }
    if (payload.agent.session.id !== t.root) return c.kind === 'periodic';
    if (c.phase === 'waiting-tool') {
      if (!this.messageFactory) { this.fail(t, '宿主未提供自动回复入口，任务已暂停。'); return false; }
      c.phase = 'replying'; c.started = this.guard.now(); c.turn = payload.turn; c.step = payload.step; c.inline = true; c.notice = '当前工具已到安全边界，正在优先回复进展。'; this.guard.save(); return true;
    }
    if (c.phase === 'queued' && payload.messages?.some(m => m.source?.kind === SOURCE && m.source.checkpointId === c.id && m.source.action === 'report')) {
      c.phase = 'replying'; c.turn = payload.turn; c.step = payload.step; this.guard.save(); return true;
    }
    if (c.phase === 'replying') this.fail(t, '模型未在一次答复中完成进展说明，已暂停任务。');
    return false;
  }
  filterDecision(t, payload, decision) {
    if (decision?.kind === 'reject' || !Array.isArray(decision?.messages)) return decision;
    const c = t?.replyWatch?.checkpoint;
    const human = payload.messages?.some(m => m.source?.kind === 'user');
    const messages = decision.messages.filter(m => m.source?.kind !== SOURCE || !human && m.source.taskId === t?.id && m.source.checkpointId === c?.id && !c.superseded);
    if (c?.inline && c.phase === 'replying' && payload.agent.session.id === t.root && payload.turn === c.turn && payload.step === c.step) messages.push(this.message(t, 'report'));
    return { ...decision, messages };
  }
  requestConfig(agent, config) {
    const t = this.guard.current(agent?.session?.id), c = t?.replyWatch?.checkpoint;
    const previous = [...this.guard.tasks.values()].findLast(task => task.root === agent?.session?.id && task.replyWatch?.restore);
    if (previous) {
      const restore = previous.replyWatch.restore;
      if (config.maxTokens === restore.cap) {
        config = { ...config };
        if (restore.hadMaxTokens) config.maxTokens = restore.maxTokens; else delete config.maxTokens;
      }
      previous.replyWatch.restore = null; this.guard.save();
    }
    if (agent?.session?.id !== t?.root || c?.phase !== 'replying') return config;
    if (c.requests++) { this.fail(t, '进展答复请求失败，不自动重复调用模型。'); return config; }
    const cap = Math.min(Number.isFinite(config.maxTokens) && config.maxTokens > 0 ? config.maxTokens : 2048, 2048);
    t.replyWatch.restore = { hadMaxTokens: Object.hasOwn(config, 'maxTokens'), ...(Object.hasOwn(config, 'maxTokens') ? { maxTokens: config.maxTokens } : {}), cap };
    this.guard.save(); return { ...config, maxTokens: cap };
  }
  turnEnd(t, session, event) {
    const c = t.replyWatch?.checkpoint;
    if (!CHECKPOINT.has(c?.phase)) return false;
    if (session.id === t.root && event.data?.reason?.kind === 'aborted' && ['user', 'parent', 'disposed'].includes(event.data.reason.reason?.kind)) {
      c.phase = 'cancelled'; c.notice = '用户或宿主已停止本轮，取消自动回复与继续。'; this.guard.stop(t, c.notice); return true;
    }
    if (session.id === t.root && c.phase === 'waiting-tool') {
      if (event.data?.reason?.kind === 'completed') { c.phase = 'cancelled'; return false; }
      this.fail(t, '原任务运行已中断，未自动重启进展回复。'); return true;
    }
    if (session.id === t.root && c.phase === 'replying') {
      if (event.data?.reason?.kind === 'completed' && c.hasReply) { c.phase = 'delivered'; c.notice = c.kind === 'final' ? '收尾答复已给出，本轮正在结束。' : '已给出进展答复，正在继续原任务。'; this.guard.save(); }
      else this.fail(t, '本次进展答复未正常完成，任务已暂停。');
    }
    return true;
  }
  cancel(t) { const c = t.replyWatch?.checkpoint; if (CHECKPOINT.has(c?.phase)) {
    const expired = t.maxMs > 0 && t.elapsedMs >= t.maxMs;
    c.phase = expired ? 'failed' : 'cancelled';
    c.notice = expired ? '本轮已达到总时限，已停止新增工作；收尾答复未能完成。已观察到 ' + t.executed + ' 次工具执行，请查看记录及尚未确认停止的作业。' : '任务已停止，取消自动回复与继续。';
  } }
  snapshot(t) {
    const w = t?.replyWatch, c = w?.checkpoint;
    return { enabled: this.limitMs > 0, intervalMs: this.limitMs, nextReportMs: w && this.limitMs ? Math.max(0, w.nextReportElapsed - t.elapsedMs) : null, quietMs: w ? Math.max(0, this.guard.now() - w.since) : 0, sinceAt: w?.sinceAt ?? null, lastReplyAt: w?.lastReplyAt ?? null, checkpoint: c ? { id: c.id, kind: c.kind, phase: c.phase, at: c.at, notice: c.notice, hasReply: c.hasReply } : null };
  }
}
