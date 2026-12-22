import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { classify, canonicalPath, fingerprint, behaviorPrompt } from '../lib/execution-policy.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-v2-'));
let count = 0;
const test = async (name, fn) => { await fn(); count++; console.log('PASS ' + name); };
function fixture(options = {}) {
  let time = 0;
  const guard = new ExecutionGuard({ persist: false, maxMs: 600000, maxCalls: 30, operationApproval: 'strict', progressMinutes: 0, workspace: dir, now: () => time, wall: () => time, ...options }); guard.ready = guard.webReady = true;
  const agent = { id: 'root', session: { id: 'root' }, status: 'running', cancellations: [], cancel(cause, options) { this.cancellations.push({ cause, options }); } };
  guard.userInput(agent, { source: { kind: 'user' } }); guard.preStep({ agent });
  let id = 0;
  const exec = (name = 'read', args = { file_path: path.join(dir, 'file.txt') }, owner = agent) => ({ name, arguments: args, agent: owner, callId: String(++id), signal: new AbortController().signal });
  const advance = ms => { time += ms; guard.tick(); };
  return { guard, agent, exec, advance, task: () => guard.current(agent.session.id) };
}
async function run(f, e, result = { isError: false, value: {}, content: [] }) {
  assert.equal(await f.guard.prepare(e), undefined); assert.equal(f.guard.finalGuard(e), undefined);
  await f.guard.execute(e, async () => result); f.guard.result(e, result);
}
async function approve(f, e) {
  const promise = f.guard.prepare(e), p = [...f.guard.pending.values()].at(-1);
  assert(p, 'approval must be pending');
  f.guard.action({ action: 'approve', sessionId: e.agent.session.id, taskId: p.task, requestId: p.id, fingerprint: p.hash });
  assert.equal(await promise, undefined); return p;
}
try {
  await test('ordinary absolute workspace edits, privacy-safe records and stable argument fingerprints', async () => {
    const f = fixture(); const e = f.exec('write', { file_path: path.join(dir, 'new.txt'), content: 'private file text' }); await run(f, e);
    assert.equal(f.task().calls, 1); assert.equal(f.task().records[0].status, 'succeeded');
    assert(!JSON.stringify(f.guard.snapshot('root')).includes('private file text'));
    assert.equal(fingerprint({ ...e, arguments: { content: 'private file text', file_path: e.arguments.file_path } }), fingerprint(e));
    assert.equal(classify(f.exec('write', { file_path: 'relative.txt' }), dir).approval, true);
    assert.equal(classify(f.exec('write', { file_path: path.join(dir, '..', 'sibling.txt') }), dir).approval, true);
  });
  await test('first 30 calls allowed, 31st denied, children share allowance and follow-ups never reset', async () => {
    const f = fixture(); const child = { ...f.agent, id: 'child', session: { id: 'child', header: { origin: 'subagent', parentSession: 'root' } } }; f.guard.attach(child.session);
    for (let i = 0; i < 30; i++) await run(f, f.exec('read', { file_path: path.join(dir, String(i)) }, i % 2 ? child : f.agent));
    assert.equal(f.task().calls, 30); assert.equal(f.guard.current('child').id, f.task().id);
    assert.equal((await f.guard.prepare(f.exec('bash', { command: 'would need approval' }))).kind, 'deny'); assert.equal(f.guard.pending.size, 0);
    const id = f.task().id; f.guard.userInput(f.agent, { source: { kind: 'user' } }); f.guard.userInput(f.agent, { source: { kind: 'plugin' } }); assert.equal(f.task().id, id); assert.equal(f.task().calls, 30);
    const fork = { id: 'fork', header: { origin: 'fork', parentSession: 'root' } }; assert.equal(f.guard.attach(fork), undefined);
  });
  await test('ten minutes includes thinking; cancellation preserves queued user input and reports stopping honestly', async () => {
    const f = fixture(); f.advance(599999); assert.equal(f.task().state, 'running'); f.advance(1);
    assert.equal(f.task().state, 'stopping'); assert.equal(f.agent.cancellations.length, 1); assert.deepEqual(f.agent.cancellations[0].options, { keepInbox: true });
    f.guard.sessionEvent(f.agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }); assert.equal(f.task().state, 'stopped');
  });
  await test('approval is one-use, exact-operation, cancel-aware and cannot approve foreign tasks', async () => {
    const f = fixture(); const e = f.exec('pwsh', { command: 'Get-Item .', workdir: dir });
    const p = await approve(f, e); assert.equal(f.guard.finalGuard({ ...e, arguments: { command: 'Remove-Item .', workdir: dir } }).kind, 'deny');
    assert.equal(f.guard.finalGuard(e), undefined); await f.guard.execute(e, async () => ({ isError: false, value: {}, content: [] }));
    assert.equal(f.guard.finalGuard(e).kind, 'deny'); assert.throws(() => f.guard.action({ action: 'approve', sessionId: 'other', taskId: p.task, requestId: p.id, fingerprint: p.hash }));
    const controller = new AbortController(), second = { ...f.exec('pwsh', { command: 'unapproved' }), signal: controller.signal }; const waiting = f.guard.prepare(second); controller.abort(); assert.equal((await waiting).kind, 'deny'); assert.equal(f.guard.pending.size, 0);
  });
  await test('human waiting pauses only when every running family member waits', async () => {
    const f = fixture(); f.advance(1000); const e = f.exec('bash', { command: 'needs approval' }); const p = f.guard.prepare(e); f.advance(12 * 60000); assert.equal(f.task().elapsedMs, 1000); assert.equal(f.task().state, 'waiting-approval');
    const child = { ...f.agent, session: { id: 'child', header: { origin: 'subagent', parentSession: 'root' } } }; f.guard.attach(child.session); f.guard.preStep({ agent: child }); f.advance(1000); assert.equal(f.task().elapsedMs, 2000);
    const ticket = [...f.guard.pending.values()][0]; ticket.finish(false); await p;
  });
  await test('hard deadline aborts cooperative tools without abandoning their promises', async () => {
    const f = fixture(), e = f.exec(); await f.guard.prepare(e); assert.equal(f.guard.finalGuard(e), undefined);
    let settled = false; const running = f.guard.execute(e, async () => { await new Promise(resolve => e.signal.addEventListener('abort', resolve, { once: true })); settled = true; return { isError: true, content: [] }; });
    f.advance(600000); await running; assert(settled); assert.equal(f.guard.executing.size, 0);
  });
  await test('foreground timeout promotion is stopped; background work is never silently treated as finished', async () => {
    const f = fixture(), e = f.exec('bash', { command: 'long' }); let killed = 0; f.guard.jobs = { kill() { killed++; }, get() { return { owner: 'root', status: 'running' }; } };
    await approve(f, e); assert.equal(f.guard.finalGuard(e), undefined); const result = { isError: false, value: { kind: 'promoted', jobId: 'owned-job' }, content: [] };
    await f.guard.execute(e, async () => { f.guard.sessionEvent(f.agent.session, { type: 'job/registered', data: { jobId: 'owned-job', owner: 'root', toolCall: { callId: e.callId } } }); return result; }); f.guard.result(e, result); assert(killed >= 1); assert.notEqual(f.task().state, 'completed'); assert.equal(f.task().jobs[0].status, 'stopping');
  });
  await test('restart retains allowance and stopped state but never restores approval tickets or raw commands', async () => {
    const file = path.join(dir, 'tasks.json'), f = fixture({ file, persist: true }); const e = f.exec('bash', { command: 'secret command preview' }); const pending = f.guard.prepare(e);
    f.guard.save(); assert(!fs.readFileSync(file, 'utf8').includes('secret command preview'));
    const restored = new ExecutionGuard({ file, persist: true }); assert.equal(restored.current('root').state, 'stopped'); assert.equal(restored.pending.size, 0);
    f.guard.stop(f.task(), 'test end'); await pending;
    fs.writeFileSync(file, '{broken'); const corrupt = new ExecutionGuard({ file, persist: true }); assert(corrupt.error); assert.equal(corrupt.reason(undefined), corrupt.error);
  });
  await test('unverified or foreign job ids are reported but never killed as owned work', async () => {
    const f = fixture(), e = f.exec('bash', { command: 'unverified' }); let killed = false;
    f.guard.jobs = { get() { return { owner: 'different-session', status: 'running' }; }, kill() { killed = true; } };
    await approve(f, e); assert.equal(f.guard.finalGuard(e), undefined);
    const result = { isError: false, value: { kind: 'promoted', jobId: 'foreign-job' }, content: [] }; await f.guard.execute(e, async () => result); f.guard.result(e, result);
    assert.equal(killed, false); assert.equal(f.task().jobs[0].status, 'unknown'); assert.notEqual(f.task().state, 'completed');
  });
  await test('public first-party search allowed; credentials, unknown web arguments and command runners need approval', async () => {
    const f = fixture(); assert.equal(classify(f.exec('web_search', { queries: ['deepseek harness tools guard'] }), dir).approval, false);
    assert.equal(classify(f.exec('web_search', { queries: ['api_key=secret'] }), dir).approval, true);
    assert.equal(classify(f.exec('web_fetch', { url: 'https://github.com/deepseek-ai/deepseek-harness' }), dir).approval, false);
    assert.equal(classify(f.exec('web_fetch', { url: 'http://127.0.0.1:5555' }), dir).approval, true);
    assert.equal(classify(f.exec('run_code', { code: 'anything' }), dir).approval, true);
    const prompt = behaviorPrompt(f.task(), true); assert(prompt.includes('search GitHub')); assert(prompt.includes('CONTINUE the original unfinished task')); assert(prompt.includes('简短中文'));
  });
  await test('reviewed OPS file aliases obey workspace boundaries without trusting destructive or unknown OPS tools', async () => {
    const f = fixture(), target = path.join(dir, 'ops.txt');
    assert.equal(classify(f.exec('ops_inspect_local_file', { path: target }), dir).approval, false);
    assert.equal(classify(f.exec('ops_write_file', { path: target, content: 'text', expectedRevision: 'absent' }), dir).approval, false);
    assert.equal(classify(f.exec('ops_edit_file', { path: path.join(dir, '..', 'outside.txt') }), dir).approval, true);
    assert.equal(classify(f.exec('ops_read_files', { files: [{ path: target }, { path: 'relative.txt' }] }), dir).approval, true);
    assert.equal(classify(f.exec('ops_read_files', { files: [{ path: target }] }), dir).approval, false);
    for (const name of ['ops_remove', 'ops_move', 'ops_replace', 'ops_bash', 'ops_batch', 'ops_new_unknown']) assert.equal(classify(f.exec(name, { path: target }), dir).approval, true);
  });
  await test('host execution tokens distinguish provider call-id reuse while the same execution cannot replay', async () => {
    const f = fixture(), first = { ...f.exec(), callId: 'provider-reused-id', token: {} }, second = { ...f.exec(), callId: 'provider-reused-id', token: {} };
    await run(f, first); await run(f, second); assert.equal(f.task().executed, 2); assert.equal(f.guard.finalGuard(first).kind, 'deny');
  });
  await test('OPS failures and uncertain outcomes never become successful host calls', async () => {
    const f = fixture();
    for (const [value, expected] of [[{ bytes: 8 }, 'succeeded'], [{ status: 'ok' }, 'succeeded'], [{ status: 'completed', data: { status: 'completed', failed: 0 } }, 'succeeded'], [{ status: 'completed', data: { status: 'error' } }, 'failed'], [{ status: 'error' }, 'failed'], [{ status: 'rejected' }, 'failed'], [{ status: 'conflict' }, 'failed'], [{ status: 'partial', failed: 1 }, 'failed'], [{ status: 'partial' }, 'unknown'], [{ status: 'unknown' }, 'unknown']]) {
      await run(f, f.exec('ops_inspect_local_file', { path: path.join(dir, 'sample.txt') }), { isError: false, value });
      assert.equal(f.task().records.at(-1).status, expected);
    }
    await run(f, f.exec('read'), { isError: false, value: { status: 'error' } });
    assert.equal(f.task().records.at(-1).status, 'succeeded', 'ordinary data must not be interpreted as OPS metadata');
  });
  await test('thrown and missing results settle records without claiming success', async () => {
    const f = fixture(), e = f.exec(); assert.equal(await f.guard.prepare(e), undefined); assert.equal(f.guard.finalGuard(e), undefined);
    const failure = new Error('synthetic failure'); await assert.rejects(f.guard.execute(e, async () => { throw failure; }), error => error === failure);
    assert.equal(f.task().records.at(-1).status, 'failed'); assert.equal(f.guard.executing.size, 0); assert.equal(f.guard.snapshot('root').task.current.length, 0);
    const missing = f.exec(); assert.equal(await f.guard.prepare(missing), undefined); assert.equal(f.guard.finalGuard(missing), undefined);
    await f.guard.execute(missing, async () => undefined); f.guard.result(missing, undefined);
    assert.equal(f.task().records.at(-1).status, 'unknown');
  });
  await test('cancellation after approval or admission prevents dispatch', async () => {
    const f = fixture(), controller = new AbortController(), e = { ...f.exec('pwsh', { command: 'synthetic command' }), signal: controller.signal };
    await approve(f, e); controller.abort(); assert.equal(f.guard.finalGuard(e).kind, 'deny');
    const later = new AbortController(), second = { ...f.exec(), signal: later.signal }; assert.equal(f.guard.finalGuard(second), undefined); later.abort();
    let started = false; const result = await f.guard.execute(second, async () => { started = true; }); assert.equal(result.isError, true); assert.equal(started, false);
  });
  await test('sensitive dotfiles need approval for native and OPS readers', async () => {
    const f = fixture();
    for (const name of ['.credentials.yaml', 'credentials.json', '.npmrc', '.netrc', '.pypirc', 'id_ed25519', '.env.local']) {
      const target = path.join(dir, name); assert.equal(classify(f.exec('read', { file_path: target }), dir).approval, true);
      assert.equal(classify(f.exec('ops_inspect_local_file', { path: target }), dir).approval, true);
    }
    assert.equal(classify(f.exec('read', { file_path: path.join(dir, 'credentials-guide.md') }), dir).approval, false);
  });
  await test('streamed chunks do not rewrite task state per chunk', async () => {
    const f = fixture(); let saves = 0; f.guard.save = () => { saves++; };
    for (let i = 0; i < 1000; i++) f.guard.sessionEvent(f.agent.session, { type: 'assistant/chunk', data: { turn: 1 } });
    assert.equal(saves, 0); f.guard.sessionEvent(f.agent.session, { type: 'turn/start', data: { turn: 1 } }); assert.equal(saves, 1);
    f.advance(5000); assert.equal(f.task().elapsedMs, 5000);
  });
  await test('damaged task files survive; save failures prevent dispatch', async () => {
    const file = path.join(dir, 'damaged-tasks.json'); fs.writeFileSync(file, '{broken');
    const guard = new ExecutionGuard({ file }); guard.ready = guard.webReady = true; guard.snapshot('root'); guard.save(); assert.equal(fs.readFileSync(file, 'utf8'), '{broken'); assert.equal(guard.snapshot('root').ready, false);
    const f = fixture(), e = f.exec(); assert.equal(f.guard.finalGuard(e), undefined);
    const badParent = path.join(dir, 'not-a-directory'); fs.writeFileSync(badParent, 'fixture'); f.guard.file = path.join(badParent, 'tasks.json'); f.guard.persist = true;
    let started = false; const result = await f.guard.execute(e, async () => { started = true; }); assert.equal(result.isError, true); assert.equal(started, false); assert(f.guard.error);
  });
  await test('delivery checks distinguish user launch, observed prompts and signature evidence', async () => {
    const prompt = behaviorPrompt(fixture().task(), true);
    assert(prompt.includes('double-click or shortcut')); assert(prompt.includes('ordinary user privileges')); assert(prompt.includes('remains unverified'));
    assert(prompt.includes('signature status actually checked')); assert(prompt.includes('does not guarantee SmartScreen')); assert(prompt.includes('without explicit user authorization'));
  });
  await test('old children remain bound to their original task after a new parent task begins', async () => {
    const f = fixture(), child = { ...f.agent, session: { id: 'old-child', header: { origin: 'subagent', parentSession: 'root' } } };
    const original = f.guard.attach(child.session); f.guard.sessionEvent(f.agent.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    assert.equal(original.state, 'completed'); f.guard.userInput(f.agent, { source: { kind: 'user' } }); assert.notEqual(f.task().id, original.id);
    assert.equal(f.guard.observeAgent(child).id, original.id); assert.equal((await f.guard.prepare(f.exec('read', { file_path: path.join(dir, 'old') }, child))).kind, 'deny');
  });
  await test('HTTP writes require loopback Origin and instance token; stale tasks and oversized requests fail', async () => {
    const f = fixture();
    async function request(headers, body) { const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: '/api/loop-guard/task-action', headers: { host: 'localhost:1234', 'content-type': 'application/json', ...headers } }); let value; const res = { setHeader() {}, end(text) { value = { status: this.statusCode, body: JSON.parse(text) }; } }; await f.guard.handle(req, res); return value; }
    const input = { action: 'stop', sessionId: 'root', taskId: f.task().id };
    assert.equal((await request({}, input)).status, 403); assert.equal((await request({ origin: 'http://localhost:1234' }, input)).status, 403);
    const headers = { origin: 'http://localhost:1234', 'x-loop-guard-token': f.guard.security.token };
    assert.equal((await request(headers, { ...input, taskId: 'stale' })).status, 400);
    assert.equal((await request(headers, { ...input, padding: 'x'.repeat(9000) })).status, 400);
    assert.equal((await request(headers, input)).status, 200);
  });
  await test('junction/symlink escape resolves outside workspace before allowing writes', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-outside-'));
    try { fs.symlinkSync(outside, path.join(dir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir'); const f = fixture(); const target = path.join(dir, 'escape', 'file.txt'); assert.equal(classify(f.exec('write', { file_path: target }), dir).approval, true); assert.equal(canonicalPath(target), path.join(outside, 'file.txt')); }
    finally {
      const link = path.resolve(dir, 'escape');
      if (!link.startsWith(path.resolve(dir) + path.sep) || !path.resolve(outside).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(outside).startsWith('dsh-guard-outside-')) throw Error('Unsafe test cleanup');
      fs.rmSync(link, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
    }
  });
  console.log(`PASS ${count} execution behavior scenarios`);
} finally { if (!path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw Error('Unsafe cleanup'); fs.rmSync(dir, { recursive: true, force: true }); }
