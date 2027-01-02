import { createHash } from 'node:crypto';
import deliveryProofV1 from '../delivery-proof-v1.schema.json' with { type: 'json' };
import sharedResultV1 from '../shared-result-v1.schema.json' with { type: 'json' };
import roundGrantV1 from '../review-round-grant-v1.schema.json' with { type: 'json' };
import verdictV5 from '../review-verdict-v5.schema.json' with { type: 'json' };
import verdictV4 from '../review-verdict-v4.schema.json' with { type: 'json' };
import verdictV3 from '../review-verdict-v3.schema.json' with { type: 'json' };
import verdictV2 from '../review-verdict-v2.schema.json' with { type: 'json' };
import verdictV1 from '../review-verdict-v1.schema.json' with { type: 'json' };
import roleResultV4 from '../review-role-result-v4.schema.json' with { type: 'json' };
import roleResultV3 from '../review-role-result-v3.schema.json' with { type: 'json' };
import roleResultV2 from '../review-role-result-v2.schema.json' with { type: 'json' };
import roleResultV1 from '../review-role-result-v1.schema.json' with { type: 'json' };
import acceptanceV2 from '../gate-acceptance-v2.schema.json' with { type: 'json' };
import acceptanceV1 from '../gate-acceptance-v1.schema.json' with { type: 'json' };
import gateDecisionV2 from '../gate-decision-v2.schema.json' with { type: 'json' };
import gateDecisionV1 from '../gate-decision-v1.schema.json' with { type: 'json' };
import { refsCollide } from './config.ts';
import { contractChoiceV1, recordTipsV1 } from './published-schemas.ts';
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  GovernanceRecordRefusal,
  type Acceptance,
  type ContractChoice,
  type DirectGateDecision,
  type DeliveryProof,
  type SharedResult,
  type GateDecision,
  type GovernanceRecord,
  type GovernanceRecordKind,
  type GovernanceRecords,
  type RecordTips,
  type ReviewBinding,
  type ReviewContentKey,
  type ReviewerProfile,
  type RoundGrant,
  type RoleResult,
  type Verdict,
} from './governance-types.ts';

export * from './governance-types.ts';

type Check = (value: unknown) => boolean;
// Each kind has its own schemas by exact version; every kind reads version 1.
const schemas = new Map<GovernanceRecordKind, ReadonlyMap<number, Check>>([
  [
    'verdict',
    new Map([
      [1, compileResultSchema(verdictV1)],
      [2, compileResultSchema(verdictV2)],
      [3, compileResultSchema(verdictV3)],
      [4, compileResultSchema(verdictV4)],
    ]),
  ],
  [
    'role-result',
    new Map([
      [1, compileResultSchema(roleResultV1)],
      [2, compileResultSchema(roleResultV2)],
      [3, compileResultSchema(roleResultV3)],
      [4, compileResultSchema(roleResultV4)],
    ]),
  ],
  [
    'acceptance',
    new Map([
      [1, compileResultSchema(acceptanceV1)],
      [2, compileResultSchema(acceptanceV2)],
    ]),
  ],
  [
    'gate-decision',
    new Map([
      [1, compileResultSchema(gateDecisionV1)],
      [2, compileResultSchema(gateDecisionV2)],
    ]),
  ],
  ['contract-choice', new Map([[1, compileResultSchema(contractChoiceV1)]])],
]);
/** Every record kind, in the order of the design note. */
export const governanceRecordKinds: readonly GovernanceRecordKind[] = Object.freeze([
  ...schemas.keys(),
]);
/**
 * The local ref of each kind's store (one commit chain per kind, records named by digest). Fixed in
 * this version of the product; a writer refuses a ref that collides with a configured one.
 */
export const governanceRefs: Readonly<Record<GovernanceRecordKind, string>> = Object.freeze({
  verdict: 'refs/temrax/verdicts',
  'role-result': 'refs/temrax/results',
  acceptance: 'refs/temrax/acceptances',
  'gate-decision': 'refs/temrax/decisions',
  'contract-choice': 'refs/temrax/choices',
});
/** At most 8 MiB of UTF-8, checked on the bytes the text encodes to before it is decoded. */
const maximumRecordBytes = 8 * 1024 * 1024;
const refuse = (code: GovernanceRecordRefusal['code']) => new GovernanceRecordRefusal(code);

