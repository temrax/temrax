/**
 * Counter-test oracle of the gate's decision: the whole judgement, the decision and its record, and
 * the image of a surface. It is written from `docs/design/gate.md` and the record notes
 * (`docs/design/governance-records.md`, `docs/design/config-v5-contract-head-v2.md`) only, by an
 * author who has not read the gate's sources, so it decides the truth table independently. The
 * review and verify part of the judgement comes from the earlier oracle `gate-oracle.ts`, adapted
 * for what the note adds to it: `validity_unknown` and the judgement of the acceptances. Where the
 * note leaves a point open, the oracle takes the reading that keeps the gate closed; each such point
 * carries a comment starting with "Reading:".
 */
import { createHash } from 'node:crypto';
import { mergeGovernanceSettings } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import type {
  Acceptance,
  BlockReason,
  Disclosure,
  GateDecision,
  GateOutcome,
  RoleResult,
  Verdict,
} from '@temrax/schema/governance';
import type { ContractHead } from '@temrax/schema/verify';
import { expectJudgement } from './gate-oracle.ts';
import type { OracleReceived } from './gate-oracle.ts';

export type OracleValidity =
  { readonly status: 'effective' } | { readonly status: 'stale' } | { readonly status: 'unknown' };

/** A received verdict or role result with the answers of `verdictValidity` and the standing. */
export interface OracleReviewRecord<R> {
  readonly digest: string;
  readonly record: R;
  readonly validity: OracleValidity;
  readonly standing:
    | { readonly counts: true; readonly disclosure: 'non-strict-read-review' | null }
    | { readonly counts: false; readonly reason: 'non_strict_unaccepted' };
}

export interface DecisionOracleInput {
  readonly subject: {
    repository: string;
    pullRequest: number;
    base: string;
    head: string;
    tree: string;
  };
  readonly changed: readonly string[];
  readonly contract: { digest: string; head: ContractHead | null; authorized: boolean };
  readonly verify: {
    digest: string;
    mode: 'observing' | 'required';
    contract: string;
    recheck: { outcome: 'holds' } | { outcome: 'stale'; reason: string };
  } | null;
  readonly verdicts: readonly OracleReviewRecord<Verdict>[];
  readonly results: readonly OracleReviewRecord<RoleResult>[];
  readonly acceptances: readonly { readonly digest: string; readonly record: Acceptance }[];
  readonly landing: {
    readonly headTree: string;
    readonly images: readonly { readonly id: string; readonly image: string }[];
  };
}

export interface ExpectedGate {
  open: boolean;
  counted: { verdicts: string[]; results: string[]; acceptances: string[] };
  /** The judgement's, without the observing one. */
  disclosures: string[];
  /** Unique, sorted by code, role, surface and record with `null` first. */
  reasons: BlockReason[];
  /** The decision record the note defines. */
  record: GateDecision;
}

type Standing = OracleReviewRecord<unknown>['standing'];
type ReceivedAcceptance = DecisionOracleInput['acceptances'][number];
type LandingImage = DecisionOracleInput['landing']['images'][number];
type TreeEntry = { readonly path: string; readonly mode: string; readonly object: string };

const OBSERVING_DISCLOSURE = 'observing-no-merge-guarantee';
const DISCLOSURES: readonly Disclosure[] = [
  'non-strict-read-review',
  'observing-no-merge-guarantee',
  'same-family-review',
];
/** The mode Git lists for a folder (a tree entry). */
const FOLDER_MODE = '040000';
const VALIDITY_RANK = { effective: 0, stale: 1, unknown: 2 } as const;

export function expectGate(
  input: DecisionOracleInput,
  config: EffectiveConfig,
  effectLevel: 'observing' | 'required',
  digests: { contract: string; configuration: string },
): ExpectedGate {
  const verdicts = onceByDigest(input.verdicts);
  const results = onceByDigest(input.results);
  const unknownValidity = new Set(
    [...verdicts, ...results]
      .filter((received) => received.validity.status === 'unknown')
      .map((received) => received.digest),
  );
  const judgement = expectJudgement(
    {
      subject: input.subject,
      changed: input.changed,
      contract: input.contract,
      verify: input.verify,
      verdicts: verdicts.map(earlierForm),
      results: results.map(earlierForm),
    },
    config,
  );
  const acceptances = judgeAcceptances(input, config, judgement.required.acceptances);
  const reasons = uniqueSortedReasons([
    // The earlier oracle answers `acceptance_missing` for every required surface, since it received
    // no acceptance; the acceptance judgement below replaces it.
    ...judgement.reasons
      .filter((reason) => reason.code !== 'acceptance_missing')
      .map((reason) => renameUnknownValidity(reason, unknownValidity)),
    ...acceptances.reasons,
  ]);
  const open = reasons.length === 0;
  const counted = {
    verdicts: sortedUnique(judgement.counted.verdicts),
    results: sortedUnique(judgement.counted.results),
    acceptances: acceptances.counted,
  };
  const disclosures = sortedUnique(judgement.disclosures);
  const record: GateDecision = {
    schemaVersion: 1,
    kind: 'gate-decision',
    decision: outcomeOf(open, effectLevel),
    effectLevel,
    subject: {
      repository: input.subject.repository,
      pullRequest: input.subject.pullRequest,
      base: input.subject.base,
      head: input.subject.head,
      tree: input.subject.tree,
    },
    inputs: {
      contract: digests.contract,
      configuration: digests.configuration,
      diff: sha256Hex(canonicalJson(input.changed)),
      verify: judgement.verify,
      verdicts: [...counted.verdicts],
      results: [...counted.results],
      acceptances: [...counted.acceptances],
    },
    required: {
      assignments: judgement.required.assignments.map((assignment) => ({
        role: assignment.role,
        paths: assignment.paths,
        tags: sortedUnique(assignment.tags),
      })),
      acceptances: sortedUnique(judgement.required.acceptances),
    },
    disclosures: asDisclosures(
      sortedUnique([...disclosures, ...(effectLevel === 'required' ? [] : [OBSERVING_DISCLOSURE])]),
    ),
    reasons: reasons.map((reason) => ({ ...reason })),
  };
  return { open, counted, disclosures, reasons, record };
}

