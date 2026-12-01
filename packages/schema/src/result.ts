import { JsonDecimal, preserveDecimal } from './decimal.ts';
import { isRecord, matchesResultSchema } from './schema.ts';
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
  if (version.compareTo(1) !== 0) throw new ResultRefusal('unsupported_version');
  if (!matchesResultSchema(document)) throw new ResultRefusal('invalid_document');

  // Decode to the public JavaScript representation only after exact decimal validation.
  const result: Result = JSON.parse(text);
  if (!hasConsistentEvidence(result)) throw new ResultRefusal('invalid_document');
  return result;
}