function invalidUnless(condition: boolean): void {
  if (!condition) throw new GovernanceRecordRefusal('invalid_document');
}
/** Sorted by JavaScript string order (UTF-16 code units) and free of duplicates. */
function sortedUnique(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}
// A tuple key: no field holds U+0000, so comparing keys compares the fields in order.
const key = (...fields: readonly (string | null)[]) =>
  fields.map((field) => field ?? '').join('\0');

/**
 * The kinds whose ref collides with one of `refs` (equal, or one inside the other): pass the
 * configured evidence refs and the observation namespace's ref root.
 */
export function collidingGovernanceRefs(refs: readonly string[]): GovernanceRecordKind[] {
  return governanceRecordKinds.filter((kind) =>
    refs.some((ref) => refsCollide(governanceRefs[kind], ref)),
  );
}

function canonicalValue(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError('Records hold safe integers only');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalValue).join(',') + ']';
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      '{' +
      Object.keys(record)
        .sort()
        .map((name) => JSON.stringify(name) + ':' + canonicalValue(record[name]))
        .join(',') +
      '}'
    );
  }
  throw new TypeError('Records hold JSON values only');
}

/**
 * The one byte form of a record: JSON with object keys sorted by UTF-16 code units and no white
 * space, the form of the verify records. A digest names exactly these bytes.
 */
export function canonicalGovernanceText(record: GovernanceRecord): string {
  if (record.kind === 'verdict' && record.schemaVersion === 5 && 'contentKey' in record) {
    const { contentKey, ...fields } = record;
    const { paths, ...view } = record.binding.view;
    if ('pathsDigest' in view || 'contentDigest' in fields) throw refuse('invalid_document');
    const list = canonicalValue({ kind: 'review-paths', schemaVersion: 1, paths });
    const content = canonicalValue({ kind: 'review-content', schemaVersion: 1, contentKey });
    const binding = { ...record.binding, view: { ...view, pathsDigest: digestOf(list) } };
    return canonicalValue({ ...fields, binding, contentDigest: digestOf(content) });
  }
  return canonicalValue(record);
}

/** SHA-256 of the canonical text of a record; the record's name in its store. */
export function governanceRecordDigest(record: GovernanceRecord): string {
  return createHash('sha256').update(canonicalGovernanceText(record), 'utf8').digest('hex');
}

function checkBinding(binding: ReviewBinding): void {
  invalidUnless(binding.base.length === binding.head.length);
  invalidUnless(sortedUnique(binding.omissions.map((omission) => omission.item)));
  invalidUnless(
    sortedUnique(binding.authors.map((author) => key(author.kind, author.family, author.model))),
  );
}

/**
 * The switches lead from the requested profile to the one used: each starts where the one before
 * ended; a billing switch keeps the profile and moves from the API to the subscription, as the
 * router switches; a model switch moves to another profile.
 */
function checkProfile(profile: ReviewerProfile): void {
  let profileId = profile.requested;
  let billing: string | null = null;
  for (const change of profile.switches) {
    invalidUnless(change.from.profile === profileId);
    invalidUnless(billing === null || change.from.billing === billing);
    if (change.kind === 'billing')
      invalidUnless(
        change.to.profile === change.from.profile &&
          change.from.billing === 'api' &&
          change.to.billing === 'subscription',
      );
    else invalidUnless(change.to.profile !== change.from.profile);
    profileId = change.to.profile;
    billing = change.to.billing;
  }
  invalidUnless(profileId === profile.used.id);
}

function checkReviewRecord(record: Verdict | RoleResult): void {
  checkBinding(record.binding);
  checkProfile(record.profile);
  // Both shared objects are checked and frozen once per store snapshot.
  if (record.schemaVersion !== 5) {
    invalidUnless(sortedUnique(record.binding.view.paths));
    if ('contentKey' in record) checkContent(record.contentKey);
  }
}

function checkContent({ judged, imports }: ReviewContentKey): void {
  for (const list of [judged, imports]) {
    invalidUnless(sortedUnique(list.map((unit) => unit.path)));
    invalidUnless(list.every((unit) => unit.base !== null || unit.candidate !== null));
  }
  const paths = new Set(judged.map((unit) => unit.path));
  invalidUnless(imports.every((unit) => !paths.has(unit.path)));
}

