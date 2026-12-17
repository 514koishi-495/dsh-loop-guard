import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DSH_LOOP_GUARD_NO_PERSIST = '1'; process.env.DSH_LOOP_GUARD_LOG = '0';
const { apply } = await import('../lib/index.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-loop-current-'));
const disposers = [], events = new Map(), routes = []; let guard;
const emit = (n, ...args) => { for (const fn of events.get(n) || []) fn(...args); };
apply({ on(n, fn) { const list = events.get(n) || []; list.push(fn); events.set(n, list); },
  effect(start) { const stop = start(); if (stop) disposers.push(stop); }, logger: { info() {}, warn() {} },
  tools: { guard(fn) { guard = fn; return () => {}; } }, systemPrompt: { context() { return () => {}; } },
  webServer: { register(route) { routes.push(route); return () => {}; } },
}, { persist: 0, cost: 0, log: 0, backgroundHealth: 0, taskMaxCalls: 100, readRepeatLimit: 2, repeatLimit: 2, skeletonLimit: 1, sameErrorLimit: 2, maxTokens: 0, sessionMaxTokens: 0, familyMaxTokens: 0, workspace: root });
let serial = 0;
const agent = id => { const a = { session: { id, header: { cwd: root } }, cancel() {} }; emit('agent/inbox/inserted', { agent: a, message: { source: { kind: 'user' } } }); return a; };
const call = (a, name, args) => ({ agent: a, name, arguments: args, callId: String(++serial), token: Symbol(), signal: new AbortController().signal });
try {
  const file = path.join(root, 'read.txt'); fs.writeFileSync(file, 'old');
  const reader = agent('version-aware');
  assert.equal(guard(call(reader, 'read', { file_path: file })), undefined);
  assert.equal(guard(call(reader, 'read', { file_path: file })), undefined);
  fs.writeFileSync(file, 'new content with a different size');
  assert.equal(guard(call(reader, 'read', { file_path: file })), undefined, 'changed file is new evidence');
  const paging = agent('pagination');
  for (let offset = 1; offset <= 12; offset++) assert.equal(guard(call(paging, 'read', { file_path: file, offset, limit: 1 })), undefined, 'distinct read windows must not trip the parameter skeleton');
  const polling = agent('job-polling');
  for (let i = 0; i < 12; i++) assert.equal(guard(call(polling, 'job_output', { job_id: 'owned-job' })), undefined, 'job polling still consumes allowance but is not a call loop');
  const errors = agent('native-results');
  const failure = { isError: true, content: [{ type: 'text', text: 'fixture missing file' }], error: { info: { name: 'FsError', code: 'FS_NOT_FOUND' } } };
  emit('tools/result', { agent: errors, name: 'read', callId: 'reused' }, failure);
  emit('session/event', errors.session, { seq: 1, type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'reused', ...failure }, error: failure.error.info } });
  assert.equal(guard(call(errors, 'read', { file_path: file })), undefined, 'native and durable receipts must not count the same failure twice');
  emit('tools/result', { agent: errors, name: 'read', callId: 'reused' }, failure);
  assert.equal(guard(call(errors, 'get_goal', {})), undefined, 'a distinct diagnostic tool remains usable');
  assert.equal(guard(call(errors, 'read', { file_path: file })).info.code, 'LOOP_GUARD_SAME_ERROR', 'provider call ID reuse must still count the next real failure');
  let details; routes.find(r => r.path === '/api/loop-guard/details').handler({ method: 'GET', url: '/api/loop-guard/details?sessionId=native-results', headers: {} }, { setHeader() {}, end(s) { details = JSON.parse(s); } });
  assert.deepEqual(details.notices.at(-1).evidence, { observed: 2, limit: 2 });
  console.log('PASS changed-file rereads, pagination, bounded status polling, current native errors, durable receipt deduplication and numeric denial evidence');
} finally { for (const stop of disposers.reverse()) stop(); fs.rmSync(root, { recursive: true, force: true }); }
