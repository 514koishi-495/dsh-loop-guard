import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { BackgroundHealth, BackgroundRequests } from '../lib/background-health.js';

let now = 0, count = 0, settle;
const gate = new BackgroundRequests(() => now);
const pending = gate.run('voice.status', () => { count++; return new Promise(resolve => { settle = resolve; }); });
assert.equal(gate.run('voice.status', () => { throw Error('duplicate'); }), pending);
await Promise.resolve(); assert.equal(count, 1); settle('ok'); assert.equal(await pending, 'ok');
for (let i = 0; i < 8; i++) {
  await assert.rejects(gate.run('voice.status', () => { throw Error('private prompt or credentials'); }), { code: 'REQUEST_FAILED' });
  assert.equal(gate.snapshot().cooling, 1);
  await assert.rejects(gate.run('voice.status', () => { throw Error('must not run'); }), { code: 'COOLDOWN' });
  const until = gate.entries.get('voice.status').until;
  assert.equal(until - now, Math.min(300000, 15000 * 2 ** i)); now = until;
}
assert.equal(await gate.run('voice.status', async () => 1), 1); assert.equal(gate.snapshot().failures, 0);
// Timeout releases the caller, but an ignored abort must never free the operation slot.
let timeoutSignal, late;
const timed = gate.run('stuck', signal => { timeoutSignal = signal; return new Promise(resolve => { late = resolve; }); }, { timeoutMs: 100 });
const rejected = assert.rejects(timed, { code: 'TIMEOUT' });
await new Promise(resolve => setTimeout(resolve, 130)); await rejected;
assert(timeoutSignal.aborted); now += 400000;
assert.equal(gate.run('stuck', () => { throw Error('must not run'); }), timed);
assert.equal(gate.snapshot().inflight, 1); late(1); await new Promise(resolve => setImmediate(resolve));
assert.equal(gate.snapshot().inflight, 0); assert.equal(await gate.run('stuck', async () => 2), 2);
await assert.rejects(gate.run('bad key', async () => 1), { code: 'INVALID_REQUEST' });
// All slots bounded; unload cancels cooperative work and clears ownership.
const full = new BackgroundRequests(), stopped = [];
for (let i = 0; i < 16; i++) stopped.push(full.run('key' + i, signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('abort'))))).catch(e => e.code));
await Promise.resolve(); await assert.rejects(full.run('extra', async () => 0), { code: 'CAPACITY' });
full.close(); assert((await Promise.all(stopped)).every(code => code === 'CLOSED')); assert.equal(full.snapshot().registered, 0);
await assert.rejects(full.run('after', async () => 0), { code: 'CLOSED' }); gate.close();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-health-')), file = path.join(root, 'health.json');
let read = { at: 100000, uptime: 60, rss: 100 * 1048576, heapUsed: 10, heapLimit: 1000, resources: 20, types: { Timeout: 5 }, transcript: 'NEVER_STORE_THIS' };
const notices = [], health = new BackgroundHealth({ file, read: () => read, warn: message => notices.push(message) });
health.sample(); await health.flush();
for (let i = 0; i < 70; i++) { read = { ...read, at: read.at + 60000, uptime: read.uptime + 60 }; health.sample(); }
assert.equal(health.samples.length, 60); assert.equal(health.snapshot().warnings.length, 0);
read = { ...read, uptime: 200000, rss: 2000 * 1048576, resources: 2000 };
for (let i = 0; i < 3; i++) { read.at += 60000; health.sample(); }
assert(health.snapshot().warnings.some(w => w.code === 'MEMORY'));
assert(health.snapshot().warnings.some(w => w.code === 'GROWTH'));
assert(health.snapshot().warnings.some(w => w.code === 'RESOURCES'));
const n = notices.length; health.sample(); assert.equal(notices.length, n);
await health.close(); const stored = fs.readFileSync(file, 'utf8');
assert(stored.length < 20000); assert(!stored.includes('NEVER_STORE_THIS')); assert(!stored.includes('private prompt'));
const restarted = new BackgroundHealth({ file }); assert.equal(restarted.previous.length, 60); await restarted.close();
// Corruption or disk failure must not affect task execution protection or erase evidence.
fs.writeFileSync(file, 'invalid evidence'); const corrupt = new BackgroundHealth({ file }); corrupt.sample(); await corrupt.close();
assert(corrupt.snapshot().error); assert.equal(fs.readFileSync(file, 'utf8'), 'invalid evidence');
const unwritable = new BackgroundHealth({ file: path.join(file, 'child') }); unwritable.sample(); await unwritable.flush(); assert(unwritable.snapshot().error); await unwritable.close();
const brokenRead = new BackgroundHealth({ persist: false, read: () => { throw Error('private details'); } }); brokenRead.sample(); assert(brokenRead.snapshot().error); await brokenRead.close();
const live = new BackgroundHealth({ persist: false }); live.sample(); assert(live.snapshot().latest.rss > 0); assert(!JSON.stringify(live.snapshot()).includes('csrf')); await live.close();
assert(!path.relative(os.tmpdir(), fs.realpathSync(root)).startsWith('..'));
fs.rmSync(root, { recursive: true, force: true });

// Exercise the actual panel polling effect: failures back off, recovery resumes, unmount aborts.
let clock = 0, loads = 0, effect, cleanup, poll, lastSignal;
const updates = [];
const react = { createElement() { return {}; }, useState(initial) { return [initial, value => updates.push(value)]; }, useEffect(fn) { effect = fn; } };
const sandbox = { Date: class extends Date { static now() { return clock; } }, AbortController,
  window: { setTimeout() { return 1; }, clearTimeout() {}, setInterval(fn) { poll = fn; return 2; }, clearInterval(id) { assert.equal(id, 2); } },
  fetch: async (_, options) => { lastSignal = options.signal; if (++loads <= 2) throw Error('offline'); return { ok: true, json: async () => ({ defaults: { minutes: 10, maxCalls: 30 }, task: null }) }; },
};
vm.createContext(sandbox); vm.runInContext(fs.readFileSync(new URL('../src/task-panel.js', import.meta.url), 'utf8') + '\nglobalThis.panel = createTaskControls;', sandbox);
sandbox.panel(react).TaskControlPanel({ sessionId: 'fixture' }); cleanup = effect();
const drain = () => new Promise(resolve => setImmediate(resolve)); await drain(); assert.equal(loads, 1);
for (clock = 0; clock < 5000; clock += 1000) { await poll(); } assert.equal(loads, 1);
clock = 5000; await poll(); assert.equal(loads, 2);
clock = 14000; await poll(); assert.equal(loads, 2);
clock = 15000; await poll(); assert.equal(loads, 3); assert(updates.includes(''));
clock = 16500; await poll(); assert.equal(loads, 4); cleanup(); assert(lastSignal.aborted);
console.log('PASS bounded sampling, numeric evidence, warnings, corruption, deduplication, timeout, ignored abort, cooldown, recovery and unload');
