// The records of CI: the two of a dispatch (REQ-VCS-008), the dispatch the adapter sends and the
// caller keeps and the result each shard of the CI run writes into its artifact; and the manifest
// job V of the queue run writes into its artifact (stage 1b, row M7.6a), which G admits only bound
// to its own run, attempt and group commit; and the manifest G writes beside the history index
// (row M7.6b), which a later run admits only from its donor. All cross a process and file
// boundary, so they are read exactly against their versioned schemas.
import dispatchV1 from '../ci-dispatch-v1.schema.json' with { type: 'json' };
import shardResultV1 from '../ci-shard-result-v1.schema.json' with { type: 'json' };
import verifyPlanV1 from '../ci-verify-plan-v1.schema.json' with { type: 'json' };
import verifyRunV1 from '../ci-verify-run-v1.schema.json' with { type: 'json' };
import verifyPlanV2 from '../ci-verify-plan-v2.schema.json' with { type: 'json' };
import verifyRunV2 from '../ci-verify-run-v2.schema.json' with { type: 'json' };
import historyRunV1 from '../ci-history-run-v1.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, readSchemaVersion } from './json-text.ts';

export type CiProvider = 'github-actions';
/** What a CI adapter dispatched: verify step IDs dealt onto shards of one run at one head. */
export interface CiDispatchRecord {
  readonly schemaVersion: 1;
  readonly kind: 'ci-dispatch';
  readonly provider: CiProvider;
  /** `owner/name` of the bound repository. */
  readonly repository: string;
  /** File name of the bound workflow below `.github/workflows/`. */
  readonly workflow: string;
  /** The bound branch the workflow runs on. */
  readonly ref: string;
  /** Full commit ID the obligations run at. */
  readonly head: string;
  /** 128 random bits in hex that name this dispatch's run and artifacts. */
  readonly nonce: string;
  /** Step IDs per shard; shard `i` is `shards[i - 1]`, each sorted, no step twice. */
  readonly shards: readonly (readonly string[])[];
}
export type CiObligationOutcome = 'passed' | 'failed' | 'blocked';
export interface CiShardObligation {
  readonly step: string;
  readonly outcome: CiObligationOutcome;
  /** SHA-256 digests of the evidence files the shard's artifact holds for this step. */
  readonly evidence: readonly string[];
}
/** What one shard of a CI run reports, as `manifest.json` of its artifact. */
export interface CiShardResult {
  readonly schemaVersion: 1;
  readonly kind: 'ci-shard-result';
  readonly repository: string;
  readonly head: string;
  readonly nonce: string;
  /** The CI run ID as a decimal string. */
  readonly run: string;
  readonly shard: number;
  readonly shards: number;
  /** Sorted by step, each step once. */
  readonly obligations: readonly CiShardObligation[];
}
/** The case inventory job V counted, in the plan scaffold's form. */
export interface CiCaseInventory {
  readonly total: number;
  readonly kinds: readonly { readonly testKind: string; readonly cases: number }[];
  readonly groups: readonly { readonly group: string; readonly cases: number }[];
}
/**
 * What job V of a queue run reports, as `manifest.json` of its artifact: the run, attempt and
 * workflow it belongs to, the subject (base B, pull request head H, group commit Q, tree T), the pin,
 * the plan it ran (digests), the obligations P expected, the cases it counted, the green record (or
 * none) and every record its artifact carries.
 */
