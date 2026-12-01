import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readJson, sendJson } from '../lib/request-security.js';
const modules = process.env.DSH_TEST_RUNTIME_MODULES;
const { NativeToolExecutor } = await import(pathToFileURL(path.join(modules, 'dsh-tool-executor-native/lib/index.js')).href);
const { PtcExecutor } = await import(pathToFileURL(path.join(modules, 'dsh-tool-executor-ptc/lib/index.js')).href);
const { defineTool } = await import(pathToFileURL(path.join(modules, 'dsh-tools/lib/index.js')).href);
export const name = 'loop-guard-acceptance';
export const inject = ['tools', 'webServer'];
export function apply(ctx) {
  let agent, sequence = 0, executions = 0, bypass = false;
  const executor = new NativeToolExecutor(ctx);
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
      const admitted = agent ? await ctx.tools.resolve({ agent, signal: AbortSignal.timeout(10000), modelSelection: { provider: 'offline-acceptance', model: 'offline' } }) : undefined;
      try { return sendJson(res, 200, { sessionId: agent?.session.id || null, executions, ptcLanguage: agent?.ctx.get('ptcRuntime')?.language || null, tools: agent ? ctx.tools.schemas(agent, admitted).map(t => t.name) : [] }); }
      finally { admitted?.dispose(); }
    }
    try {
      const input = await readJson(req);
      if (!agent) throw new Error('No fixture session');
      if (input.action === 'bypass') { bypass = !!input.value; return sendJson(res, 200, { ok: true }); }
      const selected = input.mode === 'ptc' ? new PtcExecutor(agent.ctx) : executor;
      const signal = new AbortController().signal, toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'offline-acceptance', model: 'offline' } });
      let result; try { result = await selected.execute({ calls: [{ type: 'tool-call', id: 'acceptance-' + (++sequence), name: input.tool || 'guard_probe', arguments: JSON.stringify(input.args || {}) }], signal, agent, toolSet }); } finally { toolSet.dispose(); }
      return sendJson(res, 200, { ok: true, results: result.results, executions });
    } catch (e) { return sendJson(res, 500, { error: e.message }); }
  } });
}
