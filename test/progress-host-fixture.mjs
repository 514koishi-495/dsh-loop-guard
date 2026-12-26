import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
const modules = process.env.DSH_TEST_RUNTIME_MODULES;
const { LlmAdapter, createUserMessage } = await import(pathToFileURL(path.join(modules, 'dsh-llm/lib/index.js')).href);
const { defineTool } = await import(pathToFileURL(path.join(modules, 'dsh-tools/lib/index.js')).href);
export const name = 'loop-guard-progress-fixture';
export const inject = ['agents', 'llm', 'tools', 'webServer'];
export function apply(ctx) {
  let agent, requests = [], work = 0, seq = 0;
  class OfflineAdapter extends LlmAdapter {
    async *stream(options) {
      const control = options.messages.findLast(m => ['user', 'loop-guard-progress'].includes(m.source?.kind));
      const action = control?.source.kind === 'loop-guard-progress' ? control.source.action : 'work';
      const fallback = action === 'resume' && control.content?.some(b => b.text?.includes('progress report had no usable response'));
      requests.push({ action, maxTokens: options.maxTokens, fallback: !!fallback });
      if (process.env.DSH_TEST_INTERRUPT === '1' && action === 'report' && requests.filter(r => r.action === 'report').length === 1) {
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '进度如何？继续当前工作。' }] }));
      }
      if (process.env.DSH_TEST_STREAM === '1' && work === 1 && action === 'work' && !requests.some(r => r.streaming)) {
        const marker = requests.at(-1);
        marker.streaming = true; marker.blocks = 0;
        for (let i = 0; i < 80; i++) {
          if (options.signal?.aborted) return;
          marker.blocks++;
          yield { type: 'block-end', index: i, block: { type: 'text', text: '离线正文段落 ' + i } };
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        yield { type: 'finish', reason: { kind: 'completed' } }; return;
      }
      const empty = process.env.DSH_TEST_EMPTY_REPORT === '1' && action === 'report' && requests.filter(r => r.action === 'report').length === 1;
      if (action === 'report') yield { type: 'block-end', index: 0, block: { type: 'text', text: empty ? ' ' : '隔离测试进展：已经执行了 ' + work + ' 次模拟工作；这是离线固定回复，不是个人模型输出。' } };
      else yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'work-' + ++seq, name: 'progress_fixture_work', arguments: '{}' } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'completed' } };
    }
  }
  ctx.llm.registerAdapter(['loop-guard-offline-fixture'], new OfflineAdapter());
  ctx.tools.register(defineTool({ name: 'progress_fixture_work', description: 'Offline cancellable test work', parameters: {},
    output: { schema: { type: 'object', properties: { ok: { type: 'boolean', required: true } }, additionalProperties: false }, render: value => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(_args, exec) {
      work++;
      await new Promise(resolve => { const timer = setTimeout(done, 3000); function done() { clearTimeout(timer); exec.signal.removeEventListener('abort', done); resolve(); } if (exec.signal.aborted) done(); else exec.signal.addEventListener('abort', done, { once: true }); });
      return { ok: true };
    }
  }));
  ctx.webServer.register({ kind: 'exact', path: '/progress-fixture', handler: async (req, res) => {
    res.setHeader('content-type', 'application/json');
    try {
      if (req.method === 'POST' && !agent) {
        const handle = await ctx.agents.create({ sessionId: randomUUID(), agentOptions: { provider: 'loop-guard-offline-fixture', model: 'offline', maxTokens: 4096 }, meta: { cwd: process.env.DSH_TEST_WORKSPACE } });
        agent = handle.agent;
        agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '离线固定流程验收：重复执行模拟工作，验证定时回复与总时限。' }] }));
      }
      res.end(JSON.stringify({ hostVersion: JSON.parse(fs.readFileSync(path.join(modules, '../../package.json'))).version, sessionId: agent?.session.id, status: agent?.status, requests, work, fallbackResume: requests.some(r => r.fallback), visibleReplies: agent ? agent.session.snapshotEvents().filter(e => e.type === 'assistant/message' && e.data?.message.content.some(b => b.type === 'text' && b.text?.trim())).length : 0 }));
    } catch (error) { res.statusCode = 500; res.end(JSON.stringify({ error: error.message })); }
  } });
}
