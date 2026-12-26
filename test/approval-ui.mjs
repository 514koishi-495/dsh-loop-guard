// Browser regression for approvals hidden behind header clipping and transparent skins.
// Uses installed React and Chrome, a real ExecutionGuard, and no model/account/network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { openAsar } from './host-artifact.mjs';
import { ExecutionGuard } from '../lib/execution-guard.js';
import { BackgroundHealth } from '../lib/background-health.js';

const install = process.env.DSH_TEST_INSTALL || process.argv[2];
const chrome = process.env.DSH_TEST_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
if (!install) throw Error('Specify the installed DSH directory.');
const root = fileURLToPath(new URL('..', import.meta.url));
const run = path.join(root, '.acceptance', 'approval-ui-' + Date.now());
fs.mkdirSync(run, { recursive: true });
const artifact = openAsar(path.join(install, 'resources/app.asar'));
const guard = new ExecutionGuard({ persist: false, operationApproval: 'strict', progressMinutes: 0 }); guard.ready = guard.webReady = true;
const agent = { session: { id: 'approval-ui' }, cancel() {} };
guard.userInput(agent, { source: { kind: 'user' } }); guard.preStep({ agent });
let executions = 0, call = 0, pendingWork, cancelled, latestRequest, slowAction = false;
function ask() {
  cancelled = new AbortController();
  const exec = { name: 'guard_probe', arguments: { description: '隔离审批测试' }, agent, callId: String(++call), signal: cancelled.signal };
  pendingWork = guard.prepare(exec).then(async verdict => {
    if (verdict) return verdict;
    const final = guard.finalGuard(exec); if (final) return final;
    const result = await guard.execute(exec, async () => { executions++; return { isError: false, content: [] }; });
    guard.result(exec, result); return result;
  });
  latestRequest = [...guard.pending.values()][0]; assert(latestRequest);
  // A user who notices the request twelve minutes later must still be able to decide.
  latestRequest.at -= 12 * 60000;
}
const html = `<!doctype html><meta charset="utf-8"><title>审批交互验证</title>
<style>body{margin:0;background:repeating-linear-gradient(45deg,#5b235e 0 30px,#273b63 30px 60px);font:14px system-ui;color:#fff}header{height:32px;overflow:hidden;opacity:.5;white-space:nowrap}header [popover],[popover]{background-color:transparent!important}#cover{position:fixed;inset:35px 0 0;z-index:999999;background:#31405d55}button{font:inherit}</style>
<header id="header"><div id="root"></div></header><div id="cover">模拟皮肤、顶部栏裁切及高层遮挡</div>
<script>var records=new Map(),cache=new Map();window.headerClicks=0;header.onclick=()=>headerClicks++;window.__ModuleLoader__={load(d){records.set(d.chunk||d.id,d)}};function take(n){n=n.replace('./','');n=({'react':'client.react.js','react-dom':'client.react-dom.js','react-dom/client':'client.react-dom-client.js','react/jsx-runtime':'client.react-jsx-runtime.js'})[n]||n;if(!cache.has(n))cache.set(n,records.get(n).factory(take));return cache.get(n)}</script>
${['client.rolldown-runtime.js','client.react.js','client.react-dom.js','client.react-dom-client.js','client.react-jsx-runtime.js','plugin.js'].map(n => '<script src="/' + n + '"></script>').join('')}
<script>var React=take('react');take('react-dom/client').createRoot(document.getElementById('root')).render(React.createElement(take('dsh-loop-guard').LoopGuardUsageBadge,{sessionId:'approval-ui'}));</script>`;
const server = http.createServer(async (req, res) => {
  const route = new URL(req.url, 'http://localhost').pathname;
  if (route === '/api/loop-guard/task-action' && slowAction) {
    slowAction = false;
    // The decision commits but its HTTP response is lost/delayed: never retry it automatically.
    return guard.handle(req, { set statusCode(value) { res.statusCode = value; }, setHeader: (...args) => res.setHeader(...args), end: text => { setTimeout(() => res.end(text), 11000).unref(); } });
  }
  if (route === '/api/loop-guard/execution' || route === '/api/loop-guard/task-action') return guard.handle(req, res);
  if (route === '/api/loop-guard/usage') {
    const snapshot = guard.snapshot(agent.session.id), t = snapshot.task;
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify({ ok: true, execution: { ready: true, replyWatch: snapshot.replyWatch, task: { ...t, pending: t.pending.length, approvalKey: t.pending.map(p => p.id).join(':') } } }));
  }
  if (route === '/api/loop-guard/details') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ csrf: guard.security.token, daily: { limit: 0, ranking: [] } })); }
  if (route === '/favicon.ico') { res.statusCode = 204; return res.end(); }
  if (route === '/') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(html); }
  res.setHeader('content-type', 'text/javascript; charset=utf-8');
  if (route === '/plugin.js') return res.end(fs.readFileSync(path.join(root, 'lib/client.js')));
  try { res.end(artifact.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-react/lib/' + route.slice(1))); }
  catch { res.statusCode = 404; res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const browser = spawn(chrome, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--remote-debugging-port=0', '--user-data-dir=' + path.join(run, 'chrome'), 'about:blank'], { windowsHide: true, stdio: 'ignore' });
let ws, id = 0; const requests = new Map(), errors = [];
const until = async (fn, label, ms = 12000) => { const end = Date.now() + ms; while (Date.now() < end) { const value = await fn(); if (value) return value; await pause(100); } throw Error(label); };
async function cdp(method, params = {}) {
  const key = ++id;
  return new Promise((resolve, reject) => { const timer = setTimeout(() => { requests.delete(key); reject(Error('CDP timeout: ' + method)); }, 12000); requests.set(key, { resolve, reject, timer }); ws.send(JSON.stringify({ id: key, method, params })); });
}
const evaluate = async expression => { const reply = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); if (reply.exceptionDetails) throw Error(JSON.stringify(reply.exceptionDetails)); return reply.result.value; };
async function click(label) {
  const point = await evaluate(`(()=>{const b=[...document.querySelectorAll('button')].find(n=>n.textContent===${JSON.stringify(label)});if(!b||b.disabled)throw Error('Button missing/disabled');b.scrollIntoView({block:'nearest'});const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2; if(!b.contains(document.elementFromPoint(x,y)))throw Error('Button obscured');return {x,y}})()`);
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
}
const has = text => evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
try {
  const active = path.join(run, 'chrome/DevToolsActivePort');
  await until(() => fs.existsSync(active), 'Chrome startup failed');
  const port = fs.readFileSync(active, 'utf8').split('\n')[0];
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  ws = new WebSocket(pages[0].webSocketDebuggerUrl); await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = event => { const message = JSON.parse(event.data); if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails); const pending = requests.get(message.id); if (pending) { requests.delete(message.id); clearTimeout(pending.timer); message.error ? pending.reject(Error(JSON.stringify(message.error))) : pending.resolve(message.result); } };
  await cdp('Runtime.enable'); await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  ask(); await cdp('Page.navigate', { url: origin });
  await until(() => has('查看并审批'), 'Collapsed approvals must produce a visible notice');
  const notice = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'approval-notice.png'), Buffer.from(notice.data, 'base64'));
  await click('查看并审批');
  await until(() => has('批准这一次'), 'Review must open the approval panel');
  assert.equal(await evaluate(`getComputedStyle(document.querySelector('.dsh-loop-guard-panel')).backgroundColor`), 'rgb(255, 255, 255)');
  assert.equal(await evaluate(`document.querySelector('.dsh-loop-guard-panel').parentElement===document.body`), true);
  assert.equal(await evaluate(`document.querySelector('[aria-label="待批准 · guard_probe"]').getBoundingClientRect().bottom < innerHeight`), true, 'Approval buttons must appear before health and task settings');
  const shot = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'approval-desktop.png'), Buffer.from(shot.data, 'base64'));
  await click('批准这一次'); await pendingWork; assert.equal(executions, 1);
  await until(async () => !(await has('批准这一次')), 'Decided approval must disappear');
  assert.equal(await evaluate('headerClicks'), 0, 'Portal clicks must not reach session header handlers');
  await click('关闭'); await until(async () => !(await evaluate(`!!document.querySelector('.dsh-loop-guard-panel')`)), 'Close must work after moving panel into a portal');
  await until(async () => !(await evaluate(`document.querySelector('.dsh-loop-guard-details').open`)), 'Details state must follow close');
  ask(); await until(() => has('查看并审批'), 'A later approval must prompt again');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 820, deviceScaleFactor: 1, mobile: false });
  await click('查看并审批'); await until(() => has('批准这一次'), 'Mobile review must open');
  const mobile = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'approval-mobile.png'), Buffer.from(mobile.data, 'base64'));
  cancelled.abort(); await pendingWork;
  await until(async () => !(await has('批准这一次')), 'Cancelled approval must not retain old actionable buttons');
  assert.throws(() => guard.action({ action: 'approve', sessionId: agent.session.id, taskId: latestRequest.task, requestId: latestRequest.id, fingerprint: latestRequest.hash }), /已取消/);
  assert.equal(executions, 1, 'Cancelled approval cannot execute');
  ask(); await until(() => has('批准这一次'), 'Open panel must receive new approvals'); await click('拒绝'); await pendingWork; assert.equal(executions, 1);
  await until(async () => !(await has('批准这一次')), 'Rejected approval must disappear');
  slowAction = true; ask(); await until(() => has('批准这一次'), 'Delayed-response request must appear');
  await click('批准这一次'); await pendingWork; assert.equal(executions, 2);
  await until(() => has('提交响应超时'), 'Delayed HTTP response must explain uncertainty and refresh state', 15000);
  assert.equal(await has('批准这一次'), false, 'Committed decision must not leave an old approval button after response timeout');
  await click('刷新审批状态'); await until(async () => !(await has('提交响应超时')), 'Manual refresh must clear the old submission error');
  assert.equal(executions, 2, 'Response timeout must not retry the approved operation');
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await until(async () => (await evaluate(`getComputedStyle(document.querySelector('.dsh-loop-guard-panel')).backgroundColor`)) === 'rgb(18, 18, 18)', 'Dark mode must retain an opaque background');
  guard.operationApproval = 'host'; guard.maxCalls = 0; guard.progressWatch.limitMs = 600000;
  guard.action({ action: 'extend', sessionId: agent.session.id, taskId: guard.current(agent.session.id).id, revision: guard.current(agent.session.id).revision, minutes: 30, maxCalls: 0, workspace: '' });
  await evaluate(`window.dispatchEvent(new Event('loopguard:changed'))`);
  await until(() => has('自主执行 · 沿用 DSH 权限'), 'Autonomous mode must show host permissions');
  assert(await has('每 10 分钟检查进展'));
  assert(await has('不按工具次数打断'));
  const autonomous = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'autonomous-panel.png'), Buffer.from(autonomous.data, 'base64'));
  await click('关闭');
  const task = guard.current(agent.session.id);
  guard.sessionEvent(agent.session, { type: 'user/message', seq: 1, data: { id: 'initial', source: { kind: 'user' }, content: [{ type: 'text', text: '目标：验证排序\n验收标准：通过用例' }] } });
  guard.sessionEvent(agent.session, { type: 'todo/write', seq: 2, data: { todos: [{ status: 'completed', content: '已修正排序' }, { status: 'pending', content: '补充边界测试' }] } });
  guard.progressWatch.localReport(task, '本周期未观察到新的完成记录。');
  await until(() => has('本地进展记录'), 'Local progress must be visible without a model');
  guard.progressWatch.begin(task);
  await until(() => has('任务进展回复'), 'Unavailable automatic reply must have a visible factual fallback');
  const fallback = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'progress-fallback.png'), Buffer.from(fallback.data, 'base64'));
  guard.stop(task, '模拟中断');
  guard.sessionEvent(agent.session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } });
  await click('查看任务状态');
  await until(() => has('下条消息恢复原任务'), 'Recovery must be available on the stopped root');
  await click('下条消息恢复原任务');
  await until(() => has('取消恢复'), 'Arming must not dispatch work');
  assert.equal(task.state, 'stopped');
  for (const value of ['验证排序', '通过用例', '已修正排序', '补充边界测试']) assert(await has(value), value);
  assert(await evaluate("document.querySelector('.dsh-loop-guard-panel').scrollWidth <= document.querySelector('.dsh-loop-guard-panel').clientWidth + 1"));
  const recovery = await cdp('Page.captureScreenshot'); fs.writeFileSync(path.join(run, 'recovery.png'), Buffer.from(recovery.data, 'base64'));
  await click('取消恢复');
  await until(() => has('下条消息恢复原任务'), 'Disarm recovery');
  assert.equal(guard.snapshot(task.root).task.recovery.armed, false);
  const surviving = { id: 'surviving-job', owner: task.root, status: 'running', startedAt: 123 };
  task.jobs.push({ ...surviving, verified: true, callId: 'old-call' });
  let stops = 0;
  guard.jobs = { get: () => surviving, kill(id, owner) {
    assert.equal(id, surviving.id); assert.equal(owner, task.root); stops++; surviving.status = 'stopping';
  } };
  await evaluate("window.dispatchEvent(new Event('loopguard:changed'))");
  await until(() => has('重新核对作业'), 'Stopped task must allow job reconciliation');
  await click('重新核对作业'); await until(() => has('停止该作业'), 'Verified running job');
  await evaluate("window.confirm = () => false"); await click('停止该作业'); assert.equal(stops,0);
  await evaluate("window.confirm = () => true"); await click('停止该作业');
  await until(() => has('已请求停止，等待确认'), 'Stop is not a settlement');
  assert.equal(stops,1); assert(!(await has('下条消息恢复原任务')));
  surviving.status = 'killed'; await click('重新核对作业');
  await until(() => has('下条消息恢复原任务'), 'Recovery after confirmed settlement');
  assert(!(await has('停止该作业')));
  let sampleTime = Date.now();
  const health = guard.backgroundHealth = new BackgroundHealth({
    persist: false, read: () => ({ at: sampleTime, uptime: 49 * 3600, rss: 256 * 1048576 }),
    readProcesses: async () => ({ desktop: { count: 4, rss: 340 * 1048576, handles: 1400 },
      children: { count: 2, rss: 1800 * 1048576, handles: 260 } })
  });
  health.sample(); await health.processes.pending;
  await evaluate("window.dispatchEvent(new Event('loopguard:changed'))");
  await until(() => has('后台健康 · 维护建议'), 'Maintenance-only status');
  await evaluate("[...document.querySelectorAll('summary')].find(el=>el.innerText.includes('后台健康')).click()");
  await until(() => has('桌面界面组 · 4 个'), 'Desktop counters');
  assert(await has('宿主子进程 · 2 个'));
  for (let i = 0; i < 2; i++) { sampleTime += 300000; health.sample(); await health.processes.pending; }
  await evaluate("window.dispatchEvent(new Event('loopguard:changed'))");
  await until(() => has('宿主子进程工作集连续偏高'), 'Resource warning');
  assert(await has('后台健康 · 资源或采样异常'));
  await evaluate("[...document.querySelectorAll('summary')].find(el=>el.innerText.includes('后台健康')).scrollIntoView({block:'start'})");
  assert(await evaluate("document.querySelector('.dsh-loop-guard-panel').scrollWidth <= document.querySelector('.dsh-loop-guard-panel').clientWidth + 1"));
  const counters = await cdp('Page.captureScreenshot');
  fs.writeFileSync(path.join(run, 'process-health.png'), Buffer.from(counters.data, 'base64'));
  await health.close();
  assert.deepEqual(errors, []);
  const report = { passed: true, checks: ['approval visible with panel collapsed', 'opaque panel outside clipped header', 'approval first and clickable behind high layer', 'single execution after 12 minute wait', 'close works', 'new approvals prompt again', '390px layout', 'cancelled buttons removed', 'expired ticket rejected', 'reject does not execute', 'submission timeout refreshes without retrying decision', 'manual refresh clears old error', 'opaque dark mode', 'autonomous ten-minute replies and thirty-minute cap displayed', 'no fixed tool count interruption', 'visible reply failure fallback', 'local status card', 'arm recovery without running', 'cancel recovery', 'recovery content and width', 'maintenance separated', 'desktop and child counters', 'resource warning priority', 'health narrow width','surviving job reconciliation','cancel and confirm job stop','recovery after job settles'], executions, browserErrors: errors, run };
  fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} finally {
  cancelled?.abort(); ws?.close(); browser.kill(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); artifact.close();
}