export interface CiVerifyRunV1 {
  readonly schemaVersion: 1;
  readonly kind: 'ci-verify-run';
  readonly repository: string;
  readonly run: { readonly id: string; readonly attempt: number };
  /** `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA` of the run. */
  readonly workflow: { readonly ref: string; readonly sha: string };
  readonly subject: {
    readonly base: string;
    readonly head: string;
    readonly group: string;
    readonly tree: string;
    readonly pullRequest: number;
  };
  /** The legacy wire label is required in v1 and optional on partitioned records. */
  readonly pin: { readonly tag?: string; readonly commit: string };
  readonly plan: {
    readonly basePlan: string;
    readonly serverApproval: string;
    readonly confirmation: string;
    readonly contract: string;
    readonly profile: string;
  };
  /** The step identities P expected, sorted, each once. */
  readonly obligations: readonly string[];
  readonly inventory: CiCaseInventory;
  /** SHA-256 of the green record, or `null` when no green record was written. */
  readonly green: string | null;
  /** SHA-256 of every record file the artifact carries, sorted, each once. */
  readonly records: readonly string[];
}
/**
 * What job P of a queue run hands job V, as `manifest.json` of P's artifact: the run, workflow,
 * subject and pin, P's planning time, the server's binding for the group commit, the confirmation it
 * uses, the path (the confirmed tree, or a transfer to another), the groups and obligations V runs,
 * and the records the artifact carries (the base plan, the contract head, the confirmation and the
 * scaffold and base plan it names).
 */
export interface CiVerifyPlanV1 {
  readonly schemaVersion: 1;
  readonly kind: 'ci-verify-plan';
  readonly repository: string;
  readonly run: { readonly id: string; readonly attempt: number };
  readonly workflow: { readonly ref: string; readonly sha: string };
  readonly subject: CiVerifyRun['subject'];
  /** The legacy wire label is required in v1 and optional on partitioned records. */
  readonly pin: { readonly tag?: string; readonly commit: string };
  readonly plannedAt: string;
  readonly binding: {
    readonly head: string;
    readonly tree: string;
    readonly base: string;
    readonly package: string;
    readonly contract: string;
    readonly profile: string;
    readonly basePlan: string;
  };
  readonly confirmation: string;
  readonly path: 'correspondence' | 'transfer';
  readonly groups: readonly string[];
  readonly obligations: readonly string[];
  readonly records: readonly string[];
}
/**
 * What G of a queue run writes beside the history index, as `manifest.json` of its history artifact
 * (stage 1b, row M7.6b): the run, attempt and workflow it belongs to, the run's base B and group
 * commit Q, the index's digest and every record file the artifact carries. A later run takes the
 * index only from a donor whose manifest agrees with the run object on every field.
 */
export interface CiHistoryRun {
  readonly schemaVersion: 1;
  readonly kind: 'ci-history-run';
  readonly repository: string;
  readonly run: { readonly id: string; readonly attempt: number };
  /** `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA` of the run. */
  readonly workflow: { readonly ref: string; readonly sha: string };
  readonly subject: { readonly base: string; readonly group: string };
  /** SHA-256 of the history index; one of `records`. */
  readonly index: string;
  /** SHA-256 of every record file the artifact carries, sorted, each once. */
  readonly records: readonly string[];
}
/** Downloads pinned by the trusted installation. The digest identifies the archive, setup
 * action, requirements file or image respectively. Host programs are supplied by the runner. */
export interface CiPartTool {
  readonly name: 'gitleaks' | 'python' | 'pytest' | 'postgres';
  readonly version: string;
  readonly digest: string;
}
export interface CiVerifyPart {
  readonly index: number;
  readonly files: string;
  readonly tools: readonly CiPartTool[];
  readonly host: readonly ('gh' | 'npm')[];
  readonly obligations: readonly string[];
}
export interface CiVerifyPlanV2 extends Omit<CiVerifyPlanV1, 'schemaVersion'> {
  readonly schemaVersion: 2;
  readonly executionPlan: string;
  readonly parts: readonly CiVerifyPart[];
}
export interface CiPartStep {
  readonly step: string;
  readonly record: string;
  readonly files: readonly {
    readonly path: string;
    readonly cases: number;
    readonly failed: number;
  }[];
}
export interface CiVerifyRunV2 extends Omit<CiVerifyRunV1, 'schemaVersion'> {
  readonly schemaVersion: 2;
  readonly manifest: string;
  readonly part: Omit<CiVerifyPart, 'obligations'> & { readonly count: number };
  /** Every assigned step passed. For multiple parts only G may issue green. */
  readonly complete: boolean;
  readonly steps: readonly CiPartStep[];
}
export type CiVerifyPlan = CiVerifyPlanV1 | CiVerifyPlanV2;
export type CiVerifyRun = CiVerifyRunV1 | CiVerifyRunV2;

