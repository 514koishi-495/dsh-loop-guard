import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomBytes } from 'node:crypto';

const root = path.dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const pluginVersion = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const installArg = process.argv[2] || process.env.DSH_TEST_INSTALL;
if (!installArg) throw Error('Specify the DSH installation directory as an argument or DSH_TEST_INSTALL.');
const install = path.resolve(installArg);
const resources = path.join(install, 'resources'), archive = path.join(resources, 'app.asar'), runtime = path.join(resources, 'runtime/primary-runtime');
const run = path.join(root, '.acceptance', 'host-' + Date.now()), home = path.join(run, '.dsh'), profile = path.join(home, 'profiles/desktop'), workspace = path.join(run, 'workspace');
for (const dir of [profile, workspace, 'Roaming', 'Local', 'Temp'].map(d => path.isAbsolute(d) ? d : path.join(run, d))) fs.mkdirSync(dir, { recursive: true });
const plugin = path.join(profile, 'node_modules/dsh-loop-guard'); fs.mkdirSync(plugin, { recursive: true });
for (const file of ['package.json', 'cordis.patch.yml', 'lib']) fs.cpSync(path.join(root, file), path.join(plugin, file), { recursive: true });
const fixture = path.join(profile, 'node_modules/loop-guard-acceptance'); fs.mkdirSync(fixture, { recursive: true });
const fixtureSource = fs.readFileSync(path.join(root, 'test/host-fixture.mjs'), 'utf8').replace("'../lib/request-security.js'", JSON.stringify(pathToFileURL(path.join(root, 'lib/request-security.js')).href));
fs.writeFileSync(path.join(fixture, 'index.js'), fixtureSource);
fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ name: 'loop-guard-acceptance', version: '1.0.0', type: 'module', main: 'index.js', dsh: { bundle: { patch: './cordis.patch.yml' } } }));
fs.writeFileSync(path.join(fixture, 'cordis.patch.yml'), '- insert:\n    - id: loop-guard-acceptance\n      name: loop-guard-acceptance\n');
fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-desktop', private: true, dependencies: { 'loop-guard-acceptance': '1.0.0', 'dsh-loop-guard': pluginVersion }, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'loop-guard-acceptance', 'dsh-loop-guard'] } } }));
fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), ['llm-deepseek-account', 'llm-deepseek', 'llm-deepseek-api-key', 'session-telemetry-otel', 'desktop-product-telemetry', 'product-analytics'].map(id => `- id: ${id}\n  disabled: true\n`).join('') + '- id: loop-guard\n  config:\n    operationApproval: strict\n    progressMinutes: 0\n    workspace: ' + JSON.stringify(workspace) + '\n    chinesePreset: 1\n');
fs.writeFileSync(path.join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\nnodeLinker: hoisted\nautoInstallPeers: false\n');
const includeProfile = process.env.DSH_TEST_PLUGIN_PROFILE;
const fullProfile = process.env.DSH_TEST_FULL_PROFILE === '1';
let includedPlugins = [];
if (includeProfile) {
  const original = JSON.parse(fs.readFileSync(path.join(includeProfile, 'package.json'), 'utf8'));
  const selected = fullProfile ? original.dsh.profile.bundles.filter(name => !name.startsWith('@deepseek-ai/') && name !== 'dsh-loop-guard') : (process.env.DSH_TEST_PLUGIN_SET || '').split(',').filter(Boolean);
  if (!selected.length || !fullProfile && selected.some(name => !['cc-safety-net', 'dsh-ops', 'dsh-context'].includes(name)) || process.env.DSH_TEST_BLOCK_LOCAL_SERVICES !== '1') throw Error('Compatibility tests require an explicit reviewed plugin subset or full-profile mode, and local-service blocking.');
  if (fullProfile) fs.cpSync(path.join(includeProfile, 'node_modules'), path.join(profile, 'node_modules'), { recursive: true, force: false, dereference: false });
  for (const dependency of fullProfile ? [] : selected) {
    if (dependency === 'dsh-loop-guard') continue;
    const target = path.join(profile, 'node_modules', dependency); fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(fs.realpathSync(path.join(includeProfile, 'node_modules', dependency)), target, 'junction');
  }
  includedPlugins = selected;
  const bundles = original.dsh.profile.bundles.filter(n => selected.includes(n) || ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-loop-guard'].includes(n)); bundles.splice(bundles.indexOf('dsh-loop-guard'), 0, 'loop-guard-acceptance');
  const dependencies = Object.fromEntries(selected.map(n => [n, original.dependencies[n]]));
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ name: 'dsh-isolated-compatibility-profile', private: true, dependencies: { ...dependencies, 'loop-guard-acceptance': '1.0.0', 'dsh-loop-guard': pluginVersion }, dsh: { profile: { bundles } } }));
}
fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'isolated guard fixture');
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex'), before = hash(archive);
const system = process.env.SystemRoot || 'C:/Windows', nodeBin = path.join(resources, 'runtime/bin'), app = path.join(archive, 'dsh');
const host = spawn(path.join(install, 'DeepSeek Harness.exe'), ['--expose-internals', '--import', pathToFileURL(path.join(root, 'test/offline-host.mjs')).href, path.join(app, 'node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'), app, profile, runtime, path.join(runtime, 'dependencies/pnpm/bin/pnpm.mjs'), nodeBin], {
  cwd: profile, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: { SystemRoot: system, WINDIR: system, ComSpec: path.join(system, 'System32/cmd.exe'), PATH: [nodeBin, path.join(system, 'System32'), system].join(path.delimiter), USERPROFILE: run, APPDATA: path.join(run, 'Roaming'), LOCALAPPDATA: path.join(run, 'Local'), TEMP: path.join(run, 'Temp'), TMP: path.join(run, 'Temp'), ELECTRON_RUN_AS_NODE: '1', DSH_HOME: home, DSH_SURFACE: 'desktop', DSH_DESKTOP_INSTALL: install, DSH_TEST_WORKSPACE: workspace, DSH_TEST_RUNTIME_MODULES: path.join(app, 'node_modules/@deepseek-ai'), DSH_LOOP_GUARD_STATE_FILE: path.join(run, 'guard-state.json'), DSH_TEST_BLOCK_LOCAL_SERVICES: includeProfile ? '1' : '0', DSH_TEST_RESTRICT_TOOLS: includeProfile ? '1' : '0', DSH_TEST_FULL_PROFILE: fullProfile ? '1' : '0', HINDSIGHT_API_URL: 'http://127.0.0.1:9' },
});
let log = ''; for (const stream of [host.stdout, host.stderr]) { stream.setEncoding('utf8'); stream.on('data', data => { log = (log + data).slice(-16000); }); }
const exited = new Promise(resolve => host.once('exit', resolve));
const timeout = (promise, ms, label) => { let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })]).finally(() => clearTimeout(timer)); };
const desktopSecret = randomBytes(32).toString('base64url');
const ready = new Promise((resolve, reject) => { host.once('error', reject); host.once('exit', code => reject(new Error('Host exited ' + code))); host.on('message', msg => { if (msg?.type === 'starting') host.send({ type: 'desktop-auth', secret: desktopSecret }); if (msg?.type === 'ready') resolve(msg.url); if (msg?.type === 'fatal') reject(new Error(msg.diagnostic?.message || msg.message)); }); });
let browser, page; const browserErrors = [], consoleErrors = [];
const network = { externalBlocked: 0, localFailed: 0, localHttpErrors: 0 };
try {
  const base = new URL(await timeout(ready, 35000, 'Isolated host startup timed out'));
  const require = createRequire(import.meta.url), { chromium } = require(process.env.DSH_TEST_PLAYWRIGHT || 'playwright');
  browser = await chromium.launch({ headless: true, ...(process.env.DSH_TEST_CHROME ? { executablePath: process.env.DSH_TEST_CHROME } : {}), args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--mute-audio'] });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'dsh-desktop-session', value: desktopSecret, url: base.origin, httpOnly: true, sameSite: 'Strict' }]);
  await context.addInitScript(chosen => { globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => chosen }; }, workspace);
  context.on('requestfailed', request => {
    if (new URL(request.url()).origin === base.origin && request.failure()?.errorText !== 'net::ERR_ABORTED') network.localFailed++;
  });
  context.on('response', response => {
    if (new URL(response.url()).origin === base.origin && response.status() >= 400) network.localHttpErrors++;
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === base.origin || ['data:', 'blob:'].includes(url.protocol)) return route.continue();
    network.externalBlocked++; return route.abort();
  });
  await context.routeWebSocket('**/*', socket => { const url = new URL(socket.url()); if (url.protocol === 'ws:' && url.host === base.host) socket.connectToServer(); else socket.close(); });
  page = await context.newPage(); page.setDefaultTimeout(10000); const errors = browserErrors; page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') { consoleErrors.push(msg.text().slice(0, 500)); if (!fullProfile) browserErrors.push(msg.text().slice(0, 500)); } });
  await page.goto(base.href, { waitUntil: 'domcontentloaded', timeout: 15000 });
  if (await page.getByText(/^(预览版说明|Preview (Release )?Notice)$/i).waitFor({ state: 'visible', timeout: 3000 }).then(() => true, () => false)) await page.getByRole('button', { name: /^(继续|Continue)$/ }).click();
  await page.getByRole('button', { name: /^(Add workspace|添加工作区)$/i }).first().click({ timeout: 12000 });
  await page.locator('[contenteditable="true"]').filter({ visible: true }).first().waitFor({ timeout: 12000 });
  await page.locator('.dsh-loop-guard-details[data-loop-guard-session]').waitFor();
  const previousSession = await page.locator('.dsh-loop-guard-details').getAttribute('data-loop-guard-session');
  await page.getByRole('button', { name: /^(New session|新建会话|新会话)$/i }).filter({ visible: true }).first().click();
  await page.waitForFunction(previous => { const id = document.querySelector('.dsh-loop-guard-details')?.getAttribute('data-loop-guard-session'); return !!id && id !== previous; }, previousSession);

  const api = (route, body) => page.evaluate(async ({ route, body }) => { const response = await fetch(route, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) } : { signal: AbortSignal.timeout(10000) }); return { status: response.status, body: await response.json() }; }, { route, body });
  const fixtureState = await api('/loop-guard-acceptance'); assert(fixtureState.body.sessionId); assert.equal(fixtureState.body.settingsSchema, true, "Host-resolved settings schema must be available"); const sessionId = fixtureState.body.sessionId; assert.equal(await page.locator('.dsh-loop-guard-details').getAttribute('data-loop-guard-session'), sessionId);
  if (fullProfile) assert.deepEqual(fixtureState.body.pluginInventory.entries.filter(entry => entry.enabled && entry.fiberPhase !== 'active'), [], 'Every enabled full-profile entry must be active');
  await page.locator('.dsh-loop-guard-details > summary').click({ timeout: 12000 });
  await page.getByText('执行保护已就绪', { exact: true }).waitFor({ timeout: 10000 });
  await page.getByText('后台健康 · 采样正常', { exact: true }).click();
  await page.getByText(/接入请求 0 项/).waitFor();
  const health = (await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.background;
  assert(health.enabled && health.latest.rss > 0 && health.intervalSeconds === 60 && health.sampleCount <= 60);
  assert.equal(health.requests.registered, 0);
  if (process.platform === 'win32') {
    await page.getByText(/宿主子进程 · [0-9]+ 个/).waitFor({ timeout: 15000 });
    const extended = (await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.background.processes;
    assert(extended.enabled && extended.latest && !extended.error);
    assert(Number.isSafeInteger(extended.latest.children.handles));
    assert.equal(extended.intervalSeconds, 300);
  }
  await page.getByText('后台健康 · 采样正常', { exact: true }).click();
  await page.getByText('高级：调整本轮上限与工作区', { exact: true }).click();
  try { await page.getByRole('button', { name: '确认开始新任务', exact: true }).click({ timeout: 3000 }); }
  catch (e) {
    if (await page.locator('.dsh-loop-guard-details').getAttribute('open') !== null) throw e;
    await page.locator('.dsh-loop-guard-details > summary').click();
    await page.getByRole('button', { name: '确认开始新任务', exact: true }).click();
  }
  await page.getByRole('button', { name: '停止当前任务', exact: true }).waitFor();
  // A second browser tab edits the same task while the first editor has a draft.
  const other = await context.newPage();
  try {
    await other.goto(base.origin + '/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId));
    const minutes = page.getByRole('spinbutton', { name: '本轮分钟上限' });
    const calls = page.getByRole('spinbutton', { name: '工具调用上限' });
    await minutes.fill('75');
    const external = await other.evaluate(async () => {
      const data = JSON.parse(document.body.innerText);
      const res = await fetch('/api/loop-guard/task-action', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-loop-guard-token': data.csrf },
        body: JSON.stringify({ action: 'extend', taskId: data.task.id, sessionId: data.task.root,
          revision: data.task.revision, minutes: 120, maxCalls: 0 })
      });
      return res.status;
    });
    assert.equal(external, 200);
    await page.getByRole('button', { name: '重新读取当前设置' }).waitFor();
    assert.equal(await minutes.inputValue(), '75');
    const confirm = page.getByRole('button', { name: '确认调整本任务额度' });
    assert(await confirm.isDisabled());
    await page.getByRole('button', { name: '重新读取当前设置' }).click();
    assert.equal(await minutes.inputValue(), '120');
    assert.equal(await calls.inputValue(), '0');
    await minutes.fill('90'); await confirm.click();
    await page.getByText('已回读确认，本任务设置已生效。').waitFor();
    const applied = (await api('/api/loop-guard/execution?sessionId=' + sessionId)).body;
    assert.equal(applied.task.maxMs, 90 * 60000); assert.equal(applied.defaults.minutes, 30);
  } finally { await other.close(); }
  const opsRead = fixtureState.body.tools.includes('ops_inspect_local_file');
  const read = await api('/loop-guard-acceptance', { tool: opsRead ? 'ops_inspect_local_file' : 'read', args: opsRead ? { path: path.join(workspace, 'fixture.txt') } : { file_path: path.join(workspace, 'fixture.txt') } }); assert(read.body.results, JSON.stringify(read.body)); assert.equal(read.body.results[0].result.isError, false, JSON.stringify(read.body));
  assert.equal((await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.task.records.at(-1).status, 'succeeded', JSON.stringify(read.body));
  let patchVerified = false;
  if (fixtureState.body.tools.includes('apply_patch')) {
    const patchPath = path.join(workspace, 'patch-fixture.txt');
    const patch = await api('/loop-guard-acceptance', { tool: 'apply_patch', args: { input: '*** Begin Patch\n*** Add File: ' + patchPath + '\n+isolated patch fixture\n*** End Patch' } });
    assert.equal(patch.body.results?.[0]?.result.isError, false, JSON.stringify(patch));
    assert.equal(fs.readFileSync(patchPath, 'utf8'), 'isolated patch fixture\n'); patchVerified = true;
  }
  if (opsRead) {
    const missing = await api('/loop-guard-acceptance', { tool: 'ops_inspect_local_file', args: { path: path.join(workspace, 'missing-fixture.txt') } });
    assert(['error', 'rejected'].includes(missing.body.results?.[0]?.result.value?.status), JSON.stringify(missing.body));
    assert.equal((await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.task.records.at(-1).status, 'failed');
  }
  await page.evaluate(() => { globalThis.__probe = fetch('/loop-guard-acceptance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'guard_probe' }) }).then(r => r.json()); });
  await page.getByRole('button', { name: '批准这一次', exact: true }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: path.join(run, 'approval-desktop.png') });
  await page.getByRole('button', { name: '批准这一次', exact: true }).click();
  const approved = await timeout(page.evaluate(() => globalThis.__probe), 10000, 'Approved call did not settle'); assert.equal(approved.results[0].result.isError, false); assert.equal(approved.executions, 1);
  await api('/loop-guard-acceptance', { action: 'bypass', value: true });
  const bypassed = await api('/loop-guard-acceptance', { tool: 'guard_probe' }); assert.equal(bypassed.body.results[0].result.isError, true); assert.equal(bypassed.body.executions, 1);
  await api('/loop-guard-acceptance', { action: 'bypass', value: false });
  let ptcVerified = false;
  if (fixtureState.body.ptcLanguage) {
    const beforePtc = (await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.task.calls;
    const invocation = opsRead ? `await tools.ops_inspect_local_file(${JSON.stringify({ path: path.join(workspace, 'fixture.txt') })})` : `await tools.read(${JSON.stringify({ file_path: path.join(workspace, 'fixture.txt') })})`;
    const code = fixtureState.body.ptcLanguage === 'python' ? `print(${invocation})` : `console.log(${invocation});`;
    await page.evaluate(({ code }) => { globalThis.__ptc = fetch('/loop-guard-acceptance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'ptc', tool: 'run_code', args: { code, description: '隔离读取验收文件' } }) }).then(r => r.json()); }, { code });
    await page.getByText('待批准 · run_code', { exact: true }).waitFor(); await page.getByRole('button', { name: '批准这一次', exact: true }).click();
    const ptc = await timeout(page.evaluate(() => globalThis.__ptc), 20000, 'PTC did not settle'); assert.equal(ptc.results?.[0]?.result.isError, false, JSON.stringify(ptc));
    const afterPtc = (await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.task.calls; assert.equal(afterPtc - beforePtc, 2); ptcVerified = true;
  }
  let backgroundJobId = null;
  if (fixtureState.body.tools.includes('pwsh')) {
  await page.evaluate(({ workspace }) => { globalThis.__background = fetch('/loop-guard-acceptance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'pwsh', args: { command: 'Start-Sleep -Seconds 30', description: '隔离后台停止验收', workdir: workspace, run_in_background: true } }) }).then(r => r.json()); }, { workspace });
  await page.getByText('待批准 · pwsh', { exact: true }).waitFor(); await page.getByRole('button', { name: '批准这一次', exact: true }).click();
  const background = await timeout(page.evaluate(() => globalThis.__background), 10000, 'Background start did not settle'); assert.equal(background.results?.[0]?.result.isError, false, JSON.stringify(background));
  backgroundJobId = background.results[0].result.value.jobId; assert(backgroundJobId);
  }
  await page.evaluate(() => { globalThis.__wait = fetch('/loop-guard-acceptance', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'guard_wait' }) }).then(r => r.json()); });
  await page.getByText('待批准 · guard_wait', { exact: true }).waitFor({ timeout: 10000 }); await page.getByRole('button', { name: '批准这一次', exact: true }).click();
  await page.getByText(/当前：guard_wait/).waitFor({ timeout: 10000 }); await page.getByRole('button', { name: '停止当前任务', exact: true }).click();
  const stopped = await timeout(page.evaluate(() => globalThis.__wait), 8000, 'Cooperative stop did not settle'); assert.equal(stopped.results[0].result.isError, true);
  await page.getByText('已停止', { exact: true }).first().waitFor({ timeout: 8000 });
  const stoppedState = (await api('/api/loop-guard/execution?sessionId=' + encodeURIComponent(sessionId))).body.task;
  if (backgroundJobId) assert.equal(stoppedState.jobs.find(j => j.id === backgroundJobId)?.status, 'killed');
  await page.getByRole('button', { name: '循环与预算', exact: true }).click(); await page.getByRole('spinbutton', { name: '每日 token 上限，零表示不限' }).fill('10000'); await page.getByRole('button', { name: '保存', exact: true }).click(); await page.getByText('已保存每日预算。', { exact: true }).waitFor();
  await page.getByRole('button', { name: '统计记录', exact: true }).click(); await page.getByText('消耗构成', { exact: true }).waitFor();
  await page.getByRole('button', { name: '执行边界', exact: true }).click();
  const [diagnostic] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '导出诊断摘要', exact: true }).click()]);
  const diagnosticFile = path.join(run, 'diagnostic.json'); await diagnostic.saveAs(diagnosticFile);
  const diagnosticText = fs.readFileSync(diagnosticFile, 'utf8'), diagnosticData = JSON.parse(diagnosticText);
  assert.equal(diagnosticData.pluginVersion, pluginVersion);
  for (const forbidden of ['csrf', 'desktopSecret', workspace, 'fixture.txt', 'fingerprint']) assert(!diagnosticText.includes(forbidden), 'Diagnostic must omit ' + forbidden);
  for (const width of [1280, 768, 390]) { await page.setViewportSize({ width, height: 900 }); await page.screenshot({ path: path.join(run, 'panel-' + width + '.png') }); }
  assert.deepEqual(errors, []); assert.equal(hash(archive), before);
  const report = { hostVersion: fixtureState.body.hostVersion, pluginVersion, includedPlugins, opsRead, offline: true, nativePipeline: true, ordinaryRead: true, settingsSchema: fixtureState.body.settingsSchema, applyPatch: patchVerified, panelApproval: true, finalGuardSurvivesWaterfallBypass: true, cooperativeStop: true, ownedBackgroundJobKilled: backgroundJobId !== null, ptcPipeline: ptcVerified, dailySettings: true, threeModules: true, diagnosticExport: true, browserErrors: errors, archiveUnchanged: true, screenshots: run, limitations: ['Synthetic tool calls; no live model or account used.', 'Interruption reply-and-resume is a prompt contract; live model behavior remains unverified.', ...(ptcVerified ? [] : ['PTC runtime was not available in this isolated profile.']), ...(backgroundJobId ? [] : ['Native pwsh is hidden by the tested plugin configuration; native background kill is covered by the baseline profile.']), 'Non-cooperative third-party tools cannot be forcibly stopped in-process.'] };
  report.backgroundHealth = { liveSample: true, processGroups: process.platform === 'win32', panel: true, optInRequests: true };
  report.network = network;
  report.taskSettings = { concurrentTabs: true, draftPreserved: true, readBack: true, defaultsUnchanged: true };
  if (fullProfile) { report.fullProfile = true; report.consoleErrors = consoleErrors.slice(0, 50); report.pluginInventory = fixtureState.body.pluginInventory; }
  fs.writeFileSync(path.join(run, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
} catch (e) { console.error(e.stack); console.error(JSON.stringify(browserErrors)); if (page) { await page.screenshot({ path: path.join(run, 'failure.png') }).catch(() => {}); fs.writeFileSync(path.join(run, 'failure.txt'), await page.locator('body').innerText().catch(() => 'unavailable')); } console.error(log.slice(-10000).replace(/([?&](?:token|api_key|access_token)=)[^&\s"']+/gi, '$1[redacted]')); console.error('Artifacts: ' + run); process.exitCode = 1; }
finally { await browser?.close(); if (host.exitCode === null && host.signalCode === null) { if (host.connected) host.send({ type: 'shutdown' }, () => {}); await timeout(exited, 7000, 'Host shutdown timeout').catch(() => host.kill()); } }
