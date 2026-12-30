// Existing price table and historical replay semantics; estimates only.
import { numberOr0, stripBom, usageOfEvent } from './usage-events.js';
const PRICE_TABLE_BUILTIN = {
  default: { cacheHit: [0.02, 0.04], inputMiss: [1.0, 2.0], output: [4.0, 8.0] },
  pro: { cacheHit: [0.15, 0.3], inputMiss: [4.5, 9.0], output: [13.5, 27.0] }
};

export const PRICES_AS_OF = '2026-10';

const PRO_FOLDED_INTO_FLASH_AT_MS = Date.UTC(2026, 8, 14, 4, 0);

const PEAK_WINDOWS = [
  [9 * 60, 12 * 60],
  [14 * 60, 18 * 60]
];

const BEIJING_OFFSET_MINUTES = 8 * 60;

export function roundCny(value) {
  return Math.round(numberOr0(value) * 10_000) / 10_000;
}

export function createCostEstimator(ctx, costEnabled, log) {
  const priceTable = costEnabled ? readPriceTable(ctx) : PRICE_TABLE_BUILTIN;
  function normalizePriceRow(row) {
    if (row === null || typeof row !== 'object') return undefined;
    const pair = (value) => {
      if (!Array.isArray(value) || value.length !== 2) return undefined;
      const off = Number(value[0]);
      const peak = Number(value[1]);
      if (!Number.isFinite(off) || off < 0 || !Number.isFinite(peak) || peak < 0) return undefined;
      return [off, peak];
    };
    const cacheHit = pair(row.cacheHit);
    const inputMiss = pair(row.inputMiss);
    const output = pair(row.output);
    if (cacheHit === undefined || inputMiss === undefined || output === undefined) return undefined;
    return { cacheHit, inputMiss, output };
  }

  function normalizePriceTable(parsed) {
    if (parsed === null || typeof parsed !== 'object') return undefined;
    const offPeak = normalizePriceRow(parsed.default);
    const pro = normalizePriceRow(parsed.pro);
    if (offPeak === undefined || pro === undefined) return undefined;
    return { default: offPeak, pro };
  }

  function readPriceTable(ctx) {
    const raw = process.env.DSH_LOOP_GUARD_PRICE_TABLE;
    if (typeof raw !== 'string' || raw.trim() === '') return PRICE_TABLE_BUILTIN;
    try {

      const table = normalizePriceTable(JSON.parse(stripBom(raw)));
      if (table === undefined) throw new Error('形状不对（要 {"default":{...},"pro":{...}}，每项都是 [平价, 峰价] 两个非负数）');
      return table;
    } catch (error) {
      log(ctx, 'warn', `DSH_LOOP_GUARD_PRICE_TABLE 解析失败，改用内置价目表（金额照常估算，只是价可能不对）：${error instanceof Error ? error.message : String(error)}`);
      return PRICE_TABLE_BUILTIN;
    }
  }

  function priceColumnAt(epochMs) {
    const beijing = new Date(epochMs + BEIJING_OFFSET_MINUTES * 60_000);
    const weekday = beijing.getUTCDay();
    if (weekday === 0 || weekday === 6) return 0;
    const minuteOfDay = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
    for (const [from, to] of PEAK_WINDOWS) {
      if (minuteOfDay >= from && minuteOfDay < to) return 1;
    }
    return 0;
  }

  function costOfSample(usage, epochMs, model) {
    const proPriced = epochMs < PRO_FOLDED_INTO_FLASH_AT_MS;
    const row = proPriced && /pro/i.test(typeof model === 'string' ? model : '') ? priceTable.pro : priceTable.default;
    const column = priceColumnAt(epochMs);
    const price = (pair) => pair[column];
    const cacheRead = numberOr0(usage.cacheReadTokens);
    const uncached = numberOr0(usage.inputTokens) + numberOr0(usage.cacheWriteTokens);
    const output = numberOr0(usage.outputTokens);
    return (cacheRead * price(row.cacheHit) + uncached * price(row.inputMiss) + output * price(row.output)) / 1_000_000;
  }

  function accrueCost(ledger, usage, epochMs) {
    ledger.cacheReadInput += numberOr0(usage.cacheReadTokens);
    ledger.uncachedInput += numberOr0(usage.inputTokens) + numberOr0(usage.cacheWriteTokens);

    if (costEnabled) ledger.costCny += costOfSample(usage, epochMs, ledger.lastModel);
  }

  function noteRoute(ledger, source) {
    if (source === null || typeof source !== 'object') return;
    const provider = typeof source.provider === 'string' ? source.provider.trim() : '';
    const model = typeof source.model === 'string' ? source.model.trim() : '';
    const label = model !== '' ? model : provider;
    if (label === '') return;
    ledger.lastModel = label;
  }

  function seedLegacyCost(ledger, events) {
    for (const event of events ?? []) {
      if (event?.type === 'request/header') noteRoute(ledger, event?.data?.header?.config);
      else if (event?.type === 'request/context') noteRoute(ledger, event?.data);
      const usage = usageOfEvent(event);
      if (usage !== undefined) accrueCost(ledger, usage, Date.now());
    }
  }
  return { accrueCost, noteRoute, seedLegacyCost };
}
