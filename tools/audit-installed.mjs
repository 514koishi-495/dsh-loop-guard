import fs from 'node:fs';
import path from 'node:path';

const profile = process.argv[2], destination = process.argv[3];
if (!profile || !destination) throw Error('profile and report path required');
const manifest = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'));
const patterns = /tools\/(?:pre-execute|execute|post-execute|result)|tools\.guard|agent\/(?:pre-step|inbox\/inserted|status|turn-stopping)|systemPrompt\.(?:context|section|suppressRuntimeContext)|\.agent\.(?:inject|followup|steer|cancel)|loopGuard|loop-guard|session\/event|session\/created|session\/disposed|conversation\.session\.header\.actions/gi;
const report = [];
for (const name of Object.keys(manifest.dependencies)) {
  const dir = path.join(profile, 'node_modules', name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const item = { name, version: pkg.version, activeBundle: manifest.dsh.profile.bundles.includes(name), bundle: '', files: [] };
  const patch = pkg.dsh?.bundle?.patch;
  if (patch && fs.existsSync(path.join(dir, patch))) item.bundle = fs.readFileSync(path.join(dir, patch), 'utf8').slice(0, 24000);
  const roots = ['lib', 'dist'].filter(d => fs.existsSync(path.join(dir, d)));
  if (!roots.length) roots.push('.');
  function walk(folder, depth = 0) {
    if (depth > 8) return;
    for (const ent of fs.readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, ent.name);
      if (ent.isDirectory()) { if (!['node_modules', 'test', 'tests', '.git'].includes(ent.name)) walk(file, depth + 1); continue; }
      if (!/\.(?:[cm]?js|ts)$/.test(ent.name) || /(?:client|\.d\.ts$)/i.test(path.relative(dir, file)) || fs.statSync(file).size > 20e6) continue;
      const source = fs.readFileSync(file, 'utf8'), hits = []; patterns.lastIndex = 0;
      for (const match of source.matchAll(patterns)) {
        if (hits.length >= 45) break;
        hits.push({ line: source.slice(0, match.index).split('\n').length, token: match[0], context: source.slice(Math.max(0, match.index - 100), match.index + 320).replace(/\r/g, '') });
      }
      if (hits.length) item.files.push({ path: path.relative(dir, file), hits });
    }
  }
  for (const root of roots) walk(path.join(dir, root));
  report.push(item);
}
fs.mkdirSync(path.dirname(destination), { recursive: true }); fs.writeFileSync(destination, JSON.stringify(report, null, 2));
for (const item of report) console.log(JSON.stringify({ name: item.name, version: item.version, activeBundle: item.activeBundle, files: item.files.map(f => ({ path: f.path, tokens: [...new Set(f.hits.map(h => h.token))] })) }));