export interface CiRecords {
  readonly 'ci-dispatch': CiDispatchRecord;
  readonly 'ci-shard-result': CiShardResult;
  readonly 'ci-verify-run': CiVerifyRun;
  readonly 'ci-verify-plan': CiVerifyPlan;
  readonly 'ci-history-run': CiHistoryRun;
}
export type CiRecordKind = keyof CiRecords;
export type CiRecordRefusalCode =
  'invalid_json' | 'invalid_document' | 'unsupported_version' | 'secret_value';

export class CiRecordRefusal extends Error {
  readonly code: CiRecordRefusalCode;

  constructor(code: CiRecordRefusalCode) {
    super(code);
    this.name = 'CiRecordRefusal';
    this.code = code;
  }
}

type Check = (value: unknown) => boolean;
const schemas = new Map<CiRecordKind, Check>([
  ['ci-dispatch', compileResultSchema(dispatchV1)],
  ['ci-shard-result', compileResultSchema(shardResultV1)],
  ['ci-verify-run', compileResultSchema(verifyRunV1)],
  ['ci-verify-plan', compileResultSchema(verifyPlanV1)],
  ['ci-history-run', compileResultSchema(historyRunV1)],
]);
const secondVersions = new Map<CiRecordKind, Check>([
  ['ci-verify-run', compileResultSchema(verifyRunV2)],
  ['ci-verify-plan', compileResultSchema(verifyPlanV2)],
]);
/**
 * Size limits on the UTF-8 bytes. A dispatch travels as a workflow input, and GitHub refuses
 * inputs of more than 65,535 characters in all; the other inputs fit in the rest.
 */
export const ciRecordLimits: Readonly<Record<CiRecordKind, number>> = Object.freeze({
  'ci-dispatch': 60_000,
  'ci-shard-result': 1024 * 1024,
  'ci-verify-run': 4 * 1024 * 1024,
  'ci-verify-plan': 1024 * 1024,
  'ci-history-run': 4 * 1024 * 1024,
});
const refuse = (code: CiRecordRefusalCode) => new CiRecordRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new CiRecordRefusal('invalid_document');
}
/** Strictly ascending in JavaScript string order, so sorted and free of duplicates. */
function ascending(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}

function checkDispatch(record: CiDispatchRecord): void {
  invalidUnless(record.shards.every(ascending));
  const steps = record.shards.flat();
  invalidUnless(steps.length <= 4096 && new Set(steps).size === steps.length);
}

function checkShardResult(record: CiShardResult): void {
  invalidUnless(record.shard <= record.shards);
  invalidUnless(Number.isSafeInteger(Number(record.run)));
  invalidUnless(ascending(record.obligations.map(({ step }) => step)));
  for (const { outcome, evidence } of record.obligations) {
    invalidUnless(new Set(evidence).size === evidence.length);
    // A passed or failed step names the evidence it was judged on.
    invalidUnless(outcome === 'blocked' || evidence.length > 0);
  }
}

function checkTools(part: Pick<CiVerifyPart, 'tools' | 'host'>): void {
  invalidUnless(ascending(part.host) && ascending(part.tools.map((tool) => tool.name)));
  const names = new Set(part.tools.map((tool) => tool.name));
  invalidUnless(names.has('python') === names.has('pytest'));
  for (const tool of part.tools)
    invalidUnless(tool.digest.length === (tool.name === 'python' ? 40 : 64));
}

