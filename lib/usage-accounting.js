import { NEVER_BLOCK } from './task-state.js';
import { atomicWrite } from './ledger-store.js';
import { sendJson } from './request-security.js';
// One instance owns its ledgers, lineage, persistence timer and diagnostic log.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOG_DEFAULT_FILE } from './guard-config.js';
import { createCostEstimator, roundCny, PRICES_AS_OF } from './cost-estimate.js';
import { human } from './guard-messages.js';
import { messageTextOf, errorKeyOf, sessionIdOf } from './tool-fingerprints.js';
import { usageOfEvent, observeAttempt, isAttemptEvent, numberOr0, billedInputOf, turnOfEvent, stripBom, countExecutedTool } from './usage-events.js';
export const DENY_SEEN_CAP = 200;
export const SIGNATURE_CAP = 400;
export const ERROR_CAP = 40;
export const CALLNAME_CAP = 400;
export const ESCAPE_CAP = 400;
const COUNTER_FIELDS = ['totalInput', 'familyInput', 'output', 'requests', 'modelCalls',
  'lastAttemptSeq', 'missingUsage', 'toolCalls', 'turnInput', 'familyTurnInput',
  'cacheReadInput', 'uncachedInput', 'costCny'];

function counterSnapshot(source) {
  return Object.fromEntries(COUNTER_FIELDS.map(key => [key, numberOr0(source?.[key])]));
}

function restoreCounters(ledger, source) {
  Object.assign(ledger, counterSnapshot(source), {
      lastModel: typeof source.lastModel === 'string' ? source.lastModel : '',
  });
}

