/**
 * The legacy /settings/stats page estimates RUB from messages.metadata.cost (USD).
 * Studio shows actual charges and refunds from its balance ledger.
 */
export const ARCKEP_RUB_PER_USD = 125;
export const ARCKEP_CURRENCY_SYMBOL = '₽';

// Mirror image-studio app.data.sell_pricing.chat_rate_at. Use the first whole millisecond
// at or after each production cutover (including the five-minute grace for 125).
const RATE_115_FROM = Date.parse('2026-11-10T00:00:00+03:00');
const RATE_120_FROM = Date.parse('2026-11-23T02:14:39.467Z');
const RATE_125_FROM = Date.parse('2026-12-26T04:17:19.908Z');

const chatRateAt = (at: number): number => {
  if (at < RATE_115_FROM) return 110;
  if (at < RATE_120_FROM) return 115;
  if (at < RATE_125_FROM) return 120;
  return ARCKEP_RUB_PER_USD;
};

/**
 * A request that goes through OpenRouter is charged 5.5% more (OpenRouter's card
 * top-up fee, owner decision 2026-10-13). Mirrors image-studio
 * `backend/app/data/llm_routes.py` (`is_openrouter_transport`) and
 * `sell_pricing.OPENROUTER_FEE_MULTIPLIER` — change both sides together.
 */
export const ARCKEP_OPENROUTER_FEE = 1.055;

/**
 * Billing started charging the fee when image-studio PR #552 went live
 * (backend deploy 2026-10-13 13:06:47 CEST). Older requests were charged without it.
 */
export const ARCKEP_OPENROUTER_FEE_FROM = Date.parse('2026-10-13T11:06:47Z');

// Vendor prefixes that only go through OpenRouter (backend `OPENROUTER_PREFIXES`).
const OPENROUTER_PREFIXES = new Set([
  'openrouter',
  'moonshotai',
  'z-ai',
  'minimax',
  'tencent',
  'xiaomi',
  'mistral',
  'meta',
]);

/**
 * Provider `openrouter` is sent to openrouter.ai by the billing proxy (even `openai/...`
 * models); otherwise the vendor prefix of the model id decides.
 */
export const isOpenRouterRoute = (provider?: string | null, model?: string | null): boolean => {
  if ((provider || '').trim().toLowerCase() === 'openrouter') return true;
  if (!model || !model.includes('/')) return false;
  return OPENROUTER_PREFIXES.has(model.split('/')[0]);
};

/** Undated estimates use the current rate. */
export const usdToRub = (usd: number, at = Number.POSITIVE_INFINITY): number =>
  usd * chatRateAt(at);

interface SpendRecord {
  createdAt?: Date | string | number | null;
  model?: string | null;
  provider?: string | null;
  spend?: number | null;
}

/** Apply both the base rate and the OpenRouter fee in effect at the time of the request. */
export const spendToRub = (usd: number, record: Omit<SpendRecord, 'spend'>): number => {
  const timestamp = new Date(record.createdAt ?? Number.NaN).getTime();
  const at = Number.isNaN(timestamp) ? Number.POSITIVE_INFINITY : timestamp;
  const withFee =
    at >= ARCKEP_OPENROUTER_FEE_FROM && isOpenRouterRoute(record.provider, record.model);
  return usdToRub(usd, at) * (withFee ? ARCKEP_OPENROUTER_FEE : 1);
};

/** RUB total of several requests, each at its own route rate. */
export const recordsSpendRub = (records?: SpendRecord[] | null): number =>
  (records || []).reduce((acc, record) => acc + spendToRub(record.spend || 0, record), 0);
