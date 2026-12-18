/**
 * Counter-test oracle of the gate's required set and judgement. It is written from
 * `docs/design/gate.md`, the eligibility section of `docs/design/review-assignment.md` and the record
 * and configuration notes. Where the note leaves a point open, the oracle takes the
 * reading that keeps the gate closed; each such point carries a comment starting with "Reading:".
 */
import type { EffectiveConfig } from '@temrax/core/config';
import type { BlockReason, RoleResult, Verdict } from '@temrax/schema/governance';
import type { ContractHead } from '@temrax/schema/verify';

export interface OracleSubject {
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly tree: string;
}

/** A received record with the answers of `verdictValidity` and `readProfileStanding`. */
export interface OracleReceived<RecordType> {
  readonly digest: string;
  readonly record: RecordType;
  readonly validity: { readonly status: 'effective' } | { readonly status: 'stale' };
  readonly standing:
    | { readonly counts: true; readonly disclosure: 'non-strict-read-review' | null }
    | { readonly counts: false; readonly reason: 'non_strict_unaccepted' };
}

/** The green record's digest, mode, bound contract digest and the recheck on the merge commit. */
export interface OracleVerify {
  readonly digest: string;
  readonly mode: 'observing' | 'required';
  readonly contract: string;
  readonly recheck:
    { readonly outcome: 'holds' } | { readonly outcome: 'stale'; readonly reason: string };
}

export interface OracleInput {
  readonly subject: OracleSubject;
  readonly changed: readonly string[];
  readonly contract: {
    readonly digest: string;
    readonly head: ContractHead | null;
    readonly authorized: boolean;
  };
  readonly verify: OracleVerify | null;
  readonly verdicts: readonly OracleReceived<Verdict>[];
  readonly results: readonly OracleReceived<RoleResult>[];
}

export interface Expected {
  open: boolean;
  required: {
    assignments: { role: string; paths: boolean; tags: string[] }[];
    acceptances: string[];
  };
  counted: { verdicts: string[]; results: string[] };
  verify: string | null;
  disclosures: string[];
  reasons: BlockReason[];
}

type AuthorizedHead = Extract<ContractHead, { readonly schemaVersion: 2 }>;
type DeclaredSurface = AuthorizedHead['surfaces'][number];
type RequiredAssignment = Expected['required']['assignments'][number];
type UsedProfile = Verdict['profile']['used'];
type ConfiguredModel = EffectiveConfig['models'][number];
type ReceivedRecord =
  | { readonly kind: 'verdict'; readonly received: OracleReceived<Verdict> }
  | { readonly kind: 'result'; readonly received: OracleReceived<RoleResult> };

/** The parts of the review section the gate reads. */
interface ReviewSection {
  readonly required: readonly {
    readonly role: string;
    readonly paths: 'repository' | readonly string[];
  }[];
  readonly second: { readonly role: string; readonly tags: readonly string[] };
  readonly familyPolicy: readonly { readonly role: string; readonly policy: string }[];
  readonly familyMode: string;
}

interface JudgementContext {
  readonly input: OracleInput;
  readonly config: EffectiveConfig;
  readonly review: ReviewSection;
}

interface AssignmentOutcome {
  readonly role: string;
  readonly reasons: readonly BlockReason[];
  readonly counted: ReceivedRecord | null;
  readonly disclosures: readonly string[];
}

interface FamilyAnswer {
  readonly code: string | null;
  /** Eligible only through the single-family mark. */
  readonly marked: boolean;
}

/** The first configuration version with a review section; older ones leave the gate unconfigured. */
const GATE_CONFIG_VERSION = 5;
/** Configuration versions 1 to 4 have no review section: the version-5 defaults stand in. */
const REVIEW_DEFAULTS: ReviewSection = {
  required: [],
  second: { role: 'second-review', tags: [] },
  familyPolicy: [],
  familyMode: 'cross-family',
};
const OMISSION_SIDES = ['base:', 'candidate:'] as const;
const SAME_FAMILY_DISCLOSURE = 'same-family-review';

