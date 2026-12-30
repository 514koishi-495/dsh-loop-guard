import { spawnSync } from 'node:child_process';
const cases = [
  ['legacy smoke', ['test/smoke.mjs']], ['legacy gates', ['test/guards.mjs']],
  ['persist write', ['test/persist.mjs', 'write']], ['persist read', ['test/persist.mjs', 'read']], ['persist migration', ['test/persist.mjs', 'migrate']],
  ['legacy strict budgets', ['test/strict-budget.mjs']], ['daily ledger and HTTP', ['test/daily-features.mjs']],
  ['legacy daily integration', ['test/daily-integration.mjs']], ['client badge', ['test/client-badge.mjs']],
  ['execution behavior', ['test/execution-guard.mjs']], ['default plugin wiring', ['test/index-execution.mjs']],
  ['autonomous progress checkpoints', ['test/progress-watch.mjs']],
  ['shared toolbox entry and host permissions', ['test/helper-tools.mjs']],
  ['runtime isolation and service lifecycle', ['test/runtime-isolation.mjs']],
  ['full module composition and behavior rules', ['test/modular-core.mjs']],
  ['persistence failure safety', ['test/persistence-health.mjs']], ['local install and upgrade', ['test/install-local.mjs']],
  ['background health and cooldown', ['test/background-health.mjs']],
  ['current DSH compatibility', ['test/current-compat.mjs']],
  ['current usage accounting', ['test/current-usage-integration.mjs']],
  ['current loop classification', ['test/current-loop-integration.mjs']],
  ['rc.10 task boundaries and recovery', ['test/rc10.mjs']],
  ['rc.11 continuity and scheduling', ['test/rc11.mjs']],
  ['rc.12 storage and process health', ['test/rc12.mjs']],
  ['rc.13 checkpoint, jobs, limits and lifecycle', ['test/rc13.mjs']],
];
for (const [label, args] of cases) {
  const legacy = label.startsWith('legacy') || label.startsWith('persist');
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, DSH_LOOP_GUARD_EXECUTION_GUARD: legacy ? '0' : '1' }, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0 || result.error) { console.error('FAIL ' + label, result.error || '', (result.stdout + result.stderr).slice(-12000)); process.exit(1); }
  console.log('PASS ' + label + ': ' + (result.stdout.trim().split('\n').at(-1) || 'ok'));
}
