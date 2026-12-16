import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { parseResult, ResultRefusal, type Result } from '@temrax/schema';
import type { ReviewOutcomePayload, UsagePayload } from '@temrax/schema/observer-event';
import type { WorkAttempt } from '@temrax/schema/work-result';
import { eventLine, gapLine, usageEffort, type RecordFrame } from './event-line.ts';
import { readJsonObject, schemaVersionOf, sha256, TelemetryRecordRefusal } from './record.ts';

type Attempt = Result['attempts'][number];

const adapter = 'router-result';
// Version 3 records effort and explicitly leaves the assignment facts unknown.
const adapterVersion = 3;
// A router result is a few kilobytes; a larger file is not one.
const maximumResultBytes = 1024 * 1024;

const providerOf: Readonly<Record<Attempt['channel'], string>> = {
  'gemini-api': 'google',
  'agy-cli': 'google',
  'openai-agents-api': 'openai',
  'codex-cli': 'openai',
  'claude-cli': 'anthropic',
};

// Result version 1 records the requested route, not each attempt's billing. The Agents API runs
// only on a key and the Codex CLI only on the subscription; a Claude CLI attempt of an `api-first`
// request may run on either (a billing switch, or the caller's own provider), so it is unknown.
function billingOf(route: Result['route'], channel: Attempt['channel']): UsagePayload['billing'] {
  if (route === 'subscription-only' || channel === 'codex-cli') return 'subscription';
  if (channel === 'openai-agents-api') return 'api';
  return null;
}

// A subscription call may be included in the plan or billed as extra usage, and nothing in the
// result says which. Earlier routers recorded 0 for it, which never carried information: a 0 is
// read as unknown wherever the billing is not `api` (a subscription, or a Claude CLI attempt whose
// billing result version 1 does not record), for old and new records alike. A 0 under API billing
// (no usage, nothing charged) stays 0.
function amountPaidOf(
  billing: UsagePayload['billing'],
  attempt: Attempt | WorkAttempt,
): number | null {
  if (attempt.amountPaidUsd === 0 && billing !== 'api') return null;
  return attempt.amountPaidUsd;
}

function reviewOutcome(result: Result, digest: string): ReviewOutcomePayload {
  if (result.status === 'blocked')
    return {
      operation: result.operation,
      status: 'blocked',
      verdict: null,
      findings: null,
      result: digest,
    };
  if (result.operation === 'review')
    return {
      operation: 'review',
      status: 'finished',
      verdict: result.verdictLine === 'VERDICT: APPROVE' ? 'approve' : 'request_changes',
      findings: { ...result.findings },
      result: digest,
    };
  return {
    operation: result.operation,
    status: 'finished',
    verdict: null,
    findings: null,
    result: digest,
  };
}

/** One attempt's channel and billing as the job record beside the result keeps them. */
export interface AttemptBilling {
  readonly channel: string;
  readonly billing: 'api' | 'subscription';
}

// The billings of the job record, when they belong to these attempts: as many, in order, each on
// the attempt's own channel. Anything else is no knowledge, and each attempt keeps its own rule.
function alignedBillings(
  attempts: readonly Attempt[],
  billings: readonly AttemptBilling[] | null,
): readonly AttemptBilling[] | null {
  return billings !== null &&
    billings.length === attempts.length &&
    billings.every((entry, index) => entry.channel === attempts[index]!.channel)
    ? billings
    : null;
}

