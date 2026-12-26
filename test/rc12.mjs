import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { DailyLedger } from '../lib/daily-features.js';
import { BackgroundHealth } from '../lib/background-health.js';
import { ProcessHealth } from '../lib/process-health.js';
import { LedgerStore } from '../lib/ledger-store.js';

const minute = 60000, MB = 1048576;
function workspace(ctx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rc12-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.json');
}
function tasks(ctx) {
  const file = workspace(ctx);
  let clock = 0;
  const opt = { file, now: () => clock, wall: () => clock, maxMs: 120 * minute, progressMinutes: 0 };
  const g = new ExecutionGuard(opt); g.ready = g.webReady = true;
  const a = { session: { id: 'main' }, cancel() {} };
  const add = id => { const t = g.newTask(id); t.running.add(id); return t; };
  const old = add('old'); old.running.clear(); g.stop(old, 'fixture');
  const t = add('main');
  const exec = { agent: a, name: 'job_list', callId: 'demo', arguments: {} };
  return { g, file, opt, t, a, exec, add, tick: time => { clock = time; g.tick(); } };
}
function daily(ctx) {
  const file = workspace(ctx);
  let clock = Date.parse('2026-12-25T15:59:00Z');
  const opt = { file, now: () => clock, timeZone: 'Asia/Shanghai' };
  const d = new DailyLedger(opt);
  d.setLimit(10000);
  for (let i = 0; i < 12; i++) d.record({ id: 'id-' + i, seq: 1, input: 5 });
  d.flush();
  return { d, file, opt, advance: () => { clock += 2 * minute; } };
}

