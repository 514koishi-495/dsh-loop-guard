import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-health-'));
const probe = String.raw`
  import assert from 'node:assert/strict';
  const { apply } = await import(process.env.GUARD_ENTRY);
  const handlers = new Map(), routes = [], disposers = []; let guard;
  const ctx = { on(name, fn) { const list = handlers.get(name) || []; list.push(fn); handlers.set(name, list); },
    logger: { info() {}, warn() {} }, effect(start) { const dispose = start(); if (dispose) disposers.push(dispose); },
    tools: { guard(fn) { guard = fn; return () => {}; } }, systemPrompt: { context() { return () => {}; } },
    webServer: { register(route) { routes.push(route); return () => {}; } } };
  apply(ctx, { persist: 1, log: 0, cost: 0 });
  const agent = { session: { id: 'synthetic-health-session' }, cancel() {} };
  const emit = (name, ...args) => { for (const f of handlers.get(name) || []) f(...args); };
  emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } });
  const decision = await handlers.get('agent/pre-step')[0]({ agent, turn: 1 }, async () => ({ kind: 'enter', messages: [] }));
  const healthy = process.env.EXPECT_HEALTHY === '1';
  assert.equal(decision.kind, healthy ? 'enter' : 'reject');
  const verdict = guard({ agent, name: 'read', arguments: { file_path: process.env.SYNTHETIC_TARGET }, callId: 'probe' });
  assert.equal(verdict?.kind, healthy ? undefined : 'deny');
  let state; routes.find(r => r.path === '/api/loop-guard/execution').handler(
    { method: 'GET', url: '/api/loop-guard/execution?sessionId=' + agent.session.id, headers: {} },
    { setHeader() {}, end(text) { state = JSON.parse(text); } });
  assert.equal(state.ready, healthy); if (!healthy) assert(state.error);
  emit('session/event', agent.session, { type: 'assistant/chunk', seq: 1, data: { turn: 1, chunk: { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } } } });
  emit('session/disposed', agent.session);
  for (const dispose of disposers.reverse()) dispose();
`;
try {
  const day = new Date().toLocaleDateString('en-CA');
  const cases = [
    ['missing-ledgers', null, null, true],
    ['token-json', '', '{broken', false],
    ['token-shape', '', '{"version":2,"sessions":[]}', false],
    ['daily-json', '.daily.json', '{broken', false],
    ['daily-shape', '.daily.json', JSON.stringify({ version: 1, days: { [day]: { totalInput: -1, rows: {} } } }), false],
    ['task-json', '.tasks.json', '{broken', false],
    ['task-bom', '.tasks.json', '\uFEFF{"version":1,"tasks":[]}', true],
  ];
  for (const [name, suffix, contents, healthy] of cases) {
    const dir = path.join(root, name); fs.mkdirSync(dir); const state = path.join(dir, 'state.json');
    const damaged = suffix === null ? null : state + suffix; if (damaged) fs.writeFileSync(damaged, contents);
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', env: { ...process.env,
      GUARD_ENTRY: new URL('../lib/index.js', import.meta.url).href, EXPECT_HEALTHY: healthy ? '1' : '0', SYNTHETIC_TARGET: path.join(dir, 'file.txt'),
      DSH_LOOP_GUARD_STATE_FILE: state, DSH_LOOP_GUARD_LOG_FILE: path.join(dir, 'guard.log'), DSH_LOOP_GUARD_PERSIST: '1', DSH_LOOP_GUARD_EXECUTION_GUARD: '1',
    } });
    assert.equal(child.status, 0, name + ': ' + child.stdout + child.stderr);
    if (!healthy) assert.equal(fs.readFileSync(damaged, 'utf8'), contents, name + ' must retain damaged bytes');
  }
  console.log('PASS damaged token/daily/task ledgers block execution without overwriting evidence; missing ledgers and task BOM remain supported');
} finally {
  if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith('dsh-guard-health-')) throw Error('Unsafe cleanup');
  fs.rmSync(root, { recursive: true, force: true });
}
