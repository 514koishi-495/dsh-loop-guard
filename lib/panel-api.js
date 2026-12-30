import { sameOrigin, readJson, sendJson } from './request-security.js';
export async function handleExecutionRequest(runtime, req, res) {
  if (!sameOrigin(req)) return sendJson(res, 403, { ok: false, error: '请从当前 DeepSeek 窗口操作。' });
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/api/loop-guard/execution') {
    return sendJson(res, 200, { ok: true, csrf: runtime.security.token, ...runtime.snapshot((url.searchParams.get('sessionId') || '').slice(0, 256)), background: runtime.backgroundHealth?.snapshot() || { enabled: false } });
  }
  if (req.method !== 'POST' || url.pathname !== '/api/loop-guard/task-action') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
  if (!runtime.security.valid(req)) return sendJson(res, 403, { ok: false, error: '确认请求已过期，请刷新当前窗口。' });
  try {
    const input = await readJson(req);
    runtime.action(input);
    if (runtime.error) throw new Error(runtime.error);
    return sendJson(res, 200, { ok: true, ...runtime.snapshot(input.sessionId) });
  } catch (e) { return sendJson(res, runtime.error ? 503 : 400, { ok: false, error: String(e.message || e) }); }
}

export function sameOriginRequest(req) {
  return sameOrigin(req, req.method !== 'GET');
}
export async function handleFeatureRequest(req, res, features) {
  const send = (status, body) => sendJson(res, status, body);
  if (!sameOriginRequest(req)) { send(403, { ok: false, error: '请从当前 DeepSeek 窗口操作。' }); return; }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/api/loop-guard/details') { send(200, { ok: true, csrf: features.security.token, ...features.snapshot((url.searchParams.get('sessionId') || '').slice(0, 256)) }); return; }
  if (req.method !== 'POST' || url.pathname !== '/api/loop-guard/daily-limit') { send(405, { ok: false, error: 'method-not-allowed' }); return; }
  if (!features.security.valid(req)) { send(403, { ok: false, error: '确认请求已过期，请刷新面板。' }); return; }
  try {
    if (!String(req.headers?.['content-type'] || '').startsWith('application/json')) { send(415, { ok: false, error: 'application/json required' }); return; }
    const input = await readJson(req, 4096); features.daily.setLimit(input.limit, input.revision ?? 0);
    send(200, { ok: true, daily: features.daily.snapshot() });
  } catch (error) { send(features.daily.error ? 503 : 400, { ok: false, error: String(error.message || error) }); }
}

export function createPanelApi(usage, features, execution, config) {
  const routes = [
    { path: usage.USAGE_ROUTE_PATH, handler: (req,res) => usage.handleUsageRequest(req,res,config,execution) },
    ...['/api/loop-guard/details','/api/loop-guard/daily-limit'].map(path => ({path,handler:(req,res)=>handleFeatureRequest(req,res,features)})),
    ...(execution ? ['/api/loop-guard/execution','/api/loop-guard/task-action'].map(path=>({path,handler:(req,res)=>handleExecutionRequest(execution,req,res)})) : []),
  ].map(route=>({kind:'exact',...route}));
  return { routes, start(host,warn) {
      const mount = holder => {
        const server=holder.webServer ?? holder.reflect?.get?.('webServer');
        if(typeof server?.register!=='function')return;
        const disposers=[];
        const close=()=>{if(execution)execution.webReady=false;for(const release of disposers.splice(0).reverse()){try{release?.();}catch{}}};
        try {for(const route of routes)disposers.push(server.register(route));if(execution)execution.webReady=true;holder.effect(()=>close);}
        catch(error){close();warn(error);}
      };
      try {if(typeof host.inject==='function')host.inject(['webServer'],mount);else mount(host);}catch(error){warn(error);}
  } };
}

import { ACTIVE, isFinished } from './task-state.js';
import { outline } from './task-continuity.js';
export function taskSnapshot(runtime, id) {
  const t = runtime.current(id);
  const error = runtime.error || runtime.healthReason?.() || '';
  return { enabled: true, ready: runtime.ready && runtime.webReady && !error, error,
    defaults: { minutes: runtime.maxMs / 60000, maxCalls: runtime.maxCalls, workspace: runtime.workspace, chinese: runtime.chinese, operationApproval: runtime.operationApproval, progressMinutes: runtime.progressWatch.limitMs / 60000 },
    replyWatch: runtime.progressWatch.snapshot(t),
    task: t ? { ...t, replyWatch: undefined, members: [...t.members],
      continuity: undefined, outline: id === t.root ? outline(t) : undefined,
      recovery: id === t.root && t.state === 'stopped' ? { armed: runtime.recoveries.has(t), blocked: runtime.recoveryBlock(t) } : undefined,
      jobs: t.jobs.map(j => ({ ...j,
            canStop: id === t.root && t.state === 'stopped' && !isFinished(j) && j.status === 'running' && runtime.stoppableJobs.has(j),
            canConfirm: id === t.root && ['stopping', 'stopped'].includes(t.state) && !isFinished(j) && j.status === 'unknown' && runtime.wall() - j.unknownSince >= 30000 })),
      memberUsage: [...t.members].map(member => ({ id: member, parent: t.parents?.[member] || (member === t.root ? null : t.root), calls: t.memberCalls?.[member] || 0, ...runtime.memberUsage?.(member) })),
      remaining: { ms: t.maxMs ? Math.max(0, t.maxMs - t.elapsedMs) : null, calls: t.maxCalls ? Math.max(0, t.maxCalls - t.calls) : null },
      warnings: ACTIVE.has(t.state) && (t.maxMs > 0 && t.elapsedMs >= t.maxMs * .8 || t.maxCalls > 0 && t.calls >= t.maxCalls * .8) ? ['任务额度已使用至少 80%，请及时核对剩余工作。'] : [],
      running: undefined, lastTick: undefined, current: t.records.filter(r => r.status === 'running'),
      pending: [...runtime.pending.values()].filter(p => p.task === t.id).map(({ finish, decided, ...p }) => p),
      unverified: '仅记录可观察到的调用与结果；命令内部的全部文件改动和模型思考不能由此证明。' } : null };
}