function checkAcceptance(acceptance: Acceptance): void {
  const { accepted } = acceptance;
  invalidUnless(accepted.head.length === accepted.tree.length);
  invalidUnless(sortedUnique(accepted.surfaces.map((surface) => surface.id)));
  invalidUnless(isUtcTimestamp(acceptance.acceptedAt));
}

function checkDecision(decision: GateDecision | DirectGateDecision): void {
  const { subject } = decision;
  invalidUnless(subject.base.length === subject.head.length);
  invalidUnless(subject.base.length === subject.tree.length);
  if (decision.schemaVersion === 2) {
    const { base, head, port, path } = decision.subject;
    invalidUnless(base !== head && (port === null || Number(port) <= 65535));
    invalidUnless(path.split('/').every((part) => part !== '.' && part !== '..'));
    return;
  }
  const { inputs, required } = decision;
  for (const list of [inputs.verdicts, inputs.results, inputs.acceptances])
    invalidUnless(sortedUnique(list));
  invalidUnless(sortedUnique(required.assignments.map((assignment) => assignment.role)));
  for (const assignment of required.assignments)
    // Each required assignment has a basis: a path class, a risk tag, or both.
    invalidUnless(
      sortedUnique(assignment.tags) && (assignment.paths || assignment.tags.length > 0),
    );
  invalidUnless(sortedUnique(required.acceptances));
  invalidUnless(sortedUnique(decision.disclosures));
  invalidUnless(
    sortedUnique(
      decision.reasons.map((reason) =>
        key(reason.code, reason.role, reason.surface, reason.record),
      ),
    ),
  );
  // An observing gate only says what it would do, and discloses that the merge guarantee does not
  // hold (REQ-GATE-008, -019).
  const observing = decision.effectLevel === 'observing';
  invalidUnless(observing === decision.decision.startsWith('would-'));
  invalidUnless(observing === decision.disclosures.includes('observing-no-merge-guarantee'));
  // A merge has no reason against it and a bound verify result; a block names at least one reason.
  const merges = decision.decision === 'merge' || decision.decision === 'would-merge';
  invalidUnless(merges === (decision.reasons.length === 0));
  invalidUnless(!merges || inputs.verify !== null);
}

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (isRecord(value)) return Object.values(value).flatMap(strings);
  return [];
}

// A contract choice has no rule beyond its schema: each field has its own form.
const checkChoice: (choice: ContractChoice) => void = () => undefined;

const semantics: { readonly [K in GovernanceRecordKind]: (record: GovernanceRecords[K]) => void } =
  {
    verdict: checkReviewRecord,
    'role-result': checkReviewRecord,
    acceptance: checkAcceptance,
    'gate-decision': checkDecision,
    'contract-choice': checkChoice,
  };

/**
 * Reads one governance record of the named kind exactly: size, JSON syntax, duplicate and reserved
 * keys, fixed secret shapes, the exact `schemaVersion` token, `kind`, the closed structure, then
 * the rules of the design note. Anything else refuses; a refused record is never read as empty.
 */
export function parseGovernanceRecord<K extends GovernanceRecordKind>(
  text: string,
  kind: K,
): GovernanceRecords[K] {
  const versions = schemas.get(kind);
  if (versions === undefined) throw new TypeError('Unknown governance record kind');
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumRecordBytes)
    throw new GovernanceRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumRecordBytes, refuse);
  const version = readSchemaVersion(document, [...versions.keys()], refuse);
  invalidUnless(isRecord(document) && document.kind === kind && versions.get(version)!(document));
  const record: GovernanceRecords[K] = JSON.parse(text);
  // Every string is well-formed Unicode; a lone surrogate names no file and no value.
  invalidUnless(strings(record).every((value) => value.isWellFormed()));
  (semantics[kind] as (value: GovernanceRecords[K]) => void)(record);
  return record;
}

// The router's view hash still binds the released view. Two separate
// addresses bind the paths and the complete original content projection.
const validCompact = compileResultSchema(verdictV5);
const sharedSchema = { $schema: verdictV5.$schema, $defs: verdictV5.$defs };
const validList = compileResultSchema({ ...sharedSchema, $ref: '#/$defs/reviewPaths' });
const validContent = compileResultSchema({ ...sharedSchema, $ref: '#/$defs/reviewContent' });