// The API result also measures cache reads. Older records do not separate them.
export function attemptLines(
  frame: RecordFrame,
  attempt: Attempt | WorkAttempt,
  index: number,
  provider: string,
  billing: UsagePayload['billing'],
) {
  const lines: string[] = [];
  const place = `attempt-${index}`;
  const amountPaid = amountPaidOf(billing, attempt);
  if (attempt.usage === null)
    lines.push(
      gapLine(frame, `${place}-usage`, { dimension: 'usage', reason: 'missing_usage', records: 1 }),
    );
  else
    lines.push(
      eventLine(frame, 'usage', place, {
        provider,
        model: attempt.model,
        effort: usageEffort(attempt.effort),
        contextTokens: null,
        contextWindow: null,
        cacheWriteTiers: null,
        billing,
        tokens: {
          input: attempt.usage.inputTokens,
          cachedInput:
            'cachedInputTokens' in attempt.usage ? attempt.usage.cachedInputTokens : null,
          cacheWrite: null,
          output: attempt.usage.outputTokens,
          reasoning: null,
        },
      }),
    );
  if (attempt.apiEquivalentCostUsd !== null)
    lines.push(
      eventLine(frame, 'cost', `${place}-api-equivalent`, {
        basis: 'api_equivalent',
        amountUsd: attempt.apiEquivalentCostUsd,
        priceCatalog: attempt.priceCatalog,
      }),
    );
  if (amountPaid !== null)
    lines.push(
      eventLine(frame, 'cost', `${place}-amount-paid`, {
        basis: 'amount_paid',
        amountUsd: amountPaid,
        priceCatalog: null,
      }),
    );
  // Keep one cost gap per attempt. Its stable place distinguishes a lower bound from
  // a complete API estimate whose actual charge is unknown.
  const partial = attempt.channel === 'gemini-api' && attempt.costCoverage === 'partial';
  if (amountPaid === null)
    lines.push(
      gapLine(frame, partial ? `${place}-partial-cost` : `${place}-cost`, {
        dimension: 'cost',
        reason: attempt.priceCatalog === null ? 'missing_price' : 'missing_cost',
        records: 1,
      }),
    );
  return lines;
}

const decodeResultWith =
  (billings: readonly AttemptBilling[] | null) =>
  (record: TelemetryRecord, formatVersion: string, telemetry: TelemetryContext): string[] => {
    if (formatVersion !== '1' && formatVersion !== '3') throw new TelemetryRecordRefusal();
    const { text } = readJsonObject(record, maximumResultBytes);
    let result: Result;
    try {
      result = parseResult(text);
    } catch (error) {
      if (error instanceof ResultRefusal) throw new TelemetryRecordRefusal();
      throw error;
    }
    if (String(result.schemaVersion) !== formatVersion) throw new TelemetryRecordRefusal();
    const digest = sha256(record.bytes);
    const frame: RecordFrame = {
      schemaVersion: 2,
      adapter,
      adapterVersion,
      formatVersion,
      recordDigest: digest,
      telemetry,
      client: 'router',
    };
    const known = alignedBillings(result.attempts, billings);
    return [
      eventLine(frame, 'review_outcome', 'outcome', {
        ...reviewOutcome(result, digest),
        record: null,
        binding: null,
        round: null,
        profile: null,
        roleState: null,
      }),
      ...result.attempts.flatMap((attempt, index) =>
        attemptLines(
          frame,
          attempt,
          index,
          providerOf[attempt.channel],
          attempt.channel === 'gemini-api'
            ? 'api'
            : attempt.channel === 'agy-cli'
              ? 'subscription'
              : (known?.[index]?.billing ?? billingOf(result.route, attempt.channel)),
        ),
      ),
    ];
  };

/**
 * The router's `result.json` (result schema versions 1 and 3) as telemetry: the outcome, and per attempt
 * its usage and cost, or a gap where the result has none; an unknown amount paid is a gap beside a
 * known API equivalent. The job id, the binding's evidence and the cause text are not carried; the result has no time, so `occurredAt` is `null`.
 */
export const routerResultSource: VersionedTelemetrySource = routerResultSourceFor(null);

/**
 * The same source for a result whose job record was collected with it: each attempt's billing comes
 * from the record (`attempts`) when the record's attempts are the result's, as many and on the same
 * channels; otherwise the result's own rule applies. A result should be collected together with its
 * record: one journaled earlier without it keeps its first events, and a later run that adds the
 * record discloses the difference instead of changing a figure.
 */
export function routerResultSourceFor(
  billings: readonly AttemptBilling[] | null,
): VersionedTelemetrySource {
  return Object.freeze({
    adapter,
    adapterVersion,
    reading: 'versioned',
    formatVersions: Object.freeze(['1', '3']),
    observeVersion: (record: TelemetryRecord) =>
      schemaVersionOf(readJsonObject(record, maximumResultBytes)),
    decode: decodeResultWith(billings),
  });
}
