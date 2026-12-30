import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { createGuardRuntime } from '../lib/guard-runtime.js';
import { BEHAVIOR_RULES, behaviorPrompt, progressMessageText } from '../lib/behavior-rules.js';
import { RuntimeScope } from '../lib/runtime-scope.js';

const previous=process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;
delete process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;
const hooks=new Map(),routes=new Map(),prompts=new Set(),guards=new Set(),effects=[],bindings=new Set();
const ctx={
  logger:{info(){},warn(){}},
  on(name,callback){const list=hooks.get(name)||new Set();list.add(callback);hooks.set(name,list);return ()=>list.delete(callback);},
  effect(start){effects.push(start());},
  inject(_services,start){const binding={};bindings.add(binding);start(ctx);return ()=>bindings.delete(binding);},
  tools:{guard(callback){guards.add(callback);return ()=>guards.delete(callback);}},
  systemPrompt:{context(value){prompts.add(value);return ()=>prompts.delete(value);}},
  webServer:{register(route){routes.set(route.path,route);return ()=>routes.delete(route.path);}},
};
let runtime;
try {
  runtime=createGuardRuntime(ctx,{persist:0,log:0,cost:0,backgroundHealth:0,progressMinutes:0});
  const required=['behavior','tasks','approvals','jobs','progress','health','persistence','daily','budget','accounting','panel'];
  for(const id of required)assert(id in runtime.modules,'Missing functional module: '+id);
  let ticks=0;runtime.modules.tasks.tick=()=>ticks++;
  runtime.start();
  const hookCount=()=>[...hooks.values()].reduce((sum,list)=>sum+list.size,0);
  const count=hookCount();runtime.start();assert.equal(hookCount(),count);
  assert.equal(prompts.size,1,'Only one required behavior context is registered');
  assert.equal(guards.size,1);assert.equal(routes.size,5);
  const ids=BEHAVIOR_RULES.map(rule=>rule.id);assert.equal(new Set(ids).size,ids.length);
  for(const id of ['scope','reuse','verification','desktop','delivery','followup','facts','language','toolbox'])assert(ids.includes(id));
  const t={state:'running',maxCalls:0,maxMs:60000,calls:2,elapsedMs:1000,records:[],continuity:{total:2,done:1,stalled:true},replyWatch:{checkpoint:{kind:'periodic'}}};
  const text=behaviorPrompt(t,true,'D:/Shared Tools',{platform:'win32',operationApproval:'host'});
  for(const phrase of ['Full tool permission','explicit completion criteria','newest user correction','search GitHub BEFORE','No foreground/focus/raise','ordinary user privileges','SmartScreen','When the user interrupts','Root checklist','Avoid tight polling','默认使用简短中文','search <keywords>'])assert(text.includes(phrase),phrase);
  assert(!text.includes('Keep the original user request and explicit completion criteria.'),'Duplicate continuity instruction removed');
  assert(behaviorPrompt(t,false,'',{progressMinutes:0}).includes('Periodic progress replies are disabled'));
  assert(progressMessageText(t,'report').includes('short visible reply'));
  assert(progressMessageText(t,'resume').includes('original explicitly authorized unfinished task'));
  await pause(300);assert(ticks>0);
  runtime.close();const stopped=ticks;await pause(300);assert.equal(ticks,stopped);
  assert.equal(hookCount(),0);assert.equal(routes.size,0);assert.equal(prompts.size,0);assert.equal(guards.size,0);assert.equal(bindings.size,0);
  runtime.close();

  const failed=createGuardRuntime({...ctx,inject:undefined,systemPrompt:{context(){throw Error('Synthetic behavior context failure');}}},{persist:0,log:0,cost:0,backgroundHealth:0,progressMinutes:0});
  assert.throws(()=>failed.start(),/Synthetic behavior context failure/);
  failed.close();assert.equal(guards.size,0);assert.equal(hookCount(),0);assert.equal(routes.size,0);

  const scope=new RuntimeScope();let rebind,closeService,released=0;
  scope.host({inject(_names,callback){rebind=callback;return ()=>{};}}).inject(['jobs'],holder=>holder.effect(()=>()=>released++));
  for(let i=0;i<30;i++) {
    closeService?.();
    rebind({effect(start){closeService=start();}});
    assert(scope.cleanups.length<=3,'Closed service scopes must not accumulate in the parent');
  }
  scope.close();assert.equal(released,30);

  // Keep the module graph acyclic; compatibility exports must not become another runtime layer.
  const lib=fileURLToPath(new URL('../lib/',import.meta.url));const seen=new Set(),active=new Set();
  function check(file){if(seen.has(file))return;assert(!active.has(file),'Module cycle: '+file);active.add(file);
    for(const hit of fs.readFileSync(file,'utf8').matchAll(/(?:from\s*|import\s*\()\s*['"](\.\/[^'"]+\.js)['"]/g))check(path.resolve(path.dirname(file),hit[1]));
    active.delete(file);seen.add(file);
  }
  check(path.join(lib,'index.js'));
  console.log('PASS full module composition, preserved behavior rules, single context, idempotent start/close, owned timers/hooks/services and acyclic dependencies');
} finally {
  runtime?.close();for(const dispose of effects.reverse())dispose?.();
  if(previous===undefined)delete process.env.DSH_LOOP_GUARD_EXECUTION_GUARD;else process.env.DSH_LOOP_GUARD_EXECUTION_GUARD=previous;
}