test('reload between admission and execution preserves debits without dispatch or approval', ctx => {
  const { g, opt, file, exec, t } = tasks(ctx);
  const base = fs.readFileSync(file);
  assert.equal(g.finalGuard(exec), undefined);
  assert.deepEqual(fs.readFileSync(file), base);
  const raw = fs.readFileSync(file + '.delta', 'utf8'); assert(!raw.includes('fixture'));
  const after = new ExecutionGuard(opt);
  assert(!after.error); assert.equal(after.current(t.root).calls, 1);
  assert.equal(after.current(t.root).state, 'stopped');
  assert.equal(after.current('old').reason, 'fixture');
  assert.equal(after.pending.size, 0); assert.equal(after.calls.size, 0);
});
test('execution receipts coalesce and an interrupted action is unknown until confirmed', async ctx => {
  const { g, opt, exec, t } = tasks(ctx); g.finalGuard(exec);
  const result = await g.execute(exec, async () => {
    const restarted = new ExecutionGuard(opt);
    assert.equal(restarted.current(t.root).records[0].status, 'unknown');
    return { isError: false, content: [] };
  });
  assert.equal(g.store.stats.updates, 2);
  g.result(exec, result);
  assert.equal(g.store.stats.updates, 3); assert.equal(g.dirty.size, 0);
  assert.equal(new ExecutionGuard(opt).current(t.root).records[0].status, 'succeeded');
});
test('multi-session tick saves one delta, idle ticks do not write, and extension checkpoints all sessions', ctx => {
  const { g, t, add, tick, file, opt } = tasks(ctx);
  for (let i = 0; i < 7; i++) add('other-' + i);
  tick(5000); assert.equal(g.store.stats.updates, 1);
  for (let n = 1; n <= 19; n++) tick(5000 + n * 250);
  assert.equal(g.store.stats.updates, 1);
  g.action({ action: 'extend', taskId: t.id, sessionId: t.root, revision: 0, minutes: 135, maxCalls: 200 });
  assert(!fs.existsSync(file + '.delta'));
  const after = new ExecutionGuard(opt);
  assert.equal(after.current(t.root).maxMs, 135 * minute);
  assert.equal(after.current('other-5').elapsedMs, 9750);
});
test('daily ledger is durable before a turn ends, even with small files and first new day', ctx => {
  const { d, file, opt, advance } = daily(ctx);
  d.record({ id: 'id-1', seq: 2, input: 90, output: 3 });
  const old = fs.readFileSync(file + '.delta');
  const after = new DailyLedger(opt); assert.equal(after.snapshot().totalInput, 150);
  assert.equal(after.record({ id: 'id-1', seq: 2, input: 90 }), false);
  after.setLimit(140); assert(after.tripped()); assert(!fs.existsSync(file + '.delta'));
  // Crash between main rename and delta removal.
  fs.writeFileSync(file + '.delta', old);
  const again = new DailyLedger(opt);
  assert.equal(again.snapshot().limit, 140); assert.equal(again.snapshot().totalInput, 150);
  advance(); again.record({ id: 'id-1', seq: 3, input: 6 });
  const tomorrow = new DailyLedger(opt);
  assert.equal(tomorrow.snapshot().totalInput, 6);
  assert.equal(tomorrow.state.days['2026-12-25'].totalInput, 150);
  const fresh = { ...opt, file: workspace(ctx) };
  const tiny = new DailyLedger(fresh); tiny.setLimit(10);
  tiny.record({ id: 'new', seq: 1, input: 4 });
  assert.equal(new DailyLedger(fresh).snapshot().totalInput, 4);
});
test('budget crossing checkpoints immediately without a duplicate debit on reopen', ctx => {
  const { d, opt, file } = daily(ctx);
  d.record({ id: 'x', seq: 1, input: 10 }); assert(fs.existsSync(file + '.delta'));
  d.record({ id: 'x', seq: 2, input: 9930 }); assert(!fs.existsSync(file + '.delta'));
  const read = new DailyLedger(opt); assert(read.tripped());
  assert.equal(read.record({ id: 'x', seq: 2, input: 9930 }), false);
  assert.equal(read.snapshot().totalInput, 10000);
});
test('many changed daily rows compact safely, cap ranking, preserve totals and special IDs', ctx => {
  const { d, opt } = daily(ctx);
  for (let i = 0; i < 490; i++) d.record({ id: String(i), seq: 1, input: 1 });
  d.record({ id: '__proto__', seq: 1, input: 2 });
  const after = new DailyLedger(opt);
  assert.equal(after.snapshot().totalInput, 552); assert(Object.keys(after.today().rows).length <= 500);
  assert.equal(after.today().rows.__proto__.input, 2); assert(d.store.rows.size <= 32);
});
for (const kind of ['damaged', 'orphan', 'mismatch']) test(kind + ' delta pauses protection and preserves evidence', ctx => {
  const { g, opt, file, exec } = tasks(ctx);
  g.finalGuard(exec);
  if (kind === 'damaged') fs.appendFileSync(file + '.delta', '?');
  if (kind === 'orphan') fs.unlinkSync(file);
  if (kind === 'mismatch') fs.appendFileSync(file, ' ');
  const old = fs.readFileSync(file + '.delta');
  const after = new ExecutionGuard(opt);
  assert(after.loadError); after.save();
  assert.deepEqual(fs.readFileSync(file + '.delta'), old);
});
test('failed incremental writes block dispatch and retain the last valid task and daily checkpoints', ctx => {
  const { g, file, exec } = tasks(ctx);
  const before = fs.readFileSync(file); fs.mkdirSync(file + '.delta');
  assert.equal(g.finalGuard(exec).kind, 'deny'); assert(g.error);
  assert.deepEqual(before, fs.readFileSync(file));
  const usage = daily(ctx);
  fs.mkdirSync(usage.file + '.delta'); usage.d.record({ id: 'x', seq: 1, input: 42 });
  assert(usage.d.error); assert.throws(() => usage.d.setLimit(50));
  assert.equal(usage.d.snapshot().limit, 10000);
});
test('interrupted compaction retains a valid previous delta and never confirms an uncommitted limit', ctx => {
  const { d, file, opt } = daily(ctx);
  d.record({ id: 'x', seq: 3, input: 40 });
  const rename = fs.renameSync;
  try {
    fs.renameSync = (a,b) => { if (b === file) throw Error('test disk busy'); return rename(a,b); };
    assert.throws(() => d.setLimit(700)); assert.equal(d.limit(), 10000);
  } finally { fs.renameSync = rename; }
  const recovered = new DailyLedger(opt);
  assert.equal(recovered.snapshot().totalInput, 100); assert.equal(recovered.limit(), 10000);
});
test('oversized updates checkpoint instead of growing unbounded delta files', ctx => {
  const file = workspace(ctx), store = new LedgerStore(file);
  store.checkpoint({ x: 'a'.repeat(520) });
  store.update([['huge', 'b'.repeat(1024 * 1024)]], () => ({ x: 'ok' }));
  assert.equal(store.rows.size, 0); assert.equal(store.stats.checkpoints, 2);
  assert(!fs.existsSync(file + '.delta'));
});

