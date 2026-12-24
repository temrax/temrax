import { priceEntry, type PriceCatalog, type PriceEntry } from './catalog.ts';

/**
 * Token counts of one usage in the provider-neutral form: `input` counts every prompt token, cache
 * reads and writes included; `output` includes reasoning; `cachedInput`, `cacheWrite` and
 * `reasoning` are parts of those totals. `null` means the source did not report the count.
 */
export interface TokenCounts {
  readonly input: number | null;
  readonly cachedInput: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
}

/** One usage as a telemetry source reports it: the provider, the model and its token counts. */
export interface UsageRecord {
  readonly provider: string;
  readonly model: string;
  readonly tokens: TokenCounts;
  /** The cache writes by how long they are kept, where the source says it. */
  readonly cacheWriteTiers?: { readonly fiveMinutes: number; readonly oneHour: number } | null;
}

/** The rate group of the catalog entry that priced a response. */
export type RateTier = 'standard' | 'long_context' | 'prompt_threshold';

export type ValuationGap =
  | 'model_not_in_catalog'
  | 'provider_mismatch'
  | 'missing_usage'
  | 'invalid_usage'
  | 'missing_rate'
  | 'invalid_amount';

/** One model response valued at the tier that applied to it. */
export interface ResponseValuation {
  readonly status: 'valued';
  readonly basis: 'response';
  /** `exact` when every token's rate is known; `interval` when a token's kind is unknown. */
  readonly method: 'exact' | 'interval';
  readonly minNano: bigint;
  readonly maxNano: bigint;
  readonly tier: RateTier;
  /** The date the catalog entry's rates were read. */
  readonly catalogDate: string;
}

/**
 * One router attempt valued from its summed usage: only an upper bound is asserted. `possible`
 * means the summed input passed a tier threshold, so the bound prices every token at the higher
 * tier although single responses may have stayed below it: an overstatement the report names.
 */
export interface AttemptValuation {
  readonly status: 'valued';
  readonly basis: 'attempt';
  readonly method: 'upper';
  readonly maxNano: bigint;
  /** `recorded`: the API-equivalent amount the result recorded; `usage`: priced here. */
  readonly source: 'recorded' | 'usage';
  readonly longContext: 'excluded' | 'possible';
}

export interface ValuationGapResult {
  readonly status: 'gap';
  readonly reason: ValuationGap;
}

export interface PartialAttemptValuation {
  readonly status: 'valued';
  readonly basis: 'attempt';
  readonly method: 'lower';
  readonly minNano: bigint;
  readonly maxNano: null;
  readonly source: 'recorded';
  readonly longContext: 'excluded';
}

export type Valuation =
  ResponseValuation | AttemptValuation | PartialAttemptValuation | ValuationGapResult;

type TokenName = keyof TokenCounts;
type Counts = Readonly<Record<TokenName, bigint | null>>;
type KnownCounts = Counts & {
  readonly input: bigint;
  readonly output: bigint;
  /** The cache writes at the shorter and at the longer lifetime, or `null` when it is not known. */
  readonly writes: readonly [bigint, bigint] | null;
};

/** Rates of one tier in nano-USD per million tokens; `null` where the catalog has none. */
interface RateGroup {
  readonly input: bigint | null;
  readonly cachedInput: bigint | null;
  /** The two cache-write tiers; a usage does not say which tier its writes took. */
  readonly cacheWrites: readonly [bigint | null, bigint | null];
  readonly output: bigint | null;
  readonly reasoning: bigint | null;
}

interface HigherTier {
  readonly tier: Exclude<RateTier, 'standard'>;
  /** A prompt above this many input tokens takes the tier's rates for the whole response. */
  readonly threshold: number;
  readonly group: RateGroup;
}

/** Tokens of one kind, or of a kind the usage leaves open, with every rate they may take. */
interface Bucket {
  readonly tokens: bigint;
  readonly rates: readonly (bigint | null)[];
}

