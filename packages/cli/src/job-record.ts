// The router job record of one job (v2, or v3 with the times of a review or a QA job): every
// profile probe of the job with its model call (usage and cost, as an attempt of `result.json`
// holds them), the probes that threw, the deny paths left out or missing, and the digest of the
// job's `result.json`. `route`, `review run`, `qa` and `doctor --probe-profiles` write it for every job
// without an option; the observer reads it through the telemetry adapter `router-job-record`. A
// record that cannot be written leaves the job's result and exit as they are (claim 7).
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ReadConfinement } from '@temrax/core/config';
import { attemptCost, bundledCatalog, priceEntry } from '@temrax/pricing';
import type { Usage } from '@temrax/pricing';
import type { JobAttempt, ProbeException, Switch } from '@temrax/router';
import type {
  JobRecordCall,
  JobRecordProbe,
  RouterJobRecord,
  TimedJobRecord,
} from '@temrax/schema/router-job-record';
import type { DenyEvidence } from './job-run.ts';
import { PRICE_CATALOG } from './job-run.ts';
import type { JobProbeEntry } from './qualification.ts';

/** The file name of a job record written beside its result. */
export const JOB_RECORD_FILE = 'job-record.json';

/** Where a job record goes: the file the caller named, else beside the result file. */
export function jobRecordPath(resultFile: string, named: string | null): string {
  return named ?? join(dirname(resultFile), JOB_RECORD_FILE);
}

/** The digest that ties a job record to its result: SHA-256 of the result file's text. */
export const resultDigest = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex');

function usageOf(usage: Usage | null): JobRecordCall['usage'] {
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  return Number.isSafeInteger(input) && input! >= 0 && Number.isSafeInteger(output) && output! >= 0
    ? { inputTokens: input!, outputTokens: output! }
    : null;
}

function amount(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The model call of one probe as an attempt records it: the usage, the price catalog, the API
 * equivalent and the amount paid, each unknown as null and never zero; a subscription call's paid
 * amount is unknown. Null for a probe that made no call.
 */
export function probeCall(
  entry: Pick<JobProbeEntry, 'call' | 'model' | 'billing'>,
): JobRecordCall | null {
  if (entry.call === null) return null;
  const price = entry.model === null ? null : priceEntry(bundledCatalog, entry.model);
  const cost = attemptCost(entry.call.usage, price, entry.billing);
  return {
    usage: usageOf(entry.call.usage),
    priceCatalog: cost.note === 'MODEL_NOT_IN_CATALOG' ? null : PRICE_CATALOG,
    apiEquivalentCostUsd: amount(cost.apiEquivalentUsd),
    amountPaidUsd: amount(cost.amountPaidUsd),
  };
}

/** One probe entry in the record's form: its fields by name, the call priced. */
export function recordProbe(entry: JobProbeEntry): JobRecordProbe {
  return {
    channel: entry.channel,
    billing: entry.billing,
    provider: entry.provider,
    profile: entry.profile,
    model: entry.model,
    effort: entry.effort,
    passed: entry.passed,
    failed: [...entry.failed],
    trace: entry.trace,
    outcome: entry.outcome,
    diagnostic: entry.diagnostic,
    call: probeCall(entry),
    ...(entry.qualification === undefined ? {} : { qualification: entry.qualification }),
    ...(entry.qualifiedAt === undefined ? {} : { qualifiedAt: entry.qualifiedAt }),
    ...(entry.gap === undefined ? {} : { gap: entry.gap }),
  };
}

export interface JobRecordInput {
  // The job's id (its result's `job`), or one drawn for `doctor`'s run.
  readonly job: string;
  // The digest of the job's result file, or null for probes without one (`doctor`).
  readonly result: string | null;
  readonly readConfinement: ReadConfinement;
  readonly probes: readonly JobProbeEntry[];
  readonly probeExceptions: readonly ProbeException[];
  readonly deny: DenyEvidence;
  // Per attempt of the result, in order, its profile, channel and billing; and the job's switch
  // chain as dispatch recorded it. Absent for a run without a job (`doctor`).
  readonly attempts?: readonly JobAttempt[];
  readonly switches?: readonly Switch[];
}

/**
 * The job record of one job: its probes, and for a job that ran, each attempt's billing and the
 * switch chain, every value closed (identifiers, channel names, billing and outcome classes).
 */
export function jobRecord(input: JobRecordInput): RouterJobRecord {
  return {
    schemaVersion: 2,
    kind: 'router-job-record',
    job: input.job,
    result: input.result,
    readConfinement: input.readConfinement,
    probes: input.probes.map(recordProbe),
    probeExceptions: input.probeExceptions.map(({ kind, adapter, billing, message }) => ({
      kind,
      adapter,
      billing,
      message,
    })),
    deny: { leftOut: [...input.deny.leftOut], missing: [...input.deny.missing] },
    ...(input.attempts === undefined
      ? {}
      : {
          attempts: input.attempts.map(({ profile, channel, billing }) => ({
            profile,
            channel,
            billing,
          })),
        }),
    ...switchChain(input.switches),
  };
}

// The reasons a switch can have: dispatch records no other. A chain with any other reason is left
// out (unknown) rather than written wrong; writing the record never decides the job (claim 7).
const SWITCH_REASONS = ['unavailable', 'credit_exhausted', 'spending_limit'] as const;
type SwitchReason = (typeof SWITCH_REASONS)[number];
const isSwitchReason = (reason: string): reason is SwitchReason =>
  (SWITCH_REASONS as readonly string[]).includes(reason);

function switchChain(switches: readonly Switch[] | undefined): Pick<RouterJobRecord, 'switches'> {
  if (switches === undefined) return {};
  const chain: NonNullable<RouterJobRecord['switches']>[number][] = [];
  for (const { kind, reason, from, to } of switches) {
    if (!isSwitchReason(reason)) return {};
    chain.push({
      kind,
      reason,
      from: { profile: from.profile, billing: from.billing },
      to: { profile: to.profile, billing: to.billing },
    });
  }
  return { switches: chain };
}

export const jobRecordText = (record: RouterJobRecord | TimedJobRecord): string =>
  `${JSON.stringify(record, null, 2)}\n`;

/**
 * Writes the job record to a new file and answers whether it was written. A file that exists is
 * never replaced, and a record that cannot be written leaves the job's result and exit as they
 * are: observation never decides a job (claim 7).
 */
export function writeJobRecord(file: string, record: RouterJobRecord | TimedJobRecord): boolean {
  try {
    writeFileSync(file, jobRecordText(record), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}
