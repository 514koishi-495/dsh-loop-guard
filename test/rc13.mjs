import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { DailyLedger } from '../lib/daily-features.js';

const user = { source: { kind: 'user' } };
const agent = id => ({ session: { id }, cancel() { this.cancelled = true; } });
function scratch(ctx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-rc13-'));
  ctx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'state.json');
}

for (const kind of ['text-delta', 'block-end', 'reasoning-delta', 'child', 'blank']) {
  test('periodic checkpoint during ' + kind, () => {
    let clock = 0;
    const g = new ExecutionGuard({ now: () => clock, wall: () => clock, messageFactory: m => m });
    g.ready = g.webReady = true;
    const a = agent('root'), t = g.newTask('root');
    g.preStep({agent:a, turn:1}); t.continuity.changes++;
    const child = agent('child'); child.session.header = { origin: 'subagent', parentSession: 'root' };
    g.attach(child.session);
    const chunk = kind === 'block-end' ? { type: kind, block:{ type:'text', text:'writing' } } :
      { type: kind === 'reasoning-delta' ? kind : 'text-delta', text: kind === 'blank' ? ' ' : 'writing' };
    const stream = () => g.progressWatch.stream(kind === 'child' ? child : a, { type:'chunk', turn:1, chunk });
    clock = 599900; stream(); clock = 600000; g.tick();
    if (!['text-delta', 'block-end'].includes(kind)) return assert.equal(a.cancelled, true);
    assert(!a.cancelled); assert.equal(t.replyWatch.checkpoint, null);
    assert.equal(t.replyWatch.nextReportElapsed, 1200000);
    clock = 1710000; stream(); g.tick();
    assert.equal(t.replyWatch.checkpoint.kind, 'final');
    clock = 1800000; g.tick(); assert(!['running','waiting-approval'].includes(t.state));
  });
}

function jobs(ctx, legacy = false) {
  const file = scratch(ctx);
  const before = new ExecutionGuard({file});
  const t = before.newTask('main');
  const job = { id:'x', owner:'main', verified:true, status:'running', callId:'c', ...(legacy ? {} : { startedAt:123 }) };
  t.jobs.push(job); before.save();
  const g = new ExecutionGuard({file}); g.ready = g.webReady = true;
  const view = { id:'x', owner:'main', status:'running', startedAt:123 }, kills = [];
  g.jobs = { get:() => view, kill(id, owner) { kills.push([id,owner]); view.status = 'stopping'; return 'requested'; } };
  const current = g.current('main');
  const action = (action, extra) => g.action({ action, taskId:t.id, sessionId:'main', jobId:'x', owner:'main', confirmed:true, ...extra });
  const state = () => g.snapshot('main').task.jobs[0];
  return {file, g, current, view, kills, action, state};
}

for (const legacy of [false, true]) test('only an explicit root request stops a rechecked surviving job, legacy=' + legacy, ctx => {
  const {file,g,current,view,kills,action,state} = jobs(ctx, legacy);
  g.tick(); assert.equal(current.state,'stopped'); assert.equal(kills.length,0);
  assert(state().canStop); assert(g.recoveryBlock(current));
  current.members.add('child'); g.sessions.set('child',current.id);
  assert.equal(g.snapshot('child').task.jobs[0].canStop,false);
  for (const patch of [{sessionId:'child'}, {taskId:'old'}, {owner:'foreign'}, {jobId:'old'}, {confirmed:false}])
    assert.throws(() => action('stop-job',patch));
  assert.equal(kills.length,0);
  action('refresh-jobs'); action('stop-job'); assert.deepEqual(kills,[['x','main']]);
  assert.equal(state().status,'stopping'); assert.throws(() => action('stop-job')); assert.equal(kills.length,1);
  assert(g.recoveryBlock(current));
  view.status = 'killed'; action('refresh-jobs');
  assert.equal(state().status,'killed'); assert.equal(g.recoveryBlock(current),'');
  assert.equal(new ExecutionGuard({file}).current('main').jobs[0].status,'killed');
});
for (const changed of [{owner:'other'}, {id:'other'}, {startedAt:999}, {status:'completed'}, {status:'unknown'}]) {
  test('stale job stop refused on ' + JSON.stringify(changed), ctx => {
    const {g,view,kills,action,state} = jobs(ctx); g.tick(); Object.assign(view,changed);
    assert.throws(() => action('stop-job')); assert.equal(kills.length,0);
    action('refresh-jobs'); assert(!state().canStop);
    assert.equal(state().status, changed.status === 'completed' ? 'completed' : 'unknown');
  });
}
test('missing provider, failed kill and synchronous settlement', ctx => {
  const {g,current,kills,action,state} = jobs(ctx); const service = g.jobs;
  g.jobs = null; action('refresh-jobs'); assert.equal(state().status,'unknown');
  assert.throws(() => action('stop-job')); assert.equal(kills.length,0);
  g.jobs = service; service.kill = () => { throw Error('unavailable'); };
  assert.throws(() => action('stop-job')); assert(g.recoveryBlock(current));
  service.kill = () => g.sessionEvent({id:'main'}, {type:'job/settled',data:{jobId:'x', owner:'main', toolCall:{callId:'c'}, producerReported:true, status:'killed'}});
  action('refresh-jobs'); action('stop-job'); assert.equal(state().status,'killed');
});
test('invalid persisted daily limits pause protection and preserve evidence', ctx => {
  const file = scratch(ctx);
  for (const limit of ['500',null,-1,1.5,1e15+1,true,{}]) {
    const data = JSON.stringify({version:1, limit, days:{}});
    fs.writeFileSync(file,data);
    const ledger = new DailyLedger({file}); assert(ledger.error,JSON.stringify(limit));
    assert.throws(() => ledger.setLimit(1)); ledger.record({id:'a',seq:1,input:600}); ledger.flush();
    assert.equal(fs.readFileSync(file,'utf8'),data);
  }
  for (const limit of [undefined,0,500,1e15]) {
    fs.writeFileSync(file,JSON.stringify({version:1,limit,days:{}}));
    const ledger = new DailyLedger({file}); assert(!ledger.error);
    ledger.record({id:'a',seq:1,input:600}); assert.equal(ledger.tripped(),limit===500);
  }
});
test('idle after turn end retains history only, stale disposal cannot detach a replacement', ctx => {
  const g = new ExecutionGuard(), events = {};
  g.bind({ on(name,fn){ events[name]=fn; }, effect(fn){ ctx.after(fn()); }, tools:{guard(){}}, systemPrompt:{context(){}} });
  g.webReady = true;
  for(let i=0;i<300;i++){
    const a=agent('owner'+i); g.userInput(a,user); assert.equal(g.agents.get(a.session.id),a);
    g.sessionEvent(a.session,{type:'turn/end',data:{reason:{kind:'completed'}}});
    events['agent/status']({agent:a,status:'idle'});
    assert.equal(g.agents.size,0);
  }
  assert.equal(g.tasks.size,200);
  const old=agent('live'), next=agent('live'); g.userInput(old,user); g.preStep({agent:next});
  events['agent/disposed']({agent:old}); assert.equal(g.agents.get('live'),next);
  events['agent/disposed']({agent:next}); assert.equal(g.agents.size,0);
  events['agent/status']({agent:next,status:'idle'}); assert.equal(g.agents.size,0);
});
