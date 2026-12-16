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
  // Writes of known tier: a split that adds up to the write count, or no writes at all.
  let W30: number | null = W === 0 ? 0 : null;
  let W12: number | null = W === 0 ? 0 : null;
  let splitBroken = false;
  if (details?.cache_write_tokens_details !== undefined) {
    const split = details.cache_write_tokens_details;
    W30 = finite(split?.ttl_30m_tokens) ? split.ttl_30m_tokens : null;
    W12 = finite(split?.ttl_12h_tokens) ? split.ttl_12h_tokens : null;
    splitBroken = W === null || W30 === null || W12 === null || W30 + W12 !== W;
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
  // A token of unknown kind is priced at the lowest rate it may have for the bottom of the range
  // and at the highest for the top.
  const lowWrite = (group: CacheRates) =>
    Math.min(group.cacheWrite30mPerMillion, group.cacheWrite12hPerMillion);
  const highWrite = (group: CacheRates) =>
    Math.max(group.cacheWrite30mPerMillion, group.cacheWrite12hPerMillion);
  const reads = (group: CacheRates) =>
    C! * group.cachedInputPerMillion + O * group.outputPerMillion;
  let method: EstimateMethod;
  let minUsd: number;
  let maxUsd: number;
  if (C !== null && W !== null && W30 !== null && W12 !== null) {
    const known = (group: CacheRates) =>
      (I - C - W) * group.inputPerMillion +
      W30 * group.cacheWrite30mPerMillion +
      W12 * group.cacheWrite12hPerMillion +
      reads(group);
    method = longContext === 'possible' ? 'interval' : 'exact';
    minUsd = micro(known(rates));
    maxUsd = micro(known(upper));
  } else if (C !== null && W !== null) {
    // Writes without their split may be of either tier.
    method = 'interval';
    minUsd = micro((I - C - W) * rates.inputPerMillion + W * lowWrite(rates) + reads(rates));
    maxUsd = micro((I - C - W) * upper.inputPerMillion + W * highWrite(upper) + reads(upper));
  } else if (C !== null) {
    // The tokens that are not cache reads may be plain input or writes of either tier.
    method = 'interval';
    minUsd = micro((I - C) * Math.min(rates.inputPerMillion, lowWrite(rates)) + reads(rates));
    maxUsd = micro((I - C) * Math.max(upper.inputPerMillion, highWrite(upper)) + reads(upper));
  } else {
    // Every input token may be a cache read, plain input or a write of either tier.
    method = 'interval-wide';
    const lowest = (group: CacheRates) =>
      Math.min(group.cachedInputPerMillion, group.inputPerMillion, lowWrite(group));
    const highest = (group: CacheRates) =>
      Math.max(group.cachedInputPerMillion, group.inputPerMillion, highWrite(group));
    minUsd = micro(I * lowest(rates) + O * rates.outputPerMillion);
    maxUsd = micro(I * highest(upper) + O * upper.outputPerMillion);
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
  // Google has one implicit write price. Either bucket gives the same bound.
  const { cachedInputPerMillion } = entry;
  const short =
    entry.provider === 'google' ? entry.cacheWritePerMillion : entry.cacheWrite5mPerMillion;
  const long =
    entry.provider === 'google' ? entry.cacheWritePerMillion : entry.cacheWrite1hPerMillion;
  if (cachedInputPerMillion === undefined || short === undefined || long === undefined) return null;
  const group = {
    inputPerMillion: entry.inputPerMillion,
    cachedInputPerMillion,
    cacheWrite30mPerMillion: short,
    cacheWrite12hPerMillion: long,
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
  // What was charged for this attempt: under API billing the exact amount, or null when only a
  // range is known. On a subscription it is unknown (null): a call may be included in the plan or
  // billed as extra usage, and nothing tells which.
  readonly amountPaidUsd: number | null;
  readonly note: CostNote | null;
}

// Cost of one attempt: the API-equivalent amount and the amount paid, side by side. Unknown is
// null, never 0: a model without a catalog entry has neither amount, and a subscription attempt
// has no known amount paid.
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
    amountPaidUsd: null,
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
  if (entry.provider === 'google' && known.input_tokens === 0 && known.output_tokens === 0)
    return {
      apiEquivalentUsd: 0,
      apiEquivalentMethod: 'exact',
      amountPaidUsd: subscription ? null : 0,
      note: null,
    };
  if (rates === null)
    return {
      apiEquivalentUsd: nearest.estimate.uncachedEquivalentUsd,
      apiEquivalentMethod: 'no-cache',
      amountPaidUsd: null,
      note: null,
    };
  // A write count without its split into tiers may hold writes of either tier.
  if (nearest.estimate.method === 'exact' && entry.provider !== 'google')
    return {
      apiEquivalentUsd: nearest.estimate.exactUsd,
      apiEquivalentMethod: 'exact',
      amountPaidUsd: subscription ? null : nearest.estimate.exactUsd,
      note: null,
    };
  // The top of the range prices every token of unknown kind at the highest rate it may have.
  const { estimate } = costEstimate(known, rates, { upward: true });
  return {
    apiEquivalentUsd: estimate!.maxUsd,
    apiEquivalentMethod: 'upper',
    amountPaidUsd: null,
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
