import type { LongContextRates, PriceEntry } from './catalog.ts';

// Token usage in the provider-neutral form the estimate reads. `input_tokens` counts every prompt
// token, cache reads and cache writes included; `output_tokens` includes reasoning tokens. The
// two write tiers sit in `ttl_30m_tokens` (the shorter tier) and `ttl_12h_tokens` (the longer
// tier); `estimateRates` maps a provider's own tiers onto them.
export interface Usage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly input_tokens_details?: {
    readonly cached_tokens?: number;
    readonly cache_write_tokens?: number;
    readonly cache_write_tokens_details?: {
      readonly ttl_30m_tokens?: number;
      readonly ttl_12h_tokens?: number;
    };
  } | null;
  readonly output_tokens_details?: { readonly reasoning_tokens?: number };
}

// Rates in USD per million tokens.
export interface BaseRates {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly reasoningPerMillion: number;
}

export interface CostRates extends BaseRates {
  readonly cachedInputPerMillion?: number;
  readonly cacheWrite30mPerMillion?: number;
  readonly cacheWrite12hPerMillion?: number;
  readonly longContext?: LongContextRates;
}

type CacheRates = Pick<
  LongContextRates,
  | 'inputPerMillion'
  | 'cachedInputPerMillion'
  | 'cacheWrite30mPerMillion'
  | 'cacheWrite12hPerMillion'
  | 'outputPerMillion'
>;

const finite = (value: unknown): value is number => Number.isFinite(value);
const CACHE_PRICE_KEYS = [
  'cachedInputPerMillion',
  'cacheWrite30mPerMillion',
  'cacheWrite12hPerMillion',
  'longContext',
] as const;

// Uncached cost of one usage in USD: all input at the input rate. Reasoning tokens are part of
// output_tokens; they are priced at the reasoning rate and never twice. Null without usage.
export function turnCost(usage: Usage | null | undefined, rates: BaseRates): number | null {
  if (!usage || !finite(usage.input_tokens) || !finite(usage.output_tokens)) return null;
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? 0;
  return (
    (usage.input_tokens * rates.inputPerMillion +
      (usage.output_tokens - reasoning) * rates.outputPerMillion +
      reasoning * rates.reasoningPerMillion) /
    1e6
  );
}

export type EstimateMethod = 'exact' | 'interval' | 'interval-wide';
export type LongContextState = 'excluded' | 'possible' | 'not-assessed';
export interface Estimate {
  readonly method: EstimateMethod;
  readonly uncachedEquivalentUsd: number;
  readonly minUsd: number;
  readonly maxUsd: number;
  readonly exactUsd: number | null;
  readonly longContext: LongContextState;
}
export type EstimateNote = 'USAGE_MISSING' | 'CACHE_PRICES_MISSING' | 'USAGE_INCONSISTENT';
export type EstimateResult =
  | { readonly estimate: Estimate; readonly note: null }
  | { readonly estimate: null; readonly note: EstimateNote };

