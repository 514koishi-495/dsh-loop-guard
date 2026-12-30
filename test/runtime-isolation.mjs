// Public plugin behavior across concurrent mounts and service failure/unload.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { apply } from '../lib/index.js';

const previous = process.env.DSH_LOOP_GUARD_STATE_FILE;
const previousMode = process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;
const previousNoPersist = process.env.DSH_LOOP_GUARD_NO_PERSIST;
delete process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-runtime-isolation-'));
const instances = [];
function mount(config = {}, { injected = false, failAt = 0 } = {}) {
  const handlers = new Map(), routes = new Map(), disposers = [];
  let registrations = 0, finalGuard;
  const ctx = {
    logger: { info() {}, warn() {} },
    on(name, handler) { const list = handlers.get(name) || []; list.push(handler); handlers.set(name, list); },
    effect(start) { const dispose = start(); if (typeof dispose === 'function') disposers.push(dispose); },
    tools: { guard(handler) { finalGuard = handler; return () => {}; } },
    systemPrompt: { context() { return () => {}; } },
    webServer: { register(route) {
      if (++registrations === failAt) throw Error('Synthetic route failure');
      routes.set(route.path, route.handler);
      return () => routes.delete(route.path);
    } },
  };
  if (injected) ctx.inject = (_services, callback) => callback(ctx);
  apply(ctx, { persist: 0, log: 0, cost: 0, backgroundHealth: 0, progressMinutes: 0, ...config });
  const result = {
    routes,
    emit(name, ...args) { for (const handler of handlers.get(name) || []) handler(...args); },
    read(id) {
      let body;
      routes.get('/api/loop-guard/usage')({ method: 'GET', url: '/?sessionId=' + id }, { setHeader() {}, end(text) { body = JSON.parse(text); } });
      return body;
    },
    guard: exec => finalGuard(exec),
    async tool(id) { return handlers.get('tools/pre-execute')[0]({ name: 'read', arguments: { file_path: 'same-file' }, agent: { session: { id } } }, async () => undefined); },
    close() { for (const dispose of disposers.splice(0).reverse()) dispose(); },
  };
  instances.push(result);
  return result;
}
const usage = (inputTokens, seq = 1) => ({ type: 'assistant/message', seq, data: { turn: 1, usage: { inputTokens } } });
try {
  const first = mount({ executionGuard: 0, cost: 1, maxTokens: 100, strictBudget: 1 });
  const second = mount({ executionGuard: 0, cost: 0, maxTokens: 1000, strictBudget: 1 });
  const session = { id: 'same-session' };
  first.emit('session/event', session, usage(120));
  second.emit('session/event', session, usage(30));
  assert.equal(first.read(session.id).session.totalInput, 120);
  assert.equal(second.read(session.id).session.totalInput, 30);
  assert(first.read(session.id).cost);
  assert(!second.read(session.id).cost);
  assert.equal((await first.tool(session.id)).info.code, 'LOOP_GUARD_BUDGET_EXHAUSTED');
  assert.equal(await second.tool(session.id), undefined);

  for (const injected of [false, true]) {
    const broken = mount({ executionGuard: 1 }, { injected, failAt: 3 });
    assert.equal(broken.routes.size, 0, 'Partial route installation must be completely removed');
    assert.equal(broken.guard({ agent: { session: { id: 'unready' } }, name: 'read', arguments: {} }).kind, 'deny');
    broken.close();
    const healthy = mount({ executionGuard: 1 }, { injected });
    assert.equal(healthy.routes.size, 5);
    healthy.close();
    assert.equal(healthy.routes.size, 0);
  }

  delete process.env.DSH_LOOP_GUARD_NO_PERSIST;
  const fileA = path.join(fixture, 'a.json'), fileB = path.join(fixture, 'b.json');
  process.env.DSH_LOOP_GUARD_STATE_FILE = fileA;
  const writerA = mount({ executionGuard: 0, persist: 1 });
  process.env.DSH_LOOP_GUARD_STATE_FILE = fileB;
  const writerB = mount({ executionGuard: 0, persist: 1 });
  writerA.emit('session/event', session, usage(13));
  writerB.emit('session/event', session, usage(31));
  writerB.close();
  writerA.emit('session/event', session, usage(17, 2));
  writerA.close();
  assert.equal(JSON.parse(fs.readFileSync(fileA)).sessions[session.id].totalInput, 30);
  assert.equal(JSON.parse(fs.readFileSync(fileB)).sessions[session.id].totalInput, 31);
  console.log('PASS independent mounts, cost/config/loop state, isolated persistence and partial route cleanup in direct/injected hosts');
} finally {
  for (const instance of instances.reverse()) instance.close();
  if (previous === undefined) delete process.env.DSH_LOOP_GUARD_STATE_FILE;
  else process.env.DSH_LOOP_GUARD_STATE_FILE = previous;
  if (previousMode === undefined) delete process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;
  else process.env.DSH_LOOP_GUARD_EXECUTION_GUARD = previousMode;
  if (previousNoPersist === undefined) delete process.env.DSH_LOOP_GUARD_NO_PERSIST;
  else process.env.DSH_LOOP_GUARD_NO_PERSIST = previousNoPersist;
  if (path.dirname(path.resolve(fixture)) !== path.resolve(os.tmpdir()) || !path.basename(fixture).startsWith('guard-runtime-isolation-')) throw Error('Unsafe fixture cleanup');
  fs.rmSync(fixture, { recursive: true, force: true });
}
