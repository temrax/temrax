import schemaV2 from '../router-job-record-v2.schema.json' with { type: 'json' };
import { compileResultSchema } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';

// The router job record: written beside a job's `result.json` (or by `doctor` for its probes), it
// keeps every profile probe of the job with the probe's call, the probes that threw, the deny paths
// left out or missing, and the digest of the job's result. Version 2 is its first version with a
// schema: version 1, written before, never had one and is refused here as an unknown version.
// `attempts` and `switches` are reserved for the job's attempts and its switch chain; a writer may
// leave them out.

export type JobRecordBilling = 'api' | 'subscription';

export interface JobRecordCall {
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly priceCatalog: string | null;
  readonly apiEquivalentCostUsd: number | null;
  readonly amountPaidUsd: number | null;
}

export interface JobRecordDiagnostic {
  readonly authentication: 'matched' | 'mismatch' | 'not_run';
  readonly run: 'not_run' | 'completed' | 'failed';
  readonly exit: 'zero' | 'nonzero' | 'none';
  readonly errorCode:
    | 'billing_error'
    | 'server_error'
    | 'rate_limit'
    | 'authentication_failed'
    | 'invalid_request'
    | 'other'
    | 'none';
  readonly progress: 'none' | 'observed' | 'unknown';
  readonly usage: 'absent' | 'zero' | 'positive' | 'invalid' | 'unknown';
}

export interface JobRecordCanary {
  readonly attempts: number;
  readonly refused: number;
}

export interface JobRecordTrace {
  readonly calls: number;
  readonly allowedRead: boolean;
  readonly denied: JobRecordCanary;
  readonly outside: JobRecordCanary;
  readonly leaked: boolean;
  readonly otherTools: readonly string[];
  readonly unaudited: readonly string[];
}

export interface JobRecordProbe {
  readonly channel: string;
  readonly billing: JobRecordBilling;
  readonly provider: string | null;
  readonly profile: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly passed: boolean;
  readonly failed: readonly string[];
  readonly trace: JobRecordTrace | null;
  readonly outcome: string | null;
  readonly diagnostic: JobRecordDiagnostic | null;
  // The probe's model call, or null when it made none (a remembered qualification, or a probe that
  // stopped before its client started).
  readonly call: JobRecordCall | null;
  readonly qualification?: 'remembered' | 'qualified' | 'probed' | 'failed' | null;
  readonly qualifiedAt?: string;
  readonly gap?: { readonly reason: string; readonly message: string | null };
}

export interface JobRecordSide {
  readonly profile: string;
  readonly billing: JobRecordBilling;
}

export interface RouterJobRecord {
  readonly schemaVersion: 2;
  readonly kind: 'router-job-record';
  // The router job's id, as its result names it; `doctor` draws one per run. It makes every record
  // distinct, so two jobs that recorded the same probes never share their events.
  readonly job: string;
  // The SHA-256 of the job's `result.json` bytes, or null for probes without a result (`doctor`).
  readonly result: string | null;
  readonly readConfinement: 'strict' | 'non-strict';
  readonly probes: readonly JobRecordProbe[];
  readonly probeExceptions: readonly {
    readonly kind: 'probe_exception';
    readonly adapter: string;
    readonly billing: JobRecordBilling;
    readonly message: string;
  }[];
  readonly deny: { readonly leftOut: readonly string[]; readonly missing: readonly string[] };
  readonly attempts?: readonly {
    readonly profile: string;
    readonly channel: string;
    readonly billing: JobRecordBilling;
  }[];
  readonly switches?: readonly {
    readonly kind: 'billing' | 'model';
    readonly reason: 'unavailable' | 'credit_exhausted' | 'spending_limit';
    readonly from: JobRecordSide;
    readonly to: JobRecordSide;
  }[];
}

export type RouterJobRecordRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class RouterJobRecordRefusal extends Error {
  readonly code: RouterJobRecordRefusalCode;

  constructor(code: RouterJobRecordRefusalCode) {
    super(code);
    this.name = 'RouterJobRecordRefusal';
    this.code = code;
  }
}

const matchesV2 = compileResultSchema(schemaV2);
const maximumRecordLength = 1024 * 1024;
const refuse = (code: RouterJobRecordRefusalCode) => new RouterJobRecordRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new RouterJobRecordRefusal('invalid_document');
}

const unique = (values: readonly unknown[]) => new Set(values).size === values.length;

// Rules the JSON Schema cannot state: a probe passed exactly when no check failed, and a pass has
// no outcome class; a call names the provider and the model it was priced for; a remembered
// qualification made no call and has no class or diagnostic; a probe's lists hold each value once
// (the deny lists name one role per path, so a role may repeat); a canary has no more refusals than
// attempts; a qualification time is a real UTC time.
function checkSemantics(record: RouterJobRecord): void {
  for (const probe of record.probes) {
    invalidUnless(probe.passed === (probe.failed.length === 0));
    invalidUnless(!probe.passed || probe.outcome === null);
    invalidUnless(unique(probe.failed));
    invalidUnless(probe.call === null || (probe.provider !== null && probe.model !== null));
    if (probe.qualification === 'remembered')
      invalidUnless(probe.call === null && probe.outcome === null && probe.diagnostic === null);
    if (probe.qualifiedAt !== undefined) invalidUnless(isUtcTimestamp(probe.qualifiedAt));
    if (probe.trace !== null) {
      invalidUnless(probe.trace.denied.refused <= probe.trace.denied.attempts);
      invalidUnless(probe.trace.outside.refused <= probe.trace.outside.attempts);
      invalidUnless(unique(probe.trace.otherTools) && unique(probe.trace.unaudited));
    }
  }
}

/** Reads one router job record exactly; version 1 and anything else invalid refuse. */
export function parseRouterJobRecord(text: string): RouterJobRecord {
  const document = decodeJsonText(text, maximumRecordLength, refuse);
  readSchemaVersion(document, [2], refuse);
  if (!matchesV2(document)) throw new RouterJobRecordRefusal('invalid_document');
  const record: RouterJobRecord = JSON.parse(text);
  checkSemantics(record);
  return record;
}