// Cache-aware cost range of one usage. Tokens × price per million is micro-USD; every amount is
// rounded to whole micro-USD before the division. Reasoning tokens are part of output_tokens and
// use the output rate here. `upward` rounds up instead (an upper bound). Scope `turn` is one
// response: above the long-context threshold its higher rates are possible. Scope `day` sums
// many responses, so the threshold is not assessed.
export function costEstimate(
  usage: Usage | null | undefined,
  prices: CostRates | null | undefined,
  { scope = 'turn', upward = false }: { scope?: 'turn' | 'day'; upward?: boolean } = {},
): EstimateResult {
  if (scope !== 'turn' && scope !== 'day') throw new TypeError(`unknown scope ${String(scope)}`);
  if (!usage || !finite(usage.input_tokens) || !finite(usage.output_tokens))
    return { estimate: null, note: 'USAGE_MISSING' };
  if (CACHE_PRICE_KEYS.some((name) => prices?.[name] === undefined))
    return { estimate: null, note: 'CACHE_PRICES_MISSING' };
  // The check above proves every cache key present.
  const rates = prices as CostRates & CacheRates & { readonly longContext: LongContextRates };
  const I = usage.input_tokens;
  const O = usage.output_tokens;
  const details =
    usage.input_tokens_details && typeof usage.input_tokens_details === 'object'
      ? usage.input_tokens_details
      : null;
  const C = finite(details?.cached_tokens) ? details.cached_tokens : null;
  const W = finite(details?.cache_write_tokens) ? details.cache_write_tokens : null;
  let W30: number | undefined | null = W;
  let W12: number | undefined = 0;
  let splitBroken = false;
  if (W !== null && details!.cache_write_tokens_details !== undefined) {
    W30 = details!.cache_write_tokens_details?.ttl_30m_tokens;
    W12 = details!.cache_write_tokens_details?.ttl_12h_tokens;
    splitBroken = !finite(W30) || !finite(W12) || W30 + W12 !== W;
  }
  if (
    [I, O, C, W, W30, W12].some((value) => finite(value) && value < 0) ||
    (C !== null && C > I) ||
    (C !== null && W !== null && C + W > I) ||
    splitBroken ||
    (W !== null && C === null)
  )
    return { estimate: null, note: 'USAGE_INCONSISTENT' };
  const long = rates.longContext;
  const longContext: LongContextState =
    scope === 'day' ? 'not-assessed' : I <= long.thresholdInputTokens ? 'excluded' : 'possible';
  const upper: CacheRates = longContext === 'possible' ? long : rates;
  const micro = (sum: number) => (upward ? Math.ceil(sum) : Math.round(sum)) / 1e6;
  // Only called when C and W are known; W30 and W12 are then numbers (split checked above).
  const known = (group: CacheRates) =>
    (I - C! - W!) * group.inputPerMillion +
    C! * group.cachedInputPerMillion +
    W30! * group.cacheWrite30mPerMillion +
    W12! * group.cacheWrite12hPerMillion +
    O * group.outputPerMillion;
  let method: EstimateMethod;
  let minUsd: number;
  let maxUsd: number;
  if (C !== null && W !== null) {
    method = longContext === 'possible' ? 'interval' : 'exact';
    minUsd = micro(known(rates));
    maxUsd = micro(known(upper));
  } else if (C !== null) {
    method = 'interval';
    minUsd = micro(
      (I - C) * rates.inputPerMillion +
        C * rates.cachedInputPerMillion +
        O * rates.outputPerMillion,
    );
    maxUsd = micro(
      (I - C) * upper.cacheWrite30mPerMillion +
        C * upper.cachedInputPerMillion +
        O * upper.outputPerMillion,
    );
  } else {
    method = 'interval-wide';
    minUsd = micro(I * rates.cachedInputPerMillion + O * rates.outputPerMillion);
    maxUsd = micro(I * upper.cacheWrite30mPerMillion + O * upper.outputPerMillion);
  }
  return {
    estimate: {
      method,
      // usage was checked above, so turnCost returns a number.
      uncachedEquivalentUsd: micro(turnCost(usage, rates)! * 1e6),
      minUsd,
      maxUsd,
      exactUsd: method === 'exact' ? minUsd : null,
      longContext,
    },
    note: null,
  };
}

// The rates `costEstimate` reads for a catalog entry, or null when the entry has no cache group.
// An OpenAI entry is used as it is. An Anthropic entry puts its 5-minute write rate in the shorter
// write tier and its 1-hour write rate in the longer tier; it has no long-context surcharge, so its
// long-context rates equal its standard rates and the threshold is never reached.
export function estimateRates(entry: PriceEntry): CostRates | null {
  if (entry.provider === 'openai') return entry.longContext === undefined ? null : entry;
  const { cachedInputPerMillion, cacheWrite5mPerMillion, cacheWrite1hPerMillion } = entry;
  if (
    cachedInputPerMillion === undefined ||
    cacheWrite5mPerMillion === undefined ||
    cacheWrite1hPerMillion === undefined
  )
    return null;
  const group = {
    inputPerMillion: entry.inputPerMillion,
    cachedInputPerMillion,
    cacheWrite30mPerMillion: cacheWrite5mPerMillion,
    cacheWrite12hPerMillion: cacheWrite1hPerMillion,
    outputPerMillion: entry.outputPerMillion,
  };
  return {
    ...group,
    reasoningPerMillion: entry.reasoningPerMillion,
    longContext: { thresholdInputTokens: Number.POSITIVE_INFINITY, ...group },
  };
}

export type Billing = 'api' | 'subscription';
export type CostNote =
  'MODEL_NOT_IN_CATALOG' | 'USAGE_MISSING' | 'USAGE_INCONSISTENT' | 'PROMPT_THRESHOLD';
export interface AttemptCost {
  // What the usage costs at the provider's API prices.
  readonly apiEquivalentUsd: number | null;
  // `exact`: the cache-aware amount; `upper`: the top of the cache-aware range, so never below
  // the API price; `no-cache`: the entry has no cache group and every input token is priced at
  // the input rate.
  readonly apiEquivalentMethod: 'exact' | 'upper' | 'no-cache' | null;
  // What was charged for this attempt: nothing per call on a subscription; under API billing the
  // exact amount, or null when only a range is known.
  readonly amountPaidUsd: number | null;
  readonly note: CostNote | null;
}

