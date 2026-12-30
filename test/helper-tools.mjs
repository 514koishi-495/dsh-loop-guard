import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classify, behaviorPrompt } from '../lib/execution-policy.js';
import { ExecutionGuard } from '../lib/execution-guard.js';

process.env.DSH_LOOP_GUARD_NO_PERSIST = '1';
process.env.DSH_LOOP_GUARD_LOG = '0';
const entry = process.argv[2] ? pathToFileURL(path.join(path.resolve(process.argv[2]), 'lib/index.js')) : new URL('../lib/index.js', import.meta.url);
const { apply } = await import(entry);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-helper-rules-'));
const project = path.join(home, 'project'), shared = path.join(home, 'Shared Tools');
fs.mkdirSync(project);
const previous = process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY;
const disposers = [];
function capture(config) {
  let prompt;
  const ctx = {
    on() {}, logger: { info() {}, warn() {} },
    effect(start) { const dispose = start(); if (typeof dispose === 'function') disposers.push(dispose); },
    tools: { guard() { return () => {}; } },
    systemPrompt: { context(value) { prompt = value; return () => {}; } },
    webServer: { register() { return () => {}; } },
  };
  apply(ctx, { persist: 0, cost: 0, log: 0, backgroundHealth: 0, workspace: project, ...config });
  assert(prompt?.required && prompt.interpolate === false);
  return prompt.text({ agent: { session: { id: 'helper-rules' } } });
}
try {
  delete process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY;
  const configured = capture({ helperToolsDirectory: shared });
  assert(configured.includes(JSON.stringify(shared)), 'Plugin configuration must reach the required context');
  assert(configured.includes(JSON.stringify(path.join(shared, 'shared-toolbox', 'toolbox.ps1'))));
  assert(configured.includes('search <keywords>, show <id>, then run <id> <arguments>'));
  assert(configured.includes('reuse confirmed usage within this task'));
  assert(!fs.existsSync(shared), 'Rendering a rule must not create a folder or execute anything');
  process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY = path.join(home, 'Environment Tools');
  const overridden = capture({ helperToolsDirectory: shared });
  assert(overridden.includes(JSON.stringify(process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY)));
  assert(!overridden.includes(JSON.stringify(shared)), 'Environment configuration keeps its existing precedence');
  delete process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY;
  const portable = capture({});
  assert(portable.includes('No shared toolbox is configured'));
  assert(portable.includes('Continue authorized work in the project workspace'));
  assert(!portable.includes(JSON.stringify(shared)), 'Portable default must not hardcode a personal path');
  const special = 'D:\\Tools\\quote" and\nnewline';
  assert(behaviorPrompt(null, false, special).includes(JSON.stringify(special)), 'Configured paths remain literal prompt data');
  assert.equal(classify({ name: 'write', arguments: { file_path: path.join(shared, 'tool', 'run.ps1') } }, project).approval, true);
  assert.equal(classify({ name: 'glob', arguments: { path: shared, pattern: '**/README.md' } }, project).approval, true);
  assert.equal(classify({ name: 'read', arguments: { file_path: path.join(shared, 'tool', 'README.md') } }, project).approval, false);
  assert.equal(classify({ name: 'pwsh', arguments: { command: 'run a shared tool' } }, project).approval, true);
  assert.equal(classify({ name: 'write', arguments: { file_path: path.join(project, 'main.js') } }, project).approval, false);
  // Toolbox metadata and text fragments are not part of execution authorization.
  const agent = { session: { id: 'maintenance', header: { cwd: project } }, status: 'running', cancel() {} };
  const guard = new ExecutionGuard({ persist: false, workspace: project, helperToolsDirectory: shared, operationApproval: 'host', progressMinutes: 0 });
  guard.ready = guard.webReady = true;
  guard.userInput(agent, { source: { kind: 'user' } });
  guard.preStep({ agent });
  let sequence = 0;
  for (const [name, args] of [
    ['edit', { file_path: path.join(shared, 'sample/tool.json'), old_string: 'old', new_string: 'new' }],
    ['write', { file_path: path.join(shared, 'sample/main.py'), content: '# Example: D:/sample/input.json\nimport argparse\n' }],
  ]) {
    const exec = { name, arguments: args, agent, callId: String(++sequence), signal: new AbortController().signal };
    assert.equal(await guard.prepare(exec), undefined);
    assert.equal(guard.finalGuard(exec), undefined);
    let executed = false;
    await guard.execute(exec, async () => { executed = true; return {}; });
    assert(executed, 'Host-authorized maintenance must reach execution without reading toolbox metadata');
  }
  assert(!fs.existsSync(shared));
  console.log('PASS configured entry, environment override, workspace fallback, ordinary maintenance and existing permission classification');
} finally {
  if (previous === undefined) delete process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY;
  else process.env.DSH_LOOP_GUARD_HELPER_TOOLS_DIRECTORY = previous;
  for (const dispose of disposers.reverse()) dispose();
  if (path.dirname(path.resolve(home)) !== path.resolve(os.tmpdir()) || !path.basename(home).startsWith('dsh-helper-rules-')) throw Error('Unsafe fixture cleanup');
  fs.rmSync(home, { recursive: true, force: true });
}
