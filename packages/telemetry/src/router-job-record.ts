import type {
  TelemetryContext,
  TelemetryRecord,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import type { UsagePayload } from '@temrax/schema/observer-event';
import {
  parseRouterJobRecord,
  RouterJobRecordRefusal,
  type JobRecordProbe,
  type RouterJobRecord,
} from '@temrax/schema/router-job-record';
import { eventLine, gapLine, usageEffort, type RecordFrame } from './event-line.ts';
import type { AttemptBilling } from './router-result.ts';
import { readJsonObject, schemaVersionOf, sha256, TelemetryRecordRefusal } from './record.ts';

const adapter = 'router-job-record';
const adapterVersion = 2;
// A job record holds at most 64 probes; a larger file is not one.
const maximumRecordBytes = 1024 * 1024;

// A subscription call may be included in the plan or billed as extra usage, and nothing tells
// which: its paid amount is unknown, also when a record says 0.
function amountPaidOf(probe: JobRecordProbe): number | null {
  const paid = probe.call?.amountPaidUsd ?? null;
  return paid === 0 && probe.billing !== 'api' ? null : paid;
}

// One probe's model call: its usage and its cost, or a gap where the record has none, never a zero
// for a missing value. A probe without a call (a remembered qualification, a probe that stopped
// before its client started) gives no usage or cost.
function probeLines(frame: RecordFrame, probe: JobRecordProbe, index: number): string[] {
  const { call } = probe;
  if (call === null || probe.provider === null || probe.model === null) return [];
  const place = `probe-${index}`;
  const lines: string[] = [];
  if (call.usage === null)
    lines.push(
      gapLine(frame, `${place}-usage`, { dimension: 'usage', reason: 'missing_usage', records: 1 }),
    );
  else
    lines.push(
      eventLine(frame, 'usage', place, {
        provider: probe.provider,
        model: probe.model,
        effort: usageEffort(probe.effort),
        contextTokens: null,
        contextWindow: null,
        cacheWriteTiers: null,
        billing: probe.billing satisfies UsagePayload['billing'],
        tokens: {
          input: call.usage.inputTokens,
          cachedInput: null,
          cacheWrite: null,
          output: call.usage.outputTokens,
          reasoning: null,
        },
      }),
    );
  if (call.apiEquivalentCostUsd !== null)
    lines.push(
      eventLine(frame, 'cost', `${place}-api-equivalent`, {
        basis: 'api_equivalent',
        amountUsd: call.apiEquivalentCostUsd,
        priceCatalog: call.priceCatalog,
      }),
    );
  const amountPaid = amountPaidOf(probe);
  if (amountPaid !== null)
    lines.push(
      eventLine(frame, 'cost', `${place}-amount-paid`, {
        basis: 'amount_paid',
        amountUsd: amountPaid,
        priceCatalog: null,
      }),
    );
  // An unknown amount paid is one gap for the call's cost, with or without an API equivalent beside
  // it; its place is the call's cost place, which the observer reads to find the call's events.
  else
    lines.push(
      gapLine(frame, `${place}-cost`, {
        dimension: 'cost',
        reason: call.priceCatalog === null ? 'missing_price' : 'missing_cost',
        records: 1,
      }),
    );
  return lines;
}

/**
 * Each attempt's channel and billing as the record keeps them, which the result's own events cannot
 * know (result version 1 records the requested route only); null for a record without attempts.
 */
export function attemptBillingsOf(job: RouterJobRecord): readonly AttemptBilling[] | null {
  return job.attempts === undefined
    ? null
    : job.attempts.map(({ channel, billing }) => ({ channel, billing }));
}

/**
 * The identity of a job record's events: the digest of the job's result, which the result's own
 * outcome event names, so the observer finds a job's probe calls beside its attempts. A record
 * without a result (`doctor`'s probes) is identified by its own bytes.
 */
export function jobRecordIdentity(job: RouterJobRecord, bytes: Uint8Array): string {
  return job.result ?? sha256(bytes);
}

function decodeJobRecord(
  record: TelemetryRecord,
  formatVersion: string,
  telemetry: TelemetryContext,
): string[] {
  if (formatVersion !== '2') throw new TelemetryRecordRefusal();
  const { text } = readJsonObject(record, maximumRecordBytes);
  let job: RouterJobRecord;
  try {
    job = parseRouterJobRecord(text);
  } catch (error) {
    if (error instanceof RouterJobRecordRefusal) throw new TelemetryRecordRefusal();
    throw error;
  }
  const frame: RecordFrame = {
    schemaVersion: 2,
    adapter,
    adapterVersion,
    formatVersion,
    recordDigest: jobRecordIdentity(job, record.bytes),
    telemetry,
    client: 'router',
  };
  const calls = job.probes.flatMap((probe, index) => probeLines(frame, probe, index));
  const probes = job.probes.map((probe, index) =>
    eventLine(frame, 'router_step', 'probe-' + index, {
      step: 'probe_outcome',
      position: index + 1,
      result: job.result,
      channel: probe.channel,
      billing: probe.billing,
      passed: probe.passed,
      outcome: probe.outcome,
      qualification: probe.qualification ?? null,
    }),
  );
  const switches = (job.switches ?? []).flatMap((change, index) =>
    change.kind === 'billing'
      ? [
          eventLine(frame, 'router_step', 'switch-' + index, {
            step: 'billing_switch',
            position: index + 1,
            result: job.result,
            from: change.from.billing,
            to: change.to.billing,
            reason: change.reason,
          }),
        ]
      : [],
  );
  return [...calls, ...probes, ...switches];
}

/**
 * The router's job record (record schema version 2) as telemetry: per probe that made a model call,
 * its usage (provider, model, billing, tokens) and its cost (the API equivalent and the amount
 * paid), or a gap where the record has none; an unknown amount paid is a gap beside a known API
 * equivalent. Probe outcomes and billing switches are separate steps.
 * A record of version 1 (never schema'd) is an unknown version, a gap.
 */
export const routerJobRecordSource: VersionedTelemetrySource = Object.freeze({
  adapter,
  adapterVersion,
  reading: 'versioned',
  formatVersions: Object.freeze(['2']),
  observeVersion: (record: TelemetryRecord) =>
    schemaVersionOf(readJsonObject(record, maximumRecordBytes)),
  decode: decodeJobRecord,
});
