import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import assert from 'node:assert/strict';
const root = fileURLToPath(new URL('..', import.meta.url));
const install = process.argv[2] || process.env.DSH_TEST_INSTALL;
if (!install) throw Error('Specify the installed DSH directory.');
const resources = path.join(install, 'resources'), archive = path.join(resources, 'app.asar'), app = path.join(archive, 'dsh');
const run = path.join(root, '.acceptance', 'progress-host-' + Date.now()), home = path.join(run, '.dsh'), profile = path.join(home, 'profiles/desktop'), workspace = path.join(run, 'workspace');
for (const p of [profile, workspace, ...['Roaming','Local','Temp'].map(n => path.join(run, n))]) fs.mkdirSync(p, { recursive: true });
const plugin = path.join(profile, 'node_modules/dsh-loop-guard'); fs.mkdirSync(plugin, { recursive: true });
for (const p of ['package.json','cordis.patch.yml','lib']) fs.cpSync(path.join(root, p), path.join(plugin, p), { recursive: true });
const fixture = path.join(profile, 'node_modules/loop-guard-progress-fixture'); fs.mkdirSync(fixture, { recursive: true });
fs.copyFileSync(path.join(root, 'test/progress-host-fixture.mjs'), path.join(fixture, 'index.js'));
fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'loop-guard-progress-fixture', version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
fs.writeFileSync(path.join(fixture, 'cordis.patch.yml'), '- insert:\n    - id: loop-guard-progress-fixture\n      name: loop-guard-progress-fixture\n');
fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'dsh-progress-isolated-profile', private: true, dependencies: { 'loop-guard-progress-fixture': '1.0.0', 'dsh-loop-guard': '0.0.0' }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','loop-guard-progress-fixture','dsh-loop-guard'] } } }));
fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), ['llm-deepseek-account','llm-deepseek','llm-deepseek-api-key','session-telemetry-otel','desktop-product-telemetry','product-analytics'].map(id => '- id: ' + id + '\n  disabled: true\n').join('') + '- id: loop-guard\n  config:\n    operationApproval: host\n    taskMaxMinutes: 0.4\n    progressMinutes: 0.1\n    taskMaxCalls: 0\n    repeatLimit: 100\n    skeletonLimit: 100\n    cycleLimit: 100\n    sameErrorLimit: 100\n');
fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
const system = process.env.SystemRoot || 'C:/Windows', runtime = path.join(resources, 'runtime/primary-runtime'), nodeBin = path.join(resources, 'runtime/bin');
const hash = () => createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), before = hash();
const host = spawn(path.join(install, 'DeepSeek Harness.exe'), ['--expose-internals', '--import', pathToFileURL(path.join(root, 'test/offline-host.mjs')).href, path.join(app, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'), app, profile, runtime, path.join(runtime, 'dependencies/pnpm/bin/pnpm.mjs'), nodeBin], {
  cwd: profile, windowsHide: true, stdio: ['ignore','pipe','pipe','ipc'],
  env: { DSH_TEST_STREAM: process.env.DSH_TEST_STREAM || '0', DSH_TEST_INTERRUPT: process.env.DSH_TEST_INTERRUPT || '0', DSH_TEST_EMPTY_REPORT: process.env.DSH_TEST_EMPTY_REPORT || '0', SystemRoot: system, WINDIR: system, ComSpec: path.join(system, 'System32/cmd.exe'), PATH: [nodeBin,path.join(system,'System32'),system].join(path.delimiter), USERPROFILE: run, APPDATA: path.join(run,'Roaming'), LOCALAPPDATA: path.join(run,'Local'), TEMP: path.join(run,'Temp'), TMP: path.join(run,'Temp'), ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, DSH_SURFACE: 'desktop', DSH_DESKTOP_INSTALL: install, DSH_TEST_WORKSPACE: workspace, DSH_TEST_RUNTIME_MODULES: path.join(app,'node_modules/@deepseek-ai'), DSH_LOOP_GUARD_STATE_FILE: path.join(run,'guard.json'), DSH_TEST_BLOCK_LOCAL_SERVICES: '1' }
});
let log = ''; for (const stream of [host.stdout,host.stderr]) { stream.setEncoding('utf8'); stream.on('data', s => { log = (log + s).slice(-14000); }); }
const secret = randomBytes(32).toString('base64url');
const timeout = (promise, ms, message) => { let timer; return Promise.race([promise,new Promise((_, reject) => { timer = setTimeout(() => reject(Error(message)), ms); })]).finally(() => clearTimeout(timer)); };
const ready = new Promise((resolve,reject) => { host.once('error',reject); host.once('exit',code => reject(Error('Host exited ' + code))); host.on('message', msg => { if (msg?.type === 'starting') host.send({ type: 'desktop-auth',secret }); if (msg?.type === 'ready') resolve(msg.url); if (msg?.type === 'fatal') reject(Error(msg.diagnostic?.message || msg.message)); }); });
try {
  const url = new URL(await timeout(ready,35000,'Isolated host startup timed out'));
  const api = async (route, method = 'GET') => { const response = await fetch(url.origin + route, { method, headers: { cookie: 'dsh-desktop-session=' + secret }, signal: AbortSignal.timeout(5000) }); const body = await response.json(); if (!response.ok) throw Error(JSON.stringify(body)); return body; };
  let state = await api('/progress-fixture','POST'); assert(state.sessionId);
  const started = Date.now(); let task, last;
  const original = (await api('/api/loop-guard/execution?sessionId=' + state.sessionId)).task?.id;
  do { await pause(250); last = await api('/api/loop-guard/execution?sessionId=' + state.sessionId); task = last.task; if (Date.now()-started > 32000) throw Error('Bounded task did not stop: ' + JSON.stringify(last)); } while (!task || !['stopped','completed'].includes(task.state));
  state = await api('/progress-fixture');
  if (process.env.DSH_TEST_STREAM === '1') {
    const stream = state.requests.find(r => r.streaming);
    assert.equal(stream?.blocks, 80, 'Scheduled report interrupted the visible response');
    assert.equal(task.state, 'completed'); assert.equal(task.id, original);
    assert(task.elapsedMs > 6000 && task.elapsedMs < 24000);
    assert(state.requests.every(r => r.action === 'work')); assert.equal(state.visibleReplies,1);
    assert.equal(hash(),before);
    const report = { passed:true, hostVersion:state.hostVersion, offlineAdapter:true, personalAccount:false,
      streamBlocks:stream.blocks, taskState:task.state, elapsedMs:task.elapsedMs, extraReports:0, archiveUnchanged:true, run };
    fs.writeFileSync(path.join(run,'report.json'),JSON.stringify(report,null,2)); console.log(JSON.stringify(report,null,2));
  } else {
    assert.equal(state.requests.filter(r => r.action === 'report').length >= 2, true, JSON.stringify({ state,last }));
    assert.equal(last.replyWatch.checkpoint.kind,'final',JSON.stringify(last)); assert.equal(last.replyWatch.checkpoint.hasReply,true,JSON.stringify(last));
    assert.equal(state.visibleReplies >= 2,true); assert.equal(task.pending.length,0); assert.equal(task.calls > 0,true);
    assert.match(task.outline.original, /离线固定流程验收/);
    assert.equal(task.id, original);
    if (process.env.DSH_TEST_INTERRUPT === '1') {
      const first = state.requests.findIndex(r => r.action === 'report');
      assert.equal(state.requests[first + 1]?.action, 'work', 'the next native follow-up must supersede the old resume');
      assert.match(task.outline.latest, /进度如何/);
    }
    assert(state.requests.filter(r => r.action === 'report').every(r => r.maxTokens <= 2048));
    assert(state.requests.filter(r => r.action !== 'report').every(r => r.maxTokens === 4096), 'Summary cap must not alter normal model controls');
    if (process.env.DSH_TEST_EMPTY_REPORT === '1') {
      const first = state.requests.findIndex(r => r.action === 'report');
      assert.equal(state.requests[first + 1]?.action, 'resume', 'empty report must resume once after the settled turn');
      assert.equal(state.visibleReplies, state.requests.filter(r => r.action === 'report').length - 1);
      assert.equal(state.fallbackResume, true, 'guard must select the factual fallback after an empty report');
    }
    const n = state.requests.length; await pause(2000); assert.equal((await api('/progress-fixture')).requests.length,n,'No automatic new task after final reply');
    assert.equal(hash(),before);
    const report = { passed:true, hostVersion:state.hostVersion, simulatedTiming:{progressSeconds:6,totalSeconds:24}, actualAgentLoop:true, offlineAdapter:true, personalAccount:false, taskState:task.state, reportRequests:state.requests.filter(r=>r.action==='report').length, modelRequests:state.requests.length, visibleReplies:state.visibleReplies, workCalls:state.work, nativePermissions:'no extra plugin approvals', summaryControlsRestored:true, noAutomaticNewWindow:true, archiveUnchanged:true, run };
    report.emptyReportFallback = process.env.DSH_TEST_EMPTY_REPORT === '1';
    report.userFollowup = process.env.DSH_TEST_INTERRUPT === '1';
    fs.writeFileSync(path.join(run,'report.json'),JSON.stringify(report,null,2)); console.log(JSON.stringify(report,null,2));
  }
} catch(error) { console.error(log.slice(-11000).replace(/([?&]token=)[^&\s"']+/gi, '$1[redacted]')); console.error('Artifacts: '+run); throw error; }
finally { if (host.connected) host.send({type:'shutdown'},()=>{}); await timeout(new Promise(resolve=>host.exitCode!==null?resolve():host.once('exit',resolve)),7000,'Shutdown timed out').catch(()=>host.kill()); }