const digestOf = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** One reader per immutable snapshot. Git orders blobs by digest, so a verdict
 * may precede its list. No record escapes with an unresolved reference. */
export class VerdictLists {
  readonly #lists = new Map<string, { paths: readonly string[]; bytes: number }>();
  readonly #used = new Set<string>();
  readonly #content = new Map<string, { contentKey: ReviewContentKey; bytes: number }>();

  static shared(text: string) {
    return (
      text.startsWith('{"kind":"review-paths",') ||
      text.includes('"kind":"review-content"') ||
      text.includes('"pathsDigest":')
    );
  }

  /** Legacy verdicts use the ordinary reader. Only the new canonical entries
   * need the second pass. A reference is never a substitute for its list. */
  read(text: string): (() => Verdict) | null {
    const bytes = Buffer.byteLength(text, 'utf8');
    invalidUnless(bytes <= maximumRecordBytes);
    const document = decodeJsonText(text, maximumRecordBytes, refuse);
    const version = readSchemaVersion(document, [1, 5], refuse);
    if (version === 1) {
      // Both payloads contain only strings, arrays, nulls and objects. Rebuild
      // the numeric envelope and compare with the exact stored bytes.
      if (validList(document)) {
        const { paths } = document as { paths: string[] };
        invalidUnless(sortedUnique(paths) && paths.every((path) => path.isWellFormed()));
        invalidUnless(canonicalValue({ kind: 'review-paths', schemaVersion: 1, paths }) === text);
        this.#lists.set(digestOf(text), { paths: Object.freeze(paths), bytes });
      } else {
        invalidUnless(validContent(document));
        const { contentKey } = document as { contentKey: ReviewContentKey };
        invalidUnless(strings(contentKey).every((word) => word.isWellFormed()));
        invalidUnless(
          canonicalValue({ kind: 'review-content', schemaVersion: 1, contentKey }) === text,
        );
        checkContent(contentKey);
        for (const list of [contentKey.judged, contentKey.imports]) {
          for (const unit of list) Object.freeze(unit);
          Object.freeze(list);
        }
        this.#content.set(digestOf(text), { contentKey: Object.freeze(contentKey), bytes });
      }
      return null;
    }
    invalidUnless(validCompact(document));
    const original = JSON.parse(text);
    invalidUnless(
      strings(original).every((word) => word.isWellFormed()) && canonicalValue(original) === text,
    );
    const { contentDigest, ...value } = original;
    const { sha256, pathsDigest } = value.binding.view;
    this.#used.add(pathsDigest);
    this.#used.add(contentDigest);
    return () => {
      const list = this.#lists.get(pathsDigest);
      const content = this.#content.get(contentDigest);
      if (!list || !content) throw refuse('invalid_document');
      const { paths } = list;
      const { contentKey } = content;
      const record: Verdict = {
        ...value,
        contentKey,
        binding: { ...value.binding, view: { sha256, paths } },
      };
      // The envelopes and digest fields make the combined stored size an upper
      // bound. Only a record near the limit needs its inline size computed.
      if (bytes + list.bytes + content.bytes > maximumRecordBytes)
        invalidUnless(Buffer.byteLength(canonicalValue(record), 'utf8') <= maximumRecordBytes);
      checkReviewRecord(record);
      return record;
    };
  }

  orphan(): string | undefined {
    for (const entries of [this.#lists, this.#content])
      for (const digest of entries.keys()) if (!this.#used.has(digest)) return digest;
    return undefined;
  }
}

const recordTipsSchema = compileResultSchema(recordTipsV1);

/**
 * Reads the record tips exactly, in the order of `parseGovernanceRecord`: size, JSON syntax,
 * duplicate and reserved keys, fixed secret shapes, the exact `schemaVersion` token, `kind`, the
 * closed structure; then the tips sorted by ref, unique, and their commits of one length.
 */
export function parseRecordTips(text: string): RecordTips {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumRecordBytes)
    throw new GovernanceRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumRecordBytes, refuse);
  readSchemaVersion(document, [1], refuse);
  invalidUnless(
    isRecord(document) && document.kind === 'record-tips' && recordTipsSchema(document),
  );
  const tips: RecordTips = JSON.parse(text);
  invalidUnless(strings(tips).every((value) => value.isWellFormed()));
  invalidUnless(sortedUnique(tips.tips.map((tip) => tip.ref)));
  invalidUnless(tips.tips.every((tip) => tip.commit.length === tips.tips[0]!.commit.length));
  return tips;
}

/** The one byte form of record tips, as of a record. */
export function canonicalRecordTipsText(tips: RecordTips): string {
  return canonicalValue(tips);
}

const grantSchema = compileResultSchema(roundGrantV1);

export function parseRoundGrant(text: string): RoundGrant {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumRecordBytes)
    throw new GovernanceRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumRecordBytes, refuse);
  readSchemaVersion(document, [1], refuse);
  invalidUnless(grantSchema(document));
  const grant: RoundGrant = JSON.parse(text);
  invalidUnless(sortedUnique(grant.links) && isUtcTimestamp(grant.authorizedAt));
  return grant;
}

