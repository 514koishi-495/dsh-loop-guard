import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
process.env.DSH_LOOP_GUARD_NO_PERSIST = '1'; process.env.DSH_LOOP_GUARD_LOG = '0';
const { apply } = await import('../lib/index.js');
const handlers = new Map(), routes = [], disposers = []; let guard, prompt;
const ctx = { on(n, f) { const list = handlers.get(n) || []; list.push(f); handlers.set(n, list); },
  logger: { info() {}, warn() {} }, effect(start) { const dispose = start(); if (dispose) disposers.push(dispose); },
  tools: { guard(fn) { guard = fn; return () => {}; } }, systemPrompt: { context(p) { prompt = p; return () => {}; } },
  webServer: { register(route) { routes.push(route); return () => {}; } },
};
apply(ctx, { persist: 0, cost: 0, log: 0, maxTokens: 0, sessionMaxTokens: 0, familyMaxTokens: 0, readRepeatLimit: 2, workspace: os.tmpdir(), chinesePreset: 1 });
const agent = { session: { id: 'default-protected' }, status: 'running', cancel() {} };
const emit = (name, ...args) => { for (const f of handlers.get(name) || []) f(...args); };
emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } });
emit('session/event', agent.session, { type: 'turn/start', data: { turn: 1 } });
assert(guard && prompt?.text({ agent }).includes('简短中文')); assert(prompt.text({ agent }).includes('search GitHub'));
assert.equal((await handlers.get('agent/pre-step')[0]({ agent }, async () => ({ kind: 'ok' }))).kind, 'ok');
const e = i => ({ name: 'read', arguments: { file_path: path.join(os.tmpdir(), 'repeated-file') }, callId: String(i), agent, signal: new AbortController().signal });
// Bypass the extensible pre-execute layer entirely: the final guard must still enforce loops.
assert.equal(guard(e(1)), undefined); assert.equal(guard(e(2)), undefined);
for (let i = 3; i < 10; i++) assert.equal(guard(e(i)).kind, 'deny');
const hard = { name: 'pwsh', arguments: { command: 'unsafe' }, callId: 'unapproved', agent, signal: new AbortController().signal }; assert.equal(guard(hard).kind, 'deny');
let body; const route = routes.find(r => r.path === '/api/loop-guard/execution');
route.handler({ method: 'GET', url: '/api/loop-guard/execution?sessionId=' + agent.session.id, headers: {} }, { setHeader() {}, end(text) { body = JSON.parse(text); } });
assert.equal(body.ready, true); assert(body.task.reason); assert.equal(body.task.calls, 2); assert.equal(body.task.state, 'stopping');
assert(body.background.enabled && body.background.latest.rss > 0);
assert.equal(await globalThis[Symbol.for('dsh.loopGuard.state.v1')].background.run('fixture.status', async () => 42), 42);
assert(!body.task.reason.includes('repeated-file')); assert(!body.task.reason.includes('会自动放行'));
assert.equal(globalThis[Symbol.for('dsh.loopGuard.state.v1')].paused(agent.session.id).blocked, true);
const missing = new Map(); apply({ on(n, f) { missing.set(n, f); }, logger: ctx.logger }, { persist: 0, cost: 0 });
const unavailable = await missing.get('tools/pre-execute')({ ...hard, agent: { ...agent, session: { id: 'missing-host' } } }, async () => ({ kind: 'allow' })); assert.equal(unavailable.kind, 'deny');
const roundHandlers = new Map(), roundCtx = { ...ctx, on(n, f) { const list = roundHandlers.get(n) || []; list.push(f); roundHandlers.set(n, list); } };
apply(roundCtx, { persist: 0, cost: 0, log: 0, maxTokens: 100, sessionMaxTokens: 0, familyMaxTokens: 0, backgroundHealth: 0 });
assert.equal(globalThis[Symbol.for('dsh.loopGuard.state.v1')].background, undefined);
const roundAgent = { ...agent, session: { id: 'restored-previous-round' } };
for (const f of roundHandlers.get('session/event')) f(roundAgent.session, { type: 'assistant/chunk', seq: 1, data: { turn: 1, chunk: { type: 'usage', usage: { inputTokens: 101, outputTokens: 0 } } } });
for (const f of roundHandlers.get('agent/inbox/inserted')) f({ agent: roundAgent, message: { source: { kind: 'user' } } });
assert.equal((await roundHandlers.get('agent/pre-step')[0]({ agent: roundAgent, turn: 2 }, async () => ({ kind: 'enter', messages: [] }))).kind, 'enter');
assert.equal((await roundHandlers.get('agent/pre-step')[0]({ agent: roundAgent, turn: 1 }, async () => ({ kind: 'enter', messages: [] }))).kind, 'reject');
for (const dispose of disposers.reverse()) dispose();
console.log('PASS final guard survives pre-execute bypass, no escape after loop, exact approval gate, capability failure closed, keeper pause, prompt and HTTP wiring');
