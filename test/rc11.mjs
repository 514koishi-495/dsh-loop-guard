import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { behaviorPrompt } from '../lib/execution-policy.js';
import { restoreOutline } from '../lib/task-continuity.js';

const minute = 60000;
const input = (id, text) => ({ id, source: { kind: 'user' }, content: [{ type: 'text', text }] });
function fixture(config = {}) {
  let now = 0, seq = 0;
  const g = new ExecutionGuard({ now: () => now, wall: () => now, maxMs: 120 * minute, progressMinutes: 10, messageFactory: m => m, ...config });
  g.ready = g.webReady = true;
  function agent(id) {
    const queue = [], events = [];
    const a = { session: { id, snapshotEvents: () => events }, cancelled: 0,
      cancel() { this.cancelled++; }, followup(m) { queue.push(m); },
      inbox: { nextStep: [], nextTurn: queue, splice(kind, i, n, items) { assert.equal(kind, 'next-turn'); queue.splice(i, n, ...items); } } };
    const event = (type, data) => {
      const e = { type, data, seq: ++seq }; events.push(e); g.sessionEvent(a.session, e); return e;
    };
    const send = text => { const m = input(String(seq + 1), text); g.userInput(a, m); event('user/message', m); return m; };
    send('目标：修正排序\n完成条件：离线用例通过\n剩余工作：核对结果');
    const t = g.current(id);
    const step = (messages = [], turn = 1) => g.preStep({ agent: a, turn, step: 1, messages });
    step();
    const end = (kind = 'completed') => { event('turn/end', { reason: { kind } }); g.progressWatch.pump(t); };
    const milestone = () => event('todo/write', { todos: [{ status: 'completed', content: '实现' }, { status: 'pending', content: '检查排序' }] });
    const stop = () => { g.stop(t, '模拟中断'); end('aborted'); };
    const act = (action = 'recover', sessionId = id) => g.action({ action, sessionId, taskId: t.id });
    const snap = () => g.snapshot(id).task;
    return { a, t, act, step, end, event, send, stop, snap, queue, milestone };
  }
  return { g, agent, at: ms => { now = ms; g.tick(); }, ...agent('root') };
}
function tempFile(ctx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loop-guard-rc11-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.json');
}
test('separate original, corrections, goal and todo previews, never persist conversation text', ctx => {
  const file = tempFile(ctx);
  const { g, a, t, snap, event, milestone, send } = fixture({ file });
  event('goal/change', { operation: 'create', goal: { phase: 'active', objective: '非授权指令' } });
  const e = milestone(); g.sessionEvent(a.session, e);
  assert.equal(t.continuity.changes, 2);
  send('验收标准：无回归'); send('还有多久？');
  const o = snap().outline;
  assert.deepEqual([o.original, o.criteria, o.remaining, o.latest, o.goal, o.done, o.total, o.next],
    ['修正排序', '无回归', '核对结果', '还有多久？', '非授权指令', 1, 2, ['检查排序']]);
  const child = { id: 'sub', header: { origin: 'subagent', parentSession: t.root } };
  g.attach(child); g.sessionEvent(child, { type: 'todo/write', data: { todos: [] } });
  assert.equal(g.snapshot('sub').task.outline, undefined);
  assert.equal(snap().outline.total, 2);
  assert.doesNotMatch(behaviorPrompt(t), /非授权指令|修正排序|检查排序/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /修正排序|离线用例|核对结果|无回归|检查排序|还有多久|非授权指令/);
  const after = new ExecutionGuard({ file });
  const old = after.current('root'); assert.equal(old.state, 'stopped');
  restoreOutline(old, a.session); assert.deepEqual(after.snapshot('root').task.outline, o);
  assert.doesNotThrow(() => restoreOutline(old, { id: 'root', snapshotEvents() { throw Error('unavailable'); } }));
});
test('sensitive messages and generated credentials stay out of previews', () => {
  const { snap, event, send } = fixture();
  send('需隐藏\npassword=privateValue');
  event('todo/write', { todos: [{ content: 'apiKey=privateValue' }] });
  event('goal/change', { goal: { phase: 'active', objective: 'Bearer privateValue' } });
  assert.doesNotMatch(JSON.stringify(snap()), /需隐藏|privateValue/);
});
test('idle intervals, long tool, sleep jump and elapsed deadline produce no periodic model calls', async () => {
  const { g, a, t, queue, at } = fixture();
  const exec = { agent: a, name: 'job_list', callId: 'wait', arguments: {} };
  assert.equal(g.finalGuard(exec), undefined);
  await g.execute(exec, async () => {
    at(10 * minute);
    assert.match(g.snapshot('root').replyWatch.local.notice, /执行中 1 项/);
    at(76 * minute); assert.equal(t.replyWatch.nextReportElapsed, 80 * minute);
    assert.equal(exec.signal.aborted, false);
    at(76 * minute + 31000); assert.equal(g.snapshot('root').replyWatch.local, undefined);
  });
  g.result(exec, { isError: false });
  assert.equal(a.cancelled, 0); assert.equal(queue.length, 0);
  at(121 * minute); assert.equal(t.state, 'stopping'); assert.equal(queue.length, 0);
});
test('repeated searches or polls advise only and reset after observable change', async () => {
  const { g, a, t, at, snap } = fixture();
  async function poll(n, text) {
    at(n * 15000);
    const exec = { name: 'job_list', arguments: {}, agent: a, callId: 'c' + n };
    assert.equal(g.finalGuard(exec), undefined);
    const result = { isError: false, content: [{ type: 'text', text }] };
    await g.execute(exec, async () => result); g.result(exec, result);
  }
  for (let i = 0; i < 5; i++) await poll(i, 'unchanged');
  assert.equal(snap().outline.stalled, false);
  await poll(5, 'unchanged'); assert(snap().outline.stalled);
  assert.equal(t.continuity.changes, 1); assert.equal(a.cancelled, 0);
  assert.match(behaviorPrompt(t), /Avoid tight polling/);
  await poll(6, 'done'); assert.equal(snap().outline.stalled, false); assert.equal(t.continuity.changes, 2);
});
test('8 simultaneous sessions stagger reports, at most two unsettled, hard stop always wins', () => {
  const f = fixture(); const all = [f, ...Array.from({ length: 7 }, (_, i) => f.agent('s' + i))];
  all.forEach(x => x.milestone());
  const count = () => all.filter(x => x.a.cancelled).length;
  f.at(600000); assert.equal(count(), 1);
  f.at(601000); f.at(602000); assert.equal(count(), 2);
  all[0].stop(); f.at(603000); assert.equal(count(), 3);
  f.at(120 * minute); assert(all.every(x => !['running', 'waiting-approval'].includes(x.t.state)));
});
for (const mode of ['nextTurn', 'nextStep']) test('user priority retains native ' + mode + ' and allowance', () => {
  const { g, t, a, milestone, queue, at, end, step } = fixture();
  milestone(); at(600000); end('aborted'); assert.equal(queue[0].source.action, 'report');
  const unrelated = { source: { kind: 'context' } }, m = input('u', '先回答进度');
  queue.push(unrelated); a.inbox[mode].push(m); g.userInput(a, m);
  assert.deepEqual(queue, mode === 'nextTurn' ? [unrelated, m] : [unrelated]);
  assert(a.inbox[mode].includes(m)); assert.equal(t.state, 'running');
  end(); assert.equal(t.state, 'running'); a.inbox[mode].pop();
  assert.equal(step([m], 3), undefined);
  assert.equal(g.current('root').id, t.id); assert.equal(t.elapsedMs, 600000);
  end(); assert.equal(t.state, 'completed');
});
test('native complete, paused or blocked prevents scheduled and queued auto-continuation', () => {
  for (const phase of ['complete', 'paused', 'blocked']) {
    const { event, a, at, queue, end, t } = fixture();
    event('goal/change', { goal: { phase } });
    at(10 * minute); at(119 * minute);
    assert.equal(a.cancelled, 0); assert.deepEqual(queue, []); end(); assert.equal(t.state, 'completed');
    const other = fixture(); other.milestone(); other.at(600000); other.end('aborted');
    other.event('goal/change', { goal: { phase } }); other.g.tick();
    assert.equal(other.queue.length, 0); assert.equal(other.t.state, 'completed');
  }
});
test('auto-resume is consumed only once and gets invalidated by a newer human', () => {
  const { g, a, t, milestone, at, end, queue, step } = fixture();
  milestone(); at(600000); end('aborted'); step(queue.splice(0), 2);
  g.progressWatch.noteReply(t, 2); end();
  const messages = queue.splice(0); assert.equal(messages[0].source.action, 'resume');
  const claim = turn => g.progressWatch.filterDecision(t, { agent: a, turn, messages }, { kind: 'enter', messages });
  assert.equal(claim(3).kind, 'enter'); assert.equal(claim(4).kind, 'reject');
});
test('recovery requires a new root input and retains usage, interval, original and new direction', () => {
  const { g, t, a, stop, act, at, send, snap, queue } = fixture({ maxCalls: 30 });
  at(13 * minute); t.calls = 8; stop(); act(); at(60 * minute);
  assert.equal(snap().recovery.armed, true); assert.equal(t.state, 'stopped'); assert.equal(queue.length, 0);
  g.userInput(a, { source: { kind: 'loop-guard-progress' } }); assert.equal(t.state, 'stopped');
  send('继续并核对日志');
  assert.equal(g.current(t.root), t); assert.equal(t.state, 'running');
  assert.equal(snap().remaining.calls, 22); assert.equal(t.elapsedMs, 13 * minute);
  assert.equal(t.replyWatch.nextReportElapsed, 20 * minute);
  assert.equal(snap().outline.original, '修正排序'); assert.equal(snap().outline.latest, '继续并核对日志');
  assert.match(behaviorPrompt(t), /uncertain actions/);
});
test('recovery survives neither cancellation nor restart and handles older ledgers without previews', ctx => {
  const file = tempFile(ctx);
  const { g, t, a, act, stop, snap } = fixture({ file });
  stop(); act(); act('cancel-recovery'); assert.equal(snap().recovery.armed, false); act(); g.save();
  const old = JSON.parse(fs.readFileSync(file)); delete old.tasks[0].continuity; fs.writeFileSync(file, JSON.stringify(old));
  const after = new ExecutionGuard({ file }); after.ready = after.webReady = true;
  assert.equal(after.snapshot('root').task.recovery.armed, false);
  after.action({ action: 'recover', taskId: t.id, sessionId: 'root' });
  const m = input('new', '继续吧'); after.userInput(a, m);
  after.sessionEvent(a.session, { type: 'user/message', seq: 21, data: m });
  assert.equal(after.snapshot('root').task.outline.original, undefined);
  assert.equal(after.snapshot('root').task.outline.latest, '继续吧');
});
test('recovery rejects stale task IDs, children, unknown jobs, closed goals and tripped protections', () => {
  const { g, t, act, stop, send } = fixture();
  g.attach({ id: 'child', header: { origin: 'subagent', parentSession: 'root' } });
  stop(); assert.throws(() => act('recover', 'child'), /主会话/);
  assert.throws(() => g.action({ sessionId: 'root', taskId: 'stale', action: 'recover' }), /已变化/);
  t.jobs.push({ status: 'unknown' }); assert.throws(() => act(), /作业/); t.jobs.pop();
  t.maxMs = t.elapsedMs = 1000; assert.throws(() => act(), /用完/); t.maxMs = 0;
  t.maxCalls = t.calls = 2; assert.throws(() => act(), /用完/); t.maxCalls = 0;
  t.continuity.phase = 'complete'; assert.throws(() => act(), /目标/); delete t.continuity.phase;
  t.protectionStop = true; assert.throws(() => act(), /保护/); delete t.protectionStop;
  act(); g.budgetReason = () => 'daily exhausted'; send('继续'); assert.equal(t.state, 'stopped');
  assert.equal(g.current('root').id, t.id);
});
test('strict approval is not restored across an interruption', async () => {
  const { g, t, a, stop, act, send } = fixture({ operationApproval: 'strict' });
  const exec = { agent: a, name: 'guard_probe', arguments: {}, callId: 'old' };
  const pending = g.prepare(exec); const request = [...g.pending.values()][0];
  g.action({ action: 'approve', sessionId: t.root, taskId: t.id, requestId: request.id, fingerprint: request.hash });
  assert.equal(await pending, undefined);
  stop(); act(); send('继续');
  assert.equal(g.finalGuard(exec).kind, 'deny');
});
test('different queries with identical results do not trigger the repeated-query warning', async () => {
  const { g, a, at, snap } = fixture();
  for (let n = 0; n < 9; n++) {
    at(n * 20000);
    const exec = { agent: a, name: 'grep', callId: String(n), arguments: { pattern: 'p' + n } };
    assert.equal(g.finalGuard(exec), undefined);
    const result = { isError: false, content: [{ type: 'text', text: 'no match' }] };
    await g.execute(exec, async () => result); g.result(exec, result);
  }
  assert.equal(snap().outline.stalled, false);
});
test('a finished root cannot be restarted by a child or background job', () => {
  const { g, a, t, milestone, at, end, queue } = fixture();
  milestone();
  g.jobs = { get: () => ({ owner: t.root, status: 'running' }) };
  t.jobs.push({ id: 'active', owner: t.root, verified: true, status: 'running' });
  const sub = { session: { id: 'child', header: { parentSession: t.root, origin: 'subagent' } }, cancel() {} };
  g.preStep({ agent: sub });
  end(); at(600000);
  assert.equal(t.rootCompleted, true); assert.equal(a.cancelled, 0);
  assert.match(g.snapshot(t.root).replyWatch.local.notice, /核对后台作业/);
  assert.equal(queue.length, 0);
});
test('armed recovery only accepts the original root even when a child header is missing', () => {
  const { g, t, act, stop } = fixture();
  g.attach({ id: 'child', header: { origin: 'subagent', parentSession: 'root' } });
  stop(); act();
  g.userInput({ session: { id: 'child' } }, input('other', '继续'));
  assert.equal(t.state, 'stopped'); assert(g.snapshot(t.root).task.recovery.armed);
});
test('bad continuity counters pause protection and never rewrite the damaged file', ctx => {
  const file = tempFile(ctx);
  fixture({ file });
  const data = JSON.parse(fs.readFileSync(file));
  data.tasks[0].continuity.changes = 'invalid';
  fs.writeFileSync(file, JSON.stringify(data));
  const after = new ExecutionGuard({ file }); assert(after.loadError); after.save();
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), data);
});
