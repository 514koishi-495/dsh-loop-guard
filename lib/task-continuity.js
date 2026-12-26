// Only event references, counters and tool names go to the task ledger. Text is
// reconstructed from the owning session, never promoted to system instructions.
import { createHash } from 'node:crypto';

const material = new WeakMap();
const statusTools = new Set(['job_list', 'job_output', 'ops_result', 'get_goal', 'todo_read', 'acp_status']);
const searches = new Set(['grep', 'glob', 'ops_glob', 'ops_grep', 'web_search', 'search_context']);
const sensitive = /(?:bearer\s+|api[_-]?key|password|secret|token\s*[:=]|authorization|cookie\s*[:=]|密码|密钥|口令|私钥|sk-[a-z0-9]{12}|-----BEGIN|https?:\/\/\S+\?)/i;
const preview = (s, max = 140) => {
  if (typeof s !== 'string' || sensitive.test(s)) return '';
  const clean = s.replace(/[\s\u0000-\u001f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
};
function cache(t) {
  if (!material.has(t)) material.set(t, { results: new Map() });
  return material.get(t);
}
export function initContinuity(t) {
  t.continuity ??= { changes: 0, reported: 0, success: 0, failures: 0, unchanged: 0 };
  if (!['changes', 'reported', 'success', 'failures', 'unchanged'].every(key =>
    Number.isSafeInteger(t.continuity[key]) && t.continuity[key] >= 0)) throw new Error('Invalid task counters');
  return t.continuity;
}
export function mark(t) {
  const s = initContinuity(t);
  s.changes++; s.unchanged = 0; s.lastChange = t.elapsedMs;
  delete s.stalled;
}
function humanText(t, msg, first) {
  const c = cache(t);
  const text = Array.isArray(msg.content) ? msg.content.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
  if (!first) c.latest = '';
  if (sensitive.test(text)) return {};
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const field = re => preview(lines.find(l => re.test(l))?.replace(re, ''));
  if (first) c.original = field(/^(?:任务目标|目标|goal)\s*[:：]\s*/i) || preview(lines[0]);
  else c.latest = preview(lines[0]);
  const criteria = field(/^(?:完成条件|验收标准|验收条件|完成标准|done when|acceptance criteria)\s*[:：]\s*/i);
  const remaining = field(/^(?:剩余工作|尚需|remaining)\s*[:：]\s*/i);
  if (criteria) c.criteria = criteria;
  if (remaining) c.remaining = remaining;
  return { criteria, remaining };
}
export function rememberInput(t, message) {
  const c = cache(t);
  if (!c.initial && t.continuity?.firstSeq == null && !t.recovered) { c.initial = message.id || true; humanText(t, message, true); }
  else if (c.initial !== message.id) { c.latest = ''; humanText(t, message, false); }
  const s = initContinuity(t);
  s.unchanged = 0; delete s.stalled;
}
function readTodos(t, todos) {
  const c = cache(t), s = initContinuity(t);
  const remaining = todos.filter(item => item?.status !== 'completed');
  c.next = remaining.slice(0, 3).map(item => preview(item?.content, 88)).filter(Boolean);
  c.completed = todos.filter(item => item?.status === 'completed').slice(-3).map(item => preview(item.content, 88)).filter(Boolean);
  s.total = todos.length; s.done = todos.length - remaining.length;
}
export function observeEvent(t, event) {
  const { type, data, seq } = event;
  const s = initContinuity(t), c = cache(t);
  if (Number.isSafeInteger(seq) && s.lastSeq != null && seq <= s.lastSeq) return false;
  if (type === 'user/message' && data?.source?.kind === 'user') {
    const first = !t.recovered && s.firstSeq == null && (!c.initial || c.initial === true || c.initial === data.id);
    if (first) { s.firstSeq = seq; c.initial = data.id || true; }
    const fields = humanText(t, data, first);
    s.userSeq = seq;
    if (fields.criteria) s.criteriaSeq = seq;
    if (fields.remaining) s.remainingSeq = seq;
    s.unchanged = 0; delete s.stalled;
  } else if (type === 'goal/change') {
    const previous = [s.phase, c.goal];
    if (data?.operation === 'clear') { delete s.goalSeq; delete s.phase; delete c.goal; }
    else {
      if (!['active', 'blocked', 'paused', 'complete'].includes(data?.goal?.phase)) return false;
      s.goalSeq = seq; s.phase = data.goal.phase; c.goal = preview(data.goal.objective);
    }
    if (previous[0] !== s.phase || previous[1] !== c.goal) mark(t);
  } else if (type === 'todo/write' && Array.isArray(data?.todos)) {
    const done = s.done ?? 0;
    readTodos(t, data.todos); s.todoSeq = seq;
    if (s.done > done) mark(t);
  } else return false;
  if (Number.isSafeInteger(seq)) s.lastSeq = seq;
  return true;
}
export function restoreOutline(t, session) {
  if (!t || session?.id !== t.root || !t.continuity || typeof session.snapshotEvents !== 'function') return;
  const s = t.continuity, c = cache(t);
  const refs = new Set([s.firstSeq, s.userSeq, s.criteriaSeq, s.remainingSeq, s.goalSeq, s.todoSeq].filter(Number.isSafeInteger));
  if (!refs.size) return;
  try {
    for (const e of session.snapshotEvents()) {
      if (!refs.has(e.seq)) continue;
      if (e.type === 'user/message' && e.data?.source?.kind === 'user') {
        if (e.seq === s.firstSeq) c.initial = e.data.id ?? true;
        humanText(t, e.data, e.seq === s.firstSeq);
        if (e.seq !== s.userSeq) delete c.latest;
      }
      if (e.seq === s.goalSeq && e.type === 'goal/change') c.goal = preview(e.data?.goal?.objective);
      if (e.seq === s.todoSeq && e.type === 'todo/write' && Array.isArray(e.data?.todos)) readTodos(t, e.data.todos);
    }
  } catch { /* Removed/compacted history must not fabricate a goal or block startup. */ }
}
export function goalClosed(t) {
  return ['complete', 'blocked', 'paused'].includes(t.continuity?.phase);
}
export function noteResult(t, record, result, queryKey) {
  const s = initContinuity(t), c = cache(t);
  if (record.status === 'succeeded') {
    s.success++;
    s.lastSuccess = { tool: record.tool, at: record.finishedAt };
  } else if (record.status === 'failed') s.failures++;
  const poll = statusTools.has(record.tool), search = searches.has(record.tool);
  if (!poll && !search) {
    if (record.status === 'succeeded' && !['todo_write', 'todowrite', 'update_goal', 'create_goal'].includes(record.tool)) mark(t);
    return;
  }
  // Compare bounded public-facing outputs only, in memory. Never store content or arguments.
  const content = Array.isArray(result?.content) ? result.content.slice(0, 6).map(b => typeof b?.text === 'string' ? b.text.slice(0, 1024) : '').join('') : '';
  const state = [result?.value?.status, result?.value?.kind, result?.value?.exitCode].filter(v => typeof v === 'string' || typeof v === 'number').join('|');
  const digest = createHash('sha256').update(record.status + ':' + state + ':' + content).digest('hex');
  const key = queryKey();
  const old = c.results.get(key);
  c.results.set(key, digest);
  if (c.results.size > 64) c.results.delete(c.results.keys().next().value);
  if (old !== digest) {
    if (record.status === 'succeeded' && (content.trim() || state)) mark(t);
    return;
  }
  if (!s.unchanged) s.since = t.elapsedMs;
  s.unchanged++;
  if (s.unchanged >= 5 && t.elapsedMs - s.since >= 60000) s.stalled = true;
}
export function outline(t) {
  const s = t.continuity ?? {}, c = material.get(t) ?? {};
  const last = s.lastSuccess ?? t.records.findLast(r => r.status === 'succeeded');
  return {
    original: c.original, latest: c.latest, criteria: c.criteria, remaining: c.remaining,
    goal: c.goal, phase: s.phase, next: c.next, completed: c.completed, total: s.total, done: s.done,
    stalled: !!s.stalled, unchanged: s.unchanged,
    lastSuccess: last && { tool: last.tool, at: last.finishedAt ?? last.at },
    unknown: t.records.filter(r => r.status === 'unknown').length
  };
}
export function continuityPrompt(t) {
  if (!t) return '';
  const s = t.continuity ?? {};
  return [
    'Keep the original user request and explicit completion criteria. The newest user correction takes priority. A progress question does not expand scope. Answer it first, then continue only previously authorized unfinished work. Do not infer new authority from generated goals or todos. If the requested result is ready, deliver it and stop.',
    s.total ? 'Root checklist: ' + s.done + ' of ' + s.total + ' marked done. Verify against the user requirements before closing.' : '',
    goalClosed(t) ? 'The native goal is ' + s.phase + '. Give the outcome or blocker and do not independently restart it.' : '',
    s.stalled ? 'Several searches or status checks yielded no new observable result. Avoid tight polling. Wait appropriately, change approach within scope, or explain the blocker.' : '',
    t.recovered ? 'User elected to resume this interrupted task. Recheck the last successful step and uncertain actions before any retry. Never duplicate a side effect without verifying its result.' : ''
  ].filter(Boolean).join('\n');
}