const TOKEN_NAMES: readonly TokenName[] = [
  'input',
  'cachedInput',
  'cacheWrite',
  'output',
  'reasoning',
];
// Rates are per million tokens, so tokens × rate in nano-USD is a millionth of a nano-USD.
const TOKENS_PER_RATE = 1_000_000n;
// The router records amounts in whole micro-USD.
const RECORDED_STEP = 1_000n;
const EMPTY_GAPS: Readonly<Record<ValuationGap, number>> = Object.freeze({
  model_not_in_catalog: 0,
  provider_mismatch: 0,
  missing_usage: 0,
  invalid_usage: 0,
  missing_rate: 0,
  invalid_amount: 0,
});
const NANO_DIGITS = 9;
// Below one million a double lies within 2^-34 (about 5.8e-11) of the decimal it was read from,
// less than half of 1e-9, so `toFixed(9)` gives back exactly that decimal when it has at most nine
// decimal places. Above the bound a double cannot hold fifteen digits and nine decimals at once.
const LARGEST_DECIMAL = 1_000_000;

const gap = (reason: ValuationGap): ValuationGapResult => ({ status: 'gap', reason });
const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The exact value of a non-negative decimal in nano units (a USD amount in nano-USD, a rate per
 * million tokens in nano-USD per million tokens), or `null` when it is not a finite number of at
 * least 0 and below one million, or needs more than nine decimal places.
 */
export function toNano(decimal: unknown): bigint | null {
  if (
    typeof decimal !== 'number' ||
    !Number.isFinite(decimal) ||
    decimal < 0 ||
    decimal >= LARGEST_DECIMAL
  )
    return null;
  const text = decimal.toFixed(NANO_DIGITS);
  // The text is this function's own rendering; it reads back to the same number only when nine
  // decimal places hold the value exactly.
  if (Number(text) !== decimal) return null;
  return BigInt(text.replace('.', ''));
}

/** A nano-USD amount as a decimal USD text with nine decimal places. */
export function formatUsd(nano: bigint): string {
  if (typeof nano !== 'bigint' || nano < 0n)
    throw new TypeError('a nano-USD amount is a bigint of at least 0');
  const digits = nano.toString().padStart(NANO_DIGITS + 1, '0');
  return `${digits.slice(0, -NANO_DIGITS)}.${digits.slice(-NANO_DIGITS)}`;
}

// The five counts, each a safe integer of at least 0 or `null`, and no other member.
function readCounts(tokens: unknown): Counts | null {
  if (!isObject(tokens)) return null;
  const names = Object.keys(tokens);
  if (
    names.length !== TOKEN_NAMES.length ||
    !TOKEN_NAMES.every((name) => Object.hasOwn(tokens, name))
  )
    return null;
  const counts: Partial<Record<TokenName, bigint | null>> = {};
  for (const name of TOKEN_NAMES) {
    const value = tokens[name];
    if (value === null) counts[name] = null;
    else if (isCount(value)) counts[name] = BigInt(value);
    else return null;
  }
  return counts as Counts;
}

// The parts lie within their totals.
function partsFit(counts: KnownCounts): boolean {
  const { input, cachedInput, cacheWrite, output, reasoning } = counts;
  return (
    (cachedInput ?? 0n) + (cacheWrite ?? 0n) <= input && (reasoning === null || reasoning <= output)
  );
}

// Only Anthropic prices the two lifetimes that a source tells apart.
function writesOf(tiers: unknown, provider: string, written: bigint | null) {
  if (tiers === undefined || tiers === null || provider !== 'anthropic') return null;
  if (!isObject(tiers) || !isCount(tiers.fiveMinutes) || !isCount(tiers.oneHour)) return 'invalid';
  const writes = [BigInt(tiers.fiveMinutes), BigInt(tiers.oneHour)] as const;
  return writes[0] + writes[1] === written ? writes : 'invalid';
}

type ReadUsage = { readonly entry: PriceEntry; readonly counts: KnownCounts } | ValuationGapResult;

