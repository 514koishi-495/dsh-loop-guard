import { randomUUID } from 'node:crypto';
import { DailyLedger } from './daily-budget.js';
import { createRequestSecurity } from './request-security.js';
export const GUARD_HUB = Symbol.for('dsh.loopGuard.state.v1');
const reasons = {
  LOOP_GUARD_DAILY_BUDGET: '今天的跨会话预算已用完，后续工作工具已暂停。',
  LOOP_GUARD_BUDGET_EXHAUSTED: '本轮预算已到上限。',
  LOOP_GUARD_SESSION_BUDGET: '当前会话的累计预算已到上限。',
  LOOP_GUARD_FAMILY_BUDGET: '当前会话与子代理的总预算已到上限。',
  LOOP_GUARD_REPEAT: '相同工具调用反复出现，已暂停继续重复。',
  LOOP_GUARD_SAME_ERROR: '同一个错误反复出现，建议先处理错误原因。',
  LOOP_GUARD_CYCLE: '工具调用正在来回循环。',
  LOOP_GUARD_SKELETON: '工具参数虽有变化，执行的操作仍在重复。',
  LOOP_GUARD_SOFT_LANDING: '预算已到上限，目前仅保留收尾能力。',
  LOOP_GUARD_SETTLE_REQUIRED: '长时间持续输出但没有执行工作，已提醒收尾。',
};
export function createGuardFeatures(options) {
  const daily = new DailyLedger(options), denials = [], recent = new Map(), blocked = new Map();
  const instance = randomUUID(); let nextId = 0;
  function recordCall(id, tool, verdict, settlement = false) {
    const history = recent.get(id) || []; history.push({ tool: String(tool || '').slice(0, 64), at: daily.now() }); if (history.length > 8) history.shift(); recent.set(id, history);
    while (recent.size > 500) recent.delete(recent.keys().next().value);
    if (!verdict || verdict.kind !== 'deny') { if (!settlement && tool) blocked.delete(id); return; }
    const code = String(verdict.info?.code || 'LOOP_GUARD_DENIED');
    const evidence = verdict.evidence && Number.isFinite(verdict.evidence.observed) && Number.isFinite(verdict.evidence.limit) ? { observed: verdict.evidence.observed, limit: verdict.evidence.limit } : undefined;
    const old = blocked.get(id);
    if (old?.code === code) { old.count++; return; }
    const notice = { id: instance + ':' + (++nextId), at: daily.now(), sessionId: id, code, message: reasons[code] || '执行护栏暂停了异常或超出配额的调用，请查看运行状态。', tool: String(tool || '').slice(0, 64), count: 1, ...(evidence ? { evidence } : {}) };
    blocked.set(id, notice); denials.push(notice); if (denials.length > 30) denials.shift();
    while (blocked.size > 500) blocked.delete(blocked.keys().next().value);
  }
  const paused = id => {
    if (daily.tripped()) return { blocked: true, code: 'LOOP_GUARD_DAILY_BUDGET', message: reasons.LOOP_GUARD_DAILY_BUDGET };
    const value = blocked.get(id);
    return value && value.code !== 'LOOP_GUARD_DAILY_BUDGET' ? { blocked: true, code: value.code, message: value.message } : { blocked: false };
  };
  const hub = { paused };
  return { daily, hub, security: createRequestSecurity(), recordCall, humanTurn(id) { blocked.delete(id); }, snapshot(id = '') { return { daily: daily.snapshot(), notices: denials.filter(value => !id || value.sessionId === id).slice(-8).map(value => ({ ...value })), recentTools: (recent.get(id) || []).map(value => ({ ...value })) }; } };
}
