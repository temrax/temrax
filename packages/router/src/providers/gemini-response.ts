import type { GoogleCharge } from '@temrax/pricing';
import type { Outcome } from '../types.ts';
import { OUTPUT_LIMIT } from './openai-responses-api.ts';
import { field, text } from './process.ts';

type End = { readonly outcome: Outcome; readonly detail: string };
export type Completion = {
  readonly charge: GoogleCharge;
  readonly end: End | null;
  readonly parts?: unknown;
};
const stop = (outcome: Outcome, detail: string): End => ({ outcome, detail });

// Inspect typed fields only. Error messages can contain prompts, diagnoses or credentials.
export function httpEnd(status: number, body: unknown): End {
  const error = field(body, 'error');
  const code = field(error, 'status');
  const details = field(error, 'details');
  const reasons = Array.isArray(details)
    ? details
        .filter((d) => field(d, '@type') === 'type.googleapis.com/google.rpc.ErrorInfo')
        .map((d) => text(field(d, 'reason')))
        .filter((r): r is string => r !== null && /^[A-Z][A-Z0-9_]{0,63}$/u.test(r))
    : [];
  const invalidKey = reasons.includes('API_KEY_INVALID');
  if (status === 401 || status === 403 || (status === 400 && invalidKey))
    return stop(
      'authentication_failed',
      invalidKey ? 'API_KEY_INVALID' : (reasons[0] ?? 'authentication_failed'),
    );
  if (status === 400)
    return stop(
      'invalid_response',
      code === 'FAILED_PRECONDITION' ? 'provider_precondition' : 'request_rejected',
    );
  if (status === 402 && code === 'RESOURCE_EXHAUSTED') {
    if (reasons.includes('SPENDING_LIMIT_EXCEEDED'))
      return stop('spending_limit', 'spending_limit');
    return stop('credit_exhausted', 'credit_exhausted');
  }
  if (status === 429) return stop('rate_limited', 'rate_limited');
  if (status === 503 && code === 'UNAVAILABLE') return stop('unavailable', 'unavailable');
  if ([499, 500, 504].includes(status)) return stop('interrupted', 'request_interrupted');
  return stop('invalid_response', 'unexpected_http_status');
}

const blocked = new Set(['SAFETY', 'OTHER', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'IMAGE_SAFETY']);
const refused = new Set([
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
]);

// A response can be invalid for review while still carrying a known charge.
export function completion(body: unknown): Completion {
  const feedback = field(body, 'promptFeedback');
  const reason = field(feedback, 'blockReason');
  const candidates = field(body, 'candidates');
  if (reason !== undefined) {
    if (
      blocked.has(text(reason) ?? '') &&
      (candidates === undefined || (Array.isArray(candidates) && candidates.length === 0))
    )
      return { charge: 'free', end: stop('model_refused', 'prompt_blocked') };
    return { charge: 'unknown', end: stop('invalid_response', 'ambiguous_prompt_block') };
  }
  if (!Array.isArray(candidates) || candidates.length !== 1)
    return { charge: 'unknown', end: stop('invalid_response', 'candidate_count') };
  const candidate = candidates[0];
  const finish = text(field(candidate, 'finishReason'));
  if (!finish?.trim())
    return { charge: 'unknown', end: stop('invalid_response', 'missing_finish_reason') };
  if (finish === 'STOP')
    return { charge: 'all', end: null, parts: field(field(candidate, 'content'), 'parts') };
  if (finish === 'MAX_TOKENS' || finish === 'CONTINUATION')
    return { charge: 'all', end: stop('limit_exceeded', OUTPUT_LIMIT) };
  if (finish === 'SAFETY') return { charge: 'input', end: stop('model_refused', 'safety') };
  if (refused.has(finish)) return { charge: 'free', end: stop('model_refused', 'filtered') };
  return { charge: 'free', end: stop('invalid_response', 'unexpected_finish_reason') };
}