const proofSchema = compileResultSchema(deliveryProofV1);

/** The reader and the proof use the same repository-relative path grammar. */
export function validProofPath(path: string) {
  return (
    path.trim() === path &&
    !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(path) &&
    !/[\\:]/u.test(path) &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function checkCriterion(item: DeliveryProof['criteria'][number]) {
  const proven = item.state === 'proven';
  if (item.in !== null) invalidUnless(validProofPath(item.in));
  if (item.changed && item.changed.in !== null) invalidUnless(validProofPath(item.changed.in));
  invalidUnless((item.by !== null) === proven && (item.reason === null) === proven);
  if (item.expected === null) {
    invalidUnless(!proven && item.in === null && item.changed === null);
    // Only a withdrawn malformed line can have its text without an expectation.
    invalidUnless(
      item.text === null || (item.state === 'dropped' && /^line-[0-9a-f]{8}$/u.test(item.id)),
    );
  } else {
    invalidUnless(item.text !== null && Array.from(item.text).length <= 200);
    if (proven) invalidUnless((item.by === 'file') === (item.in !== null));
  }
}

/** A stored proof must be the exact canonical record, including the review field. */
export function parseDeliveryProof(text: string): DeliveryProof {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumRecordBytes)
    throw new GovernanceRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumRecordBytes, refuse);
  readSchemaVersion(document, [1], refuse);
  invalidUnless(proofSchema(document));
  const proof: DeliveryProof = JSON.parse(text);
  invalidUnless(
    strings(proof).every(
      (value) =>
        value.isWellFormed() &&
        !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(value) &&
        value.trim().length > 0,
    ),
  );
  const { base, head, tree } = proof.subject;
  invalidUnless(base.length === head.length && head.length === tree.length);
  invalidUnless(sortedUnique(proof.criteria.map((item) => item.id)));
  const active = proof.criteria.filter((item) => item.state !== 'dropped');
  invalidUnless(active.length <= 50 && (proof.none === null || active.length === 0));
  for (const item of proof.criteria) checkCriterion(item);
  invalidUnless(canonicalValue(proof) === text);
  return proof;
}

const sharedResultSchema = compileResultSchema(sharedResultV1);
/** A record has a fixed set of short fields. */
const maximumSharedBytes = 4096;

/** Somebody else wrote it, and anybody who may push can. Only the exact canonical record is read. */
export function parseSharedResult(text: string): SharedResult {
  if (typeof text === 'string' && Buffer.byteLength(text, 'utf8') > maximumSharedBytes)
    throw new GovernanceRecordRefusal('invalid_document');
  const document = decodeJsonText(text, maximumSharedBytes, refuse);
  readSchemaVersion(document, [1], refuse);
  invalidUnless(sharedResultSchema(document));
  const shared: SharedResult = JSON.parse(text);
  const { landed, base, head, tree, check, request, criteria } = shared;
  invalidUnless([base, head, tree].every((id) => id.length === landed.length) && base !== landed);
  invalidUnless((check === 'tests') === (request === null));
  const active = criteria.test + criteria.check + criteria.file + criteria.open;
  invalidUnless(!criteria.none || active === 0);
  invalidUnless(criteria.changed <= active + criteria.dropped);
  invalidUnless(canonicalValue(shared) === text);
  return shared;
}

/** The one byte form of a shared result. */
export function canonicalSharedResultText(shared: SharedResult): string {
  return canonicalValue(shared);
}
