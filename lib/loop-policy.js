// Budget, repeated-call and fanout decisions for one mounted plugin.
import fs from 'node:fs';
import path from 'node:path';
import {
  human, shortLine, turnSpendNote, turnBudgetText,
  turnBudgetShortText, softLandingText, softLandingShortText, sessionBudgetText,
  sessionBudgetShortText, familyBudgetText, familyBudgetShortText, requestBudgetText,
  requestBudgetShortText, toolBudgetText, toolBudgetShortText, outlierText,
  outlierShortText, fingerprintParts, sameErrorText, sameErrorShortText,
  cycleText, cycleShortText, skeletonText, skeletonShortText,
  breakerText, breakerShortText, fanoutText, fanoutShortText,
  workflowText, workflowShortText, repeatText, repeatShortText
} from './guard-messages.js';
import { shortHash, skeletonFor, signatureOf, estimateAgents, sessionIdOf } from './tool-fingerprints.js';
import { countExecutedTool, numberOr0 } from './usage-events.js';
import { DENY_SEEN_CAP, SIGNATURE_CAP, ESCAPE_CAP } from './usage-accounting.js';
export const NEVER_BLOCK = new Set([
    'todo_write',
    'todo_read',
    'job_list',
    'job_output',
    'job_kill',
    'ask_user_question',
    'update_goal',
    'get_goal',
    'acp_status',
    'acp_cache',
    'search_context'
]);

const SPAWN_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow']);

const SOFT_ALLOW = new Set([
    'read',
    'write',
    'edit',
    'glob',
    'grep',
    'todo_write',
    'todo_read',
    'ask_user_question',
    'job_list',
    'job_output',
    'job_kill',
    'update_goal',
    'get_goal'
]);

