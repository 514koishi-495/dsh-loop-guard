import fs from 'node:fs';
const base = new URL('../', import.meta.url);
const version = JSON.parse(fs.readFileSync(new URL('package.json', base), 'utf8')).version;
const source = fs.readFileSync(new URL('src/client.js', base), 'utf8');
const polling = fs.readFileSync(new URL('src/polling.js', base), 'utf8');
const controls = fs.readFileSync(new URL('src/task-panel.js', base), 'utf8');
if (!source.includes('/* TASK_CONTROLS */')) throw new Error('Missing client build marker');
fs.writeFileSync(new URL('lib/client.js', base), source.replace('__LOOP_GUARD_VERSION__', version).replace('/* POLLING */', polling).replace('/* TASK_CONTROLS */', controls + '\nconst { TaskControlPanel, states: taskStates, elapsed: elapsedText } = createTaskControls(react);'));