const group = (mb, handles = 50) => ({ count: 2, rss: mb * MB, handles, arguments: 'DO_NOT_RECORD' });
test('two-day maintenance hint never raises a resource warning, simulated week stays bounded', async () => {
  let at = 0, calls = 0; const notices = [];
  const health = new BackgroundHealth({ persist: false, read: () => ({ at, uptime: at / 1000, rss: 300 * MB }),
    readProcesses: async () => { calls++; return { desktop: group(140), children: group(2) }; }, warn: m => notices.push(m) });
  for (let i = 0; i < 7 * 24 * 60; i++) {
    at = i * minute; health.sample(); await health.processes.pending;
  }
  const view = health.snapshot();
  assert.equal(view.level, 'maintenance'); assert.equal(view.warnings.length, 0); assert.equal(notices.length, 0);
  assert.equal(view.sampleCount, 60); assert.equal(view.processes.sampleCount, 12); assert.equal(calls, 2016);
  assert(!JSON.stringify(view).includes('DO_NOT_RECORD'));
  view.processes.latest.desktop.count = 9; assert.equal(health.snapshot().processes.latest.desktop.count, 2);
  await health.close();
});
test('sustained desktop memory and child handle growth warn, debounce, and reset across wake', async () => {
  let at = 0, heavy = false; const notices = [];
  const health = new BackgroundHealth({ persist: false, read: () => ({ at, uptime: 180000, rss: (heavy ? 600 : 120) * MB }),
    readProcesses: async () => ({ desktop: group(heavy ? 650 : 240), children: group(30, heavy ? 2000 : 130) }),
    warn: m => notices.push(m) });
  for (let i = 0; i <= 16; i++) {
    at = i * minute; heavy = i >= 5; health.sample(); await health.processes.pending;
  }
  const s = health.snapshot();
  assert.equal(s.level, 'warning'); assert.equal(s.maintenance.length, 1);
  for (const code of ['GROWTH', 'desktop_MEMORY', 'children_HANDLES']) assert(s.warnings.some(w => w.code === code));
  assert.equal(notices.length, 3);
  at += 4 * 60 * minute; health.sample(); await health.processes.pending;
  assert.equal(health.snapshot().level, 'maintenance'); assert.equal(health.processes.samples.length, 1);
  await health.close();
});
test('transient high-memory signal and sampling failures are separate from resource alarms', async () => {
  let at = 0, fail = true;
  const h = new BackgroundHealth({ persist: false, read: () => ({ at, uptime: 1 }),
    readProcesses: async () => { if (fail) throw Error('sensitive path'); return { desktop: null, children: group(1900) }; } });
  h.sample(); await h.processes.pending;
  assert.equal(h.snapshot().level, 'partial'); assert(!JSON.stringify(h.snapshot()).includes('sensitive'));
  fail = false;
  for (let i = 1; i <= 3; i++) {
    at += 5 * minute; h.sample(); await h.processes.pending;
    assert.equal(h.snapshot().level, i < 3 ? 'normal' : 'warning');
  }
  at = 1; h.sample(); await h.processes.pending;
  assert.equal(h.snapshot().level, 'normal'); await h.close();
});
test('single process probe, no late results after disposal and no auto-start on unsupported platform', async () => {
  let finish, cancelled = false;
  const m = new ProcessHealth(signal => new Promise(resolve => { finish = resolve; signal.onabort = () => { cancelled = true; }; }));
  const first = m.poll(1);
  assert.equal(m.poll(10 * minute), undefined); m.close();
  finish({ desktop: group(1), children: group(2) }); await first;
  assert(cancelled); assert.equal(m.snapshot().latest, null); assert.equal(m.poll(20 * minute), undefined);
  const none = new ProcessHealth(null); assert.equal(none.poll(1), undefined); assert.equal(none.snapshot().enabled, false);
});
test('a two-hour virtual run with eight persistent sessions stops at the cap and reopens consistently', ctx => {
  const { tick, g, opt, add, t } = tasks(ctx);
  const live = [t, ...Array.from({ length: 7 }, (_, i) => add('live-' + i))];
  for (let i = 1; i <= 120; i++) {
    tick(i * minute);
    if (i % 15 === 0) {
      const read = new ExecutionGuard(opt);
      assert(!read.error);
      for (const x of live) {
        const stored = read.current(x.root);
        assert.equal(stored.elapsedMs, i * minute); assert.equal(stored.state, 'stopped');
        assert(stored.progress.length <= 20);
      }
    }
  }
  for (const x of live) {
    assert.equal(x.state, 'stopping');
    g.sessionEvent({ id: x.root }, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  }
  assert(!g.error); assert(!fs.existsSync(opt.file + '.delta'));
  assert(live.every(x => x.state === 'stopped')); assert.equal(g.dirty.size, 0);
});
