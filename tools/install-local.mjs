import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

const [action, homeArg, stateFile] = process.argv.slice(2);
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
  const backup = inside(home, path.join(home, 'backups', 'loop-guard-v2-' + new Date().toISOString().slice(0, 10).replaceAll('-', '') + '-' + randomUUID().slice(0, 8))); fs.mkdirSync(backup, { recursive: true });
  const before = targets.map((target, i) => {
    if (fs.lstatSync(target).isSymbolicLink()) throw Error('Expected physical installation directories');
    fs.cpSync(target, path.join(backup, 'copy-' + i), { recursive: true, filter: p => !p.split(path.sep).includes('node_modules') || p === target || p.startsWith(target + path.sep) });
    return { target, manifest: hash(path.join(target, 'package.json')), main: hash(path.join(target, 'lib/index.js')), files: Object.fromEntries(files.map(f => [f, fileHash(path.join(target, f))])) };
  });
  fs.copyFileSync(patch, path.join(backup, 'cordis.patch.yml'));
  for (const name of ['package.json', 'pnpm-lock.yaml']) fs.copyFileSync(path.join(home, 'profiles/desktop', name), path.join(backup, name));
  for (const name of fs.readdirSync(home).filter(n => /^loop-guard-state.*\.json(?:\.daily\.json|\.tasks\.json|\.health\.json)?$/.test(n))) fs.copyFileSync(path.join(home, name), path.join(backup, name));
  const state = { home, targets, backup, files, patch, patchHash: hash(patch), preservePatch, before, phase: 'prepared' }; atomic(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ phase: state.phase, backup, files: files.length }));
} else {
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (state.home !== home || JSON.stringify(state.targets) !== JSON.stringify(targets)) throw Error('Deployment state does not match targets');
  inside(home, state.backup);
  if (action === 'activate') {
    if (state.phase !== 'prepared' || hash(patch) !== state.patchHash || state.before.some(b => hash(path.join(b.target, 'package.json')) !== b.manifest || hash(path.join(b.target, 'lib/index.js')) !== b.main)) throw Error('Installation changed since backup; refusing overwrite');
    if (state.before.some(b => b.files && Object.entries(b.files).some(([f, expected]) => fileHash(inside(b.target, path.resolve(b.target, f))) !== expected))) throw Error('Plugin files changed since backup; refusing overwrite');
    for (const target of targets) for (const relative of state.files) atomic(inside(target, path.resolve(target, relative)), fs.readFileSync(path.join(source, relative)));
    if (!state.preservePatch) atomic(patch, fs.readFileSync(path.join(state.backup, 'cordis.patch.yml'), 'utf8') + '\n# loop-guard v2 personal preset\n- id: loop-guard\n  config:\n    executionGuard: 1\n    taskMaxMinutes: 10\n    taskMaxCalls: 30\n    chinesePreset: 1\n');
    state.phase = 'activated';
  } else {
    for (let i = 0; i < targets.length; i++) fs.cpSync(path.join(state.backup, 'copy-' + i), targets[i], { recursive: true });
    atomic(patch, fs.readFileSync(path.join(state.backup, 'cordis.patch.yml'))); state.phase = 'rolled-back';
  }
  atomic(stateFile, JSON.stringify(state, null, 2));
  console.log(JSON.stringify({ phase: state.phase, backup: state.backup, versions: targets.map(t => JSON.parse(fs.readFileSync(path.join(t, 'package.json'), 'utf8')).version) }));
}
