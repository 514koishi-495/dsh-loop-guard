import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-guard-install-'));
const script = fileURLToPath(new URL('../tools/install-local.mjs', import.meta.url));
const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
try {
  for (const mode of ['initial', 'preserve', 'autonomous']) {
    const preserve = mode !== 'initial';
    const dir = path.join(root, mode), home = path.join(dir, '.dsh');
    const profile = path.join(home, 'profiles/desktop'), targets = [path.join(home, 'local-plugins/dsh-loop-guard'), path.join(profile, 'node_modules/dsh-loop-guard')];
    for (const target of targets) {
      fs.mkdirSync(path.join(target, 'lib'), { recursive: true }); fs.writeFileSync(path.join(target, 'package.json'), '{"version":"old"}');
      fs.writeFileSync(path.join(target, 'lib/index.js'), '// old entry'); fs.writeFileSync(path.join(target, 'lib/execution-policy.js'), '// old policy');
      fs.writeFileSync(path.join(target, 'personal-note.txt'), 'keep user file');
    }
    const original = '# custom settings\n' + (preserve ? '- id: loop-guard\n  config:\n    taskMaxMinutes: 7\n    chinesePreset: 0\n' : '') + '- id: other-plugin\n  config:\n    taskMaxMinutes: 99\n';
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), original); fs.writeFileSync(path.join(profile, 'package.json'), '{"private":true}'); fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), 'keep lock bytes');
    const state = path.join(dir, 'install-state.json');
    const run = action => spawnSync(process.execPath, [script, action, home, state, ...(mode === 'autonomous' ? ['autonomous'] : [])], { encoding: 'utf8' });
    const side = path.join(home, 'loop-guard-state.desktop.json.tasks.json.delta');
    fs.writeFileSync(side, 'pending changes');
    const prepared = run('prepare'); assert.equal(prepared.status, 0, prepared.stderr); assert.notEqual(run('prepare').status, 0, 'must not replace prior rollback receipt');
    assert.notEqual(run('rollback').status, 0, 'A prepared receipt must not remove installation files');
    const { backup } = JSON.parse(fs.readFileSync(state, 'utf8'));
    assert.equal(fs.readFileSync(path.join(backup, path.basename(side)), 'utf8'), 'pending changes');
    const policy = path.join(targets[0], 'lib/execution-policy.js'); fs.writeFileSync(policy, '// edited after backup');
    assert.notEqual(run('activate').status, 0, 'changes outside the main entry must also be protected');
    assert.equal(fs.readFileSync(path.join(targets[0], 'lib/index.js'), 'utf8'), '// old entry');
    fs.writeFileSync(policy, '// old policy'); const activated = run('activate'); assert.equal(activated.status, 0, activated.stderr);
    for (const target of targets) { assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version, version); assert.equal(fs.readFileSync(path.join(target, 'personal-note.txt'), 'utf8'), 'keep user file'); }
    const patch = fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8');
    if (mode === 'autonomous') { assert(patch.includes('    operationApproval: host\n')); assert(patch.includes('    progressMinutes: 10\n')); assert(patch.includes('    taskMaxMinutes: 30\n')); assert(patch.includes('    taskMaxCalls: 0\n')); assert(patch.includes('    chinesePreset: 0\n')); assert(patch.includes('- id: other-plugin\n  config:\n    taskMaxMinutes: 99\n')); }
    else if (preserve) assert.equal(patch, original); else assert.equal((patch.match(/^- id: loop-guard$/gm) || []).length, 1);
    assert.equal(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'), '{"private":true}'); assert.equal(fs.readFileSync(path.join(profile, 'pnpm-lock.yaml'), 'utf8'), 'keep lock bytes');
    assert.notEqual(run('rollback').status, 0);
    assert.equal(fs.readFileSync(side, 'utf8'), 'pending changes');
    fs.unlinkSync(side);
    const newModule = path.join(targets[0], 'lib/usage-accounting.js');
    const reviewedModule = fs.readFileSync(newModule);
    fs.writeFileSync(newModule, '// personal edit after activation');
    assert.notEqual(run('rollback').status, 0, 'Rollback must preserve edits made after installation');
    fs.writeFileSync(newModule, reviewedModule);
    if (mode === 'preserve') fs.appendFileSync(path.join(profile, 'cordis.patch.yml'), '# user setting after upgrade\n');
    const rollback = run('rollback'); assert.equal(rollback.status, 0, rollback.stderr);
    assert.equal(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), original + (mode === 'preserve' ? '# user setting after upgrade\n' : ''));
    for (const target of targets) {
      assert.equal(fs.readFileSync(path.join(target, 'lib/index.js'), 'utf8'), '// old entry');
      assert(!fs.existsSync(path.join(target, 'lib/usage-accounting.js')), 'Rollback removes modules introduced by the upgrade');
      assert.equal(fs.readFileSync(path.join(target, 'personal-note.txt'), 'utf8'), 'keep user file');
    }
  }
  console.log('PASS initial install and upgrade preserve configuration, extra files and dependency state; concurrent edits refuse activation; rollback restores entry and patch');
} finally {
  if (!path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(root).startsWith('dsh-guard-install-')) throw Error('Unsafe cleanup');
  fs.rmSync(root, { recursive: true, force: true });
}
