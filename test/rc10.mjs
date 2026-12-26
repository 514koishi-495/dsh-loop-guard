import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { createGuardFeatures, handleFeatureRequest } from '../lib/daily-features.js';

const minute = 60000;
const human = { source: { kind: 'user' } };
const agent = (id, parentSession) => ({
  session: { id, header: parentSession ? { origin: 'subagent', parentSession } : {} },
  queue: [], cancellations: 0, cancel() { this.cancellations++; }, followup(m) { this.queue.push(m); }
});
function fixture(opts = {}) {
  let now = 0;
  const g = new ExecutionGuard({ maxMs: 120 * minute, progressMinutes: 10, now: () => now,
    wall: () => now, messageFactory: m => m, ...opts });
  g.ready = g.webReady = true;
  const a = agent('root');
  g.userInput(a, human);
  const t = g.current('root');
  g.sessionEvent(a.session, { type: 'todo/write', data: { todos: [{ status: 'completed' }] } });
  const step = (turn, messages = []) => g.preStep({ agent: a, turn, step: 1, messages });
  step(1);
  function end(kind = 'completed') {
    g.sessionEvent(a.session, { type: 'turn/end', data: { reason: { kind } } });
    g.progressWatch.pump(t);
  }
  const set = m => { now = m * minute; };
  const at = m => { set(m); g.tick(); };
  const report = () => { at(10); end('aborted'); assert.equal(step(2, a.queue.splice(0)), undefined); };
  const edit = (patch = {}) => ({ action: 'extend', taskId: t.id, sessionId: t.root,
    revision: t.revision, minutes: 180, maxCalls: 7, ...patch });
  return { g, a, t, step, end, at, set, report, edit };
}
async function post(url, token, body, handler) {
  const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: '/api/loop-guard/' + url,
    headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost', 'x-loop-guard-token': token } });
  let response;
  await handler(req, { setHeader() {}, end(s) { response = { status: this.statusCode, ...JSON.parse(s) }; } });
  return response;
}
test('invalid workspace, competing edits and I/O errors leave settings intact', async () => {
  const { g, t, edit } = fixture();
  assert.throws(() => g.action(edit({ minutes: 0, workspace: 'relative' })));
  assert.deepEqual([t.maxMs, t.maxCalls], [120 * minute, 0]);
  const stale = edit({ minutes: 200 });
  g.action(edit());
  assert.throws(() => g.action(stale));
  g.persist = true; g.file = path.resolve('package.json', 'unwritable');
  const r = await post('task-action', g.security.token, edit({ minutes: 0 }), g.handle.bind(g));
  assert.equal(r.ok, false); assert(r.status >= 400); assert.equal(t.maxMs, 180 * minute);
  const features = createGuardFeatures({ file: g.file });
  const d = await post('daily-limit', features.security.token, { limit: 500, revision: 0 },
    (req, res) => handleFeatureRequest(req, res, features));
  assert.equal(d.ok, false); assert(d.status >= 400); assert(features.daily.error); assert.equal(features.daily.limit(), 0);
});
test('editing a live allowance preserves report and does not trigger a second one', () => {
  const { g, t, a, report, edit, end, at, step } = fixture();
  report(); const checkpoint = t.replyWatch.checkpoint;
  g.action(edit());
  assert.equal(t.replyWatch.checkpoint, checkpoint); assert(g.progressWatch.blocked(t, t.root));
  assert.equal(g.progressWatch.requestConfig(a, { maxTokens: 8192 }).maxTokens, 2048);
  g.progressWatch.noteReply(t, 2); end(); step(3, a.queue.splice(0)); at(12);
  g.action(edit({ minutes: 240 })); g.tick();
  assert.equal(t.replyWatch.nextReportElapsed, 20 * minute); assert.equal(checkpoint.phase, 'done');
});
test('new input invalidates already queued resume, even in a separate batch', () => {
  const { g, t, a, report, end } = fixture();
  report(); g.progressWatch.noteReply(t, 2); end();
  assert.equal(a.queue.length, 1);
  const payload = { agent: a, messages: a.queue, turn: 3, step: 1 };
  g.userInput(a, human);
  const decision = g.progressWatch.filterDecision(t, payload, { kind: 'enter', messages: [...a.queue, { source: { kind: 'context' } }] });
  assert.equal(decision.kind, 'reject');
  g.sessionEvent(a.session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'blocked' } } });
  assert.equal(t.state, 'running');
  assert.equal(g.preStep({ ...payload, turn: 4, messages: [human] }), undefined);
});
test('recheck user revision after asynchronous request configuration', async () => {
  const { a, t, g, report, end, step } = fixture();
  const events = {}, dispose = [];
  g.bind({ on(n, fn) { events[n] = fn; }, effect(fn) { dispose.push(fn()); } });
  try {
    report(); g.progressWatch.noteReply(t, 2); end();
    const payload = { agent: a, turn: 3, step: 1, messages: a.queue.splice(0) };
    step(3, payload.messages);
    assert.equal(g.progressWatch.filterDecision(t, payload, { kind: 'enter', messages: payload.messages }).messages.length, 1);
    await assert.rejects(events['agent/request'](payload, async () => { g.userInput(a, human); return {}; }), /新指令/);
    assert.equal(t.replyWatch.skippedTurn, 3);
  } finally { dispose.forEach(fn => fn?.()); }
});
test('uncertain periodic timeout keeps the approved job until explicit stop or deadline', () => {
  for (const manual of [false, true]) {
    const { t, g, at, a } = fixture();
    let killed = 0;
    t.jobs.push({ id: 'j', verified: true, status: 'running', owner: t.root });
    g.jobs = { get: () => ({ owner: t.root, status: 'running' }), kill() { killed++; } };
    at(10); at(11.5);
    assert.equal(t.state, 'stopping'); assert(t.preservingJobs); assert.equal(killed, 0); assert.equal(a.queue.length, 0);
    if (manual) g.action({ action: 'stop', taskId: t.id, sessionId: t.root });
    else at(120);
    assert.equal(killed, 1);
  }
});
test('unknown jobs block restart until explicitly checked by root and retain audit status', () => {
  const { g, t, end, at, a } = fixture();
  const job = { id: 'gone', owner: t.root, verified: true, status: 'unknown', uncertainSettlement: true };
  t.jobs.push(job);
  g.jobs = { get: () => ({ owner: t.root, status: 'failed' }) };
  g.stop(t, 'stop'); end('aborted'); g.tick();
  const input = { action: 'confirm-job', sessionId: t.root, taskId: t.id, owner: t.root, jobId: job.id, confirmed: true };
  assert.throws(() => g.action(input)); at(1);
  assert(g.snapshot(t.root).task.jobs[0].canConfirm);
  assert.throws(() => g.action({ ...input, confirmed: false }));
  assert.throws(() => g.action({ ...input, owner: 'other' }));
  g.action(input); assert.equal(t.state, 'stopped'); assert.equal(job.status, 'unknown'); assert(job.manuallyConfirmed);
  g.userInput(a, human); assert.notEqual(g.current(t.root).id, t.id);
});
test('daily updates are versioned and reject older drafts', async () => {
  const f = createGuardFeatures({ persist: false });
  const submit = limit => post('daily-limit', f.security.token, { limit, revision: 0 }, (q, r) => handleFeatureRequest(q, r, f));
  assert.equal((await submit(500)).daily.revision, 1);
  assert.equal((await submit(0)).ok, false); assert.equal(f.daily.limit(), 500);
});
test('8 concurrent sessions, 120 virtual minutes at 250ms, no extra wakeup after closure', () => {
  const { g, a, at } = fixture();
  const members = [a];
  for (let n = 1; n < 8; n++) {
    const b = agent('concurrent-' + n); members.push(b);
    g.userInput(b, human); g.preStep({ agent: b, turn: 1, step: 1 });
  }
  for (const x of members) Object.assign(x, { reports: 0, resumes: 0, turn: 1 });
  for (let tick = 1; tick <= 120 * 240; tick++) {
    if (tick % 2400 === 0) for (const x of members) {
      const todos = Array.from({ length: 1 + tick / 2400 }, () => ({ status: 'completed' }));
      g.sessionEvent(x.session, { type: 'todo/write', data: { todos } });
    }
    at(tick / 240);
    for (const x of members) {
      const task = g.current(x.session.id);
      const finish = kind => { g.sessionEvent(x.session, { type: 'turn/end', data: { reason: { kind } } }); g.progressWatch.pump(task); };
      if (task.replyWatch.checkpoint?.phase === 'settling') finish('aborted');
      while (x.queue.length) {
        const m = x.queue.shift(), payload = { agent: x, turn: ++x.turn, step: 1, messages: [m] };
        assert.equal(m.source.taskId, task.id); assert.equal(g.preStep(payload), undefined);
        assert.equal(g.progressWatch.filterDecision(task, payload, { kind: 'enter', messages: [m] }).messages.length, 1);
        const cap = g.progressWatch.requestConfig(x, { maxTokens: 4096 }).maxTokens;
        if (m.source.action === 'report') {
          assert.equal(cap, 2048); x.reports++; g.progressWatch.noteReply(task, x.turn); finish('completed');
        } else { assert.equal(cap, 4096); x.resumes++; }
      }
    }
  }
  at(360);
  for (const x of members) {
    assert.equal(g.current(x.session.id).state, 'stopped');
    assert.deepEqual([x.reports, x.resumes, x.queue.length], [12, 11, 0]);
  }
});
test('snapshot is read-only and recent durable visible progress skips one checkpoint', () => {
  const { g, t, a, at, set } = fixture();
  at(9.99); g.sessionEvent(a.session, { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'progress' }] } } });
  set(10); g.snapshot('other'); assert.equal(t.replyWatch.checkpoint, null);
  g.tick(); assert.equal(t.replyWatch.nextReportElapsed, 20 * minute); assert.equal(a.cancellations, 0);
  g.sessionEvent(a.session, { type: 'todo/write', data: { todos: [{ status: 'completed' }, { status: 'completed' }] } });
  at(20); assert.equal(a.cancellations, 1);
});
test('25-minute tool skips expired intervals on delivery', async () => {
  const { g, t, a, at, end, step } = fixture();
  const e = { agent: a, callId: 'long', name: 'job_list', arguments: {} };
  assert.equal(g.finalGuard(e), undefined);
  await g.execute(e, async () => { at(10); at(25); }); g.result(e, { isError: false });
  step(1); g.progressWatch.noteReply(t, 1); end(); step(2, a.queue.splice(0)); g.tick();
  assert.equal(t.replyWatch.nextReportElapsed, 30 * minute); assert.equal(t.replyWatch.checkpoint.phase, 'done');
});
test('confirmed empty report falls back once without killing a live job', () => {
  const { g, t, a, report, end } = fixture();
  let kills = 0;
  g.jobs = { get: () => ({ owner: 'root', status: 'running' }), kill() { kills++; } };
  t.jobs.push({ id: 'job', owner: t.root, verified: true, status: 'running' });
  report(); end(); g.tick();
  assert.equal(kills, 0); assert.equal(t.state, 'running'); assert.equal(a.queue.length, 1);
  assert.equal(a.queue[0].source.action, 'resume'); assert(t.replyWatch.checkpoint.notice);
});
test('user correction arriving during empty report wins without stop or automatic resume', () => {
  const { g, t, a, report, end } = fixture();
  report(); g.userInput(a, human); end(); g.tick();
  assert.equal(t.state, 'running'); assert.equal(a.queue.length, 0);
  assert.equal(t.replyWatch.checkpoint.phase, 'superseded');
});
test('failed report request does not kill a verified job or overlap a new model call', () => {
  const { g, t, a, report, end } = fixture();
  let kills = 0;
  g.jobs = { get: () => ({ owner: t.root, status: 'running' }), kill() { kills++; } };
  t.jobs.push({ id: 'job', owner: t.root, verified: true, status: 'running' });
  report(); end('error'); g.tick();
  assert.equal(kills, 0); assert.equal(t.state, 'stopping'); assert.equal(a.queue.length, 0);
});
test('reconcile uncertain job using verified owner, never a foreign job', () => {
  const { g, t, end } = fixture();
  const j = { id: 'job', callId: 'c', owner: t.root, verified: true, status: 'running' };
  t.jobs.push(j);
  g.jobs = { get: () => ({ owner: 'foreign', status: 'completed' }) };
  g.sessionEvent({ id: t.root }, { type: 'job/settled', data: { jobId: j.id, toolCall: { callId: j.callId }, owner: t.root, status: 'failed', producerReported: false } });
  g.stop(t, 'stop'); end('aborted'); g.tick(); assert.equal(t.state, 'stopping');
  g.jobs.get = () => ({ owner: t.root, status: 'completed' });
  g.tick(); assert.equal(t.state, 'stopped'); assert.equal(j.status, 'completed');
});

