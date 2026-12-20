import schemaV1 from '../verify-result-v1.schema.json' with { type: 'json' };
import schemaV2 from '../verify-result-v2.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';

export type VerifyVerdict = 'passed' | 'failed' | 'blocked';
/** Why a verification run is blocked (REQ-CORE-012); a failed run is always `red_evidence`. */
type TreeReason = 'dirty_tree' | 'dirty_tree_line_endings';
export type BlockedReason = TreeReason | PreviousReason;
type PreviousReason =
  | 'unbound_plan'
  | 'stale_plan'
  | 'uncovered'
  | 'selection_unknown'
  | 'runner_unqualified'
  | 'no_results'
  | 'inventory_missing'
  | 'growth_unapproved'
  | 'window_missing'
  | 'interrupted'
  | 'adapter_refused';
export interface VerifyCounts {
  readonly obligations: number;
  readonly fresh: number;
  readonly reused: number;
  readonly passed: number;
  readonly failed: number;
  readonly blocked: number;
  /** Executed or reused test cases; `null` when unknown, never zero for unknown. */
  readonly cases: number | null;
}
/** Digests of the plan records the run was bound to; `bound` is whether the binding held. */
export interface PlanReference {
  readonly basePlan: string | null;
  readonly scaffold: string | null;
  readonly approval: string | null;
  readonly bound: boolean;
}
interface VerifyResultBase {
  readonly kind: 'verify-result';
  /** SHA-256 pseudonym of the run ID; the run ID itself never leaves verify. */
  readonly run: string;
  readonly mode: 'observing' | 'required';
  readonly gateValid: boolean | null;
  readonly candidate: string;
  readonly tree: string;
  readonly base: string;
  readonly timing: { readonly startedAt: string; readonly endedAt: string };
  readonly counts: VerifyCounts;
  readonly plan: PlanReference;
}
type PreviousResult =
  | (VerifyResultBase & { readonly verdict: 'passed'; readonly reason: null })
  | (VerifyResultBase & { readonly verdict: 'failed'; readonly reason: 'red_evidence' })
  | (VerifyResultBase & { readonly verdict: 'blocked'; readonly reason: PreviousReason });

/** Version 2 is reserved for a working tree that blocked admission. */
export type VerifyResult =
  | (PreviousResult & { readonly schemaVersion: 1 })
  | (VerifyResultBase & {
      readonly schemaVersion: 2;
      readonly verdict: 'blocked';
      readonly reason: TreeReason;
      readonly gateValid: false | null;
    });
export type VerifyResultRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class VerifyResultRefusal extends Error {
  readonly code: VerifyResultRefusalCode;

  constructor(code: VerifyResultRefusalCode) {
    super(code);
    this.name = 'VerifyResultRefusal';
    this.code = code;
  }
}

const matchesV1 = compileResultSchema(schemaV1);
const matchesV2 = compileResultSchema(schemaV2);
/** At most 64 KiB of UTF-8, checked on the encoded bytes before decoding. */
const maximumResultBytes = 64 * 1024;
const refuse = (code: VerifyResultRefusalCode) => new VerifyResultRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new VerifyResultRefusal('invalid_document');
}
/** Nanoseconds since the epoch, exact for every fraction the timestamp form allows. */
function instant(timestamp: string): bigint {
  const [seconds, fraction = ''] = timestamp.slice(0, -1).split('.');
  return BigInt(Date.parse(seconds + 'Z')) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}
const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + BigInt(value), 0n);

function checkSemantics(result: VerifyResult): void {
  const { counts, plan, timing } = result;
  if (result.schemaVersion === 2)
    invalidUnless(result.gateValid === (result.mode === 'required' ? false : null));
  invalidUnless(isUtcTimestamp(timing.startedAt) && isUtcTimestamp(timing.endedAt));
  invalidUnless(instant(timing.startedAt) <= instant(timing.endedAt));
  invalidUnless(
    new Set([result.candidate, result.tree, result.base].map((id) => id.length)).size === 1,
  );
  invalidUnless(sum([counts.passed, counts.failed, counts.blocked]) === BigInt(counts.obligations));
  invalidUnless(sum([counts.fresh, counts.reused]) <= BigInt(counts.obligations));
  // A bound plan names every record it was bound to.
  invalidUnless(
    !plan.bound || (plan.basePlan !== null && plan.scaffold !== null && plan.approval !== null),
  );
  switch (result.verdict) {
    case 'passed':
      invalidUnless(result.reason === null && plan.bound);
      // Green needs usable cases and no failed or blocked obligation (claim 18).
      invalidUnless(counts.failed === 0 && counts.blocked === 0);
      invalidUnless(counts.cases !== null && counts.cases > 0);
      break;
    case 'failed':
      invalidUnless(result.reason === 'red_evidence' && counts.failed > 0);
      break;
    case 'blocked':
      invalidUnless(result.reason !== null && (result.reason as string) !== 'red_evidence');
      break;
  }
}

/**
 * Reads one verify result exactly: size (at most 64 KiB), JSON syntax, duplicate and reserved
 * keys, fixed secret shapes, the exact `schemaVersion` token, `kind`, the closed structure, then
 * the rules of the contract. Anything else refuses; telemetry turns a refusal into a gap.
 */
export function parseVerifyResult(text: string): VerifyResult {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumResultBytes)
    throw new VerifyResultRefusal('invalid_document');
  const document = decodeJsonText(text, maximumResultBytes, refuse);
  const version = readSchemaVersion(document, [1, 2], refuse);
  const matches = version === 1 ? matchesV1 : matchesV2;
  invalidUnless(isRecord(document) && document.kind === 'verify-result' && matches(document));
  const result: VerifyResult = JSON.parse(text);
  checkSemantics(result);
  return result;
}
