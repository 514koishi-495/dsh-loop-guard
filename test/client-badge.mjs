import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
let declaration;
const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
vm.runInNewContext(source, { window: { __ModuleLoader__: { load(value) { declaration = value; } } }, document: { body: 'body' }, Object, Number });
let seeds;
const jsx = (type, props, key) => ({ type, props, key });
const react = { createElement: (type, props, ...children) => ({ type, props, children }), useState: () => [seeds.shift(), () => {}], useEffect() {} };
const client = declaration.factory(name => name === 'react' ? react : name === 'react-dom' ? { createPortal: (child, target) => ({ type: 'portal', child, target }) } : { jsx, jsxs: jsx });
for (const turn of [0, 4]) {
  const usage = client.readUsage({ ok: true, session: { totalInput: 500, turn }, turn: { total: 200 }, tripped: {} });
  assert.equal(usage.turnNo, turn);
  seeds = [{ sessionId: 'test', data: usage }, false];
  const tree = client.LoopGuardUsageBadge({ sessionId: 'test' });
  assert.equal(tree.type, 'details');
  const text = JSON.stringify(tree);
  if (turn === 4) assert(text.includes('第 4 轮'));else assert(!text.includes('第 0 轮'));
}
console.log('PASS: local turn indicator preserved inside the new expandable budget badge');
const warned = client.readUsage({ ok: true, backgroundWarning: true });
seeds = [{ sessionId: 'test', data: warned }, false];
assert(JSON.stringify(client.LoopGuardUsageBadge({ sessionId: 'test' })).includes('后台健康提醒'));
const approval = client.readUsage({ ok: true, execution: { ready: true, task: { state: 'waiting-approval', pending: 1, approvalKey: 'ticket' } } });
seeds = [{ sessionId: 'test', data: approval }, false];
const pendingTree = JSON.stringify(client.LoopGuardUsageBadge({ sessionId: 'test' }));
assert(pendingTree.includes('查看并审批'));
assert(pendingTree.includes('"type":"portal"'));
console.log('PASS: pending approvals have a separate body portal notice while details are closed');