export function createUsageAccounting(ctx, cfg) {
  const TURN_HISTORY = 8;

  const RETIRED_CAP = 2000;

  const DISPOSED_CAP = 200;

  const STATE_VERSION = 2;

  const STATE_SAVE_INTERVAL_MS = 10_000;

  const LOG_MAX_BYTES = 2 * 1024 * 1024;

  const LOG_THROTTLE_MS = 10_000;

  const activeCtx = ctx;

  function log(ctx, level, message) {
    try {
      const logger = ctx?.logger;
      const sink = typeof logger?.[level] === 'function' ? logger[level].bind(logger) : console[level]?.bind(console) ?? console.log;
      sink(`[loop-guard] ${message}`);
    } catch {

    }

    if (level === 'warn' || level === 'error') fileLog(level, message);
  }

  let fileLogBroken = false;

  const logEnabled = cfg.log !== false && cfg.persist && !cfg.executionGuard;

  const logPath = cfg.logFile === '' ? LOG_DEFAULT_FILE : cfg.logFile;

  const logThrottle = new Map();

  function rotateLogIfNeeded() {
    try {
      const stat = fs.statSync(logPath);
      if (stat.size < LOG_MAX_BYTES) return;
      fs.renameSync(logPath, `${logPath}.1`);
    } catch {

    }
  }

  const LOG_UNSAFE_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

  function logSafe(text) {
    return String(text).replace(LOG_UNSAFE_RE, '·');
  }

  function fileLog(level, message) {
    if (fileLogBroken || !logEnabled) return;
    try {
      const text = String(message);
      const key = text.slice(0, 64);
      const now = Date.now();
      const last = logThrottle.get(key);
      if (last !== undefined && now - last < LOG_THROTTLE_MS) return;
      if (logThrottle.size > 200) logThrottle.clear();
      logThrottle.set(key, now);
      const dir = path.dirname(logPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      rotateLogIfNeeded();
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${logSafe(text)}\n`, 'utf8');
    } catch (error) {
      fileLogBroken = true;
      log(activeCtx, 'warn', `诊断日志写不进去（${error instanceof Error ? error.message : String(error)}），降级为只走宿主日志`);
    }
  }

  function evictOldest(map, label) {
    const oldest = map.keys().next();
    if (oldest.done === true) return;
    map.delete(oldest.value);
    fileLog('info', `${label} 已满，按插入顺序淘汰最旧的一条（不整体清空；会话级逃生计数不受影响）`);
  }

  const parents = new Map();

  const childrenOf = new Map();

  const retired = new Set();

  const disposed = new Map();

  function isSubagentSession(session) {

    return session?.header?.origin === 'subagent';
  }

  function sessionIdOfSession(session) {
    const id = session?.id;
    return id === undefined || id === null ? undefined : String(id);
  }

  function linkTo(parentId, childId) {
    if (typeof parentId !== 'string' || parentId === '' || parentId === childId) return;
    if (parents.get(childId) === parentId) return;
    parents.set(childId, parentId);
    let set = childrenOf.get(parentId);
    if (set === undefined) {
      set = new Set();
      childrenOf.set(parentId, set);
    }
    set.add(childId);
  }

  function learnSession(session) {
    try {
      if (!isSubagentSession(session)) return;
      const id = sessionIdOfSession(session);
      if (id === undefined) return;
      const parent = session.header?.parentSession;
      if (parent === undefined || parent === null) return;
      linkTo(String(parent), id);
      ledgerOf(id).isSubagent = true;
    } catch {

    }
  }

  function rootOf(sessionId) {
    let id = sessionId;
    let hops = 0;
    const seen = new Set([sessionId]);
    while (hops < 16) {
      const parent = parents.get(id);
      if (parent === undefined || seen.has(parent)) return id;
      seen.add(parent);
      id = parent;
      hops += 1;
    }
    return id;
  }

  function liveDescendants(rootId, cfg) {
    const now = Date.now();
    const seen = new Set();
    let frontier = [rootId];
    let total = 0;
    let depth = 0;
    while (frontier.length > 0 && depth < 8) {
      const next = [];
      for (const id of frontier) {
        const kids = childrenOf.get(id);
        if (kids === undefined) continue;
        for (const kid of kids) {
          if (seen.has(kid)) continue;
          seen.add(kid);
          const ledger = ledgers.get(kid);
          if (ledger !== undefined && now - (ledger.lastSeen ?? 0) > cfg.fanoutTtlMs) continue;
          total += 1;
          next.push(kid);
        }
      }
      frontier = next;
      depth += 1;
    }
    return total;
  }

  const ledgers = new Map();

  const stateStats = { sessions: 0, denied: 0, released: 0, exempted: 0, updatedAt: '' };

  let inLoadState = false;

  function ledgerOf(sessionId) {
    let ledger = ledgers.get(sessionId);
    if (ledger === undefined) {
      ledger = {

        turnInput: 0,

        totalInput: 0,

        familyInput: 0,

        familyTurnInput: 0,
        output: 0,

        cacheReadInput: 0,
        uncachedInput: 0,

        costCny: 0,

        lastModel: '',

        requests: 0,

        modelCalls: 0,
        lastAttemptSeq: 0, missingUsage: 0,
        toolCalls: 0,

        turn: undefined,

        lastSeen: Date.now(),
        signatures: new Map(),

        skeletons: new Map(),

        recent: [],

        errors: new Map(),
        lastError: '',
        lastErrorCount: 0,

        lastErrorTool: '',

        callNames: new Map(),
        nativeResultCalls: new Map(),
        sameErrorTripped: false,

        escape: {},

        escapeSig: undefined,
        escapeSigUsed: false,

        quotaExempted: {},
        isSubagent: false,
        childFailures: 0,
        tripped: false,
        trippedSession: false,

        trippedSessionTurn: undefined,

        trippedFamilyAt: undefined,
        trippedFamily: false,
        warned: false,
        warnedSession: false,
        blindWarned: false,

        usageSamples: 0,
        turnSamples: 0,

        turnWarned: false,

        denySeen: {},

        gateStats: { denied: 0, released: 0, exempted: 0 },

        turnOutput: 0,

        turnToolCalls: 0,

        turnOutputAtLastTool: 0,

        pureTalkWarnedTurn: undefined,

        unknownToolDenials: 0,
        unknownToolDegraded: false,

        recentTurns: [],

        selfWarnTurn: undefined
      };
      ledgers.set(sessionId, ledger);

      if (!inLoadState) stateStats.sessions += 1;
    }
    return ledger;
  }

  const LEGACY_STATE_FILE = path.join(os.homedir(), '.dsh', 'loop-guard-state.json');

  function detectProfile() {
    const fromEnv = typeof process.env.DSH_PROFILE === 'string' ? process.env.DSH_PROFILE.trim() : '';
    if (/^[A-Za-z0-9._-]{1,64}$/.test(fromEnv)) return fromEnv;
    try {
      const match = /[\\/]profiles[\\/]([^\\/]+?)[\\/]node_modules[\\/]dsh-loop-guard[\\/]/i.exec(import.meta.url);
      let name = match?.[1] ?? '';
      try {
        name = decodeURIComponent(name);
      } catch {

      }
      if (/^[A-Za-z0-9._-]{1,64}$/.test(name)) return name;
    } catch {

    }
    return '';
  }

  const PROFILE_NAME = detectProfile();

  const STATE_FILE_OVERRIDE =
  typeof process.env.DSH_LOOP_GUARD_STATE_FILE === 'string' && process.env.DSH_LOOP_GUARD_STATE_FILE !== ''
  ? process.env.DSH_LOOP_GUARD_STATE_FILE
  : null;

  const STATE_FILE =
  STATE_FILE_OVERRIDE ??
  (PROFILE_NAME === ''
    ? LEGACY_STATE_FILE
    : path.join(path.dirname(LEGACY_STATE_FILE), `loop-guard-state.${PROFILE_NAME}.json`));

  const MIGRATE_FROM =
  STATE_FILE_OVERRIDE !== null || STATE_FILE === LEGACY_STATE_FILE ? null : LEGACY_STATE_FILE;

  let cfgPersist = cfg.persist;

  const cfgExecutionGuard = cfg.executionGuard;

  let statePersistenceError = '';

  let lastSaveAt = 0;

  let saveTimer;

  let pendingSave = false;

  function flushPendingState() {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (pendingSave) writeState();
  }

  const costEnabled = cfg.cost;

  function migrateLegacyState(ctx) {
    if (!cfgPersist || MIGRATE_FROM === null) return;
    try {
      if (fs.existsSync(STATE_FILE) || !fs.existsSync(MIGRATE_FROM)) return;
      const raw = fs.readFileSync(MIGRATE_FROM, 'utf8');

      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, raw, 'utf8');
      fs.renameSync(tmp, STATE_FILE);
      const done = `${MIGRATE_FROM}.migrated`;
      if (fs.existsSync(done)) {
        fileLog('info', `老存档已经在 ${done}，只把内容搬进 ${STATE_FILE}（旧文件保持原样）`);
        return;
      }
      try {
        fs.renameSync(MIGRATE_FROM, done);
        log(ctx, 'info', `记账存档按 profile 分片：已把 ${MIGRATE_FROM} 迁移到 ${STATE_FILE}，旧文件改名为 ${done}`);
      } catch {

      }
    } catch (error) {
      log(ctx, 'warn', `老存档迁移失败（闸门不受影响，读取时会退回老路径）：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function readStateRaw() {
    try {
      return stripBom(fs.readFileSync(STATE_FILE, 'utf8'));
    } catch (error) {
      if (MIGRATE_FROM !== null && fs.existsSync(MIGRATE_FROM)) {
        fileLog('info', `新路径 ${STATE_FILE} 还没有存档，按老路径 ${MIGRATE_FROM} 读取（只读，不改名）`);
        return stripBom(fs.readFileSync(MIGRATE_FROM, 'utf8'));
      }
      throw error;
    }
  }

  function copyEscapeCounts(source) {
    const out = {};
    if (source === null || typeof source !== 'object') return out;
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    }
    return out;
  }

  function copyQuotaExempted(source) {
    const out = {};
    if (source === null || typeof source !== 'object') return out;
    for (const key of Object.keys(source)) {
      if (source[key] === true) out[key] = true;
    }
    return out;
  }

  function disposedSnapshot(source, disposedAt) {
    return {
      disposedAt: numberOr0(disposedAt),
      ...counterSnapshot(source),
      turn: numberOr0(source?.turn),
      lastModel: typeof source?.lastModel === 'string' ? source.lastModel : '',

      quotaExempted: copyQuotaExempted(source?.quotaExempted),
      escape: copyEscapeCounts(source?.escape),
      escapeSig: typeof source?.escapeSig === 'string' ? source.escapeSig : '',
      escapeSigUsed: source?.escapeSigUsed === true
    };
  }

  function loadState(ctx) {
    try {
      const parsed = JSON.parse(stripBom(readStateRaw()));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.sessions !== undefined && (parsed.sessions === null || typeof parsed.sessions !== 'object' || Array.isArray(parsed.sessions))) throw new Error('invalid token ledger');
      const sessions = parsed.sessions ?? {};

      if (parsed.version !== STATE_VERSION) {
        log(ctx, 'warn', `计数存档版本 ${String(parsed.version)} 与当前 v${STATE_VERSION} 不一致，按已知字段尽力迁移（totalInput / familyInput / turnInput / turn / retired / stats），不再整份丢弃`);
      }
      let restored = 0;

      inLoadState = true;
      try {
        for (const id of Object.keys(sessions)) {
          const snap = sessions[id];
          if (snap === null || typeof snap !== 'object') continue;
          const ledger = ledgerOf(id);
          restoreCounters(ledger, snap);
          ledger.turn = typeof snap.turn === 'number' ? snap.turn : undefined;
          restored += 1;
        }
      } finally {
        inLoadState = false;
      }

      if (Array.isArray(parsed.retired)) {
        for (const id of parsed.retired) {
          if (typeof id === 'string' && id !== '') retired.add(id);
        }
        while (retired.size > RETIRED_CAP) evictOldest(retired, '退休会话表');
      }

      if (Array.isArray(parsed.disposed)) {
        for (const item of parsed.disposed) {
          if (item === null || typeof item !== 'object') continue;
          const id = item.id;
          if (typeof id !== 'string' || id === '' || disposed.has(id)) continue;
          disposed.set(id, disposedSnapshot(item, item.disposedAt));
        }
        while (disposed.size > DISPOSED_CAP) evictOldest(disposed, '已注销账本表');
      }

      const stats = parsed.stats;
      if (stats !== null && typeof stats === 'object') {
        stateStats.sessions = numberOr0(stats.sessions);
        stateStats.denied = numberOr0(stats.denied);
        stateStats.released = numberOr0(stats.released);
        stateStats.exempted = numberOr0(stats.exempted);
        stateStats.updatedAt = typeof stats.updatedAt === 'string' ? stats.updatedAt : '';
      }
      if (restored > 0) pendingLoadNote = `${restored} 个会话的历史计数`;
    } catch (error) {
      if (error.code !== 'ENOENT') statePersistenceError = '历史计数账本无法读取，执行保护已暂停；请先检查备份并修复后重启。';
    }
  }

  let pendingLoadNote = '';

  function writeState() {
    if (!cfgPersist || cfgExecutionGuard && statePersistenceError) return;
    pendingSave = false;
    lastSaveAt = Date.now();
    try {
      const dir = path.dirname(STATE_FILE);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const sessions = {};
      const top = [...ledgers.entries()].sort((a, b) => b[1].totalInput - a[1].totalInput).slice(0, 200);
      for (const [id, ledger] of top) {
        sessions[id] = {
          totalInput: Math.round(ledger.totalInput),
          familyInput: Math.round(ledger.familyInput),
          output: Math.round(ledger.output),
          requests: ledger.requests,
          modelCalls: ledger.modelCalls,
          lastAttemptSeq: ledger.lastAttemptSeq, missingUsage: ledger.missingUsage,
          toolCalls: ledger.toolCalls,
          turn: ledger.turn,

          turnInput: Math.round(ledger.turnInput),
          familyTurnInput: Math.round(ledger.familyTurnInput),

          cacheReadInput: Math.round(ledger.cacheReadInput),
          uncachedInput: Math.round(ledger.uncachedInput),
          costCny: roundCny(ledger.costCny),
          lastModel: ledger.lastModel
        };
      }
      stateStats.updatedAt = new Date().toISOString();
      const payload = JSON.stringify({
          version: STATE_VERSION,
          savedAt: stateStats.updatedAt,

          retired: [...retired],

          disposed: [...disposed.entries()].map(([id, snap]) => ({ id, ...snap })),
          sessions,

          stats: { ...stateStats }
      });
      atomicWrite(STATE_FILE,payload,`${STATE_FILE}.tmp`);
    } catch (error) {
      if (cfgExecutionGuard) statePersistenceError = '历史计数账本保存失败，执行保护已暂停；请检查目录权限和磁盘后重启。';

      const recovery = cfgExecutionGuard ? '执行保护已暂停，请修复后重启' : '守卫本身照常工作';
      log(activeCtx, 'warn', `计数存档写盘失败（${error instanceof Error ? error.message : String(error)}）：${STATE_FILE} —— 重启后这些计数可能丢失，${recovery}`);
    }
  }

  function scheduleSave() {
    if (!cfgPersist) return;
    const wait = STATE_SAVE_INTERVAL_MS - (Date.now() - lastSaveAt);
    pendingSave = true;
    if (wait <= 0 || wait > STATE_SAVE_INTERVAL_MS) return flushPendingState();
    if (!saveTimer) {
      saveTimer = setTimeout(flushPendingState, wait);
      saveTimer.unref?.();
    }
  }

  function budgetParent(task, id) {
    const parent = task?.parents && Object.hasOwn(task.parents, id) ? task.parents[id] : undefined;
    return typeof parent === 'string' && task.members.has(parent) ? parent : parents.get(id);
  }

  function chargeAncestors(sessionId, billed, task) {
    const seen = new Set([sessionId]);
    for (let id = budgetParent(task, sessionId); id && !seen.has(id); id = budgetParent(task, id)) {
      seen.add(id);
      const ancestor = disposed.get(id) ?? ledgerOf(id);
      ancestor.familyInput += billed;
      ancestor.familyTurnInput += billed;
      if (!disposed.has(id)) ancestor.lastSeen = Date.now();
    }
  }

  function charge(sessionId, ledger, usage, turn, cfg, task) {
    if (usage === null || typeof usage !== 'object') return;
    if (turn !== undefined && turn !== ledger.turn) {

      if (typeof ledger.turn === 'number' && ledger.turnInput > 0) {
        ledger.recentTurns.push(ledger.turnInput);
        while (ledger.recentTurns.length > TURN_HISTORY) ledger.recentTurns.shift();
      }
      ledger.turn = turn;
      ledger.turnInput = 0;
      ledger.familyTurnInput = 0;

      ledger.turnOutput = 0;
      ledger.turnToolCalls = 0;
      ledger.turnOutputAtLastTool = 0;
      ledger.pureTalkWarnedTurn = undefined;
      ledger.selfWarnTurn = undefined;
      ledger.warned = false;

      ledger.tripped = false;

    }
    ledger.usageSamples += 1;
    if (turn !== undefined) {
      ledger.turnSamples += 1;
    } else if (!ledger.turnWarned) {

      ledger.turnWarned = true;
      log(activeCtx, 'warn', `[${sessionId}] usage 样本里没有 turn 字段：本轮预算无法按轮清零，turnInput 会一直累加到线（建议用 DSH_LOOP_GUARD_SESSION_MAX_TOKENS 兜底，并检查 assistant/chunk 的 usage 事件）`);
    }
    const billed = billedInputOf(usage);
    const output = numberOr0(usage.outputTokens);
    ledger.turnInput += billed;
    ledger.totalInput += billed;
    ledger.output += output;

    accrueCost(ledger, usage, Date.now());

    ledger.turnOutput += output;
    ledger.requests += 1;
    ledger.lastSeen = Date.now();
    chargeAncestors(sessionId, billed, task);

    if (cfg !== undefined) maybeWarnSelfOutlier(ledger, sessionId, cfg);
    scheduleSave();
  }

  function maybeWarnSelfOutlier(ledger, sessionId, cfg) {
    if (ledger.recentTurns.length === 0) return;
    if (ledger.selfWarnTurn === ledger.turn) return;
    const current = ledger.turnInput;
    if (current < cfg.outlierFloorTokens) return;
    const sorted = [...ledger.recentTurns].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    if (!(median > 0)) return;
    if (current <= median * cfg.outlierRatio) return;
    ledger.selfWarnTurn = ledger.turn;
    log(activeCtx, 'warn', `[${sessionId}] 本轮计费输入 ${human(current)} token 是本会话已结束轮次中位数 ${human(median)} 的 ${(current / median).toFixed(1)} 倍（阈值 ${cfg.outlierRatio} 倍、地板 ${human(cfg.outlierFloorTokens)}）—— 只告警不拦截，阈值也不会自动调整（G6 / E6）`);
  }

  const DENY_MARKS = ['【执行护栏', '【防烧钱'];

  const TRANSIENT_RE =
  /(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|fetch failed|\b(?:GET|POST|PUT|PATCH|DELETE) https?:\/\/|\b429\b|\b50[0234]\b|rate limit|timed out|timeout of)/i;

  function failureInfoOf(data) {
    const nested = data?.error?.info ?? data?.error;
    const pick = (key) => {
      const fromNested = nested?.[key];
      if (typeof fromNested === 'string' && fromNested !== '') return fromNested;
      const fromTop = data?.[key];
      return typeof fromTop === 'string' ? fromTop : '';
    };
    return { name: pick('name'), code: pick('code'), reason: pick('reason') };
  }

  function errorTextOf(info, message) {
    return info.reason !== '' ? info.reason : messageTextOf(message?.content);
  }

  function toolNameOfResult(ledger, data) {
    const callId = data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId;
    if (callId !== undefined && ledger.callNames.has(String(callId))) {
      return ledger.callNames.get(String(callId));
    }
    const direct = typeof data?.name === 'string' ? data.name : '';
    if (direct !== '' && direct !== 'LoopGuard' && direct !== 'ToolError') return direct;
    return '';
  }

  function noteToolCall(ledger, event) {
    const data = event?.data;
    if (data === null || typeof data !== 'object') return;
    const callId = data.callId ?? data.message?.toolCallId ?? data.message?.source?.callId;
    const name = typeof data.name === 'string' ? data.name : '';
    if (callId === undefined || name === '') return;

    if (ledger.callNames.size > CALLNAME_CAP && !ledger.callNames.has(String(callId))) evictOldest(ledger.callNames, 'callId→工具名表');
    ledger.callNames.set(String(callId), name);
  }

  function noteToolResult(ledger, event, cfg) {
    const data = event?.data;
    if (data === null || typeof data !== 'object') return;
    const receipt = data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId;
    if (cfg.executionGuard && receipt !== undefined) {
      const id = String(receipt), observed = ledger.nativeResultCalls.get(id) || 0;
      if (event.native !== true && observed > 0) {
        if (observed === 1) ledger.nativeResultCalls.delete(id); else ledger.nativeResultCalls.set(id, observed - 1);
        return;
      }
      if (event.native === true) {
        ledger.nativeResultCalls.set(id, Math.min(10000, observed + 1));
        if (ledger.nativeResultCalls.size > CALLNAME_CAP) ledger.nativeResultCalls.delete(ledger.nativeResultCalls.keys().next().value);
      }
    }
    const message = data.message;
    const info = failureInfoOf(data);

    const failed = message?.isError === true || data.error !== undefined || info.code !== '';
    if (!failed) {

      if (
        ledger.sameErrorTripped &&
        ledger.lastErrorTool !== '' &&
        toolNameOfResult(ledger, data) === ledger.lastErrorTool
      ) {
        ledger.sameErrorTripped = false;
        ledger.lastErrorCount = 0;
        ledger.lastError = '';
      }
      return;
    }

    if (info.name === 'LoopGuard' || info.code.startsWith('LOOP_GUARD')) return;
    const text = errorTextOf(info, message);

    if (DENY_MARKS.some(mark => text.slice(0, 48).includes(mark))) return;

    if (TRANSIENT_RE.test(text)) return;

    const tool = toolNameOfResult(ledger, data);
    const key = errorKeyOf(`${tool}\u0000${text}`);
    if (key === '') return;
    const count = (ledger.errors.get(key) ?? 0) + 1;
    if (ledger.errors.size > ERROR_CAP && !ledger.errors.has(key)) evictOldest(ledger.errors, '错误指纹表');
    ledger.errors.set(key, count);
    ledger.lastError = key;
    ledger.lastErrorCount = count;

    if (tool !== '') {
      ledger.lastErrorTool = tool;

      if (ledger.unknownToolDenials !== 0 || ledger.unknownToolDegraded) {
        ledger.unknownToolDenials = 0;
        ledger.unknownToolDegraded = false;
        fileLog('info', '同错误门又认出了具体的报错工具名，受限降级的计数与标记已清零');
      }
    }
    if (count >= cfg.sameErrorLimit) ledger.sameErrorTripped = true;
  }

  const USAGE_ROUTE_PATH = '/api/loop-guard/usage';

  function jsonLimit(value) {
    return Number.isFinite(value) ? value : 0;
  }

  function usagePayload(sessionId, cfg) {

    const ledger = ledgers.get(sessionId);
    const turnInput = numberOr0(ledger?.turnInput);
    const familyTurnInput = numberOr0(ledger?.familyTurnInput);
    return {
      ok: true,
      sessionId,
      session: {
        totalInput: numberOr0(ledger?.totalInput),
        familyInput: numberOr0(ledger?.familyInput),
        output: numberOr0(ledger?.output),
        requests: numberOr0(ledger?.requests),
        modelCalls: numberOr0(ledger?.modelCalls),
        toolCalls: numberOr0(ledger?.toolCalls),
        turn: numberOr0(ledger?.turn),
        lastSeen: numberOr0(ledger?.lastSeen)
      },
      turn: { input: turnInput, familyTurnInput, total: turnInput + familyTurnInput },
      limits: { maxTokens: jsonLimit(cfg?.maxTokens), sessionMaxTokens: jsonLimit(cfg?.sessionMaxTokens), strictBudget: cfg?.strictBudget === true },
      tripped: {
        turn: ledger?.tripped === true,
        session: ledger?.trippedSession === true,
        family: ledger?.trippedFamily === true
      },
      updatedAt: Date.now(),
      coverage: { settled: numberOr0(ledger?.modelCalls), withUsage: numberOr0(ledger?.requests), missingUsage: numberOr0(ledger?.missingUsage), pending: "生成中的请求尚未结算；无 usage 的请求不估填用量。" },

      ...(costEnabled
        ? {
          cost: {
            cny: roundCny(ledger?.costCny),
            estimated: true,
            model: typeof ledger?.lastModel === 'string' ? ledger.lastModel : '',
            cacheReadInput: numberOr0(ledger?.cacheReadInput),
            uncachedInput: numberOr0(ledger?.uncachedInput),
            output: numberOr0(ledger?.output),
            pricesAsOf: PRICES_AS_OF
          }
        }
        : {})
    };
  }

  function writeJson(res, status, body) {
    try {
      sendJson(res,status,body);
    } catch {

    }
  }

  function handleUsageRequest(req, res, cfg, execution) {
    if (typeof req?.method === 'string' && req.method !== 'GET') {
      writeJson(res, 405, { ok: false, error: 'method-not-allowed' });
      return;
    }
    let sessionId = '';
    try {
      sessionId = new URL(String(req?.url ?? '/'), 'http://127.0.0.1').searchParams.get('sessionId') ?? '';
    } catch {
      sessionId = '';
    }
    if (sessionId === '') {
      writeJson(res, 400, { ok: false, error: 'sessionId-required' });
      return;
    }
    const state = execution?.snapshot(sessionId), task = state?.task;
    const background = execution?.backgroundHealth?.snapshot();
    const live = state ? { ready: state.ready, error: state.error, replyWatch: state.replyWatch, task: task ? { state: task.state, elapsedMs: task.elapsedMs, calls: task.calls, maxMs: task.maxMs, maxCalls: task.maxCalls, currentTool: task.current.map(call => call.tool).join(', '), progress: task.progress.at(-1)?.text || '', reason: task.reason, pending: task.pending.length, approvalKey: task.pending.map(p => p.id).join(':') } : null } : undefined;
    writeJson(res, 200, { ...usagePayload(sessionId, cfg), ...(live ? { execution: live } : {}), backgroundWarning: Boolean(background?.warnings.length || background?.error) });
  }
  const { accrueCost, noteRoute, seedLegacyCost } = createCostEstimator(ctx, costEnabled, log);

  function sessionEvent(session, event, features, execution, policy) {
    try {
      const sessionId = String(session?.id ?? 'unknown');
      const ledger = ledgerOf(sessionId);
      learnSession(session);
      if (event?.type === 'turn/end') { features.daily.flush(); flushPendingState(); }
      if (event?.type === 'user/message' && event.data?.source?.kind === 'user' && !cfg.executionGuard) features.humanTurn(sessionId);

      if (event?.type === 'request/header') noteRoute(ledger, event?.data?.header?.config);
      else if (event?.type === 'request/context') noteRoute(ledger, event?.data);

      if (isAttemptEvent(event)) {
        if (!observeAttempt(ledger, event)) return;
        ledger.lastSeen = Date.now();
      }

      if (event?.type === 'tool/call') noteToolCall(ledger, event);
      if (event?.type === 'tool/result') noteToolResult(ledger, event, cfg);
      const usage = usageOfEvent(event);
      if (usage === undefined) { if (isAttemptEvent(event)) scheduleSave(); return; }
      const costBefore = numberOr0(ledger.costCny);
      charge(sessionId, ledger, usage, turnOfEvent(event), cfg, execution?.current(sessionId));
      features.daily.record({ id: sessionId, seq: event.seq, input: billedInputOf(usage), cached: numberOr0(usage.cacheReadTokens), uncached: numberOr0(usage.inputTokens) + numberOr0(usage.cacheWriteTokens), output: numberOr0(usage.outputTokens), cost: cfg.cost ? Math.max(0, numberOr0(ledger.costCny) - costBefore) : 0, child: isSubagentSession(session) });

      policy.warn(ledger, sessionId);
      if (execution) {
        const task = execution.current(sessionId), reason = execution.budgetReason(sessionId);
        if (task && reason) {
          task.budgetSource = sessionId;
          execution.stop(task, reason);
        }
      }
    } catch {

    }
  }

  function sessionCreated(session, execution) {
    try {
      learnSession(session);
      const sessionId = String(session?.id ?? 'unknown');
      const ledger = ledgerOf(sessionId);

      const parked = disposed.get(sessionId);
      if (parked !== undefined) {
        restoreCounters(ledger, parked);
        ledger.turn = parked.turn;

        ledger.quotaExempted = { ...parked.quotaExempted };
        Object.assign(ledger.escape, parked.escape);
        ledger.escapeSig = parked.escapeSig === '' ? undefined : parked.escapeSig;
        ledger.escapeSigUsed = parked.escapeSigUsed === true;
        disposed.delete(sessionId);
        const message = `会话复活，接着算：${sessionId} ← 退休前 计费输入 ${human(ledger.totalInput)} token、请求 ${ledger.requests} 次、轮次 ${ledger.turn}、金额 ¥${roundCny(ledger.costCny)}、配额豁免 ${Object.keys(ledger.quotaExempted).length} 项 / 逃生计数 ${Object.keys(ledger.escape).length} 条（不重放历史，也不给祖先重复上卷）`;
        log(ctx, 'info', message);
        fileLog('info', message);
      }
      if (parked === undefined && retired.has(sessionId)) return;
      if (ledger.requests > 0) {
        const estimateLegacy = costEnabled && ledger.cacheReadInput + ledger.uncachedInput === 0;

        if (!estimateLegacy && !(ledger.lastAttemptSeq > 0)) return;
        const history = session.snapshotEvents?.() ?? [];
        const savedSeq = ledger.lastAttemptSeq;
        if (estimateLegacy) {
          seedLegacyCost(ledger, savedSeq ? history.filter(e => e.seq <= savedSeq) : history);
          const message = `旧账补算 会话 ${sessionId}：历史 ${history?.length ?? 0} 条 → cacheRead=${ledger.cacheReadInput} uncached=${ledger.uncachedInput} 金额=${roundCny(ledger.costCny)}（只补金额，token 一概未动）`;
          log(ctx, 'info', message);
          fileLog('info', message);
        }
        if (!savedSeq) return;

        for (const e of history) {
          if (!Number.isSafeInteger(e.seq) || e.seq <= savedSeq) continue;
          if (e.type === 'request/header') noteRoute(ledger, e.data?.header?.config);
          else if (e.type === 'request/context') noteRoute(ledger, e.data);
          if (!observeAttempt(ledger, e)) continue;
          const usage = usageOfEvent(e);
          if (usage) charge(sessionId, ledger, usage, turnOfEvent(e), cfg, execution?.current(sessionId));
          else scheduleSave();
        }
        if (ledger.lastAttemptSeq > savedSeq) flushPendingState();
        return;
      }
      const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : [];
      for (const event of events ?? []) {
        if (event?.type === 'request/header') noteRoute(ledger, event?.data?.header?.config);
        else if (event?.type === 'request/context') noteRoute(ledger, event?.data);
        if (isAttemptEvent(event) && !observeAttempt(ledger, event)) continue;
        if (event?.type === 'tool/call') noteToolCall(ledger, event);
        if (event?.type === 'tool/result') noteToolResult(ledger, event, cfg);
        const usage = usageOfEvent(event);
        if (usage !== undefined) charge(sessionId, ledger, usage, turnOfEvent(event), cfg, execution?.current(sessionId));
      }
    } catch {

    }
  }

  function sessionDisposed(session, execution) {
    try {
      const id = sessionIdOfSession(session);
      if (id === undefined) return;
      const parent = parents.get(id);
      const ledger = ledgers.get(id);
      if (parent !== undefined) {
        const siblings = childrenOf.get(parent);
        if (siblings !== undefined) siblings.delete(id);
        if (ledger !== undefined && ledger.totalInput >= cfg.emptyResultTokens && ledger.output < cfg.emptyResultOutput) {
          const parentLedger = ledgerOf(parent);
          parentLedger.childFailures += 1;
          log(ctx, 'warn', `[${parent}] 子代理 ${id} 烧了 ${human(ledger.totalInput)} 却只吐回 ${ledger.output} token 输出，记一次失败（累计 ${parentLedger.childFailures}/${cfg.maxBatchFailures}）`);
        }
      }

      if (ledger !== undefined) {
        const summary = `[${id}] 会话收尾摘要：被拦 ${ledger.gateStats.denied} 次、逃生门放行 ${ledger.gateStats.released} 次、配额豁免 ${ledger.gateStats.exempted} 次；模型请求 ${ledger.requests} 次（modelCalls ${ledger.modelCalls}）、工具 ${ledger.toolCalls} 次；轮次 ${String(ledger.turn)}；累计计费输入 ${human(ledger.totalInput)} token、输出 ${human(ledger.output)} token`;
        log(ctx, 'info', summary);
        fileLog('info', summary);
      }

      if (ledger !== undefined) {
        disposed.set(id, disposedSnapshot(ledger, Date.now()));
        while (disposed.size > DISPOSED_CAP) evictOldest(disposed, '已注销账本表');
      }
      ledgers.delete(id);
      childrenOf.delete(id);
      parents.delete(id);

      retired.add(id);

      while (retired.size > RETIRED_CAP) evictOldest(retired, '退休会话表');
      writeState();
    } catch {

    }
  }

  if (cfgPersist) { migrateLegacyState(ctx); loadState(ctx); }

  function memberUsage(id) { const row = ledgers.get(id) || disposed.get(id); return { input: numberOr0(row?.totalInput), output: numberOr0(row?.output), modelCalls: numberOr0(row?.modelCalls) }; }
  function budgetReason(id,nextTurn,task,dailyTripped) {
    if (dailyTripped) return '今天的跨会话 token 预算达到上限。';
    const seen = new Set();
    for (let member = id; member && !seen.has(member); member = budgetParent(task, member)) {
      seen.add(member);
      const ledger = ledgers.get(member) ?? disposed.get(member);
      if (!ledger) continue;
      const source = member === id ? '' : '上级会话与子代理合计：';
      if (ledger.trippedSession || ledger.totalInput >= cfg.sessionMaxTokens) return source + '会话 token 预算达到上限。';
      const enteringNewTurn = member === id && Number.isFinite(nextTurn) && Number.isFinite(ledger.turn) && nextTurn > ledger.turn;
      if (!enteringNewTurn && (ledger.tripped || ledger.turnInput + ledger.familyTurnInput >= cfg.maxTokens)) return source + '本轮 token 预算达到上限。';
      if (ledger.trippedFamily || ledger.totalInput + ledger.familyInput >= cfg.familyMaxTokens) return source + '家族 token 预算达到上限。';
    }
    return '';
  }
  function resetTask(task) {
    const ledger = ledgerOf(task.root);
    for (const map of [ledger.signatures, ledger.skeletons, ledger.errors, ledger.callNames, ledger.nativeResultCalls]) map.clear();
    Object.assign(ledger, { recent: [], sameErrorTripped: false, lastError: '', lastErrorCount: 0, lastErrorTool: '',
        escapeSig: undefined, escapeSigUsed: true, unknownToolDenials: 0, unknownToolDegraded: false });

  }
  function executingCall(exec) {
    const ledger = ledgerOf(sessionIdOf(exec));
    noteToolCall(ledger, { data: { callId: exec.callId, name: exec.name } });
    countExecutedTool(ledger, !NEVER_BLOCK.has(exec.name));
  }
  function nativeResult(exec,result) { if(!exec.agent?.session?.id)return; const ledger=ledgerOf(sessionIdOf(exec));noteToolCall(ledger,{data:{callId:exec.callId,name:exec.name}});noteToolResult(ledger,{native:true,data:{callId:exec.callId,name:exec.name,message:result,...(result.error?{error:result.error}:{})}},cfg); }

  return { STATE_FILE, USAGE_ROUTE_PATH, log, get error() {return statePersistenceError;}, get loadNote(){return pendingLoadNote;}, memberUsage, budgetReason, resetTask, executingCall, nativeResult, sessionEvent, sessionCreated, sessionDisposed, flushPendingState, handleUsageRequest, close(){flushPendingState();cfgPersist=false;logThrottle.clear();}, policyState: {log,fileLog,evictOldest,ledgerOf,ledgers,parents,childrenOf,rootOf,liveDescendants,stateStats,isSubagentSession,linkTo}, denialLedger: ledgerOf };
}
