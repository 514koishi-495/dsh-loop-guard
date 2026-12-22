import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { usageOfEvent, observeAttempt } from '../lib/usage-events.js';
import { classifyPatch, classify, approvalPreview, behaviorPrompt } from '../lib/execution-policy.js';
import { ExecutionGuard } from '../lib/execution-guard.js';

const sample = n => ({ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: n, outputTokens: n / 2 } } });
const attempt = { type: 'assistant/attempt', seq: 7, data: { turn: 1, stream: [sample(10), sample(30)] } };
assert.equal(usageOfEvent(attempt).inputTokens, 30);
assert.equal(usageOfEvent({ ...attempt, data: { usage: { inputTokens: -1, outputTokens: 0 } } }).inputTokens, 0);
assert.equal(usageOfEvent({ ...attempt, data: { usage: [] } }), undefined);
assert.equal(usageOfEvent({ ...attempt, data: { ...attempt.data, usage: { inputTokens: 40 } } }).inputTokens, 40);
const ledger = { modelCalls: 0 };
assert(observeAttempt(ledger, attempt)); assert(!observeAttempt(ledger, attempt));
assert.equal(ledger.modelCalls, 1);
assert(observeAttempt(ledger, { type: 'assistant/message', seq: 8, data: { stream: [] } }));
assert.equal(ledger.missingUsage, 1);
const restored = JSON.parse(JSON.stringify(ledger)); assert(!observeAttempt(restored, attempt));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-current-'));
try {
  const exec = { agent: { session: { header: { cwd: root } } }, arguments: { input: 'redacted patch body' } };
  assert.equal(classify({ name: 'read_image', arguments: { file_path: path.join(root, 'image.png') } }, root).approval, false);
  assert.equal(classify({ name: 'read', host: { id: 'remote' }, arguments: { file_path: path.join(root, 'file') } }, root).approval, true);
  const policy = ops => classifyPatch(exec, root, () => ops);
  assert.equal(policy([{ kind: 'add', path: 'new.txt' }, { kind: 'update', path: 'other.txt' }]).approval, false);
  for (const op of [{ kind: 'delete', path: 'old.txt' }, { kind: 'update', path: 'a', moveTo: 'b' }, { kind: 'add', path: '../outside' }, { kind: 'update', path: '.env' }]) assert.equal(policy([op]).approval, true);
  assert.equal(policy([{ kind: 'update', path: 'a', moveTo: 'b' }]).changes.length, 2);
  assert.equal(classifyPatch(exec, root, () => { throw Error('bad patch'); }).approval, true);
  assert.equal(classifyPatch(exec, root, null).approval, true);
  assert.equal(classifyPatch({ ...exec, agent: { session: {} } }, root, () => [{ kind: 'add', path: 'relative' }]).approval, true);
  const privateArgs = approvalPreview({ input: 'private patch body', command: 'private command', code: 'private code' });
  assert(!JSON.stringify(privateArgs).includes('private'));
  const file = path.join(root, 'tasks.json'); let clock = 0;
  const guard = new ExecutionGuard({ file, maxCalls: 30, now: () => clock, wall: () => clock });
  const t = guard.newTask('owner'); const stamp = fs.statSync(file).mtimeMs;
  clock = 60000; guard.save(); assert.equal(fs.statSync(file).mtimeMs, stamp, 'unchanged state must not rewrite the ledger');
  guard.calls.set('call', { task: t.id, token: Symbol('call') });
  guard.agents.set('owner', { cancel() {} }); guard.stop(t, 'stop');
  assert.equal(guard.calls.size, 0); assert.equal(guard.agents.size, 0);
  assert.equal(guard.snapshot('owner').task.remaining.calls, 30);
  assert(!behaviorPrompt(null, false, '', { platform: 'linux' }).includes('On Windows'));
} finally { fs.rmSync(root, { recursive: true, force: true }); }

// Exercise actual polling with a deterministic scheduler, including page visibility.
let now = 0, seq = 0, calls = 0, fail = false, unresolved, lastSignal;
const timers = new Map(), listeners = new Map(), values = [], errors = [];
const sandbox = {
  AbortController, document: { hidden: false, addEventListener(n, fn) { listeners.set(n, fn); }, removeEventListener(n) { listeners.delete(n); } },
  window: { setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; }, clearTimeout(id) { timers.delete(id); } },
  fetch: async (_url, options) => { calls++; lastSignal = options.signal; if (unresolved) return new Promise((resolve, reject) => { unresolved.resolve = resolve; options.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true }); }); if (fail) throw Error('offline'); return { ok: true, json: async () => ({ calls }) }; },
};
vm.createContext(sandbox); vm.runInContext(fs.readFileSync(new URL('../src/polling.js', import.meta.url), 'utf8') + '\nglobalThis.start = pollJson;', sandbox);
const drain = () => new Promise(resolve => setImmediate(resolve));
async function advance(ms) { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } await drain(); }
const stop = sandbox.start('/fixture', { interval: 1000, onData: value => values.push(value), onError: error => errors.push(error.message) });
await drain(); assert.equal(calls, 1);
sandbox.document.hidden = true; listeners.get('visibilitychange')(); await advance(60000); assert.equal(calls, 1);
sandbox.document.hidden = false; listeners.get('visibilitychange')(); await drain(); assert.equal(calls, 2);
fail = true; await advance(1000); assert.equal(calls, 3); assert.equal(values.length, 2); assert.equal(errors.length, 1);
await advance(1000); assert.equal(calls, 3, 'failure backs off');
fail = false; await advance(5000); assert.equal(calls, 4);
unresolved = {}; await advance(1000); assert.equal(calls, 5); await advance(1000); assert.equal(calls, 5, 'no overlapping request');
await advance(9000); assert(lastSignal.aborted, 'hung request is cancelled');
stop(); assert.equal(listeners.size, 0); assert.equal(timers.size, 0);
const received = [], beforeRefresh = calls; unresolved = {};
const refresh = sandbox.start('/refresh', { interval: 1000, onData: value => received.push(value) });
await drain(); refresh.refresh();
const release = unresolved.resolve; unresolved = null;
release({ ok: true, json: async () => ({ stale: true }) }); await drain();
assert.equal(calls, beforeRefresh + 2); assert.equal(received.length, 1); assert(!received[0].stale, 'pre-action replies cannot overwrite refreshed state'); refresh();
console.log('PASS current usage settlement, deduplication, patch scope and privacy, unchanged persistence, cache release, visibility polling, timeout and cleanup');
