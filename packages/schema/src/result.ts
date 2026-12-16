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

type GoogleResult = Extract<Result, { schemaVersion: 3 }>;
type GoogleAttempt = GoogleResult['attempts'][number];

function subscriptionCharge(attempt: GoogleAttempt): boolean {
  const { usage, billableUsage, apiEquivalentCostUsd, amountPaidUsd, costCoverage } = attempt;
  if (amountPaidUsd !== null) return false;
  if (!usage)
    return (
      attempt.outcome !== 'completed' && costCoverage === 'partial' && apiEquivalentCostUsd === null
    );
  return (
    costCoverage === 'whole' &&
    usage.inputTokens === billableUsage.inputTokens &&
    usage.cachedInputTokens === billableUsage.cachedInputTokens &&
    usage.outputTokens === billableUsage.outputTokens
  );
}

// At most one API fallback and one change of billing. A plan call is terminal
// and must keep the model and effort of the refused request.
function googleChain(result: GoogleResult): boolean {
  const { attempts, route } = result;
  if ((route === 'subscription-only') !== (attempts[0].channel === 'agy-cli')) return false;
  return attempts.every((attempt, index) => {
    if (!consistentCharge(attempt)) return false;
    const next = attempts[index + 1];
    if (attempt.channel === 'agy-cli')
      return result.operation === 'review' && !next && subscriptionCharge(attempt);
    if (!next) return true;
    if (next.channel === 'gemini-api') return index === 0 && attempt.outcome === 'unavailable';
    return (
      (attempt.outcome === 'credit_exhausted' || attempt.outcome === 'spending_limit') &&
      next.model === attempt.model &&
      next.effort === attempt.effort
    );
  });
}

function hasConsistentEvidence(result: Result): boolean {
  if (result.schemaVersion === 3 && !googleChain(result)) return false;
  const { binding, attempts } = result;
  if (!binding) return true; // The schema allows only an empty pre-dispatch refusal here.
  if (binding.base.length !== binding.candidate.length) return false;
  return attempts.every((attempt, index) => {
    if (
      attempt.sentViewSha256 !== binding.viewSha256 ||
      attempt.requestSha256 !== binding.requestSha256
    )
      return false;
    if (index === attempts.length - 1)
      return (attempt.outcome === 'completed') === (result.status === 'finished');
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