// The members the valuation reads to choose a rate group, by exact type; the rates themselves are
// read through `toNano`. An entry of another shape states no usable rate.
function entryFits(entry: PriceEntry): boolean {
  const { provider, retrievedAt, promptThreshold } = entry as unknown as Readonly<
    Record<string, unknown>
  >;
  const longContext = (entry as unknown as Readonly<Record<string, unknown>>).longContext;
  return (
    (provider === 'openai' ||
      (provider === 'anthropic' && longContext === undefined) ||
      (provider === 'google' && longContext === undefined && promptThreshold === undefined)) &&
    typeof retrievedAt === 'string' &&
    (longContext === undefined || isObject(longContext)) &&
    (promptThreshold === undefined || isObject(promptThreshold))
  );
}

function readUsage(catalog: PriceCatalog, usage: unknown): ReadUsage {
  if (!isObject(usage)) return gap('invalid_usage');
  const { provider, model, tokens, cacheWriteTiers } = usage;
  if (typeof provider !== 'string' || typeof model !== 'string') return gap('invalid_usage');
  const counts = readCounts(tokens);
  if (counts === null) return gap('invalid_usage');
  const entry = priceEntry(catalog, model);
  if (entry === null) return gap('model_not_in_catalog');
  if (!entryFits(entry)) return gap('missing_rate');
  if (entry.provider !== provider) return gap('provider_mismatch');
  if (counts.input === null || counts.output === null) return gap('missing_usage');
  const writes = writesOf(cacheWriteTiers, provider, counts.cacheWrite);
  if (writes === 'invalid') return gap('invalid_usage');
  const known = { ...counts, writes } as KnownCounts;
  if (!partsFit(known)) return gap('invalid_usage');
  return { entry, counts: known };
}

function standardGroup(entry: PriceEntry): RateGroup {
  const writes =
    entry.provider === 'openai'
      ? ([entry.cacheWrite30mPerMillion, entry.cacheWrite12hPerMillion] as const)
      : entry.provider === 'google'
        ? [entry.cacheWritePerMillion, entry.cacheWritePerMillion]
        : [entry.cacheWrite5mPerMillion, entry.cacheWrite1hPerMillion];
  return {
    input: toNano(entry.inputPerMillion),
    cachedInput: toNano(entry.cachedInputPerMillion),
    cacheWrites: [toNano(writes[0]), toNano(writes[1])],
    output: toNano(entry.outputPerMillion),
    reasoning: toNano(entry.reasoningPerMillion),
  };
}

// The tiers above the standard rates. Reasoning tokens are output tokens: a higher tier prices them
// at its output rate only where the entry prices reasoning like output, judged on the two rates read
// as valid nano values; otherwise their rate in that tier is unknown.
function higherTiers(entry: PriceEntry): readonly HigherTier[] {
  const standardOutput = toNano(entry.outputPerMillion);
  const reasoningIsOutput =
    standardOutput !== null && toNano(entry.reasoningPerMillion) === standardOutput;
  const tiers: HigherTier[] = [];
  if (entry.provider === 'openai' && entry.longContext !== undefined) {
    const long = entry.longContext;
    const output = toNano(long.outputPerMillion);
    tiers.push({
      tier: 'long_context',
      threshold: long.thresholdInputTokens,
      group: {
        input: toNano(long.inputPerMillion),
        cachedInput: toNano(long.cachedInputPerMillion),
        cacheWrites: [toNano(long.cacheWrite30mPerMillion), toNano(long.cacheWrite12hPerMillion)],
        output,
        reasoning: reasoningIsOutput ? output : null,
      },
    });
  }
  if (entry.promptThreshold !== undefined) {
    const prompt = entry.promptThreshold;
    const output = toNano(prompt.outputPerMillion);
    tiers.push({
      tier: 'prompt_threshold',
      threshold: prompt.inputTokens,
      // The catalog states no cache rates above the prompt threshold.
      group: {
        input: toNano(prompt.inputPerMillion),
        cachedInput: null,
        cacheWrites: [null, null],
        output,
        reasoning: reasoningIsOutput ? output : null,
      },
    });
  }
  return tiers;
}

