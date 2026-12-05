// The two records of a CI dispatch (REQ-VCS-008): the dispatch the adapter sends and the caller
// keeps, and the result each shard of the CI run writes into its artifact. Both cross a process
// and file boundary, so they are read exactly against their versioned schemas.
import dispatchV1 from '../ci-dispatch-v1.schema.json' with { type: 'json' };
import shardResultV1 from '../ci-shard-result-v1.schema.json' with { type: 'json' };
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
export interface CiRecords {
  readonly 'ci-dispatch': CiDispatchRecord;
  readonly 'ci-shard-result': CiShardResult;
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
]);
/**
 * Size limits on the UTF-8 bytes. A dispatch travels as a workflow input, and GitHub refuses
 * inputs of more than 65,535 characters in all; the other inputs fit in the rest.
 */
export const ciRecordLimits: Readonly<Record<CiRecordKind, number>> = Object.freeze({
  'ci-dispatch': 60_000,
  'ci-shard-result': 1024 * 1024,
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
  readSchemaVersion(document, [1], refuse);
  invalidUnless(isRecord(document) && document.kind === kind && matches(document));
  const record: CiRecords[K] = JSON.parse(text);
  if (kind === 'ci-dispatch') checkDispatch(record as CiDispatchRecord);
  else checkShardResult(record as CiShardResult);
  return record;
}
