import { createHash } from 'node:crypto';
import roundGrantV1 from '../review-round-grant-v1.schema.json' with { type: 'json' };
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
  type GateDecision,
  type GovernanceRecord,
  type GovernanceRecordKind,
  type GovernanceRecords,
  type RecordTips,
  type ReviewBinding,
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
  return canonicalValue(record);
}

/** SHA-256 of the canonical text of a record; the record's name in its store. */
export function governanceRecordDigest(record: GovernanceRecord): string {
  return createHash('sha256').update(canonicalGovernanceText(record), 'utf8').digest('hex');
}

function checkBinding(binding: ReviewBinding): void {
  invalidUnless(binding.base.length === binding.head.length);
  invalidUnless(sortedUnique(binding.view.paths));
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
  if (record.schemaVersion === 4) {
    const { judged, imports } = record.contentKey;
    for (const list of [judged, imports]) {
      invalidUnless(sortedUnique(list.map((unit) => unit.path)));
      invalidUnless(list.every((unit) => unit.base !== null || unit.candidate !== null));
    }
    const paths = new Set(judged.map((unit) => unit.path));
    invalidUnless(imports.every((unit) => !paths.has(unit.path)));
  }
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
