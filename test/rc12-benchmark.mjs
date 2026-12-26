import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const previous = process.argv[2];
if (!previous) throw Error('Pass an extracted rc.11 package directory');
async function measure(folder, history) {
  const version = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'))).version;
  const lib = file => import(pathToFileURL(path.resolve(folder, 'lib', file)).href);
  const { ExecutionGuard } = await lib('execution-guard.js');
  const { DailyLedger } = await lib('daily-features.js');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-storage-'));
  const write = fs.writeFileSync;
  let now = 0;
  const at = Date.UTC(2026, 11, 25, 1);
  const guardOptions = { persist: true, file: path.join(work, 'tasks.json'), progressMinutes: 0, maxMs: 7200000, wall: () => at + now, now: () => now };
  const dailyOptions = { persist: true, file: path.join(work, 'daily.json'), now: () => at + now, timeZone: 'Asia/Shanghai' };
  const stats = { version, history, tasks: { writes: 0, bytes: 0 }, daily: { writes: 0, bytes: 0 } };
  try {
    const template = new ExecutionGuard({ persist: false, now: () => 0 }).newTask('template');
    const tasks = Array.from({ length: history }, (_, i) => ({ ...template, id: 'id-' + i, root: 'old-' + i, state: 'completed',
      members: ['old-' + i], records: Array.from({ length: 40 }, (_, j) => ({ tool: 'read', category: 'read', session: 'old-' + i, at, durationMs: 42, callId: 'sample-' + j, status: 'succeeded' })) }));
    write(guardOptions.file, JSON.stringify({ version: 1, tasks }));
    const base = new DailyLedger({ ...dailyOptions, persist: false });
    for (let i = 0; i < history * 4; i++) base.record({ id: 'old-' + i, input: 1000, output: 50, seq: 1 });
    write(dailyOptions.file, JSON.stringify(base.state));
    const g = new ExecutionGuard(guardOptions), daily = new DailyLedger(dailyOptions);
    const a = { session: { id: 'live' }, cancel() {} };
    g.ready = g.webReady = true;
    const times = [];
    fs.writeFileSync = (file, data, ...opts) => {
      if (typeof file === 'string' && path.dirname(file) === work) {
        const meter = path.basename(file).startsWith('tasks') ? stats.tasks : stats.daily;
        meter.writes++; meter.bytes += Buffer.byteLength(data);
      }
      return write(file, data, ...opts);
    };
    g.userInput(a, { source: { kind: 'user' } });
    g.preStep({ agent: a, turn: 1, step: 1 });
    for (let i = 1; i <= 80; i++) {
      const start = performance.now();
      now += 1500;
      const exec = { agent: a, name: 'job_list', arguments: {}, callId: 'c' + i };
      assert.equal(g.finalGuard(exec), undefined);
      const result = await g.execute(exec, async () => ({ isError: false, content: [{ type: 'text', text: String(i) }] }));
      g.result(exec, result);
      daily.record({ id: 'live', seq: i, input: 100, output: 5 });
      g.tick();
      times.push(performance.now() - start);
      if (i % 10 === 0) await delay(1);
    }
    g.sessionEvent(a.session, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    daily.flush?.();
    stats.p95ms = Number(times.sort((a,b) => a-b)[75].toFixed(2));
    const check = new ExecutionGuard(guardOptions);
    assert.equal(check.current('live').state, 'completed');
    assert.equal(check.current('live').calls, 80); assert.equal(check.tasks.size, history + 1);
    assert.equal(new DailyLedger(dailyOptions).snapshot().totalInput, history * 4000 + 8000);
    return stats;
  } finally {
    fs.writeFileSync = write;
    fs.rmSync(work, { force: true, recursive: true });
  }
}
for (const history of [0, 100]) {
  const before = await measure(previous, history);
  const after = await measure(root, history);
  assert.match(before.version, /rc\.11$/); assert.match(after.version, /rc\.12$/);
  console.log(JSON.stringify({ before, after }));
  if (history) for (const key of ['tasks', 'daily']) assert(after[key].bytes < 0.5 * before[key].bytes);
}
