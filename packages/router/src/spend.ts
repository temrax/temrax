import type { PriceEntry } from '@temrax/pricing';
import type { SpendLimit } from './types.ts';

// The highest rate on each side of a price entry, in US dollars per million tokens: every input,
// cached input, cache write, threshold and long-context input rate on the input side; output,
// reasoning, threshold and long-context output on the output side. A bound priced at these rates
// never undercuts what the provider can charge for the same token counts.
export function spendLimit(entry: PriceEntry, remainingUsd: number): SpendLimit {
  const input: (number | undefined)[] = [
    entry.inputPerMillion,
    entry.cachedInputPerMillion,
    entry.promptThreshold?.inputPerMillion,
  ];
  const output: (number | undefined)[] = [
    entry.outputPerMillion,
    entry.reasoningPerMillion,
    entry.promptThreshold?.outputPerMillion,
  ];
  if (entry.provider === 'openai') {
    input.push(
      entry.cacheWrite30mPerMillion,
      entry.cacheWrite12hPerMillion,
      entry.longContext?.inputPerMillion,
      entry.longContext?.cachedInputPerMillion,
      entry.longContext?.cacheWrite30mPerMillion,
      entry.longContext?.cacheWrite12hPerMillion,
    );
    output.push(entry.longContext?.outputPerMillion);
  } else {
    input.push(entry.cacheWrite5mPerMillion, entry.cacheWrite1hPerMillion);
  }
  const highest = (rates: (number | undefined)[]) =>
    Math.max(...rates.filter((rate): rate is number => typeof rate === 'number'));
  return {
    remainingUsd,
    inputPerMillion: highest(input),
    outputPerMillion: highest(output),
  };
}

// The cost of token counts at a limit's rates.
export function boundUsd(limit: SpendLimit, inputTokens: number, outputTokens: number): number {
  return (inputTokens * limit.inputPerMillion + outputTokens * limit.outputPerMillion) / 1_000_000;
}
