import fs from 'node:fs';
const base = new URL('../', import.meta.url);
const version = JSON.parse(fs.readFileSync(new URL('package.json', base), 'utf8')).version;
const source = fs.readFileSync(new URL('src/client.js', base), 'utf8');
const polling = fs.readFileSync(new URL('src/polling.js', base), 'utf8');
const controls = fs.readFileSync(new URL('src/task-panel.js', base), 'utf8');
const model = fs.readFileSync(new URL('src/usage-model.js', base), 'utf8');
const panel = fs.readFileSync(new URL('src/guard-panel.js', base), 'utf8');
const sections = {
  '/* POLLING */': polling,
  '/* USAGE_MODEL */': model + '\nconst { groupThousands,formatTokens,formatCny,interpolate,numberOr0,readCost,readUsage,zh,en } = createUsageModel();',
  '/* TASK_CONTROLS */': controls + '\nconst { TaskControlPanel, states: taskStates, elapsed: elapsedText } = createTaskControls(react);',
  '/* GUARD_PANEL */': panel + '\nconst { GuardDetails,showGuardSurface } = createGuardPanel({react,reactDom,react_jsx_runtime,TaskControlPanel,pollJson,formatTokens,formatCny,PLUGIN_VERSION});',
};
let bundle=source.replace('__LOOP_GUARD_VERSION__',version);
for(const [marker,content] of Object.entries(sections)) {
  if(bundle.split(marker).length!==2)throw new Error('Expected one client module marker: '+marker);
  bundle=bundle.replace(marker,()=>content);
}
fs.writeFileSync(new URL('lib/client.js',base),bundle);
