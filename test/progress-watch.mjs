import assert from 'node:assert/strict';
import { ExecutionGuard } from '../lib/execution-guard.js';

let count = 0;
const test = async (name, fn) => { await fn(); console.log('PASS ' + name); count++; };
function fixture(options = {}) {
  let now = 0, calls = 0;
  const messages = [], cancellations = [];
  const guard = new ExecutionGuard({ persist: false, now: () => now, wall: () => now, messageFactory: input => ({ id: 'internal-' + ++calls, role: 'user', ...input }), ...options });
  guard.ready = guard.webReady = true;
  const agent = { session: { id: 'root' }, status: 'running', cancel(cause, opts) { cancellations.push({ cause, opts }); }, followup(message) { messages.push(message); } };
  guard.userInput(agent, { source: { kind: 'user' } });
  guard.preStep({ agent, turn: 1, step: 1 });
  const task = () => guard.current('root');
  const milestone = n => guard.sessionEvent(agent.session, { type: 'todo/write', data: { todos: Array.from({ length: n }, () => ({ status: 'completed' })) } });
  milestone(1);
  const advance = ms => { now += ms; guard.tick(); };
  const end = (kind = 'aborted') => guard.sessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind } } });
  const idle = () => { task().running.delete('root'); guard.progressWatch.pump(task()); };
  const exec = () => ({ agent, name: 'pwsh', arguments: { command: 'fixture-only' }, callId: 'call-' + ++calls, signal: new AbortController().signal });
  function report({ visible = true, kind = 'completed' } = {}) {
    const message = messages.at(-1); assert.equal(message.source.action, 'report');
    assert.equal(guard.preStep({ agent, turn: 2, step: 1, messages: [message] }), undefined);
    const config = guard.progressWatch.requestConfig(agent, { provider: 'fixture', model: 'fixture', maxTokens: 10000 });
    assert.equal(config.maxTokens, 2048);
    if (visible) guard.progressWatch.stream(agent, { type: 'chunk', turn: 2, chunk: { type: 'text-delta', text: '已有结果，接着处理剩余内容。' } });
    end(kind); idle();
  }
  return { milestone, guard, agent, task, advance, end, idle, report, exec, messages, cancellations };
}
await test('host permissions add no plugin approval and do not bypass host rejection', async () => {
  const f = fixture(), e = f.exec();
  assert.equal(await f.guard.prepare(e), undefined); assert.equal(f.guard.pending.size, 0);
  assert.equal(f.guard.finalGuard(e), undefined);
  let reached = false;
  const nativeDenial = { isError: true, error: { message: 'host permission denied' }, content: [] };
  assert.equal(await f.guard.execute(e, async () => { reached = true; return nativeDenial; }), nativeDenial);
  f.guard.result(e, nativeDenial); assert(reached); assert.equal(f.task().records[0].status, 'failed');
});
await test('ten-minute checkpoint replies once then continues the same thirty-minute task', async () => {
  const f = fixture(), id = f.task().id;
  f.advance(599999); assert.equal(f.messages.length, 0); f.advance(1);
  assert.equal(f.task().replyWatch.checkpoint.phase, 'settling');
  assert.equal(f.guard.finalGuard(f.exec()).info.code, 'LOOP_GUARD_REPLY_FIRST');
  assert.deepEqual(f.cancellations[0].opts, { keepInbox: true });
  f.end(); f.idle(); assert.equal(f.messages.length, 1);
  f.report(); assert.equal(f.messages.length, 2); assert.equal(f.messages[1].source.action, 'resume');
  assert.equal(f.task().id, id); assert.equal(f.task().maxMs, 30 * 60000); assert.equal(f.task().elapsedMs, 600000);
  assert.equal(f.task().state, 'running'); assert.equal(f.task().replyWatch.checkpoint.phase, 'done');
  for (let i = 0; i < 20; i++) f.guard.tick(); assert.equal(f.messages.length, 2, 'one checkpoint must never send duplicate followups');
});
await test('twenty-minute reply does not reset the thirty-minute cap; final reply never auto-continues', async () => {
  const f = fixture(); f.advance(600000); f.end(); f.idle(); f.report();
  f.guard.preStep({ agent: f.agent, turn: 3, step: 1, messages: [f.messages.at(-1)] });
  f.milestone(2); f.advance(600000); f.end(); f.idle(); f.report(); assert.equal(f.messages.length, 4);
  f.guard.preStep({ agent: f.agent, turn: 4, step: 1, messages: [f.messages.at(-1)] });
  f.advance(510000); assert.equal(f.task().replyWatch.checkpoint.kind, 'final');
  f.end(); f.idle(); const before = f.messages.length; f.report();
  assert.equal(f.messages.length, before, 'closing reply must not enqueue continuation');
  assert.equal(f.task().state, 'stopped'); assert.equal(f.task().elapsedMs, 28.5 * 60000);
  f.advance(2 * 3600000); assert.equal(f.messages.length, before); assert.equal(f.guard.finalGuard(f.exec()).kind, 'deny');
});
await test('thinking, tool results and child text are not visible root progress replies', async () => {
  const f = fixture(); f.advance(1000);
  const original = f.task().replyWatch.lastReplyAt;
  f.guard.progressWatch.stream(f.agent, { type: 'chunk', chunk: { type: 'reasoning-delta', text: 'thinking' } });
  f.guard.progressWatch.durable(f.agent.session, { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'tool text' }] } } });
  const child = { ...f.agent, session: { id: 'child', header: { origin: 'subagent', parentSession: 'root' } } }; f.guard.attach(child.session);
  f.guard.progressWatch.stream(child, { type: 'chunk', chunk: { type: 'text-delta', text: 'child' } });
  assert.equal(f.task().replyWatch.lastReplyAt, original);
  f.guard.progressWatch.stream(f.agent, { type: 'chunk', chunk: { type: 'text-delta', text: 'root progress' } });
  assert.equal(f.task().replyWatch.lastReplyAt, 1000);
  assert.equal(f.task().replyWatch.nextReportElapsed, 600000, 'ordinary text does not postpone the scheduled checkpoint');
});
await test('long tools reach a safe boundary before the report; no periodic cancellation or duplicate work', async () => {
  const f = fixture(), e = f.exec(); await f.guard.prepare(e); f.guard.finalGuard(e);
  let settle; const work = f.guard.execute(e, () => new Promise(resolve => { settle = resolve; }));
  f.advance(600000); assert.equal(f.task().replyWatch.checkpoint.phase, 'waiting-tool');
  f.advance(15000); assert.equal(f.cancellations.length, 0); assert.equal(e.signal.aborted, false); assert.equal(f.messages.length, 0);
  const result = { isError: false, content: [] }; settle(result); await work; f.guard.result(e, result);
  const payload = { agent: f.agent, turn: 1, step: 2, messages: [] };
  assert.equal(f.guard.preStep(payload), undefined);
  const decision = f.guard.progressWatch.filterDecision(f.task(), payload, { kind: 'enter', messages: [] });
  assert.equal(decision.messages[0].source.action, 'report'); assert.equal(f.task().executed, 1);
  f.guard.progressWatch.requestConfig(f.agent, {});
  f.guard.progressWatch.stream(f.agent, { type: 'chunk', turn: 1, chunk: { type: 'text-delta', text: '工具完成，继续剩余任务。' } });
  f.end('completed'); f.idle(); assert.equal(f.messages[0].source.action, 'resume');
});
await test('an uncooperative tool is stopped at the total deadline without overlapping a report model', async () => {
  const f = fixture(), e = f.exec(); await f.guard.prepare(e); f.guard.finalGuard(e);
  let settle; const work = f.guard.execute(e, () => new Promise(resolve => { settle = resolve; }));
  f.advance(600000); f.advance(1200000); assert.equal(f.messages.length, 0);
  assert.equal(f.task().replyWatch.checkpoint.phase, 'failed'); assert.match(f.task().replyWatch.checkpoint.notice, /总时限/);
  assert.equal(e.signal.aborted, true); settle({ isError: true, content: [] }); await work;
});
await test('periodic reporting preserves approved background jobs and normal request controls', async () => {
  const f = fixture(); let kills = 0;
  f.task().jobs.push({ id: 'owned-job', owner: 'root', status: 'running', verified: true });
  f.guard.jobs = { get() { return { owner: 'root', status: 'running' }; }, kill() { kills++; } };
  f.advance(600000); f.end(); f.idle(); f.report(); assert.equal(kills, 0);
  const restored = f.guard.progressWatch.requestConfig(f.agent, { provider: 'same', model: 'same', maxTokens: 2048 });
  assert.equal(restored.maxTokens, 10000); assert.equal(restored.provider, 'same'); assert.equal(restored.model, 'same');
});
await test('progress generation is bounded to one request and cannot run tools or retry', async () => {
  const f = fixture(); f.advance(600000); f.end(); f.idle();
  f.guard.preStep({ agent: f.agent, turn: 2, step: 1, messages: [f.messages.at(-1)] });
  f.guard.progressWatch.requestConfig(f.agent, {}); assert.equal((await f.guard.prepare(f.exec())).info.code, 'LOOP_GUARD_REPLY_FIRST');
  f.guard.progressWatch.requestConfig(f.agent, {});
  assert.equal(f.task().replyWatch.checkpoint.phase, 'failed'); assert.equal(f.messages.length, 1);
  const slow = fixture(); slow.advance(600000); slow.end(); slow.idle(); slow.advance(75000);
  assert.equal(slow.task().replyWatch.checkpoint.phase, 'failed'); assert.equal(slow.messages.length, 1);
});
await test('user stop cancels pending reply and never schedules an automatic continuation', async () => {
  const f = fixture(); f.advance(600000); f.guard.stop(f.task(), 'user stop'); f.end(); f.idle(); f.advance(600000);
  assert.equal(f.task().replyWatch.checkpoint.phase, 'cancelled'); assert.equal(f.messages.length, 0);
});
await test('the native DSH stop button cancels a checkpoint without an automatic wakeup', async () => {
  const f = fixture(); f.advance(600000); f.end(); f.idle();
  f.guard.preStep({ agent: f.agent, turn: 2, step: 1, messages: [f.messages[0]] });
  f.guard.sessionEvent(f.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } });
  f.idle(); f.advance(600000); assert.equal(f.messages.length, 1); assert.equal(f.task().replyWatch.checkpoint.phase, 'cancelled');
});
await test('new user input supersedes checkpoint messages and never refreshes a running allowance', async () => {
  const f = fixture(), id = f.task().id; f.advance(600000); f.end(); f.idle();
  const internal = f.messages[0], user = { source: { kind: 'user' }, content: [{ type: 'text', text: 'new direction' }] };
  f.guard.userInput(f.agent, user); assert.equal(f.task().id, id); assert.equal(f.task().elapsedMs, 600000);
  const payload = { agent: f.agent, turn: 2, step: 1, messages: [internal, user] };
  assert.equal(f.guard.preStep(payload), undefined);
  const decision = f.guard.progressWatch.filterDecision(f.task(), payload, { kind: 'enter', messages: [internal, user] });
  assert.deepEqual(decision.messages, [user]); assert.equal(f.messages.length, 1);
});
await test('completed work never triggers a progress model; new user input can start a stopped host-mode task', async () => {
  const f = fixture(); f.end('completed'); f.advance(3600000); assert.equal(f.messages.length, 0);
  const next = fixture(); next.guard.stop(next.task(), 'end'); next.end(); const id = next.task().id;
  next.guard.userInput(next.agent, { source: { kind: 'user' } }); assert.notEqual(next.task().id, id);
  assert.equal(next.task().elapsedMs, 0);
});
console.log(`PASS ${count} autonomous progress and scope-boundary scenarios`);