// Cost of one attempt: the API-equivalent amount and the amount paid, side by side. Unknown is
// null, never 0: a model without a catalog entry has neither amount.
export function attemptCost(
  usage: Usage | null | undefined,
  entry: PriceEntry | null,
  billing: Billing,
): AttemptCost {
  if (billing !== 'api' && billing !== 'subscription')
    throw new TypeError(`unknown billing ${String(billing)}`);
  if (entry === null)
    return {
      apiEquivalentUsd: null,
      apiEquivalentMethod: null,
      amountPaidUsd: null,
      note: 'MODEL_NOT_IN_CATALOG',
    };
  const subscription = billing === 'subscription';
  const unknown = (note: CostNote): AttemptCost => ({
    apiEquivalentUsd: null,
    apiEquivalentMethod: null,
    amountPaidUsd: subscription ? 0 : null,
    note,
  });
  if (turnCost(usage, entry) === null) return unknown('USAGE_MISSING');
  const known = usage!;
  // Reasoning tokens are a part of the output tokens.
  const reasoning = known.output_tokens_details?.reasoning_tokens;
  if (
    reasoning !== undefined &&
    !(Number.isFinite(reasoning) && reasoning >= 0 && reasoning <= known.output_tokens!)
  )
    return unknown('USAGE_INCONSISTENT');
  // Above a per-request prompt threshold the summed usage cannot say which requests paid the
  // higher rates.
  const threshold = entry.promptThreshold?.inputTokens;
  if (threshold !== undefined && known.input_tokens! > threshold)
    return unknown('PROMPT_THRESHOLD');
  const rates = estimateRates(entry);
  // Without a cache group a flat group prices every input token at the input rate; costEstimate
  // still checks the usage and rounds the amount.
  const nearest = costEstimate(known, rates ?? flatRates(entry));
  if (nearest.estimate === null) return unknown('USAGE_INCONSISTENT');
  if (rates === null)
    return {
      apiEquivalentUsd: nearest.estimate.uncachedEquivalentUsd,
      apiEquivalentMethod: 'no-cache',
      amountPaidUsd: subscription ? 0 : null,
      note: null,
    };
  // A write count without its split into tiers may hold writes of either tier.
  // The tier of every write is known when cache reads and writes are both counted and the writes
  // are 0 or split into tiers (costEstimate has checked the split).
  const details = known.input_tokens_details;
  const tiersKnown =
    Number.isFinite(details?.cached_tokens) &&
    Number.isFinite(details?.cache_write_tokens) &&
    (details!.cache_write_tokens === 0 || details!.cache_write_tokens_details !== undefined);
  if (nearest.estimate.method === 'exact' && tiersKnown)
    return {
      apiEquivalentUsd: nearest.estimate.exactUsd,
      apiEquivalentMethod: 'exact',
      amountPaidUsd: subscription ? 0 : nearest.estimate.exactUsd,
      note: null,
    };
  // The top of the range keeps the catalog rates for writes of known tier and prices writes of
  // unknown tier, and input tokens that may be such writes, at the higher write rate.
  const top = tiersKnown ? rates : higherWriteRates(rates);
  const { estimate } = costEstimate(known, top, { upward: true });
  return {
    apiEquivalentUsd: estimate!.maxUsd,
    apiEquivalentMethod: 'upper',
    amountPaidUsd: subscription ? 0 : null,
    note: null,
  };
}

// Every rate of the cache group equals the input or output rate, without long context.
function flatRates(entry: PriceEntry): CostRates {
  const group = {
    inputPerMillion: entry.inputPerMillion,
    cachedInputPerMillion: entry.inputPerMillion,
    cacheWrite30mPerMillion: entry.inputPerMillion,
    cacheWrite12hPerMillion: entry.inputPerMillion,
    outputPerMillion: entry.outputPerMillion,
  };
  return {
    ...group,
    reasoningPerMillion: entry.reasoningPerMillion,
    longContext: { thresholdInputTokens: Number.POSITIVE_INFINITY, ...group },
  };
}

// The shorter write tier at the higher of both write rates, in the standard and long-context group.
function higherWriteRates(rates: CostRates): CostRates {
  const top = <T extends { cacheWrite30mPerMillion?: number; cacheWrite12hPerMillion?: number }>(
    group: T,
  ): T => ({
    ...group,
    cacheWrite30mPerMillion: Math.max(
      group.cacheWrite30mPerMillion!,
      group.cacheWrite12hPerMillion!,
    ),
  });
  return { ...top(rates), longContext: top(rates.longContext!) };
}
