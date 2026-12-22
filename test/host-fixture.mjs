import path from 'node:path';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readJson, sendJson } from '../lib/request-security.js';
const modules = process.env.DSH_TEST_RUNTIME_MODULES;
const { createScope } = await import(pathToFileURL(path.join(modules, 'dsh-scope/lib/index.js')).href);
const { ToolStep } = await import(pathToFileURL(path.join(modules, 'dsh-tools/lib/pipeline.js')).href);
const { PtcToolRegistry } = await import(pathToFileURL(path.join(modules, 'dsh-tool-registry-ptc/lib/index.js')).href);
const { defineTool } = await import(pathToFileURL(path.join(modules, 'dsh-tools/lib/index.js')).href);
const { readPluginInventory } = await import(pathToFileURL(path.join(modules, 'dsh-host-plugin-inventory/lib/index.js')).href);
const guardPlugin = await import('dsh-loop-guard');
export const name = 'loop-guard-acceptance';
export const inject = ['tools', 'webServer'];
export function apply(ctx) {
  const compactInventory = async () => {
    const inventory = await readPluginInventory(ctx, (specifier, parentURL) => ctx.get('pluginPackages')?.metaOf(specifier, parentURL));
    return { entries: inventory.entries.map(({ entryId, moduleName, enabled, fiberPhase }) => ({ entryId, moduleName, enabled, fiberPhase })), managementAvailable: inventory.managementAvailable };
  };
  let agent, sequence = 0, executions = 0, bypass = false;
  let ptc, ptcAgent;
  ctx.on('agent/created', payload => {
    if (payload.agent.session.header.cwd !== process.env.DSH_TEST_WORKSPACE) return;
    agent = payload.agent;
    if (!agent.session.snapshotEvents().some(e => e.type === 'assistant/message')) {
      agent.session.append('turn/start', { turn: 1 });
      agent.session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '隔离验收会话，未调用任何账号模型。' }] }, stream: [] }, { surfaceOp: 'append' });
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    }
  });
  ctx.on('tools/pre-execute', async (exec, next) => bypass ? { kind: 'allow' } : next(), { prepend: true });
  for (const name of ['guard_probe', 'guard_wait']) ctx.tools.register(defineTool({
    name, description: 'Offline acceptance fixture', parameters: {},
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false }, render: value => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) { executions++; if (name === 'guard_wait') await new Promise(resolve => { if (exec.signal.aborted) resolve(); else exec.signal.addEventListener('abort', resolve, { once: true }); }); return { ok: true }; },
  }));
  ctx.webServer.register({ kind: 'exact', path: '/loop-guard-acceptance', handler: async (req, res) => {
    if (req.method === 'GET') {
      return sendJson(res, 200, { settingsSchema: !!guardPlugin.Config, hostVersion: JSON.parse(fs.readFileSync(path.join(modules, '../../package.json'), 'utf8')).version, sessionId: agent?.session.id || null, executions, ptcLanguage: agent?.ctx.get('ptcRuntime')?.language || null, tools: agent ? agent.ctx.tools.getAll(agent).map(t => t.name) : [], ...(process.env.DSH_TEST_FULL_PROFILE === '1' ? { pluginInventory: await compactInventory() } : {}) });
    }
    try {
      const input = await readJson(req);
      if (!agent) throw new Error('No fixture session');
      if (input.action === 'bypass') { bypass = !!input.value; return sendJson(res, 200, { ok: true }); }
      if (input.mode === 'ptc' && !ptc) {
        ptcAgent = { session: agent.session, cancel: agent.cancel.bind(agent), status: 'running' };
        const scoped = createScope(agent.ctx, ptcAgent, { parent: agent });
        ptcAgent.ctx = scoped.ctx;
        const bindings = agent.ctx.tools.getAll(agent).filter(t => t.name !== 'run_code');
        ptc = new PtcToolRegistry(scoped.ctx, { name: 'run_code', host: 'bound' });
        ptc.include({ get: name => bindings.find(t => t.name === name), getAll: () => bindings });
        ptc.mountRoot();
        ctx.effect(() => () => scoped.dispose(), 'acceptance: PTC scope');
      }
      const owner = input.mode === 'ptc' ? ptcAgent : agent;
      const signal = new AbortController().signal;
      const toolStep = ToolStep.capture(owner.ctx.tools, owner);
      const result = await owner.ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'acceptance-' + (++sequence), name: input.tool || 'guard_probe', arguments: JSON.stringify(input.args || {}) }], signal, agent: owner, toolStep });
      return sendJson(res, 200, { ok: true, results: result.results, executions });
    } catch (e) { console.error('Isolated fixture error:', e.stack); return sendJson(res, 500, { error: e.message }); }
  } });
}
