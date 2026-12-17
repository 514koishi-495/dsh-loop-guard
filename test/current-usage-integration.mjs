import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-usage-current-'));
process.env.DSH_LOOP_GUARD_STATE_FILE = path.join(root, 'state.json');
process.env.DSH_LOOP_GUARD_EXECUTION_GUARD = '0';
process.env.DSH_LOOP_GUARD_LOG = '0'; delete process.env.DSH_LOOP_GUARD_NO_PERSIST;
function context() {
  const handlers = new Map(), routes = [];
  return { handlers, routes, ctx: { on(n, f) { const list = handlers.get(n) || []; list.push(f); handlers.set(n, list); }, webServer: { register(r) { routes.push(r); return () => {}; } }, logger: { info() {}, warn() {} } },
    emit(n, ...args) { for (const f of handlers.get(n) || []) f(...args); },
    async get(name) { let result; await routes.find(r => r.path === name).handler({ method: 'GET', url: name + '?sessionId=owner', headers: {} }, { setHeader() {}, end(s) { result = JSON.parse(s); } }); return result; }
  };
}
const normal = { seq: 10, type: 'assistant/message', data: { turn: 1, usage: { inputTokens: 40, outputTokens: 5 } } };
const failed = { seq: 11, type: 'assistant/attempt', data: { turn: 1, stream: [10, 20].map(n => ({ type: 'chunk', time: 1, chunk: { type: 'usage', usage: { inputTokens: n, outputTokens: 3 } } })) } };
const missing = { seq: 12, type: 'assistant/attempt', data: { turn: 1, stream: [] } };
const config = { persist: 1, log: 0, cost: 0, maxTokens: 0, sessionMaxTokens: 0, familyMaxTokens: 0, dailyMaxTokens: 100 };
const owner = { id: 'owner', snapshotEvents: () => [normal, failed, missing] };
try {
  const first = context(); (await import('../lib/index.js?usage-first')).apply(first.ctx, config);
  for (const event of [normal, failed, missing, failed]) first.emit('session/event', owner, event);
  const usage = await first.get('/api/loop-guard/usage');
  assert.equal(usage.session.totalInput, 60); assert.equal(usage.session.output, 8);
  assert.equal(usage.session.modelCalls, 3); assert.equal(usage.coverage.missingUsage, 1);
  assert.equal((await first.get('/api/loop-guard/details')).daily.totalInput, 60);
  first.emit('session/disposed', owner);
  const second = context(); (await import('../lib/index.js?usage-restart')).apply(second.ctx, config);
  second.emit('session/created', owner);
  second.emit('session/event', owner, failed);
  assert.equal((await second.get('/api/loop-guard/usage')).session.totalInput, 60, 'restored attempts cannot be charged again');
  assert.equal((await second.get('/api/loop-guard/details')).daily.totalInput, 60, 'history cannot become new daily spending');
  second.emit('session/event', owner, { seq: 13, type: 'assistant/attempt', data: { turn: 1, stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 50 } } }] } });
  assert.equal((await second.get('/api/loop-guard/usage')).session.totalInput, 110);
  assert.equal((await second.get('/api/loop-guard/details')).daily.tripped, true);
  second.emit('session/disposed', owner);
  console.log('PASS failed-attempt accounting and budgets, cumulative samples counted once, missing usage, persistence and restart/history deduplication');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
