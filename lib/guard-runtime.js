// Plugin entry: compose accounting, policy, execution and optional host services.
import { createGuardFeatures, GUARD_HUB } from './feature-state.js';
import { createPanelApi } from './panel-api.js';
import { RuntimeScope } from './runtime-scope.js';
import { createBehaviorModule } from './behavior-rules.js';
import { bindExecutionHost } from './execution-host.js';
import { TaskController as ExecutionGuard } from './task-controller.js';
import { BackgroundHealth } from './background-health.js';
import { createUsageAccounting } from './usage-accounting.js';
import { createLoopPolicy, NEVER_BLOCK } from './loop-policy.js';
import { sessionIdOf } from './tool-fingerprints.js';
import { human } from './guard-messages.js';
import { readConfig } from './guard-config.js';

export function createGuardRuntime(ctx, config) {
  const cfg = readConfig(config);
  if (cfg.off) {
    try { (ctx?.logger?.info?.bind(ctx.logger) ?? console.info)('[loop-guard] 已被 DSH_LOOP_GUARD_OFF=1 关掉'); } catch {}
    return {start(){},close(){},modules:{}};
  }
  const usage = createUsageAccounting(ctx, cfg);
  const policy = createLoopPolicy(ctx, cfg, usage.policyState);
  const { STATE_FILE, log, flushPendingState } = usage;
  const ledgerOf = usage.denialLedger;
  const scope = new RuntimeScope(error => log(ctx, 'warn', String(error?.message || error)));
  const host = scope.host(ctx);
  const { deny } = policy;
  const features = createGuardFeatures({ file: STATE_FILE + '.daily.json', persist: cfg.persist, limitOverride: process.env.DSH_LOOP_GUARD_DAILY_MAX_TOKENS !== undefined || cfg.dailyMaxTokens > 0 ? cfg.dailyMaxTokens : undefined, costEnabled: cfg.cost });
  const execution = cfg.executionGuard ? new ExecutionGuard({ file: STATE_FILE + '.tasks.json', persist: cfg.persist, maxMs: cfg.taskMaxMinutes * 60000, maxCalls: cfg.taskMaxCalls, operationApproval: cfg.operationApproval, progressMinutes: cfg.progressMinutes, workspace: cfg.workspace, helperToolsDirectory: cfg.helperToolsDirectory, chinese: cfg.chinesePreset }) : undefined;
  const background = execution && cfg.backgroundHealth ? new BackgroundHealth({ file: STATE_FILE + '.health.json', persist: cfg.persist, warn: text => log(ctx, 'warn', text) }) : undefined;
  const behavior = createBehaviorModule(execution,cfg);
  const api=createPanelApi(usage,features,execution,cfg);
  const modules = { behavior, accounting:usage, budget:policy, daily:features.daily, notices:features, tasks:execution, approvals:execution?.operations, jobs:execution?.backgroundJobs, progress:execution?.progressWatch, health:background, persistence:execution?.persistence, panel:api };
  let started=false;
  return {modules, close:()=>scope.close(), start() { if(started||scope.closed)return;started=true;scope.attach(ctx);scope.own(()=>{features.daily.flush();usage.close();});try {
        if (background) {
          execution.backgroundHealth = background;
          features.hub.background = { snapshot: () => background.snapshot(), run: (...args) => background.requests.run(...args) };
          background.start(host);
        }
        if (execution) {
          features.security = execution.security;
          execution.healthReason = () => usage.error || features.daily.error;
          execution.memberUsage = usage.memberUsage;
          cfg.strictBudget = true; cfg.softLanding = false; cfg.sameErrorUnknownLimit = Infinity;
          execution.onExecuting = usage.executingCall;
          host.on('tools/result', usage.nativeResult);
          execution.budgetReason = (id, turn) => usage.budgetReason(id, turn, execution.current(id), features.daily.tripped());
          execution.onNewTask = task => {usage.resetTask(task); features.humanTurn(task.root);};
          execution.flushUsage = () => { features.daily.flush(); flushPendingState(); };
          const legacyPaused = features.hub.paused;
          features.hub.paused = id => { const previous = legacyPaused(id), task = execution.current(id); return previous.blocked || !task || ['running', 'waiting-approval', 'completed'].includes(task.state) ? previous : { blocked: true, code: 'LOOP_GUARD_EXECUTION', message: task.reason }; };
          bindExecutionHost(execution, ctx, exec => {
              const id = sessionIdOf(exec);
              const reason = execution.budgetReason(id);
              const verdict = features.daily.tripped() ? deny('今天的跨会话预算已到上限。', 'LOOP_GUARD_DAILY_BUDGET', ledgerOf(id))
              : reason && execution.current(id)?.root !== id ? deny(reason, 'LOOP_GUARD_FAMILY_BUDGET', ledgerOf(id)) : policy.judge(exec);
              features.recordCall(id, exec.name, verdict, false);
              return verdict;
            }, {scope,behavior});
        }
        globalThis[GUARD_HUB] = features.hub;
        host.effect(() => () => { if (globalThis[GUARD_HUB] === features.hub) delete globalThis[GUARD_HUB]; }, 'loop-guard: optional interaction hub');

        host.on('session/event', (session, event) => usage.sessionEvent(session, event, features, execution, policy));

        host.on('session/created', (session) => usage.sessionCreated(session, execution));

        host.on('session/disposed', (session) => usage.sessionDisposed(session, execution));

        host.on('tools/pre-execute', async (exec, next) => {
            try {
              if (execution) { const verdict = await execution.operations.prepare(exec); return verdict ?? next(); }
              const id = sessionIdOf(exec), tool = typeof exec?.name === 'string' ? exec.name : '';
              const settlement = NEVER_BLOCK.has(tool) || tool === '';
              const verdict = !settlement && features.daily.tripped() ? deny('今天的跨会话预算已到上限。请先汇报进度，或由用户修改每日预算。', 'LOOP_GUARD_DAILY_BUDGET', ledgerOf(id)) : policy.judge(exec);
              features.recordCall(id, tool, verdict, settlement);
              if (verdict !== undefined) return verdict;
            } catch (error) {
              log(ctx, 'warn', `判定出错，已拒绝：${error instanceof Error ? error.message : String(error)}`);
              return deny('执行护栏判定失败，本次调用已拒绝。', 'LOOP_GUARD_INTERNAL');
            }
            return next();
        });

        host.on('agent/pre-step', async (payload, next) => {
            try {
              const verdict = execution?.preStep(payload) ?? policy.beforeStep(payload);
              if (verdict !== undefined) return verdict;
              const decision = await next();
              return execution ? execution.progressWatch.filterDecision(execution.current(payload.agent?.session?.id), payload, decision) : decision;
            } catch (error) {
              log(ctx, 'warn', `步骤判定失败，已拒绝：${error instanceof Error ? error.message : String(error)}`);
              return { kind: 'reject' };
            }
        });

        api.start(host,error=>log(ctx,'warn',`用量端点注册失败（闸门不受影响）：${error.message||error}`));

        const cap = (value) => (Number.isFinite(value) ? human(value) : '不设限');
        log(
          ctx,
          'info',
          `已武装：本轮预算 ${human(cfg.maxTokens)} token（含该轮子代理），会话累计 ${cap(cfg.sessionMaxTokens)}，家族累计 ${cap(cfg.familyMaxTokens)}；` +
          `扇出上限 ${cfg.maxFanout} 个，workflow 内 ${cfg.maxWorkflowAgents} 个子代理，` +
          `子代理请求 ${cfg.maxSubagentRequests} 次 / 工具 ${cfg.maxSubagentTools} 次，` +
          `横向异常 ${cfg.outlierRatio} 倍（至少 ${cfg.outlierMinSiblings} 个兄弟），熔断 ${cfg.maxBatchFailures} 次；` +
          `同签名超 ${cfg.repeatLimit} 次拦、read 超 ${cfg.readRepeatLimit} 次拦、同骨架超 ${cfg.skeletonLimit} 次拦、` +
          `同错误超 ${cfg.sameErrorLimit} 次拦、乒乓循环 ${cfg.cycleLimit} 轮拦；` +
          (cfg.executionGuard ? `执行保护：${cfg.taskMaxMinutes || '不限'} 分钟/${cfg.taskMaxCalls || '不限'} 次调用，循环和预算持续拒绝，无逃生；` : `旧版兼容模式：重复类拦 ${cfg.maxDenials} 次后放行一次、配额类只豁免一次；`) +
          `纯输出门 ${cfg.pureTalkGuard ? `开（一轮纯输出 ${human(cfg.pureTalkTokens)} token 触发）` : '关（只计数不拦）'}，` +
          `同错误「认不出工具名」分支连拦 ${cap(cfg.sameErrorUnknownLimit)} 次后受限降级；` +
          `软着陆 ${cfg.softLanding ? '开' : '关'}，跨重启记账 ${cfg.persist ? '开' : '关'}，` +
          `记账存档 ${cfg.persist ? STATE_FILE : '关'}，诊断日志 ${cfg.log ? cfg.logFile : '关'}` +
          (usage.loadNote === '' ? '' : `；已从磁盘恢复 ${usage.loadNote}`)
        );
      } catch(error) {scope.close();throw error;} } };
}
