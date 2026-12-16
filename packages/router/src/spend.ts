import { costEstimate, estimateRates } from '@temrax/pricing';
import type { CostRates, GoogleEntry, GoogleTier, PriceEntry, Usage } from '@temrax/pricing';
import { count } from './types.ts';
import type { SpendLimit, SpendRates } from './types.ts';

// Standard Google response prices are rounded up to microdollars. Sum those exactly
// at the ceiling, without rounding away any finer reservation or tier rate.
export function addUsd(before: number, amount: number): number {
  const left = Math.round(before * 1e6);
  const right = Math.round(amount * 1e6);
  if (
    Number.isSafeInteger(left) &&
    Number.isSafeInteger(right) &&
    left / 1e6 === before &&
    right / 1e6 === amount &&
    Number.isSafeInteger(left + right)
  )
    return (left + right) / 1e6;
  return before + amount;
}

const highest = (rates: (number | undefined)[]) =>
  Math.max(...rates.filter((rate): rate is number => typeof rate === 'number'));

// The rates a bound prices a model step at, in US dollars per million tokens, from a price entry.
//
// OpenAI: below the long-context threshold the input side is the highest of the input, cached
// input and both cache-write rates (the request leaves the cache retention to the provider, so a
// 12-hour write may occur), the output side the higher of output and reasoning. A request at or
// above the threshold is priced at the long-context rates (`above`), which keep every ordinary rate
// as well.
//
// For reported usage an OpenAI entry with a cache group and no prompt threshold also gives its
// cache-aware rates (`usage`), with reasoning priced at least at the reasoning rate in both tiers.
//
// Anthropic: the Claude CLI bounds its own run; its limit keeps the highest rate of every tier.
export function spendLimit(entry: PriceEntry, remainingUsd: number): SpendLimit {
  const output = highest([entry.outputPerMillion, entry.reasoningPerMillion]);
  if (entry.provider === 'google')
    return {
      remainingUsd,
      inputPerMillion: Math.max(
        entry.inputPerMillion,
        entry.cachedInputPerMillion,
        entry.cacheWritePerMillion,
      ),
      outputPerMillion: output,
      usage: estimateRates(entry)!,
    };
  if (entry.provider === 'openai') {
    const long = entry.longContext;
    const usage: CostRates | undefined =
      long === undefined ||
      entry.promptThreshold !== undefined ||
      entry.cachedInputPerMillion === undefined ||
      entry.cacheWrite30mPerMillion === undefined ||
      entry.cacheWrite12hPerMillion === undefined
        ? undefined
        : {
            inputPerMillion: entry.inputPerMillion,
            outputPerMillion: output,
            reasoningPerMillion: entry.reasoningPerMillion,
            cachedInputPerMillion: entry.cachedInputPerMillion,
            cacheWrite30mPerMillion: entry.cacheWrite30mPerMillion,
            cacheWrite12hPerMillion: entry.cacheWrite12hPerMillion,
            longContext: {
              ...long,
              outputPerMillion: highest([long.outputPerMillion, entry.reasoningPerMillion]),
            },
          };
    const ordinaryInput = highest([
      entry.inputPerMillion,
      entry.cachedInputPerMillion,
      entry.cacheWrite30mPerMillion,
      entry.cacheWrite12hPerMillion,
      entry.promptThreshold?.inputPerMillion,
    ]);
    const ordinaryOutput = highest([output, entry.promptThreshold?.outputPerMillion]);
    return {
      remainingUsd,
      inputPerMillion: ordinaryInput,
      outputPerMillion: ordinaryOutput,
      // The upper tier keeps every ordinary rate as well, so it never prices below a rate that can
      // still apply.
      ...(long === undefined
        ? {}
        : {
            above: {
              thresholdTokens: long.thresholdInputTokens,
              inputPerMillion: highest([
                ordinaryInput,
                long.inputPerMillion,
                long.cachedInputPerMillion,
                long.cacheWrite30mPerMillion,
                long.cacheWrite12hPerMillion,
              ]),
              outputPerMillion: highest([ordinaryOutput, long.outputPerMillion]),
            },
          }),
      ...(usage === undefined ? {} : { usage }),
    };
  }
  return {
    remainingUsd,
    inputPerMillion: highest([
      entry.inputPerMillion,
      entry.cachedInputPerMillion,
      entry.cacheWrite5mPerMillion,
      entry.cacheWrite1hPerMillion,
      entry.promptThreshold?.inputPerMillion,
    ]),
    outputPerMillion: highest([output, entry.promptThreshold?.outputPerMillion]),
  };
}

// The rates of a step whose request has at most `contextTokens` input tokens.
export function stepRates(limit: SpendLimit, contextTokens: number): SpendRates {
  return limit.above !== undefined && contextTokens >= limit.above.thresholdTokens
    ? limit.above
    : limit;
}

// The cost of token counts at the given rates.
export function boundUsd(rates: SpendRates, inputTokens: number, outputTokens: number): number {
  return (inputTokens * rates.inputPerMillion + outputTokens * rates.outputPerMillion) / 1_000_000;
}

// The worst case of one model response in US dollars: its counted input at the highest input-side
// rate of the tier that input reaches, and the most output the request allows at the highest
// output-side rate of that tier.
export function responseBoundUsd(
  limit: SpendLimit,
  inputTokens: number,
  maxOutputTokens: number,
): number {
  return boundUsd(stepRates(limit, inputTokens), inputTokens, maxOutputTokens);
}

// The cost of one finished response from the usage it reported, in US dollars, at the tier its
// input reached: above the long-context threshold the whole request is priced at the long-context
// rates. Cached input, cache writes and plain input are priced apart where the usage reports them;
// a detail it does not report is priced at the highest rate it may have. Without input or output
// counts, or with more reasoning than output, the usage says nothing and the result is null.
export function responseUsd(limit: SpendLimit, usage: Usage): number | null {
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === undefined || output === undefined) return null;
  const reasoning = usage.output_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined && !(count(reasoning) !== undefined && reasoning <= output))
    return null;
  if (limit.usage === undefined) return responseBoundUsd(limit, input, output);
  const { estimate } = costEstimate(usage, limit.usage, { upward: true });
  return estimate === null ? null : estimate.maxUsd;
}

// Unexpected tiers stop the request loop. Keep their account separate from the
// standard-rate subtotal recorded for the attempt.
export function googleSpendUsd(
  entry: GoogleEntry,
  tier: GoogleTier,
  standardUsd: number | null,
  reservationUsd: number,
): number {
  if (tier === 'standard') return standardUsd ?? reservationUsd;
  const factor =
    tier === 'priority'
      ? entry.priorityMultiplier
      : tier === 'flex'
        ? entry.flexMultiplier
        : Math.max(1, entry.priorityMultiplier, entry.flexMultiplier);
  return Math.max(reservationUsd, reservationUsd * factor, (standardUsd ?? 0) * factor);
}
