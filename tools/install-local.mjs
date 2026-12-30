import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

const [action, homeArg, stateFile, preset] = process.argv.slice(2);
if (preset !== undefined && preset !== 'autonomous') throw Error('Unknown installation preset');
const autonomous = { executionGuard: 1, operationApproval: 'host', progressMinutes: 10, taskMaxMinutes: 30, taskMaxCalls: 0 };
function autonomousPatch(raw) {
  const newline = raw.includes('\r\n') ? '\r\n' : '\n', lines = raw.split(/\r?\n/);
  const entries = lines.map((line, i) => /^- id:\s*loop-guard\s*$/.test(line) ? i : -1).filter(i => i >= 0);
  if (entries.length !== 1) throw Error('Autonomous preset requires one explicit loop-guard entry');
  const start = entries[0], next = lines.findIndex((line, i) => i > start && /^\S/.test(line));
  const end = next < 0 ? lines.length : next, block = lines.slice(start, end);
  let config = block.findIndex(line => /^  config:\s*$/.test(line));
  if (config < 0) { if (block.some(line => /^  config:/.test(line))) throw Error('Inline config must be reviewed before applying preset'); config = block.length; block.push('  config:'); }
  for (const [key, value] of Object.entries(autonomous)) {
    const indexes = block.map((line, i) => new RegExp('^    ' + key + ':').test(line) ? i : -1).filter(i => i >= 0);
    if (indexes.length > 1) throw Error('Duplicate setting: ' + key);
    const line = '    ' + key + ': ' + value;
    if (indexes.length) block[indexes[0]] = line; else block.splice(config + 1, 0, line);
  }
  return [...lines.slice(0, start), ...block, ...lines.slice(end)].join(newline);
}
const source = fs.realpathSync(new URL('../', import.meta.url));
const home = fs.realpathSync(homeArg || path.join(os.homedir(), '.dsh'));
if (!stateFile || !['prepare', 'activate', 'rollback'].includes(action)) throw Error('prepare/activate/rollback, DSH home and state file are required');
const inside = (base, file) => { const relative = path.relative(base, file); if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw Error('Unsafe deployment path'); return file; };
const targets = [path.join(home, 'local-plugins/dsh-loop-guard'), path.join(home, 'profiles/desktop/node_modules/dsh-loop-guard')].map(p => inside(home, p));
const patch = inside(home, path.join(home, 'profiles/desktop/cordis.patch.yml'));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const fileHash = file => fs.existsSync(file) ? hash(file) : null;
const atomic = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const temp = file + '.install-' + randomUUID(); fs.writeFileSync(temp, content); fs.renameSync(temp, file); };
if (action === 'prepare') {
  if (fs.existsSync(stateFile)) throw Error('Use a new state file to preserve the previous rollback receipt');
  const git = spawnSync('git', ['-c', 'safe.directory=' + source, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: source, encoding: 'utf8' });
  if (git.status !== 0) throw Error(git.stderr);
  const files = [...new Set(git.stdout.split('\0').filter(Boolean))]; for (const f of files) inside(source, path.resolve(source, f));
  const originalPatch = fs.readFileSync(patch, 'utf8');
  const preservePatch = /^- id:\s*loop-guard\s*$/m.test(originalPatch);
  if (preset === 'autonomous' && preservePatch) autonomousPatch(originalPatch);
  const backup = inside(home, path.join(home, 'backups', 'loop-guard-v2-' + new Date().toISOString().slice(0, 10).replaceAll('-', '') + '-' + randomUUID().slice(0, 8))); fs.mkdirSync(backup, { recursive: true });
  const before = targets.map((target, i) => {
    if (fs.lstatSync(target).isSymbolicLink()) throw Error('Expected physical installation directories');
    fs.cpSync(target, path.join(backup, 'copy-' + i), { recursive: true, filter: p => !p.split(path.sep).includes('node_modules') || p === target || p.startsWith(target + path.sep) });
    return { target, manifest: hash(path.join(target, 'package.json')), main: hash(path.join(target, 'lib/index.js')), files: Object.fromEntries(files.map(f => [f, fileHash(path.join(target, f))])) };
  });
  fs.copyFileSync(patch, path.join(backup, 'cordis.patch.yml'));
  for (const name of ['package.json', 'pnpm-lock.yaml']) fs.copyFileSync(path.join(home, 'profiles/desktop', name), path.join(backup, name));
  for (const name of fs.readdirSync(home).filter(n => /^loop-guard-state.*\.json(?:\.daily\.json|\.tasks\.json|\.health\.json)?(?:\.delta)?$/.test(n))) fs.copyFileSync(path.join(home, name), path.join(backup, name));
  const sourceHashes = Object.fromEntries(files.map(file => [file, hash(path.join(source, file))]));
  const state = { home, targets, backup, files, sourceHashes, patch, patchHash: hash(patch), preservePatch, preset: preset || null, before, phase: 'prepared' }; atomic(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ phase: state.phase, backup, files: files.length, ...(preset === 'autonomous' ? { preset: autonomous } : {}) }));
} else {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (state.home !== home || JSON.stringify(state.targets) !== JSON.stringify(targets)) throw Error('Deployment state does not match targets');
  inside(home, state.backup);
  if (action === 'activate') {
    if (state.phase !== 'prepared' || hash(patch) !== state.patchHash || state.before.some(b => hash(path.join(b.target, 'package.json')) !== b.manifest || hash(path.join(b.target, 'lib/index.js')) !== b.main)) throw Error('Installation changed since backup; refusing overwrite');
    if (state.before.some(b => b.files && Object.entries(b.files).some(([f, expected]) => fileHash(inside(b.target, path.resolve(b.target, f))) !== expected))) throw Error('Plugin files changed since backup; refusing overwrite');
    if (state.sourceHashes && Object.entries(state.sourceHashes).some(([f, expected]) => fileHash(inside(source, path.resolve(source, f))) !== expected)) throw Error('Source changed since preparation; prepare a new installation receipt');
    for (const target of targets) for (const relative of state.files) atomic(inside(target, path.resolve(target, relative)), fs.readFileSync(path.join(source, relative)));
    if (!state.preservePatch) atomic(patch, fs.readFileSync(path.join(state.backup, 'cordis.patch.yml'), 'utf8') + '\n# loop-guard v2 personal preset\n- id: loop-guard\n  config:\n    executionGuard: 1\n    operationApproval: host\n    progressMinutes: 10\n    taskMaxMinutes: 30\n    taskMaxCalls: 0\n    chinesePreset: 1\n');
    else if (state.preset === 'autonomous') atomic(patch, autonomousPatch(fs.readFileSync(path.join(state.backup, 'cordis.patch.yml'), 'utf8')));
    state.phase = 'activated';
  } else {
    if (fs.readdirSync(home).some(name => /^loop-guard-state.*\.(?:tasks|daily)\.json\.delta$/.test(name))) throw Error('Pending guard records: close DSH normally and merge pending records before rollback');
    if (state.phase !== 'activated') throw Error('Only an activated installation can be rolled back');
    if (state.sourceHashes && state.targets.some(target => Object.entries(state.sourceHashes).some(([f, expected]) => fileHash(inside(target, path.resolve(target, f))) !== expected))) throw Error('Installed files changed after activation; preserve those changes before rollback');
    for (let i = 0; i < targets.length; i++) fs.cpSync(path.join(state.backup, 'copy-' + i), targets[i], { recursive: true });
    for (const previous of state.before) for (const [relative, expected] of Object.entries(previous.files || {})) {
      const added = inside(previous.target, path.resolve(previous.target, relative));
      if (expected === null && fs.existsSync(added)) fs.unlinkSync(added);
    }
    if (!state.preservePatch || state.preset === 'autonomous') atomic(patch, fs.readFileSync(path.join(state.backup, 'cordis.patch.yml')));
    state.phase = 'rolled-back';
  }
  atomic(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ phase: state.phase, backup: state.backup, versions: targets.map(t => JSON.parse(fs.readFileSync(path.join(t, 'package.json'), 'utf8')).version) }));
}