// A tier applies when the prompt is above its threshold; a threshold that is no count is unknown.
type TiersAbove = readonly HigherTier[] | null;
function tiersAbove(entry: PriceEntry, input: bigint): TiersAbove {
  const tiers = higherTiers(entry);
  if (!tiers.every((tier) => isCount(tier.threshold))) return null;
  return tiers.filter((tier) => input > BigInt(tier.threshold));
}

// Input tokens of an unreported part may be of any kind that part could hold.
function bucketsOf(counts: KnownCounts, group: RateGroup): readonly Bucket[] {
  const { input, cachedInput, cacheWrite, output, reasoning } = counts;
  const writes = group.cacheWrites;
  const written: Bucket[] =
    counts.writes === null
      ? [{ tokens: cacheWrite ?? 0n, rates: writes }]
      : counts.writes.map((tokens, index) => ({ tokens, rates: [writes[index]!] }));
  const inputBuckets: Bucket[] =
    cachedInput !== null && cacheWrite !== null
      ? [
          { tokens: input - cachedInput - cacheWrite, rates: [group.input] },
          { tokens: cachedInput, rates: [group.cachedInput] },
          ...written,
        ]
      : cachedInput !== null
        ? [
            { tokens: cachedInput, rates: [group.cachedInput] },
            { tokens: input - cachedInput, rates: [group.input, ...writes] },
          ]
        : cacheWrite !== null
          ? [...written, { tokens: input - cacheWrite, rates: [group.input, group.cachedInput] }]
          : [{ tokens: input, rates: [group.input, group.cachedInput, ...writes] }];
  const outputBuckets: Bucket[] =
    reasoning !== null
      ? [
          { tokens: output - reasoning, rates: [group.output] },
          { tokens: reasoning, rates: [group.reasoning] },
        ]
      : [{ tokens: output, rates: [group.output, group.reasoning] }];
  return [...inputBuckets, ...outputBuckets];
}

// The same buckets with the rates of every group a token may have been priced in.
function mergedBuckets(counts: KnownCounts, groups: readonly RateGroup[]): readonly Bucket[] {
  const perGroup = groups.map((group) => bucketsOf(counts, group));
  return perGroup[0]!.map((bucket, index) => ({
    tokens: bucket.tokens,
    rates: perGroup.flatMap((buckets) => buckets[index]!.rates),
  }));
}

interface Range {
  // Both in millionths of a nano-USD.
  readonly low: bigint;
  readonly high: bigint;
}

// The lowest and highest amount the buckets can cost, or null when a bucket that holds tokens has
// a rate the catalog does not state.
function rangeOf(buckets: readonly Bucket[]): Range | null {
  let low = 0n;
  let high = 0n;
  for (const { tokens, rates } of buckets) {
    if (tokens === 0n) continue;
    if (rates.some((rate) => rate === null)) return null;
    const known = rates as readonly bigint[];
    low += tokens * known.reduce((a, b) => (b < a ? b : a));
    high += tokens * known.reduce((a, b) => (b > a ? b : a));
  }
  return { low, high };
}

const roundDown = (amount: bigint) => amount / TOKENS_PER_RATE;
const roundUp = (amount: bigint) => (amount + TOKENS_PER_RATE - 1n) / TOKENS_PER_RATE;
const roundHalfUp = (amount: bigint) => (amount + TOKENS_PER_RATE / 2n) / TOKENS_PER_RATE;

/**
 * Values one model response: the tier is the one its prompt reached, and each token is priced at
 * the rate of its kind in that tier. A token whose kind the usage leaves open (cache writes without
 * their tier, an unreported part) makes the result an interval from its lowest to its highest
 * possible rate. An unknown model, missing usage and a rate the catalog does not state are gaps.
 */
export function valueResponse(catalog: PriceCatalog, usage: unknown): Valuation {
  const read = readUsage(catalog, usage);
  if ('status' in read) return read;
  const { entry, counts } = read;
  const above = tiersAbove(entry, counts.input);
  // Two tiers at once: the catalog does not say how they combine.
  if (above === null || above.length > 1) return gap('missing_rate');
  const [higher] = above;
  const range = rangeOf(bucketsOf(counts, higher?.group ?? standardGroup(entry)));
  if (range === null) return gap('missing_rate');
  const exact = range.low === range.high;
  return {
    status: 'valued',
    basis: 'response',
    method: exact ? 'exact' : 'interval',
    minNano: exact ? roundHalfUp(range.low) : roundDown(range.low),
    maxNano: exact ? roundHalfUp(range.high) : roundUp(range.high),
    tier: higher?.tier ?? 'standard',
    catalogDate: entry.retrievedAt,
  };
}