/**
 * The image of a surface: SHA-256 of the canonical JSON text of `[path, mode, object]` of every
 * entry that is not a folder and whose path a `baseline` prefix covers, sorted by path.
 */
export function expectImage(entries: readonly TreeEntry[], baseline: readonly string[]): string {
  const covered = entries
    // Reading: a folder is exactly an entry of mode 040000; every other mode (files, links,
    // gitlinks and any mode not named in the note) enters the image.
    .filter(
      (entry) =>
        entry.mode !== FOLDER_MODE && baseline.some((prefix) => prefixCovers(prefix, entry.path)),
    )
    .map((entry): [string, string, string] => [entry.path, entry.mode, entry.object])
    .sort((left, right) => compareText(left[0], right[0]));
  return sha256Hex(canonicalJson(covered));
}

// --- Received review records ---------------------------------------------------------------------

/**
 * A record received twice under one digest is one record. Reading: when the receipts of one digest
 * carry different answers, the worst stands: an unknown validity before a stale one before an
 * effective one, a standing that does not count before one that counts, a disclosure before none.
 */
function onceByDigest<R>(received: readonly OracleReviewRecord<R>[]): OracleReviewRecord<R>[] {
  const byDigest = new Map<string, OracleReviewRecord<R>>();
  for (const entry of received) {
    const seen = byDigest.get(entry.digest);
    byDigest.set(
      entry.digest,
      seen === undefined
        ? entry
        : {
            digest: seen.digest,
            record: seen.record,
            validity: worseValidity(seen.validity, entry.validity),
            standing: worseStanding(seen.standing, entry.standing),
          },
    );
  }
  return [...byDigest.values()];
}

function worseValidity(left: OracleValidity, right: OracleValidity): OracleValidity {
  return VALIDITY_RANK[right.status] > VALIDITY_RANK[left.status] ? right : left;
}

function worseStanding(left: Standing, right: Standing): Standing {
  if (left.counts === false) return left;
  if (right.counts === false) return right;
  return left.disclosure === null ? right : left;
}

/**
 * The earlier oracle knows only `effective` and `stale`. An unknown validity enters as stale, so the
 * record cannot count, and its `record_stale` becomes `validity_unknown` afterwards: a validity that
 * could not be computed is not a stale one.
 */
function earlierForm<R>(received: OracleReviewRecord<R>): OracleReceived<R> {
  return {
    digest: received.digest,
    record: received.record,
    validity:
      received.validity.status === 'effective' ? { status: 'effective' } : { status: 'stale' },
    standing: received.standing,
  };
}

function renameUnknownValidity(reason: BlockReason, unknown: ReadonlySet<string>): BlockReason {
  return reason.code === 'record_stale' && reason.record !== null && unknown.has(reason.record)
    ? {
        code: 'validity_unknown',
        role: reason.role,
        surface: reason.surface,
        record: reason.record,
      }
    : reason;
}

// --- Acceptances ---------------------------------------------------------------------------------

interface AcceptanceOutcome {
  readonly reasons: readonly BlockReason[];
  readonly counted: string[];
}