export function expectJudgement(input: OracleInput, config: EffectiveConfig): Expected {
  const review = reviewSection(config);
  const required = expectRequired(authorizedHead(input.contract), review, input.changed);
  const context: JudgementContext = { input, config, review };
  const lateRoles = required.assignments.filter(
    (assignment) => policyOf(review, assignment.role) === 'other-model',
  );
  const earlyRoles = required.assignments.filter((assignment) => !lateRoles.includes(assignment));
  const early = earlyRoles.map((assignment) => judgeAssignment(assignment, context, []));
  const firstReviews = early.flatMap((outcome) =>
    outcome.counted?.kind === 'verdict' && policyOf(review, outcome.role) === 'other-family'
      ? [outcome.counted.received.record]
      : [],
  );
  const late = lateRoles.map((assignment) => judgeAssignment(assignment, context, firstReviews));
  const outcomes = [...early, ...late];
  const counted = outcomes.flatMap((outcome) =>
    outcome.counted === null ? [] : [outcome.counted],
  );
  const reasons = uniqueSortedReasons([
    ...deliveryReasons(input, config),
    ...required.acceptances.map((surface) => ({
      code: 'acceptance_missing',
      role: null,
      surface,
      record: null,
    })),
    ...outcomes.flatMap((outcome) => outcome.reasons),
  ]);
  return {
    open: reasons.length === 0,
    required,
    counted: {
      verdicts: sortedUnique(digestsOfKind(counted, 'verdict')),
      results: sortedUnique(digestsOfKind(counted, 'result')),
    },
    // Reading: the green record's digest whenever one is given, also when it is observing, stale or
    // bound to another contract; `null` only without a green record.
    verify: input.verify === null ? null : input.verify.digest,
    disclosures: sortedUnique(outcomes.flatMap((outcome) => outcome.disclosures)),
    reasons,
  };
}

function reviewSection(config: EffectiveConfig): ReviewSection {
  return config.schemaVersion === 5 ? config.review : REVIEW_DEFAULTS;
}

function authorizedHead(contract: OracleInput['contract']): AuthorizedHead | null {
  const head = contract.head;
  return head !== null && head.schemaVersion === 2 && contract.authorized === true ? head : null;
}

function policyOf(review: ReviewSection, role: string): string | null {
  return review.familyPolicy.find((entry) => entry.role === role)?.policy ?? null;
}

// --- The required set ---------------------------------------------------------------------------

function expectRequired(
  head: AuthorizedHead | null,
  review: ReviewSection,
  changed: readonly string[],
): Expected['required'] {
  const pathRoles = review.required
    .filter((entry) => changed.some((path) => scopeCovers(entry.paths, path)))
    .map((entry) => entry.role);
  const secondTags =
    head === null ? [] : sortedUnique(head.risks.filter((tag) => review.second.tags.includes(tag)));
  const tagRoles = secondTags.length > 0 ? [review.second.role] : [];
  const assignments = sortedUnique([...pathRoles, ...tagRoles]).map((role): RequiredAssignment => ({
    role,
    paths: pathRoles.includes(role),
    tags: tagRoles.includes(role) ? secondTags : [],
  }));
  // Reading: the surfaces come from an authorized version-2 head whatever the configuration version;
  // an older configuration still blocks with `gate_unconfigured`.
  const acceptances =
    head === null
      ? []
      : sortedUnique(
          head.surfaces
            .filter((surface) => needsAcceptance(surface, changed))
            .map((surface) => surface.id),
        );
  return { assignments, acceptances };
}

function needsAcceptance(surface: DeclaredSurface, changed: readonly string[]): boolean {
  const touches = (prefixes: readonly string[]): boolean =>
    changed.some((path) => prefixes.some((prefix) => prefixCovers(prefix, path)));
  if (touches(surface.baseline)) return true;
  // Reading: any mode other than `regression` is treated like `owner`, which requires more.
  return surface.mode !== 'regression' && touches(surface.paths);
}

function scopeCovers(scope: 'repository' | readonly string[], path: string): boolean {
  return scope === 'repository' || scope.some((prefix) => prefixCovers(prefix, path));
}