/**
 * Values one router attempt from its summed usage, where no per-response usage exists. A partial
 * attempt reports the subtotal as a floor. A whole attempt gives a ceiling. An unknown
 * model, missing usage and a rate the catalog does not state are gaps, and so is a sum that passed
 * two tiers, since one response may have reached both. The bound is the highest amount the summed
 * tokens can cost at the standard rates and at the tier the sum passed.
 *
 * A recorded amount narrows that bound only where the router's own calculation covers every rate
 * the attempt's tokens may take (`routerCovers`). It prices the summed tokens like `costEstimate`:
 * every output token at the output rate, so an entry whose reasoning rate is above its output rate
 * keeps the usage's bound; and it rounds to whole micro-USD (to the nearest when exact, up for a
 * range), so the real amount lies at most half a micro-USD above the recorded one. The narrowed
 * bound is the recorded amount plus half a micro-USD, never above the usage's bound; a recorded
 * amount more than one micro-USD above the usage's bound contradicts the usage it priced.
 */
export function valueAttempt(
  catalog: PriceCatalog,
  attempt: {
    readonly usage: unknown;
    readonly recordedUsd: unknown;
    readonly costCoverage?: 'whole' | 'partial';
  },
): Valuation {
  const { usage, recordedUsd } = attempt;
  if (usage === null) return gap('missing_usage');
  const read = readUsage(catalog, usage);
  if ('status' in read) return read;
  const { entry, counts } = read;
  const above = tiersAbove(entry, counts.input);
  if (above === null || above.length > 1) return gap('missing_rate');
  const groups = [standardGroup(entry), ...above.map((tier) => tier.group)];
  const range = rangeOf(mergedBuckets(counts, groups));
  if (range === null) return gap('missing_rate');
  const bound = roundUp(range.high);
  const longContext = above.length === 0 ? 'excluded' : 'possible';
  if (
    attempt.costCoverage !== undefined &&
    attempt.costCoverage !== 'whole' &&
    attempt.costCoverage !== 'partial'
  )
    return gap('invalid_usage');
  if (attempt.costCoverage === 'partial') {
    if (entry.provider !== 'google') return gap('invalid_usage');
    if (recordedUsd === null) return gap('missing_usage');
    const subtotal = toNano(recordedUsd);
    if (subtotal === null || subtotal > bound + RECORDED_STEP) return gap('invalid_amount');
    // The subtotal rounds up and allows writes on every uncached billable token.
    // Those tokens are a subset of the measured ones, so the full measured
    // spread covers their largest possible surcharge, even after free calls.
    const overstatement = roundUp(range.high - range.low) + RECORDED_STEP;
    return {
      status: 'valued',
      basis: 'attempt',
      method: 'lower',
      minNano: subtotal > overstatement ? subtotal - overstatement : 0n,
      maxNano: null,
      source: 'recorded',
      longContext: 'excluded',
    };
  }
  if (recordedUsd === null)
    return {
      status: 'valued',
      basis: 'attempt',
      method: 'upper',
      maxNano: bound,
      source: 'usage',
      longContext,
    };
  const recorded = toNano(recordedUsd);
  if (recorded === null || recorded > bound + RECORDED_STEP) return gap('invalid_amount');
  // Only the API's billable subset enters its recorded upper estimate, rounded up.
  const recordedBound = entry.provider === 'google' ? recorded : recorded + RECORDED_STEP / 2n;
  if (!routerCovers(entry) || recordedBound >= bound)
    return {
      status: 'valued',
      basis: 'attempt',
      method: 'upper',
      maxNano: bound,
      source: 'usage',
      longContext,
    };
  return {
    status: 'valued',
    basis: 'attempt',
    method: 'upper',
    maxNano: recordedBound,
    source: 'recorded',
    longContext,
  };
}

