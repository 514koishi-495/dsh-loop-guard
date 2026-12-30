// DSH 0.3 durable attempts contain cumulative usage snapshots, not deltas.
export const isAttemptEvent = event => event?.type === 'assistant/message' || event?.type === 'assistant/attempt';
function normalizedUsage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const fields = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
  if (!fields.some(key => typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0)) return undefined;
  return Object.fromEntries(fields.map(key => [key, typeof value[key] === 'number' && Number.isFinite(value[key]) ? Math.max(0, value[key]) : 0]));
}
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined;
  if (event.type === 'assistant/chunk' && event.data?.chunk?.type === 'usage') return normalizedUsage(event.data.chunk.usage);
  if (!isAttemptEvent(event)) return undefined;
  if (event.data?.usage !== undefined) return normalizedUsage(event.data.usage);
  const stream = event.data?.stream;
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i--) {
    const chunk = stream[i]?.chunk;
    if (chunk?.type === 'usage') return normalizedUsage(chunk.usage);
  }
}
export function observeAttempt(ledger, event) {
  if (!isAttemptEvent(event)) return false;
  const seq = event.seq;
  if (Number.isSafeInteger(seq) && seq > 0) {
    if (seq <= (ledger.lastAttemptSeq || 0)) return false;
    ledger.lastAttemptSeq = seq;
  }
  ledger.modelCalls++;
  if (!usageOfEvent(event)) ledger.missingUsage = (ledger.missingUsage || 0) + 1;
  return true;
}

// Shared event arithmetic and execution counters.
export function numberOr0(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function billedInputOf(usage) {
  return numberOr0(usage.inputTokens) + numberOr0(usage.cacheReadTokens) + numberOr0(usage.cacheWriteTokens);
}

export function turnOfEvent(event) {
  const turn = event?.data?.turn;
  return typeof turn === 'number' ? turn : undefined;
}

export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function countExecutedTool(ledger, worked = true) {
  ledger.toolCalls += 1;

  if (worked) {
    ledger.turnToolCalls += 1;
    ledger.turnOutputAtLastTool = ledger.turnOutput;
  }
}
