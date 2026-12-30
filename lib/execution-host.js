import { RuntimeScope } from './runtime-scope.js';
import { createBehaviorModule } from './behavior-rules.js';
import { goalClosed, restoreOutline } from './task-continuity.js';
export function bindExecutionHost(runtime, ctx, legacyJudge, { scope, behavior } = {}) {
    scope ||= new RuntimeScope();
    behavior ||= createBehaviorModule(runtime);
    scope.attach(ctx);
    ctx = scope.host(ctx);
    const install = holder => {
      const tools = holder.tools ?? holder.reflect?.get?.('tools'), prompt = holder.systemPrompt ?? holder.reflect?.get?.('systemPrompt');
      if (typeof tools?.guard !== 'function' || typeof prompt?.context !== 'function') return;
      const dispose = tools.guard(exec => runtime.operations.finalGuard(exec, legacyJudge));
      let disposePrompt;
      try { disposePrompt = prompt.context({ name: 'loop-guard:execution-boundaries', order: 950, required: true, interpolate: false, text: ({ agent }) => behavior.render(agent) }); }
      catch(error) { runtime.ready=false;dispose?.();throw error; }
      runtime.ready = true;
      holder.effect?.(() => () => { runtime.ready = false; dispose?.(); disposePrompt?.(); }, 'loop-guard: execution services');
    };
    if (typeof ctx.inject === 'function') {
      ctx.inject(['tools', 'systemPrompt'], install);
      ctx.inject(['jobs'], holder => { runtime.jobs = holder.jobs ?? holder.reflect?.get?.('jobs'); holder.effect?.(() => () => { runtime.jobs = undefined; }, 'loop-guard: jobs'); });
    } else { install(ctx); runtime.jobs = ctx.jobs; }
    ctx.on('agent/inbox/inserted', ({ agent, message }) => runtime.userInput(agent, message));
    ctx.on('agent/status', ({ agent, status }) => {
      if (status !== 'idle') { runtime.observeAgent(agent); return; }
      const id = agent?.session?.id, t = runtime.current(id);
      if (!t || runtime.agents.get(id) !== agent) return;
      runtime.clock(t); t.running.delete(id); runtime.progressWatch.pump(t); runtime.maybeComplete(t);
    });
    ctx.on('agent/disposed', ({ agent }) => {
      const id = agent?.session?.id;
      if (runtime.agents.get(id) === agent) runtime.agents.delete(id);
    });
    ctx.on('agent/assistant-stream', ({ agent, frame }) => runtime.progressWatch.stream(agent, frame));
    ctx.on('agent/request', async ({ agent, turn, step }, next) => {
      const config = await next();
      const id = agent?.session?.id, task = runtime.current(id);
      if (task) runtime.clock(task);
      const reason = runtime.reason(task) || runtime.budgetReason?.(id, turn);
      if (reason) {
        if (task && ACTIVE.has(task.state)) runtime.stop(task, reason);
        throw new Error(reason);
      }
      const watch = task.replyWatch, dispatch = watch?.checkpoint?.dispatch;
      if (id === task.root && dispatch && dispatch.turn === turn && dispatch.step === step && (dispatch.revision !== watch.userRevision || watch.checkpoint.superseded || goalClosed(task))) {
        watch.skippedTurn = turn;
        agent.cancel({ kind: 'hook', reason: 'loop-guard newer input' }, { keepInbox: true });
        throw new Error('已收到新指令，取消旧的自动请求。');
      }
      return runtime.progressWatch.requestConfig(agent, config);
    });
    ctx.on('session/created', session => restoreOutline(runtime.attach(session), session));
    ctx.on('session/event', (session, event) => runtime.sessionEvent(session, event));
    ctx.on('tools/execute', (exec, next) => runtime.operations.execute(exec, next));
    ctx.on('tools/result', (exec, result) => runtime.operations.result(exec, result));
    const timer = scope.interval(() => runtime.tick(), 250);
    ctx.effect?.(() => () => { clearInterval(timer); for (const t of runtime.tasks.values()) runtime.stop(t, '执行护栏已卸载。', { preserveJobs: !!t.preservingJobs }); if (runtime.store?.pending || runtime.dirty.size) runtime.save(); }, 'loop-guard: task clock');
  }
