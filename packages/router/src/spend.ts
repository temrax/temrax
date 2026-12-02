import type { PriceEntry } from '@temrax/pricing';
import type { SpendLimit, SpendRates } from './types.ts';

const highest = (rates: (number | undefined)[]) =>
  Math.max(...rates.filter((rate): rate is number => typeof rate === 'number'));

// The rates a bound prices a model step at, in US dollars per million tokens, from a price entry.
//
// OpenAI: below the long-context threshold the input side is the highest of the input, cached
// input and 30-minute cache-write rates, the output side the higher of output and reasoning. The
// adapter never asks for extended (12-hour) cache retention, so that write rate does not apply. A
// request at or above the threshold is priced at the long-context rates (`above`); a token is at
// least one byte, so a context of fewer bytes than the threshold has fewer tokens as well.
//
// Anthropic: the Claude CLI bounds its own run; its limit keeps the highest rate of every tier.
export function spendLimit(entry: PriceEntry, remainingUsd: number): SpendLimit {
  const output = highest([entry.outputPerMillion, entry.reasoningPerMillion]);
  if (entry.provider === 'openai') {
    const long = entry.longContext;
    const ordinaryInput = highest([
      entry.inputPerMillion,
      entry.cachedInputPerMillion,
      entry.cacheWrite30mPerMillion,
      entry.promptThreshold?.inputPerMillion,
    ]);
    const ordinaryOutput = highest([output, entry.promptThreshold?.outputPerMillion]);
    return {
      remainingUsd,
      inputPerMillion: ordinaryInput,
      outputPerMillion: ordinaryOutput,
      // Bytes at or above the threshold do not prove the tokens are: the upper tier keeps every
      // ordinary rate as well, so it never prices below a rate that can still apply.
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
              ]),
              outputPerMillion: highest([ordinaryOutput, long.outputPerMillion]),
            },
          }),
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

// The highest rates a limit names, for token counts whose split between tiers is unknown.
export function highestRates(limit: SpendLimit): SpendRates {
  return limit.above === undefined
    ? limit
    : {
        inputPerMillion: Math.max(limit.inputPerMillion, limit.above.inputPerMillion),
        outputPerMillion: Math.max(limit.outputPerMillion, limit.above.outputPerMillion),
      };
}