export function createLoopPolicy(ctx, cfg, usage) {
  const { log, fileLog, evictOldest, ledgerOf, ledgers, parents, childrenOf, rootOf, liveDescendants, stateStats, isSubagentSession, linkTo } = usage;
  function escapeKeyFor(ledger, prefix, signature) {
    const key = `${prefix}${shortHash(signature)}`;

    const keys = Object.keys(ledger.escape);
    if (keys.length > ESCAPE_CAP) {
      for (const old of keys) {
        if (old === key) continue;
        if (!old.startsWith(prefix)) continue;
        delete ledger.escape[old];

        fileLog('info', `逃生计数表已满（${ESCAPE_CAP}），淘汰该前缀下最旧的一条 ${old} —— 该签名重新计数（只会更严，不会锁死）；本次要用的 ${key} 不受影响`);
        break;
      }
    }
    return key;
  }

  function allowExecuted(ledger) {
    countExecutedTool(ledger);
    return undefined;
  }

  function deny(reason, code, ledger, evidence) {
    if (ledger !== undefined) {
      ledger.gateStats.denied += 1;
      stateStats.denied += 1;
    }
    return { kind: 'deny', reason, info: { name: 'LoopGuard', code, reason }, ...(evidence ? { evidence } : {}) };
  }

  function gateText(ledger, gate, full, short) {
    const seen = ledger.denySeen;
    if (seen[gate] === true) return short;
    const keys = Object.keys(seen);
    if (keys.length >= DENY_SEEN_CAP) delete seen[keys[0]];
    seen[gate] = true;
    return full;
  }

  function tryDeny(ctx, ledger, key, cfg, label) {
    if (cfg.executionGuard) return true;
    const used = numberOr0(ledger.escape[key]);
    if (used >= cfg.maxDenials) {
      ledger.escape[key] = 0;
      ledger.gateStats.released += 1;
      stateStats.released += 1;
      log(ctx, 'warn', `${label}：已连拦 ${cfg.maxDenials} 次，按逃生门放行一次 —— 这是保险丝，不是刹车（agent 不能被永久锁死）；如果它一直撞这一处，请人工看一眼它到底卡在哪，或者调高对应的上限（环境变量 DSH_LOOP_GUARD_* / 设置面板里同一个字段）`);
      return false;
    }
    ledger.escape[key] = used + 1;
    return true;
  }

  function tryBudgetDeny(ctx, ledger, key, cfg, label) {
    return cfg.strictBudget || tryDeny(ctx, ledger, key, cfg, label);
  }

  function quotaExempt(ctx, ledger, cfg, key, label) {
    if (cfg.executionGuard) return false;
    if (ledger.quotaExempted[key] === true) return false;
    ledger.quotaExempted[key] = true;
    ledger.gateStats.exempted += 1;
    stateStats.exempted += 1;
    log(ctx, 'warn', `${label}：配额已用完，按一次性豁免放行这一次（只豁免一次，之后每一次超配额都会拦；与 maxDenials 无关）—— 这是保险丝，不是刹车；要真继续，请调高对应的上限（DSH_LOOP_GUARD_* 环境变量或设置面板里同一个字段）`);
    return true;
  }

  function cycleOf(ledger, signature, cfg) {
    const recent = ledger.recent;
    recent.push(signature);
    while (recent.length > 12) recent.shift();
    if (recent.length < 6) return undefined;
    const counts = new Map();
    for (let index = 1; index < recent.length; index += 1) {

      if (recent[index - 1] === recent[index]) continue;
      const key = `${recent[index - 1]}\u0000${recent[index]}`;
      const seen = (counts.get(key) ?? 0) + 1;
      if (seen >= cfg.cycleLimit) return key;
      counts.set(key, seen);
    }
    return undefined;
  }

  function perRequestOf(ledger) {
    const denominator = Math.max(1, ledger.requests, ledger.modelCalls);
    return ledger.totalInput / denominator;
  }

  function outlierOf(ledger, sessionId, cfg) {
    const parent = parents.get(sessionId);
    if (parent === undefined) return undefined;
    const siblings = childrenOf.get(parent);
    if (siblings === undefined || siblings.size < cfg.outlierMinSiblings) return undefined;
    const values = [];
    for (const id of siblings) values.push(perRequestOf(ledgerOf(id)));
    if (values.length < cfg.outlierMinSiblings) return undefined;

    if (ledger.totalInput < cfg.outlierFloorTokens) return undefined;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    if (!(median > 0)) return undefined;
    const own = perRequestOf(ledger);
    if (own <= median * cfg.outlierRatio) return undefined;
    return {
      median,
      own,
      ratio: own / median,
      siblings: values.length,
      totalInput: ledger.totalInput,
      requests: Math.max(ledger.requests, ledger.modelCalls)
    };
  }

  function breakerOf(rootId, cfg) {
    const ledger = ledgerOf(rootId);
    if (ledger.childFailures < cfg.maxBatchFailures) return undefined;
    return { failures: ledger.childFailures, need: cfg.maxBatchFailures };
  }

  function pureTalkHit(ledger, cfg) {

    return ledger.turnOutput - ledger.turnOutputAtLastTool >= cfg.pureTalkTokens;
  }

  function warnPureTalkOnce(ctx, ledger, sessionId, cfg, where) {
    if (ledger.pureTalkWarnedTurn === ledger.turn) return;
    ledger.pureTalkWarnedTurn = ledger.turn;
    log(ctx, 'warn', `[${sessionId}] 纯输出门命中（${where}）：距上一次真的执行过工具调用以来已输出 ${human(ledger.turnOutput - ledger.turnOutputAtLastTool)} / ${human(cfg.pureTalkTokens)} token，期间没有再执行过工具 —— 停止生成并提醒交账（除交账白名单外一律 deny）`);
  }

  function pureTalkText(ledger, cfg) {
    const since = ledger.turnOutput - ledger.turnOutputAtLastTool;
    return [
      '【执行护栏 · 本轮只有输出，没有任何交账动作】',
      `自本轮上一次真的执行过工具调用以来，已经累计输出 ${human(since)} token（阈值 ${human(cfg.pureTalkTokens)}），这期间没有再执行过工具 —— 也就是说这段钱全花在说话上，没有换来任何可核查的进展。`,
      '从现在起：交账白名单（todo_write / todo_read / job_list / job_output / job_kill / ask_user_question / update_goal / get_goal / acp_status / acp_cache / search_context）照常可用，**其余工具调用都会被拦**。',
      '请立刻做两件事：1) 用 todo_write / update_goal 把「已经做完什么 / 还剩什么」交账落下来；2) 停止继续铺陈，把结论收敛成可以直接用的东西。',
      '这道门是提醒交账的门，不是预算门：交了账、进入新一轮（新 turn）就重新起算。'
    ].join('\n');
  }

  function pureTalkShortText(ledger, cfg) {
    return shortLine(
      '本轮只有输出，没有交账',
      `距上一次真的执行过工具调用以来已输出 ${human(ledger.turnOutput - ledger.turnOutputAtLastTool)} / ${human(cfg.pureTalkTokens)} token，期间没有再执行过工具`,
      '先用 todo_write / update_goal 交账，停止继续铺陈；除交账白名单外工具调用一律会被拦。'
    );
  }

  function maybeWarn(ctx, cfg, ledger, sessionId) {
    const turnTotal = ledger.turnInput + ledger.familyTurnInput;

    if (turnTotal >= cfg.maxTokens) ledger.tripped = true;
    if (!ledger.warned && turnTotal >= cfg.maxTokens * cfg.warnRatio) {
      ledger.warned = true;
      const percent = Math.round((turnTotal / cfg.maxTokens) * 100);
      log(ctx, 'warn', `[${sessionId}] 本轮已用 ${human(turnTotal)} / ${human(cfg.maxTokens)}（${percent}%）${turnSpendNote(ledger)}`);
    }

    if (!ledger.warnedSession && Number.isFinite(cfg.sessionMaxTokens) && ledger.totalInput >= cfg.sessionMaxTokens * cfg.warnRatio) {
      ledger.warnedSession = true;
      const percent = Math.round((ledger.totalInput / cfg.sessionMaxTokens) * 100);
      log(ctx, 'warn', `[${sessionId}] 整个会话已用 ${human(ledger.totalInput)} / ${human(cfg.sessionMaxTokens)}（${percent}%）—— 到线后会硬停手`);
    }
  }

  function judgeGates(ctx, cfg, exec) {
    const toolName = typeof exec?.name === 'string' ? exec.name : '';
    const args = exec?.arguments ?? exec?.args ?? {};

    const sessionId = sessionIdOf(exec);
    const ledger = ledgerOf(sessionId);
    if (cfg.executionGuard) {
      if (ledger.trippedSession || ledger.totalInput >= cfg.sessionMaxTokens) return deny('会话预算已到上限，白名单不能绕过。', 'LOOP_GUARD_SESSION_BUDGET', ledger);
      if (ledger.tripped || ledger.turnInput + ledger.familyTurnInput >= cfg.maxTokens) return deny('本轮预算已到上限，白名单不能绕过。', 'LOOP_GUARD_BUDGET_EXHAUSTED', ledger);
      if (ledger.trippedFamily || ledger.totalInput + ledger.familyInput >= cfg.familyMaxTokens) return deny('家族预算已到上限，白名单不能绕过。', 'LOOP_GUARD_FAMILY_BUDGET', ledger);
    }

    const execSession = exec?.agent?.session;
    if (execSession !== undefined && execSession !== null) {
      if (isSubagentSession(execSession)) {
        ledger.isSubagent = true;
        const parent = execSession.header?.parentSession;
        if (parent !== undefined && parent !== null) linkTo(String(parent), sessionId);
      }
    }
    ledger.lastSeen = Date.now();

    maybeWarn(ctx, cfg, ledger, sessionId);

    if (toolName === '') return undefined;
    if (NEVER_BLOCK.has(toolName)) {
      countExecutedTool(ledger, false);
      return undefined;
    }

    if (cfg.pureTalkGuard && pureTalkHit(ledger, cfg)) {
      warnPureTalkOnce(ctx, ledger, sessionId, cfg, 'tools/pre-execute');
      log(ctx, 'warn', `[${sessionId}] 纯输出门：拦下 ${toolName}（距上一次真的执行过工具调用以来已输出 ${human(ledger.turnOutput - ledger.turnOutputAtLastTool)} token、期间没有执行过工具）`);
      return deny(
        gateText(ledger, `pure-talk#${String(ledger.turn)}`, pureTalkText(ledger, cfg), pureTalkShortText(ledger, cfg)),
        'LOOP_GUARD_SETTLE_REQUIRED',
        ledger
      );
    }

    let signature = signatureOf(toolName, args);
    if (cfg.executionGuard && exec.host === undefined && ['read', 'read_image'].includes(toolName) && path.isAbsolute(args.file_path || '')) {
      try { const stat = fs.statSync(args.file_path); signature += `::version=${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`; } catch {}
    }

    const exemptIn = !cfg.executionGuard && ledger.escapeSig === signature && ledger.escapeSigUsed !== true;

    if (ledger.trippedSession || ledger.totalInput >= cfg.sessionMaxTokens) {
      if (!ledger.trippedSession) {
        ledger.trippedSession = true;

        ledger.trippedSessionTurn = ledger.turn;
        log(ctx, 'warn', `[${sessionId}] 会话预算用尽：${human(ledger.totalInput)} / ${human(cfg.sessionMaxTokens)} —— 硬停手，并拒绝再开新一轮`);
      }
      if (tryBudgetDeny(ctx, ledger, `session-budget#${String(ledger.trippedSessionTurn)}`, cfg, '会话预算用尽')) {
        return deny(gateText(ledger, 'session-budget', sessionBudgetText(ledger, cfg), sessionBudgetShortText(ledger, cfg)), 'LOOP_GUARD_SESSION_BUDGET', ledger);
      }
    }

    const turnTotal = ledger.turnInput + ledger.familyTurnInput;
    if (ledger.tripped || turnTotal >= cfg.maxTokens) {

      const turnKey = `turn-budget#${String(ledger.turn)}`;
      if (cfg.softLanding) {
        if (!SOFT_ALLOW.has(toolName) && toolName !== '') {
          if (tryBudgetDeny(ctx, ledger, `${turnKey}-soft`, cfg, '软着陆')) {
            log(ctx, 'warn', `[${sessionId}] 软着陆：拦下 ${toolName}`);
            return deny(gateText(ledger, `soft-landing#${String(ledger.turn)}`, softLandingText(ledger, cfg, toolName), softLandingShortText(ledger, cfg, toolName)), 'LOOP_GUARD_SOFT_LANDING', ledger);
          }
        }
      } else {
        if (!ledger.tripped) {
          ledger.tripped = true;
          log(ctx, 'warn', `[${sessionId}] 本轮预算用尽：${human(turnTotal)} / ${human(cfg.maxTokens)}${turnSpendNote(ledger)} —— 硬停手`);
        }
        if (tryBudgetDeny(ctx, ledger, turnKey, cfg, '本轮预算用尽')) {
          return deny(gateText(ledger, turnKey, turnBudgetText(ledger, cfg), turnBudgetShortText(ledger, cfg)), 'LOOP_GUARD_BUDGET_EXHAUSTED', ledger);
        }
      }
    }

    const familyTotal = ledger.totalInput + ledger.familyInput;
    if (ledger.trippedFamily || familyTotal >= cfg.familyMaxTokens) {
      if (!ledger.trippedFamily) {
        ledger.trippedFamily = true;
        ledger.trippedFamilyAt = ledger.turn;
        log(ctx, 'warn', `[${sessionId}] 家族预算用尽：${human(familyTotal)} / ${human(cfg.familyMaxTokens)} —— 硬停手`);
      }
      if (tryBudgetDeny(ctx, ledger, `family-budget#${String(ledger.trippedFamilyAt)}`, cfg, '家族预算用尽')) {
        return deny(gateText(ledger, 'family-budget', familyBudgetText(ledger, cfg), familyBudgetShortText(ledger, cfg)), 'LOOP_GUARD_FAMILY_BUDGET', ledger);
      }
    }

    if (ledger.isSubagent) {
      if (ledger.modelCalls >= cfg.maxSubagentRequests && !quotaExempt(ctx, ledger, cfg, 'requests', `[${sessionId}] 子代理请求数到顶`)) {
        log(ctx, 'warn', `[${sessionId}] 子代理请求数到顶：${ledger.modelCalls} —— 拦`);
        return deny(gateText(ledger, 'subagent-requests', requestBudgetText(ledger, cfg), requestBudgetShortText(ledger, cfg)), 'LOOP_GUARD_SUBAGENT_REQUESTS', ledger);
      }
      if (ledger.toolCalls >= cfg.maxSubagentTools && !quotaExempt(ctx, ledger, cfg, 'tools', `[${sessionId}] 子代理工具数到顶`)) {
        log(ctx, 'warn', `[${sessionId}] 子代理工具数到顶：${ledger.toolCalls} —— 拦`);
        return deny(gateText(ledger, 'subagent-tools', toolBudgetText(ledger, cfg), toolBudgetShortText(ledger, cfg)), 'LOOP_GUARD_SUBAGENT_TOOLS', ledger);
      }
      const outlier = outlierOf(ledger, sessionId, cfg);

      if (outlier !== undefined && !exemptIn) {
        if (tryDeny(ctx, ledger, 'outlier', cfg, '横向异常')) {
          log(ctx, 'warn', `[${sessionId}] 横向异常：每次请求 ${human(outlier.own)} vs 兄弟中位数 ${human(outlier.median)}（${outlier.ratio.toFixed(1)} 倍）—— 拦`);
          return deny(gateText(ledger, 'outlier', outlierText(ledger, cfg, outlier), outlierShortText(ledger, cfg, outlier)), 'LOOP_GUARD_OUTLIER', ledger);
        }

        ledger.escapeSig = signature;
        ledger.escapeSigUsed = false;
      }
    }

    if (SPAWN_TOOLS.has(toolName)) {
      const root = rootOf(sessionId);
      const breaker = breakerOf(root, cfg);
      if (breaker !== undefined && !quotaExempt(ctx, ledger, cfg, 'breaker', `[${root}] 熔断`)) {
        log(ctx, 'warn', `[${root}] 熔断：已有 ${breaker.failures} 个子代理烧多吐少 —— 拦下新的 spawn`);
        return deny(gateText(ledger, 'breaker', breakerText(breaker, cfg), breakerShortText(breaker, cfg)), 'LOOP_GUARD_BREAKER', ledger);
      }
      const alive = liveDescendants(root, cfg);
      if (alive >= cfg.maxFanout && !quotaExempt(ctx, ledger, cfg, 'fanout', `[${root}] 扇出到顶`)) {
        log(ctx, 'warn', `[${root}] 扇出到顶：同时活着 ${alive} 个子代理 —— 拦下新的 spawn`);
        return deny(gateText(ledger, 'fanout', fanoutText(alive, cfg), fanoutShortText(alive, cfg)), 'LOOP_GUARD_FANOUT', ledger);
      }
      if (toolName === 'workflow') {
        const estimate = estimateAgents(args?.script, args?.args ?? args);
        if (estimate.estimated > cfg.maxWorkflowAgents && !quotaExempt(ctx, ledger, cfg, 'workflow', `[${sessionId}] workflow 扇出过大`)) {
          log(ctx, 'warn', `[${sessionId}] workflow 扇出估计 ${estimate.estimated} 个子代理（${estimate.calls} 处 agent() × ${estimate.multiplier}）—— 拦`);
          return deny(gateText(ledger, 'workflow', workflowText(estimate, cfg), workflowShortText(estimate, cfg)), 'LOOP_GUARD_WORKFLOW_FANOUT', ledger);
        }
      }
    }

    if (ledger.sameErrorTripped) {
      const unknownToolBranch = ledger.lastErrorTool === '';
      const branchActive = unknownToolBranch ? !ledger.unknownToolDegraded : toolName === ledger.lastErrorTool;
      if (branchActive) {
        if (tryDeny(ctx, ledger, 'sameError', cfg, '同一个错误反复出现')) {
          if (unknownToolBranch) {
            ledger.unknownToolDenials += 1;
            if (ledger.unknownToolDenials >= cfg.sameErrorUnknownLimit) {
              ledger.unknownToolDegraded = true;
              fileLog('info', `[${sessionId}] 同错误门认不出报错工具名，已连拦 ${ledger.unknownToolDenials} 次 —— 已受限降级：这一分支不再拦，其余同错误门照常按 lastErrorTool 拦`);
              log(ctx, 'warn', `[${sessionId}] 同错误门认不出报错工具名（只能全局拦），已连拦 ${ledger.unknownToolDenials} 次 —— 已受限降级：停止拦这一种分支（其余同错误门照常拦对应工具）`);
            }
          }

          const fingerprint = fingerprintParts(ledger.lastError);
          const shown = fingerprint.tool === ''
          ? fingerprint.body.slice(0, 120)
          : `${fingerprint.tool} — ${fingerprint.body.slice(0, 120)}`;
          log(ctx, 'warn', `[${sessionId}] 同一个错误已出现 ${ledger.lastErrorCount} 次 —— 拦：${shown}`);
          return deny(gateText(ledger, 'same-error', sameErrorText(ledger, cfg), sameErrorShortText(ledger, cfg)), 'LOOP_GUARD_SAME_ERROR', ledger, { observed: ledger.lastErrorCount, limit: cfg.sameErrorLimit });
        }
        ledger.sameErrorTripped = false;
      }
    }

    const polling = cfg.executionGuard && ['job_output', 'job_list', 'ops_result'].includes(toolName);
    if (polling) return allowExecuted(ledger);
    const cycle = cycleOf(ledger, signature, cfg);
    if (cycle !== undefined) {
      if (exemptIn) {
        ledger.escapeSigUsed = true;
        fileLog('info', `[${sessionId}] 乒乓循环门消费掉上一次的豁免（照原样再发一次）：${signature.slice(0, 120)}`);

        return allowExecuted(ledger);
      }
      if (tryDeny(ctx, ledger, 'cycle', cfg, '乒乓循环')) {
        const [left, right] = cycle.split('\u0000');
        log(ctx, 'warn', `[${sessionId}] 乒乓循环 ${cfg.cycleLimit} 轮 —— 拦`);
        return deny(gateText(ledger, 'cycle', cycleText(cfg, left, right), cycleShortText(cfg, left, right)), 'LOOP_GUARD_CYCLE', ledger, { observed: cfg.cycleLimit, limit: cfg.cycleLimit });
      }
    }

    const skeleton = skeletonFor(toolName, signature);
    const skeletonRecord = ledger.skeletons.get(skeleton) ?? { count: 0 };
    const preciseRead = cfg.executionGuard && ['read', 'read_image', 'grep', 'glob', 'ops_inspect_local_file', 'ops_stat', 'ops_read_table', 'ops_read_docx', 'ops_read_pdf', 'ops_diff', 'ops_read_files', 'ops_glob', 'ops_grep'].includes(toolName);
    if (!preciseRead && skeletonRecord.count >= cfg.skeletonLimit) {

      const skeletonKey = escapeKeyFor(ledger, 'skeleton#', skeleton);
      if (exemptIn) {
        fileLog('info', `[${sessionId}] 同骨架门为刚被逃生门放行的同签名调用让路：${skeleton.slice(0, 120)}`);
      } else if (tryDeny(ctx, ledger, skeletonKey, cfg, '同骨架重复')) {
        log(ctx, 'warn', `[${sessionId}] 同骨架调用第 ${skeletonRecord.count + 1} 次 —— 拦：${skeleton.slice(0, 120)}`);
        return deny(gateText(ledger, `skeleton#${shortHash(skeleton)}`, skeletonText(toolName, skeletonRecord.count, cfg.skeletonLimit, skeleton), skeletonShortText(toolName, skeletonRecord.count, cfg.skeletonLimit, skeleton)), 'LOOP_GUARD_SKELETON', ledger, { observed: skeletonRecord.count + 1, limit: cfg.skeletonLimit });
      } else {

        ledger.escapeSig = signature;
        ledger.escapeSigUsed = false;
      }
    }
    skeletonRecord.count += 1;
    if (ledger.skeletons.size > SIGNATURE_CAP && !ledger.skeletons.has(skeleton)) evictOldest(ledger.skeletons, '骨架指纹表');
    ledger.skeletons.set(skeleton, skeletonRecord);

    const limit = toolName === 'read' ? cfg.readRepeatLimit : cfg.repeatLimit;
    const record = ledger.signatures.get(signature) ?? { count: 0 };

    if (record.count >= limit) {

      const escapeKey = escapeKeyFor(ledger, 'repeat#', signature);
      if (exemptIn) {

        ledger.escapeSigUsed = true;
        record.count += 1;
        ledger.signatures.set(signature, record);
        fileLog('info', `[${sessionId}] 同签名门消费掉上一次的豁免（照原样再发一次）：${signature.slice(0, 120)}`);

        return allowExecuted(ledger);
      }
      if (tryDeny(ctx, ledger, escapeKey, cfg, '同一签名重复')) {
        log(ctx, 'warn', `[${sessionId}] 拦下第 ${record.count + 1} 次同签名调用：${signature.slice(0, 160)}`);
        return deny(gateText(ledger, `repeat#${shortHash(signature)}`, repeatText(toolName, record, limit, signature), repeatShortText(toolName, record, limit, signature)), 'LOOP_GUARD_REPEAT', ledger, { observed: record.count + 1, limit });
      }

      record.count += 1;
      ledger.signatures.set(signature, record);
      ledger.escapeSig = signature;
      ledger.escapeSigUsed = false;

      return allowExecuted(ledger);
    }

    record.count += 1;
    if (ledger.signatures.size > SIGNATURE_CAP && !ledger.signatures.has(signature)) evictOldest(ledger.signatures, '签名表');
    ledger.signatures.set(signature, record);

    if (exemptIn) ledger.escapeSigUsed = true;

    countExecutedTool(ledger);

    if (!ledger.blindWarned && ledger.toolCalls >= 20 && (ledger.requests === 0 || ledger.turnSamples === 0)) {
      ledger.blindWarned = true;
      log(ctx, 'warn', `[${sessionId}] 已经跑了 ${ledger.toolCalls} 次工具调用，却没有一个「带 turn 的 usage 样本」（收到的 usage 样本 ${ledger.usageSamples} 个，其中带 turn 的 ${ledger.turnSamples} 个）—— 本轮预算按轮清零失效、计数可能是空的，请检查 assistant/chunk 的 usage 事件（请求数/工具数/签名类闸门仍然有效）`);
    }
    return undefined;
  }

  function judge(ctx, cfg, exec) {
    if (!cfg.executionGuard) return judgeGates(ctx, cfg, exec);

    const ledger = ledgerOf(sessionIdOf(exec));
    const before = { toolCalls: ledger.toolCalls, turnToolCalls: ledger.turnToolCalls, turnOutputAtLastTool: ledger.turnOutputAtLastTool };
    let verdict;
    try { verdict = judgeGates({ logger: { info() {}, warn() {}, error() {} } }, cfg, exec); } finally { Object.assign(ledger, before); }
    if (verdict?.kind === 'deny') {
      const code = verdict.info?.code || 'LOOP_GUARD_DENIED';
      const label = ({ LOOP_GUARD_REPEAT: '相同调用反复出现', LOOP_GUARD_SKELETON: '相同操作骨架反复出现', LOOP_GUARD_CYCLE: '调用来回循环', LOOP_GUARD_SAME_ERROR: '同一错误反复出现', LOOP_GUARD_BUDGET_EXHAUSTED: '本轮预算达到上限', LOOP_GUARD_SESSION_BUDGET: '会话预算达到上限', LOOP_GUARD_FAMILY_BUDGET: '家族预算达到上限' })[code] || '循环、输出或子代理限制触发';
      return deny(label + (verdict.evidence ? `（已观察 ${verdict.evidence.observed}，阈值 ${verdict.evidence.limit}）` : '') + '。任务已暂停；请先核对操作记录，必要时由用户在面板调整额度。没有自动逃生放行。', code, undefined, verdict.evidence);
    }
    return verdict;
  }

  function vetoNewTurn(ctx, cfg, payload) {
    if (!cfg.vetoNewTurn) return undefined;
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? agent?.sessionId ?? 'unknown');
    const ledger = ledgers.get(sessionId);
    if (ledger === undefined || !ledger.trippedSession) return undefined;
    const turn = typeof payload?.turn === 'number' ? payload.turn : undefined;
    if (turn === undefined || ledger.trippedSessionTurn === undefined) return undefined;
    if (turn <= ledger.trippedSessionTurn) return undefined;
    log(ctx, 'warn', `[${sessionId}] 会话预算已用尽（${human(ledger.totalInput)} / ${human(cfg.sessionMaxTokens)}），拒绝开新一轮问答（turn ${turn}）`);
    return { kind: 'reject' };
  }

  function pureTalkVeto(ctx, cfg, payload) {
    if (!cfg.pureTalkGuard) return undefined;
    const agent = payload?.agent;
    const sessionId = String(agent?.session?.id ?? agent?.sessionId ?? 'unknown');
    const ledger = ledgers.get(sessionId);
    if (ledger === undefined || !pureTalkHit(ledger, cfg)) return undefined;
    warnPureTalkOnce(ctx, ledger, sessionId, cfg, 'agent/pre-step');
    return { kind: 'reject' };
  }
  return { deny, judge: exec => judge(ctx, cfg, exec), beforeStep: payload => vetoNewTurn(ctx, cfg, payload) ?? pureTalkVeto(ctx, cfg, payload), warn: (ledger, id) => maybeWarn(ctx, cfg, ledger, id) };
}