// The router prices every output token, reasoning included, at the output rate of the group it
// uses; that covers the reasoning tokens only when their rate is not above it. A higher tier prices
// reasoning at its output rate (`higherTiers`), so the standard rates decide.
function routerCovers(entry: PriceEntry): boolean {
  const output = toNano(entry.outputPerMillion);
  const reasoning = toNano(entry.reasoningPerMillion);
  return output !== null && reasoning !== null && reasoning <= output;
}

// The shape of each valuation a sum reads, by exact type and value.
function isValuation(value: unknown): value is Valuation {
  if (!isObject(value)) return false;
  const amount = (nano: unknown): nano is bigint => typeof nano === 'bigint' && nano >= 0n;
  if (value.status === 'gap')
    return typeof value.reason === 'string' && Object.hasOwn(EMPTY_GAPS, value.reason);
  if (value.status !== 'valued') return false;
  if (value.basis === 'attempt' && value.method === 'lower')
    return (
      amount(value.minNano) &&
      value.maxNano === null &&
      value.source === 'recorded' &&
      value.longContext === 'excluded'
    );
  if (value.basis === 'attempt')
    return (
      value.method === 'upper' &&
      amount(value.maxNano) &&
      (value.source === 'recorded' || value.source === 'usage') &&
      (value.longContext === 'excluded' || value.longContext === 'possible')
    );
  return (
    value.basis === 'response' &&
    amount(value.minNano) &&
    amount(value.maxNano) &&
    (value.method === 'exact'
      ? value.minNano === value.maxNano
      : value.method === 'interval' && value.minNano <= value.maxNano)
  );
}

export interface ValuationTotal {
  /** Valuations that carry an amount. */
  readonly valued: number;
  /** Gaps by reason; never part of the amount. */
  readonly gaps: Readonly<Record<ValuationGap, number>>;
  /** A partial subtotal precludes any upper bound on the total. */
  readonly method: 'exact' | 'interval' | 'upper' | 'lower' | null;
  /** An upper-only part contributes no guaranteed minimum. */
  readonly minNano: bigint | null;
  /** `null` when nothing was valued or a subtotal is incomplete. */
  readonly maxNano: bigint | null;
  /** Attempt bounds that may price responses below a threshold at the higher tier. */
  readonly longContextPossible: number;
}

/**
 * Sums valuations. The amount covers the valued parts only; every gap is counted beside it by its
 * reason, so a total with gaps is never presented as complete and nothing unknown counts as zero.
 */
export function sumValuations(valuations: readonly Valuation[]): ValuationTotal {
  if (!Array.isArray(valuations) || !valuations.every(isValuation))
    throw new TypeError('sumValuations takes an array of valuations');
  const gaps: Record<ValuationGap, number> = { ...EMPTY_GAPS };
  let valued = 0;
  let upperParts = 0;
  let lowerParts = 0;
  let intervalParts = 0;
  let longContextPossible = 0;
  let min = 0n;
  let max = 0n;
  for (const valuation of valuations) {
    if (valuation.status === 'gap') {
      gaps[valuation.reason] += 1;
      continue;
    }
    valued += 1;
    if (valuation.method === 'lower') {
      lowerParts += 1;
      gaps.missing_usage += 1;
      min += valuation.minNano;
      continue;
    }
    max += valuation.maxNano;
    if (valuation.basis === 'attempt') {
      upperParts += 1;
      if (valuation.longContext === 'possible') longContextPossible += 1;
    } else {
      min += valuation.minNano;
      if (valuation.method === 'interval') intervalParts += 1;
    }
  }
  const method =
    valued === 0
      ? null
      : lowerParts > 0
        ? 'lower'
        : upperParts > 0
          ? 'upper'
          : intervalParts > 0
            ? 'interval'
            : 'exact';
  return {
    valued,
    gaps,
    method,
    minNano: valued === 0 || method === 'upper' ? null : min,
    maxNano: valued === 0 || method === 'lower' ? null : max,
    longContextPossible,
  };
}
