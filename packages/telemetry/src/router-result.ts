import type { TelemetryContext, TelemetryRecord, TelemetrySource } from '@temrax/core/observation';
import { parseResult, ResultRefusal, type Result } from '@temrax/schema';
import type { ReviewOutcomePayload, UsagePayload } from '@temrax/schema/observer-event';
import { eventLine, gapLine, type RecordFrame } from './event-line.ts';
import { readJsonObject, schemaVersionOf, sha256, TelemetryRecordRefusal } from './record.ts';

type Attempt = Result['attempts'][number];

const adapter = 'router-result';
// Version 2: an amount paid that is unknown is a gap also beside a known API equivalent, and a
// recorded paid 0 of an attempt that may have run on a subscription is read as unknown.
const adapterVersion = 2;
// A router result is a few kilobytes; a larger file is not one.
const maximumResultBytes = 1024 * 1024;

const providerOf: Readonly<Record<Attempt['channel'], string>> = {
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
function amountPaidOf(billing: UsagePayload['billing'], attempt: Attempt): number | null {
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

// Result version 1 has input and output totals only; the parts stay unknown, never zero.
function attemptLines(frame: RecordFrame, route: Result['route'], attempt: Attempt, index: number) {
  const lines: string[] = [];
  const place = `attempt-${index}`;
  const billing = billingOf(route, attempt.channel);
  const amountPaid = amountPaidOf(billing, attempt);
  if (attempt.usage === null)
    lines.push(
      gapLine(frame, `${place}-usage`, { dimension: 'usage', reason: 'missing_usage', records: 1 }),
    );
  else
    lines.push(
      eventLine(frame, 'usage', place, {
        provider: providerOf[attempt.channel],
        model: attempt.model,
        billing,
        tokens: {
          input: attempt.usage.inputTokens,
          cachedInput: null,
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
  // Neither amount: one gap for the attempt's cost. Only the amount paid: one gap for it beside
  // the API equivalent, so an unknown charge is never read as none.
  if (attempt.apiEquivalentCostUsd === null && amountPaid === null)
    lines.push(
      gapLine(frame, `${place}-cost`, {
        dimension: 'cost',
        reason: attempt.priceCatalog === null ? 'missing_price' : 'missing_cost',
        records: 1,
      }),
    );
  else if (amountPaid === null)
    lines.push(
      gapLine(frame, `${place}-amount-paid`, {
        dimension: 'cost',
        reason: 'missing_cost',
        records: 1,
      }),
    );
  return lines;
}

function decodeResult(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion !== '1') throw new TelemetryRecordRefusal();
  const { text } = readJsonObject(record, maximumResultBytes);
  let result: Result;
  try {
    result = parseResult(text);
  } catch (error) {
    if (error instanceof ResultRefusal) throw new TelemetryRecordRefusal();
    throw error;
  }
  const digest = sha256(record.bytes);
  const frame: RecordFrame = {
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: digest,
    telemetry,
    client: 'router',
  };
  return [
    eventLine(frame, 'review_outcome', 'outcome', reviewOutcome(result, digest)),
    ...result.attempts.flatMap((attempt, index) =>
      attemptLines(frame, result.route, attempt, index),
    ),
  ];
}

/**
 * The router's `result.json` (result schema version 1) as telemetry: the outcome, and per attempt
 * its usage and cost, or a gap where the result has none; an unknown amount paid is a gap beside a
 * known API equivalent. The job id, the binding's evidence and the cause text are not carried; the result has no time, so `occurredAt` is `null`.
 */
export const routerResultSource: TelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  formatVersions: Object.freeze(['1']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, maximumResultBytes)),
  decode: decodeResult,
});
