import { JsonDecimal, preserveDecimal } from './decimal.ts';
import { isRecord, matchesGoogleResultSchema, matchesResultSchema } from './schema.ts';
import type { Result } from './types.ts';

export type * from './types.ts';
export type ResultRefusalCode = 'invalid_json' | 'invalid_document' | 'unsupported_version';

export class ResultRefusal extends Error {
  readonly code: ResultRefusalCode;

  constructor(code: ResultRefusalCode) {
    super(code);
    this.name = 'ResultRefusal';
    this.code = code;
  }
}

// Free responses can contribute measured tokens but cannot increase the billed subtotal.
function consistentCharge(
  attempt: Extract<Result, { schemaVersion: 3 }>['attempts'][number],
): boolean {
  const {
    usage,
    billableUsage: billed,
    costCoverage,
    amountPaidUsd,
    apiEquivalentCostUsd,
  } = attempt;
  const free = billed.inputTokens === 0 && billed.outputTokens === 0;
  if (amountPaidUsd === 0 && (!free || costCoverage === 'partial')) return false;
  if (
    apiEquivalentCostUsd !== null &&
    (attempt.priceCatalog === null || (free && apiEquivalentCostUsd > 0))
  )
    return false;
  if (billed.cachedInputTokens > billed.inputTokens) return false;
  if (!usage) return free;
  return (
    usage.cachedInputTokens <= usage.inputTokens &&
    billed.cachedInputTokens <= usage.cachedInputTokens &&
    billed.inputTokens - billed.cachedInputTokens <= usage.inputTokens - usage.cachedInputTokens &&
    billed.outputTokens <= usage.outputTokens
  );
}

function hasConsistentEvidence(result: Result): boolean {
  const { binding, attempts } = result;
  if (!binding) return true; // The schema allows only an empty pre-dispatch refusal here.
  if (binding.base.length !== binding.candidate.length) return false;
  return attempts.every((attempt, index) => {
    if (
      attempt.sentViewSha256 !== binding.viewSha256 ||
      attempt.requestSha256 !== binding.requestSha256
    )
      return false;
    if (attempt.channel === 'gemini-api' && !consistentCharge(attempt)) return false;
    if (index === attempts.length - 1)
      return (attempt.outcome === 'completed') === (result.status === 'finished');
    if (attempt.channel === 'gemini-api') return attempt.outcome === 'unavailable';
    return ['unavailable', 'credit_exhausted', 'spending_limit'].includes(attempt.outcome);
  });
}

export function parseResult(text: string): Result {
  if (typeof text !== 'string') throw new ResultRefusal('invalid_json');
  let document: unknown;
  try {
    document = JSON.parse(text, preserveDecimal);
  } catch (error) {
    if (error instanceof RangeError) throw new ResultRefusal('invalid_document');
    if (error instanceof SyntaxError) throw new ResultRefusal('invalid_json');
    throw error;
  }
  if (!isRecord(document) || !Object.hasOwn(document, 'schemaVersion'))
    throw new ResultRefusal('invalid_document');
  const version = document.schemaVersion;
  if (!(version instanceof JsonDecimal) || !version.isInteger() || version.compareTo(1) < 0)
    throw new ResultRefusal('invalid_document');
  if (version.compareTo(1) === 0) {
    if (!matchesResultSchema(document)) throw new ResultRefusal('invalid_document');
  } else if (version.compareTo(3) === 0) {
    if (!matchesGoogleResultSchema(document)) throw new ResultRefusal('invalid_document');
  } else throw new ResultRefusal('unsupported_version');

  // Decode to the public JavaScript representation only after exact decimal validation.
  const result: Result = JSON.parse(text);
  if (!hasConsistentEvidence(result)) throw new ResultRefusal('invalid_document');
  return result;
}
