import fs from 'node:fs';
const base = new URL('../', import.meta.url);
const source = fs.readFileSync(new URL('src/client.js', base), 'utf8');
const controls = fs.readFileSync(new URL('src/task-panel.js', base), 'utf8');
if (!source.includes('/* TASK_CONTROLS */')) throw new Error('Missing client build marker');
fs.writeFileSync(new URL('lib/client.js', base), source.replace('/* TASK_CONTROLS */', controls + '\nconst { TaskControlPanel, states: taskStates, elapsed: elapsedText } = createTaskControls(react);'));