function judgeAcceptances(
  input: DecisionOracleInput,
  config: EffectiveConfig,
  surfaces: readonly string[],
): AcceptanceOutcome {
  const approvers = mergeGovernanceSettings(config).approvers.map(foldCase);
  const received = acceptancesOnce(
    // Reading: "the subject's repository" is the exact repository string; an acceptance naming the
    // repository in another case is not received.
    input.acceptances.filter((entry) => entry.record.repository === input.subject.repository),
  );
  const reasons: BlockReason[] = [];
  const counted: string[] = [];
  for (const surface of sortedUnique(surfaces)) {
    const naming = received.filter((entry) =>
      entry.record.accepted.surfaces.some((accepted) => accepted.id === surface),
    );
    if (naming.length === 0) {
      reasons.push(surfaceReason('acceptance_missing', surface, null));
      continue;
    }
    const checked = naming.map((entry) => ({
      digest: entry.digest,
      codes: acceptanceCodes(entry.record, surface, input, approvers),
    }));
    const satisfying = checked.filter((entry) => entry.codes.length === 0);
    if (satisfying.length > 0) {
      // A satisfied surface gives no reason, also for its other naming acceptances.
      counted.push(...satisfying.map((entry) => entry.digest));
      continue;
    }
    // Reading: "an acceptance that satisfies no required surface ... gives no reason" holds for an
    // acceptance whose required surfaces are all satisfied by others or that names none; a naming
    // acceptance of an unsatisfied surface gives its reasons, as the sentence before it says, or the
    // surface would block without a reason.
    reasons.push(
      ...checked.flatMap((entry) =>
        entry.codes.map((code) => surfaceReason(code, surface, entry.digest)),
      ),
    );
  }
  return { reasons, counted: sortedUnique(counted) };
}

/** One received twice is one; the digest names the whole record. */
function acceptancesOnce(received: readonly ReceivedAcceptance[]): ReceivedAcceptance[] {
  const byDigest = new Map<string, ReceivedAcceptance>();
  for (const entry of received) if (!byDigest.has(entry.digest)) byDigest.set(entry.digest, entry);
  return [...byDigest.values()];
}

/** Each failing check of a naming acceptance gives its code; each check is made on its own. */
function acceptanceCodes(
  record: Acceptance,
  surface: string,
  input: DecisionOracleInput,
  approvers: readonly string[],
): string[] {
  const accepted = record.accepted;
  const stale =
    accepted.head !== input.subject.head ||
    accepted.tree !== input.landing.headTree ||
    record.contract !== input.contract.digest;
  return [
    ...(approvers.includes(foldCase(record.approver.account)) ? [] : ['acceptance_unlisted']),
    ...(stale ? ['acceptance_stale'] : []),
    ...(imageLands(accepted.surfaces, surface, input.landing.images) ? [] : ['image_changed']),
  ];
}

/**
 * Whether the acceptance's image of the surface is the surface's image at the merge commit.
 * Reading: a required surface without an image at the merge commit, or with two different ones,
 * lands no image an acceptance can match, so each naming acceptance gives `image_changed`; the
 * surface "satisfies nothing" and must still give a reason.
 */
function imageLands(
  accepted: Acceptance['accepted']['surfaces'],
  surface: string,
  landing: readonly LandingImage[],
): boolean {
  const landed = new Set(
    landing.filter((entry) => entry.id === surface).map((entry) => entry.image),
  );
  if (landed.size !== 1) return false;
  return accepted.filter((entry) => entry.id === surface).every((entry) => landed.has(entry.image));
}

/** Accounts compare ignoring case; both forms admit ASCII only. */
function foldCase(account: string): string {
  return account.toLowerCase();
}

function surfaceReason(code: string, surface: string, record: string | null): BlockReason {
  return { code, role: null, surface, record };
}

// --- The decision --------------------------------------------------------------------------------

function outcomeOf(open: boolean, effectLevel: 'observing' | 'required'): GateOutcome {
  if (effectLevel === 'required') return open ? 'merge' : 'block';
  return open ? 'would-merge' : 'would-block';
}

function asDisclosures(values: readonly string[]): Disclosure[] {
  return values.map((value) => {
    const known = DISCLOSURES.find((disclosure) => disclosure === value);
    if (known === undefined) throw new Error(`decision oracle: unknown disclosure ${value}`);
    return known;
  });
}

// --- Forms ---------------------------------------------------------------------------------------

function prefixCovers(prefix: string, path: string): boolean {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

/** JSON with the keys of every object sorted by UTF-16 code units and no white space. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const members = Object.entries(value)
      .sort(([left], [right]) => compareText(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${members.join(',')}}`;
  }
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error('decision oracle: a value without a JSON form');
  return text;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function uniqueSortedReasons(reasons: readonly BlockReason[]): BlockReason[] {
  const unique = new Map<string, BlockReason>();
  for (const reason of reasons) {
    const key = JSON.stringify([reason.code, reason.role, reason.surface, reason.record]);
    unique.set(key, {
      code: reason.code,
      role: reason.role,
      surface: reason.surface,
      record: reason.record,
    });
  }
  return [...unique.values()].sort(compareReasons);
}

function compareReasons(left: BlockReason, right: BlockReason): number {
  return (
    compareText(left.code, right.code) ||
    compareNullable(left.role, right.role) ||
    compareNullable(left.surface, right.surface) ||
    compareNullable(left.record, right.record)
  );
}

/** `null` sorts before any value; values compare in JavaScript string order. */
function compareNullable(left: string | null, right: string | null): number {
  if (left === right) return 0;
  if (left === null) return -1;
  if (right === null) return 1;
  return compareText(left, right);
}

function compareText(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}