function prefixCovers(prefix: string, path: string): boolean {
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

// --- Delivery-level reasons ---------------------------------------------------------------------

/**
 * Delivery reasons name no role. The contract reasons name the contract head's digest, the reasons
 * about a present green record name its digest, and the others name no record.
 */
function deliveryReasons(input: OracleInput, config: EffectiveConfig): BlockReason[] {
  const verify = input.verify;
  return [
    ...(config.schemaVersion < GATE_CONFIG_VERSION ? ['gate_unconfigured'] : []).map((code) =>
      roleReason(code, null, null),
    ),
    ...contractCodes(input.contract).map((code) => roleReason(code, null, input.contract.digest)),
    ...verifyCodes(verify, input.contract.digest).map((code) =>
      roleReason(code, null, verify === null ? null : verify.digest),
    ),
  ];
}

function contractCodes(contract: OracleInput['contract']): string[] {
  const head = contract.head;
  // Reading: a version-1 head is `contract_unknown` even when `authorized` is true.
  if (head === null || head.schemaVersion !== 2) return ['contract_unknown'];
  return contract.authorized === true ? [] : ['contract_unauthorized'];
}

/** Reading: each check of a present green record is made on its own, so all three may appear. */
function verifyCodes(verify: OracleVerify | null, contractDigest: string): string[] {
  if (verify === null) return ['verify_missing'];
  return [
    ...(verify.mode !== 'required' ? ['verify_observing'] : []),
    ...(verify.recheck.outcome !== 'holds' ? ['verify_stale'] : []),
    ...(verify.contract !== contractDigest ? ['verify_contract_mismatch'] : []),
  ];
}

// --- Per required assignment --------------------------------------------------------------------

function judgeAssignment(
  assignment: RequiredAssignment,
  context: JudgementContext,
  firstReviews: readonly Verdict[],
): AssignmentOutcome {
  const role = assignment.role;
  const records = recordsOfRole(context.input, role);
  const missingVerdict =
    policyOf(context.review, role) !== null && records.every((record) => record.kind === 'result');
  if (records.length === 0 || missingVerdict) {
    return closedOutcome(role, [roleReason('assignment_missing', role, null)]);
  }
  const mixed =
    records.some((record) => record.kind === 'verdict') &&
    records.some((record) => record.kind === 'result');
  // Mixed kinds: nothing else of the role is checked, and nothing of it decides or counts.
  if (mixed) return closedOutcome(role, [roleReason('kinds_mixed', role, null)]);
  const rounds = groupByRound(records);
  const conflicts = [...rounds.values()].flatMap((group) =>
    group.length > 1
      ? group.map((record) => roleReason('round_conflict', role, record.received.digest))
      : [],
  );
  // A shared round in any round, not only the highest, leaves the role without a deciding record.
  if (conflicts.length > 0) return closedOutcome(role, conflicts);
  const [record] = rounds.get(highestRound(rounds)) ?? [];
  if (record === undefined) {
    return closedOutcome(role, [roleReason('assignment_missing', role, null)]);
  }
  const check = checkDecidingRecord(record, assignment, context, firstReviews);
  const recordReasons = check.codes.map((code) => roleReason(code, role, record.received.digest));
  const counts = recordReasons.length === 0;
  return {
    role,
    reasons: recordReasons,
    counted: counts ? record : null,
    disclosures: counts ? check.disclosures : [],
  };
}

function closedOutcome(role: string, reasons: readonly BlockReason[]): AssignmentOutcome {
  return { role, reasons, counted: null, disclosures: [] };
}

function recordsOfRole(input: OracleInput, role: string): ReceivedRecord[] {
  return [
    ...onceByDigest(input.verdicts)
      .filter((received) => received.record.binding.assignment.role === role)
      .map((received): ReceivedRecord => ({ kind: 'verdict', received })),
    ...onceByDigest(input.results)
      .filter((received) => received.record.binding.assignment.role === role)
      .map((received): ReceivedRecord => ({ kind: 'result', received })),
  ];
}

/** A record received twice under one digest is one record; the first receipt stands for it. */
function onceByDigest<RecordType>(
  received: readonly OracleReceived<RecordType>[],
): OracleReceived<RecordType>[] {
  const byDigest = new Map<string, OracleReceived<RecordType>>();
  for (const entry of received) if (!byDigest.has(entry.digest)) byDigest.set(entry.digest, entry);
  return [...byDigest.values()];
}

function groupByRound(records: readonly ReceivedRecord[]): Map<number, ReceivedRecord[]> {
  const rounds = new Map<number, ReceivedRecord[]>();
  for (const record of records) {
    const round = record.received.record.binding.assignment.round;
    rounds.set(round, [...(rounds.get(round) ?? []), record]);
  }
  return rounds;
}

function highestRound(rounds: ReadonlyMap<number, unknown>): number {
  let highest = Number.NEGATIVE_INFINITY;
  for (const round of rounds.keys()) if (round > highest) highest = round;
  return highest;
}

/**
 * Reading: every check of steps 2 and 3 is made on the deciding record on its own, and each failing
 * one gives its reason, so a stale record of a wrong family gives both reasons.
 */
function checkDecidingRecord(
  record: ReceivedRecord,
  assignment: RequiredAssignment,
  context: JudgementContext,
  firstReviews: readonly Verdict[],
): { readonly codes: readonly string[]; readonly disclosures: readonly string[] } {
  const received = record.received;
  const binding = received.record.binding;
  const subject = context.input.subject;
  const codes = [
    ...(binding.repository !== subject.repository || binding.pullRequest !== subject.pullRequest
      ? ['binding_mismatch']
      : []),
    ...(received.validity.status !== 'effective' ? ['record_stale'] : []),
    ...(received.standing.counts !== true ? ['non_strict_review'] : []),
    ...(neededPaths(assignment, context).some((path) => !binding.view.paths.includes(path)) ||
    omitsNeededPath(binding.omissions, neededPaths(assignment, context))
      ? ['content_omitted']
      : []),
  ];
  const standing = received.standing;
  // Only a counting standing carries a disclosure.
  const standingDisclosures =
    standing.counts === true && standing.disclosure !== null ? [standing.disclosure] : [];
  if (record.kind === 'result') {
    return {
      codes: [...codes, ...resultStateCodes(record.received.record.state)],
      disclosures: standingDisclosures,
    };
  }
  const family = familyRule(record.received.record, assignment.role, context, firstReviews);
  return {
    codes: [
      ...codes,
      ...verdictLineCodes(record.received.record.verdictLine),
      ...(family.code === null ? [] : [family.code]),
    ],
    disclosures: family.marked
      ? [...standingDisclosures, SAME_FAMILY_DISCLOSURE]
      : standingDisclosures,
  };
}

/** A path class needs the changed paths it covers; a risk tag needs every changed path. */
function neededPaths(assignment: RequiredAssignment, context: JudgementContext): readonly string[] {
  const changed = context.input.changed;
  if (assignment.tags.length > 0) return changed;
  if (!assignment.paths) return [];
  const classes = context.review.required.filter((entry) => entry.role === assignment.role);
  return changed.filter((path) => classes.some((entry) => scopeCovers(entry.paths, path)));
}

function omitsNeededPath(
  omissions: Verdict['binding']['omissions'],
  paths: readonly string[],
): boolean {
  return omissions.some((omission) => paths.some((path) => omissionNames(omission.item, path)));
}

function omissionNames(item: string, path: string): boolean {
  const side = OMISSION_SIDES.find((prefix) => item.startsWith(prefix));
  return side !== undefined && prefixCovers(item.slice(side.length), path);
}

function verdictLineCodes(line: string): string[] {
  if (line === 'VERDICT: APPROVE') return [];
  if (line === 'VERDICT: REQUEST_CHANGES') return ['changes_requested'];
  return ['state_unknown'];
}

function resultStateCodes(state: string): string[] {
  if (state === 'finished') return [];
  if (state === 'owner_needed') return ['result_owner_needed'];
  if (state === 'blocked') return ['result_blocked'];
  return ['state_unknown'];
}

// --- The family rule ----------------------------------------------------------------------------

/**
 * The family rule gives at most one reason, the first that applies in the order
 * `role_unconfigured`, `first_review_missing`, `family_ineligible`. Reading: the mode is the base
 * configuration's `review.familyMode`; the verdict's own `familyMode` field is not an input of
 * `eligibleUse`.
 */
function familyRule(
  verdict: Verdict,
  role: string,
  context: JudgementContext,
  firstReviews: readonly Verdict[],
): FamilyAnswer {
  const policy = policyOf(context.review, role);
  const list = context.config.router.assignments.find((entry) => entry.role === role);
  const unconfigured = context.config.schemaVersion < GATE_CONFIG_VERSION;
  // Reading: an empty profile list is still a list; its use is `family_ineligible`.
  if (unconfigured || policy === null || list === undefined) return refused('role_unconfigured');
  if (policy === 'other-model' && firstReviews.length === 0) return refused('first_review_missing');
  const authors = verdict.binding.authors;
  if (!hasAuthor(authors) || authors.some((author) => isUnknownAuthor(author, context.config))) {
    return refused('family_ineligible');
  }
  const entries = list.profiles.flatMap((id) => {
    const model = context.config.models.find((entry) => entry.id === id);
    return model === undefined ? [] : [model];
  });
  const used = verdict.profile.used;
  if (!entries.some((entry) => isUsedEntry(entry, used))) return refused('family_ineligible');
  if (policy === 'any') return eligible(false);
  if (policy === 'other-model') {
    const eligibleAgainstEach = firstReviews.every((first) =>
      isOtherModelEligible(used.model, entries, first.profile.used.model),
    );
    return eligibleAgainstEach ? eligible(false) : refused('family_ineligible');
  }
  if (policy === 'other-family') {
    return otherFamilyRule(verdict.binding.authors, used, context.review.familyMode);
  }
  return refused('family_ineligible');
}

/** Reading: "an author set without an author" is a set with no entry of kind `author`. */
function hasAuthor(authors: Verdict['binding']['authors']): boolean {
  return authors.some((author) => author.kind === 'author');
}

/**
 * Reading: every entry of the declared author set (author, co-author and writer) is checked against
 * every configured model entry (`models`), not only the role's list: its family must be the family
 * of some entry, and no entry may carry its model under another family.
 */
function isUnknownAuthor(
  author: Verdict['binding']['authors'][number],
  config: EffectiveConfig,
): boolean {
  const familyConfigured = config.models.some((entry) => entry.family === author.family);
  const modelUnderOtherFamily = config.models.some(
    (entry) => entry.model === author.model && entry.family !== author.family,
  );
  return !familyConfigured || modelUnderOtherFamily;
}

/**
 * Reading: `used` must name a profile ID of the role's list, and that profile's configured model
 * entry must have the same provider, family and model; the effort is ignored.
 */
function isUsedEntry(entry: ConfiguredModel, used: UsedProfile): boolean {
  return (
    entry.id === used.id &&
    entry.provider === used.provider &&
    entry.family === used.family &&
    entry.model === used.model
  );
}

/** When some list entry has another model than the first review, that model is excluded. */
function isOtherModelEligible(
  usedModel: string,
  entries: readonly ConfiguredModel[],
  firstModel: string,
): boolean {
  const listHasOtherModel = entries.some((entry) => entry.model !== firstModel);
  return !listHasOtherModel || usedModel !== firstModel;
}

function otherFamilyRule(
  authors: Verdict['binding']['authors'],
  used: UsedProfile,
  familyMode: string,
): FamilyAnswer {
  const families = new Set(authors.map((author) => author.family));
  const models = new Set(authors.map((author) => author.model));
  if (!families.has(used.family)) return eligible(false);
  const authorsShareOnlyThisFamily = families.size === 1;
  if (familyMode === 'single-family' && authorsShareOnlyThisFamily && !models.has(used.model)) {
    return eligible(true);
  }
  return refused('family_ineligible');
}

function eligible(marked: boolean): FamilyAnswer {
  return { code: null, marked };
}

function refused(code: string): FamilyAnswer {
  return { code, marked: false };
}

// --- Forms of the answer ------------------------------------------------------------------------

function roleReason(code: string, role: string | null, record: string | null): BlockReason {
  return { code, role, surface: null, record };
}

function digestsOfKind(records: readonly ReceivedRecord[], kind: ReceivedRecord['kind']): string[] {
  return records.filter((record) => record.kind === kind).map((record) => record.received.digest);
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