async function host(name, options = {}, file) {
  if (file) process.env.DSH_LOOP_GUARD_STATE_FILE = file;
  const { apply } = await import('../lib/index.js?rc10=' + name);
  const events = {}, routes = {}, disposers = [];
  let guard;
  apply({ on(n, fn) { (events[n] ||= []).push(fn); }, effect(start) { disposers.push(start()); },
    logger: { info() {}, warn() {} }, tools: { guard(fn) { guard = fn; } }, systemPrompt: { context() {} },
    webServer: { register(r) { routes[r.path] = r.handler; } } },
    { persist: file ? 1 : 0, log: 0, cost: 0, backgroundHealth: 0, ...options });
  const emit = (name, ...args) => { for (const f of events[name]) f(...args); };
  const read = (route, id) => {
    let body;
    const url = '/api/loop-guard/' + route;
    routes[url]({ method: 'GET', url: url + '?sessionId=' + id, headers: {} }, { setHeader() {}, end(s) { body = JSON.parse(s); } });
    return body;
  };
  const start = a => emit('agent/inbox/inserted', { agent: a, message: human });
  const step = (a, turn) => events['agent/pre-step'][0]({ agent: a, turn }, async () => ({ kind: 'enter', messages: [] }));
  return { emit, read, start, step, guard, close: () => disposers.reverse().forEach(f => f?.()) };
}
const sample = (seq, inputTokens, turn = 1) => ({ type: 'assistant/message', seq, data: { turn, usage: { inputTokens }, message: { content: [] } } });
for (const disposed of [false, true]) for (const limit of ['maxTokens', 'familyMaxTokens']) test('descendant triggers shared ' + limit + ' immediately, middle disposed=' + disposed, async () => {
  const h = await host(limit + disposed, { [limit]: 100 });
  const a = agent('a'), b = agent('b', 'a'), c = agent('c', 'b');
  h.start(a); h.emit('session/event', a.session, sample(1, 60));
  for (const x of [b, c]) { h.emit('session/created', x.session); await h.step(x, 1); }
  if (disposed) h.emit('session/disposed', b.session);
  h.emit('session/event', c.session, sample(1, 50));
  h.emit('session/event', c.session, sample(1, 50));
  assert.equal(h.read('details', 'a').daily.totalInput, 110);
  assert.equal(h.read('usage', 'a').turn.total, 110);
  assert.notEqual(h.read('execution', 'a').task.state, 'running');
  assert.equal((await h.step(b, 1)).kind, 'reject');
  assert.equal(h.guard({ agent: c, callId: 'last', name: 'job_list', arguments: {} }).kind, 'deny');
  h.close();
});
test('repeat history is task scoped, including keeper pause', async () => {
  const h = await host('repeat', { repeatLimit: 2 }), a = agent('repeat');
  const call = id => h.guard({ agent: a, callId: String(id), name: 'grep', arguments: { pattern: 'sample' } });
  for (let i = 1; i <= 5; i++) {
    h.start(a); h.emit('session/event', a.session, sample(i, 1, i));
    assert.equal(call(i), undefined);
    h.emit('session/event', a.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
  }
  h.start(a); assert.equal(call(6), undefined); h.start(a); assert.equal(call(7), undefined);
  assert.equal(call(8).info.code, 'LOOP_GUARD_REPEAT');
  h.emit('session/event', a.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  h.start(a); assert.equal(globalThis[Symbol.for('dsh.loopGuard.state.v1')].paused(a.session.id).blocked, false);
  assert.equal(h.read('usage', a.session.id).session.totalInput, 5); h.close();
});
test('recover only newer durable attempts after interrupted write; do not bill daily twice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rc10-'));
  try {
    const file = path.join(dir, 'state.json'), a = agent('restart');
    const history = [sample(1, 40), sample(2, 70)];
    const h = await host('before', { sessionMaxTokens: 100 }, file);
    h.emit('session/event', a.session, history[0]);
    const snapshot = fs.readFileSync(file);
    h.emit('session/event', a.session, history[1]); h.close();
    assert.equal(JSON.parse(fs.readFileSync(file)).sessions.restart.totalInput, 110);
    fs.writeFileSync(file, snapshot);
    const next = await host('after', { sessionMaxTokens: 100 }, file);
    a.session.snapshotEvents = () => history;
    next.emit('session/created', a.session); next.emit('session/created', a.session);
    assert.equal(next.read('usage', 'restart').session.totalInput, 110);
    assert.equal(next.read('details', 'restart').daily.totalInput, 110);
    next.start(a); assert.equal((await next.step(a, 2)).kind, 'reject'); next.close();
  } finally {
    assert.equal(path.dirname(dir), os.tmpdir()); fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('restart reconciles a missing grandchild settlement without reopening the middle session', async ctx => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rc13-replay-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'state.json'), options = { familyMaxTokens:100 };
  const a = agent('top'), b = agent('middle','top'), c = agent('leaf','middle');
  const before = await host('chain-before', options, file);
  before.start(a); before.emit('session/event', a.session, sample(1,60));
  for (const x of [b,c]) {
    before.emit('session/created', x.session);
    before.emit('session/event', x.session, { type:'turn/start', data:{turn:1} });
  }
  before.emit('session/event', c.session, sample(2,10));
  before.emit('session/disposed', b.session);
  const saved = fs.readFileSync(file);
  before.emit('session/event', c.session, sample(3,40)); before.close();
  fs.writeFileSync(file,saved);
  const after = await host('chain-after',options,file);
  try {
    c.session.snapshotEvents = () => [sample(2,10),sample(3,40)];
    after.emit('session/created', c.session); after.emit('session/created', c.session);
    assert.equal(after.read('usage','top').session.familyInput,50);
    assert.equal(after.read('details','top').daily.totalInput,110);
    after.start(a); assert.equal((await after.step(a,2)).kind,'reject');
  } finally { after.close(); }
});
test('quiet periods and turn/end flush trailing usage with no further model traffic', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rc10-flush-'));
  const file = path.join(dir, 'state.json'), a = agent('quiet');
  const h = await host('trailing', {}, file);
  try {
    const total = () => JSON.parse(fs.readFileSync(file)).sessions.quiet.totalInput;
    h.emit('session/event', a.session, sample(1, 10));
    h.emit('session/event', a.session, sample(2, 20));
    assert.equal(total(), 10);
    await new Promise(resolve => setTimeout(resolve, 10300));
    assert.equal(total(), 30);
    h.emit('session/event', a.session, sample(3, 30));
    h.emit('session/event', a.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    assert.equal(total(), 60);
  } finally {
    h.close();
    assert.equal(path.dirname(dir), os.tmpdir()); fs.rmSync(dir, { recursive: true, force: true });
  }
});