function checkVerifyRun(record: CiVerifyRun): void {
  invalidUnless(Number.isSafeInteger(Number(record.run.id)));
  invalidUnless(ascending(record.obligations) && ascending(record.records));
  invalidUnless(ascending(record.inventory.kinds.map(({ testKind }) => testKind)));
  invalidUnless(ascending(record.inventory.groups.map(({ group }) => group)));
  // The green record, when there is one, is a record the artifact carries.
  invalidUnless(record.green === null || record.records.includes(record.green));
  if (record.schemaVersion === 1) return;
  const { part, steps, obligations, records } = record;
  checkTools(part);
  invalidUnless(part.index <= part.count);
  invalidUnless((record.green !== null) === (part.count === 1 && record.complete));
  invalidUnless(ascending(steps.map((step) => step.step)));
  const selected = new Set(obligations);
  const named = new Set(records);
  invalidUnless(!record.complete || steps.length === obligations.length);
  invalidUnless(new Set(steps.map((row) => row.record)).size === steps.length);
  for (const row of steps) {
    invalidUnless(selected.has(row.step) && named.has(row.record));
    invalidUnless(ascending(row.files.map((file) => file.path)));
    for (const file of row.files)
      invalidUnless(file.failed <= file.cases && (!record.complete || file.failed === 0));
  }
}

function checkVerifyPlan(record: CiVerifyPlan): void {
  invalidUnless(Number.isSafeInteger(Number(record.run.id)));
  invalidUnless(ascending(record.groups) && ascending(record.obligations));
  invalidUnless(ascending(record.records));
  // The server's binding is the run's subject: the group commit, its tree and the base.
  invalidUnless(
    record.binding.head === record.subject.group &&
      record.binding.tree === record.subject.tree &&
      record.binding.base === record.subject.base,
  );
  // The base plan, the contract head and the confirmation travel in the artifact.
  for (const digest of [record.binding.basePlan, record.binding.contract, record.confirmation])
    invalidUnless(record.records.includes(digest));
  if (record.schemaVersion === 1) return;
  invalidUnless(record.records.includes(record.executionPlan));
  const ids = record.parts.flatMap((part) => part.obligations);
  invalidUnless(ids.length <= 4096 && new Set(ids).size === ids.length);
  for (const [at, part] of record.parts.entries()) {
    invalidUnless(part.index === at + 1 && ascending(part.obligations));
    checkTools(part);
  }
  if (record.parts.length === 1)
    invalidUnless(
      record.executionPlan === record.binding.basePlan &&
        JSON.stringify(ids) === JSON.stringify(record.obligations),
    );
  else invalidUnless(record.executionPlan !== record.binding.basePlan);
}

function checkHistoryRun(record: CiHistoryRun): void {
  invalidUnless(Number.isSafeInteger(Number(record.run.id)));
  invalidUnless(ascending(record.records));
  // The history index is a record the artifact carries.
  invalidUnless(record.records.includes(record.index));
}

/**
 * Reads one CI record of the named kind exactly: size, JSON syntax, duplicate and reserved keys,
 * fixed secret shapes, the exact `schemaVersion` token, `kind`, the closed structure, then the
 * rules above. Anything else refuses; a refused record is never read as empty.
 */
export function parseCiRecord<K extends CiRecordKind>(text: string, kind: K): CiRecords[K] {
  const matches = schemas.get(kind);
  if (matches === undefined) throw new TypeError('Unknown CI record kind');
  const limit = ciRecordLimits[kind];
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > limit)
    throw new CiRecordRefusal('invalid_document');
  const document = decodeJsonText(text, limit, refuse);
  const second = secondVersions.get(kind);
  const version = readSchemaVersion(document, second ? [1, 2] : [1], refuse);
  const check = version === 2 ? second! : matches;
  invalidUnless(isRecord(document) && document.kind === kind && check(document));
  const record: CiRecords[K] = JSON.parse(text);
  if (kind === 'ci-dispatch') checkDispatch(record as CiDispatchRecord);
  else if (kind === 'ci-shard-result') checkShardResult(record as CiShardResult);
  else if (kind === 'ci-verify-run') checkVerifyRun(record as CiVerifyRun);
  else if (kind === 'ci-verify-plan') checkVerifyPlan(record as CiVerifyPlan);
  else checkHistoryRun(record as CiHistoryRun);
  return record;
}
