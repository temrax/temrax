// Oracle of the verdict record, written from docs/design/verdict-record.md alone, with the record
// forms of docs/design/governance-records.md and the used-profile check of
// docs/design/review-assignment.md that the writer passes through. It predicts the answers of
// `verdictValidity`, `writeVerdict` and `readVerdicts` from plain scenario data and calls none of
// the functions under test.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import type { Switch } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { Verdict } from '@temrax/schema/governance';
import type {
  Assigned,
  CurrentReview,
  ReviewedPullRequest,
  StaleCause,
  SwitchChain,
  Validity,
  VerdictInput,
  VerdictReadRefusalCode,
  VerdictRefusalCode,
} from '../../src/index.ts';

export type FinishedReview = Extract<Result, { status: 'finished'; operation: 'review' }>;
type RecordSwitch = Verdict['profile']['switches'][number];
export type UsedFields = Verdict['profile']['used'];

/** The fixed store ref of each governance kind ("Where the records live"). */
export const GOVERNANCE_REFS = Object.freeze({
  verdict: 'refs/temrax/verdicts',
  'role-result': 'refs/temrax/results',
  acceptance: 'refs/temrax/acceptances',
  'gate-decision': 'refs/temrax/decisions',
});
export type GovernanceKind = keyof typeof GOVERNANCE_REFS;
export const GOVERNANCE_KINDS = Object.freeze(Object.keys(GOVERNANCE_REFS) as GovernanceKind[]);

/** "Sorted" in the record forms: strictly ascending in JavaScript string order (UTF-16 units). */
export const byCodeUnits = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;
export const sortedUnique = (values: Iterable<string>): string[] =>
  [...new Set(values)].sort(byCodeUnits);

export function isFinishedReview(result: Result): result is FinishedReview {
  return result.status === 'finished' && result.operation === 'review';
}

// ---- Validity ------------------------------------------------------------------------------

/** Head, then view, then base; each reason with its delta, the answer with their union. */
export function expectValidity(verdict: Verdict, current: CurrentReview): Validity {
  const { binding } = verdict;
  const reasons: StaleCause[] = [];
  if (current.headChanges.length && current.head !== binding.head)
    reasons.push({ code: 'head_changed', paths: sortedUnique(current.headChanges) });
  if (current.view.sha256 !== binding.view.sha256) {
    const before = new Set(binding.view.paths);
    const after = new Set(current.view.paths);
    const symmetric = [
      ...[...before].filter((path) => !after.has(path)),
      ...[...after].filter((path) => !before.has(path)),
    ];
    // Equal lists: only content or omissions changed, so every path of the current view.
    const paths = symmetric.length > 0 ? symmetric : current.view.paths;
    reasons.push({ code: 'view_changed', paths: sortedUnique(paths) });
  }
  if (current.base !== binding.base) {
    const inView = current.baseChanges.filter((path) => binding.view.paths.includes(path));
    if (inView.length > 0)
      reasons.push({ code: 'base_moved_in_view', paths: sortedUnique(inView) });
  }
  if (reasons.length === 0) return { status: 'effective' };
  const paths = sortedUnique(reasons.flatMap((reason) => reason.paths));
  return { status: 'stale', reasons, delta: { role: binding.assignment.role, paths } };
}

// ---- Canonical text and digest ---------------------------------------------------------------

/** JSON with every object's keys sorted by UTF-16 code units and no white space. */
export function canonicalText(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new RangeError('records hold safe integers only');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalText).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => byCodeUnits(left, right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalText(child)}`);
    return `{${entries.join(',')}}`;
  }
  throw new TypeError(`no record value: ${typeof value}`);
}

/** A record's digest: the SHA-256 of its canonical text. */
export const digestOf = (record: Verdict): string =>
  createHash('sha256').update(canonicalText(record), 'utf8').digest('hex');

// ---- The used profile (review assignment, "After a fallback") ----------------------------------

export type UsedRefusal = 'switch_chain_invalid' | 'requested_ineligible' | 'fallback_ineligible';
export type UsedOutcome =
  | { readonly status: 'eligible'; readonly used: UsedFields }
  | { readonly status: 'blocked'; readonly code: UsedRefusal };

const MAX_SWITCHES = 64;
const isEnd = (end: unknown): end is { profile: string; billing: string } =>
  typeof end === 'object' &&
  end !== null &&
  typeof (end as { profile?: unknown }).profile === 'string' &&
  typeof (end as { billing?: unknown }).billing === 'string';
const sameEnd = (left: Switch['from'], right: Switch['to']) =>
  left.profile === right.profile && left.billing === right.billing;

// At most 64 switches in the router's form; the chain starts at `requested`, each switch starts
// where the one before ended, and a billing switch keeps the profile.
function chainHolds(requested: string, switches: readonly Switch[]): boolean {
  if (switches.length > MAX_SWITCHES) return false;
  return switches.every((step, index) => {
    const form = (step.kind === 'billing' || step.kind === 'model') && isEnd(step.from);
    if (!form || !isEnd(step.to)) return false;
    const previous = switches[index - 1];
    const starts =
      previous === undefined ? step.from.profile === requested : sameEnd(step.from, previous.to);
    return starts && (step.kind !== 'billing' || step.from.profile === step.to.profile);
  });
}

export function expectUsedProfile(assigned: Assigned, chain: SwitchChain): UsedOutcome {
  if (!chainHolds(chain.requested, chain.switches))
    return { status: 'blocked', code: 'switch_chain_invalid' };
  const eligible = new Map(assigned.eligible.map((entry) => [entry.profile.id, entry.profile]));
  if (!eligible.has(chain.requested)) return { status: 'blocked', code: 'requested_ineligible' };
  const end = chain.switches.at(-1)?.to.profile ?? chain.requested;
  const profile = eligible.get(end);
  if (profile === undefined) return { status: 'blocked', code: 'fallback_ineligible' };
  const { id, provider, family, model, effort } = profile;
  return { status: 'eligible', used: { id, provider, family, model, effort } };
}

// ---- The record the writer builds --------------------------------------------------------------

const byItem = (left: { item: string }, right: { item: string }) =>
  byCodeUnits(left.item, right.item);

/** The verdict of a finished review job as "The writer" builds it, valid or not. */
export function expectedRecord(
  input: VerdictInput,
  used: UsedFields,
  resultDigest: string,
): Verdict {
  const result = input.job.result;
  if (!isFinishedReview(result)) throw new Error('the oracle builds records of finished reviews');
  const { assigned, request, chain } = input;
  return {
    schemaVersion: 4,
    contentKey: {
      ...input.content,
      profile: createHash('sha256')
        .update(JSON.stringify([used.id, used.provider, used.family, used.model, used.effort]))
        .digest('hex'),
    },
    // Resolved, not read by path: the packed suite redirects it to the manifest of the package
    // under test, whose version the writer records.
    toolRevision: JSON.parse(
      readFileSync(new URL(import.meta.resolve('../../package.json')), 'utf8'),
    ).version,
    kind: 'verdict',
    binding: {
      repository: input.repository,
      pullRequest: input.pullRequest,
      base: assigned.base,
      head: assigned.candidate,
      view: { sha256: assigned.view.sha256, paths: [...assigned.view.paths] },
      diff: assigned.diff,
      request: request.requestSha256,
      attachments: [...request.attachments],
      omissions: request.omissions.map(({ item, reason }) => ({ item, reason })).sort(byItem),
      authors: assigned.authors.map(({ kind, family, model }) => ({ kind, family, model })),
      assignment: { role: assigned.role, round: input.round },
    },
    profile: {
      requested: chain.requested,
      used: { ...used },
      // Copied as the chain has them: a reason outside the record's three makes the record fail.
      switches: chain.switches.map(
        ({ kind, reason, from, to }) =>
          ({ kind, reason, from: { ...from }, to: { ...to } }) as RecordSwitch,
      ),
    },
    job: { id: result.job, result: resultDigest },
    readProfile: input.readProfile,
    team: null,
    familyMode: assigned.familyMode,
    verdictLine: result.verdictLine,
    findings: {
      blocker: result.findings.blocker,
      major: result.findings.major,
      minor: result.findings.minor,
    },
  };
}

// The forms of the governance records for the fields a writer's input can push out of form; the
// rest of a built record comes from the router and the assignment in their own forms.
const SECRET_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
];
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/u;
const MAX_REPOSITORY = 200;
const SWITCH_REASONS = ['unavailable', 'credit_exhausted', 'spending_limit'];
const BILLINGS = ['api', 'subscription'];
const READ_PROFILES = ['strict', 'non-strict'];
const isPositive = (value: number) =>
  Number.isInteger(value) && value >= 1 && value <= Number.MAX_SAFE_INTEGER;

function stringsOf(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, into);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      into.push(key);
      stringsOf(child, into);
    }
  return into;
}

// The switches form a chain from `requested` to `used.id`: a billing switch keeps the profile
// and goes from `api` to `subscription`, a model switch goes to another profile.
function switchesHold(profile: Verdict['profile']): boolean {
  if (profile.switches.length > MAX_SWITCHES) return false;
  let at: { profile: string; billing: string | null } = {
    profile: profile.requested,
    billing: null,
  };
  for (const step of profile.switches) {
    const form =
      (step.kind === 'billing' || step.kind === 'model') &&
      SWITCH_REASONS.includes(step.reason) &&
      BILLINGS.includes(step.from.billing) &&
      BILLINGS.includes(step.to.billing);
    const starts =
      step.from.profile === at.profile && (at.billing ?? step.from.billing) === step.from.billing;
    const billing =
      step.from.profile === step.to.profile &&
      step.from.billing === 'api' &&
      step.to.billing === 'subscription';
    const moves = step.kind === 'billing' ? billing : step.from.profile !== step.to.profile;
    if (!form || !starts || !moves) return false;
    at = { ...step.to };
  }
  return at.profile === profile.used.id;
}

/** The reader's code for a built record, or null when the reader accepts it. */
export function readerRefusal(record: Verdict): 'secret_value' | 'invalid_document' | null {
  if (stringsOf(record).some((text) => SECRET_SHAPES.some((shape) => shape.test(text))))
    return 'secret_value';
  const { binding } = record;
  const holds =
    REPOSITORY.test(binding.repository) &&
    [...binding.repository].length <= MAX_REPOSITORY &&
    isPositive(binding.pullRequest) &&
    isPositive(binding.assignment.round) &&
    READ_PROFILES.includes(record.readProfile) &&
    switchesHold(record.profile);
  return holds ? null : 'invalid_document';
}

// ---- The writer ------------------------------------------------------------------------------

export interface ConfigFacts {
  readonly version: number;
  /** The configured approval, marker and contract refs and the observation namespace's root. */
  readonly refs: readonly string[];
}
export interface StoredFacts {
  readonly digest: string;
  readonly record: Verdict;
}
export interface StoreRefusalFacts {
  readonly reason: string;
  readonly digest: string | null;
  readonly refusal: string | null;
}
export interface StoreFacts {
  /** Every record the store holds. */
  readonly records: readonly StoredFacts[];
  /** What every list and add of the store throws, or null. */
  readonly refusal: StoreRefusalFacts | null;
}
export interface WriteScenario {
  readonly config: ConfigFacts;
  readonly input: VerdictInput;
  /** The SHA-256 of the job's `result.json` bytes; null when the job is no finished review. */
  readonly resultDigest: string | null;
  readonly store: StoreFacts;
}
/** Each group lists alternatives: the detail must name at least one token of every group. */
export type Named = readonly (readonly string[])[];
export type ExpectedWrite =
  | {
      readonly status: 'written';
      readonly digest: string;
      readonly record: Verdict;
      readonly repeated: boolean;
      /** The digests the store holds afterwards, sorted. */
      readonly stored: readonly string[];
    }
  | {
      readonly status: 'refused';
      readonly code: VerdictRefusalCode;
      readonly named: Named;
      /** For `ref_collision`: the kinds the detail names, in the order of the kinds. */
      readonly kinds: readonly GovernanceKind[] | null;
      readonly stored: readonly string[];
    };

export type BindingField =
  'base' | 'candidate' | 'view' | 'request' | 'diff' | 'attachments' | 'omissions';
/** The words a detail may name each binding field by. */
export const FIELD_NAMES: Readonly<Record<BindingField, readonly string[]>> = Object.freeze({
  base: ['base'],
  candidate: ['candidate', 'head'],
  view: ['view', 'viewSha256', 'view.sha256', 'sha256'],
  request: ['request', 'requestSha256'],
  diff: ['diff', 'diffSha256'],
  attachments: ['attachments'],
  omissions: ['omissions'],
});

const refsMeet = (left: string, right: string) =>
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

export function collidingKinds(refs: readonly string[]): GovernanceKind[] {
  return GOVERNANCE_KINDS.filter((kind) =>
    refs.some((ref) => refsMeet(GOVERNANCE_REFS[kind], ref)),
  );
}

// The request binding, the assignment and the result's binding, field by field.
export function mismatchedFields(input: VerdictInput, result: FinishedReview): BindingField[] {
  const { assigned, request } = input;
  const bound = result.binding;
  const omissions = (list: readonly { item: string; reason: string }[]) =>
    list.map(({ item, reason }) => ({ item, reason }));
  const sources: readonly (readonly [BindingField, readonly unknown[]])[] = [
    ['base', [assigned.base, request.base, bound.base]],
    ['candidate', [assigned.candidate, request.candidate, bound.candidate]],
    ['view', [assigned.view.sha256, request.viewSha256, bound.viewSha256]],
    ['request', [request.requestSha256, bound.requestSha256]],
    ['diff', [assigned.diff, bound.diffSha256]],
    ['attachments', [request.attachments, bound.attachments]],
    ['omissions', [omissions(request.omissions), omissions(bound.omissions)]],
  ];
  return sources
    .filter(([, values]) => new Set(values.map(canonicalText)).size > 1)
    .map(([field]) => field);
}

function storeNamed(refusal: StoreRefusalFacts): Named {
  const named: (readonly string[])[] = [[refusal.reason]];
  if (refusal.reason === 'record_unreadable') {
    if (refusal.digest !== null) named.push([refusal.digest]);
    if (refusal.refusal !== null) named.push([refusal.refusal]);
  }
  return named;
}

const coordinatesOf = (record: Verdict) => {
  const { repository, pullRequest, assignment } = record.binding;
  return canonicalText([repository, pullRequest, assignment.role, assignment.round]);
};

/** The checks of "The writer" in their order; the first that fails decides. */
export function expectWrite(scenario: WriteScenario): ExpectedWrite {
  const { input, store } = scenario;
  const stored = sortedUnique(store.records.map((entry) => entry.digest));
  const refused = (
    code: VerdictRefusalCode,
    named: Named = [],
    kinds: readonly GovernanceKind[] | null = null,
  ): ExpectedWrite => ({ status: 'refused', code, named, kinds, stored });

  if (scenario.config.version < 5) return refused('review_unconfigured');
  const kinds = collidingKinds(scenario.config.refs);
  if (kinds.length > 0) return refused('ref_collision', [], kinds);
  const result = input.job.result;
  if (!isFinishedReview(result)) {
    const cause = 'cause' in result ? [[result.cause]] : [];
    return refused('job_not_finished', [[result.status], ...cause]);
  }
  const fields = mismatchedFields(input, result);
  if (fields.length > 0)
    return refused('binding_mismatch', [fields.flatMap((field) => FIELD_NAMES[field])]);
  const use = expectUsedProfile(input.assigned, input.chain);
  if (use.status === 'blocked') return refused(use.code);
  if (scenario.resultDigest === null) throw new Error('a finished review needs its result digest');
  const record = expectedRecord(input, use.used, scenario.resultDigest);
  const fault = readerRefusal(record);
  if (fault !== null) return refused('invalid_record', [[fault]]);
  if (store.refusal !== null) return refused('store_refused', storeNamed(store.refusal));
  const digest = digestOf(record);
  const place = coordinatesOf(record);
  const others = store.records
    .filter((entry) => entry.digest !== digest && coordinatesOf(entry.record) === place)
    .map((entry) => entry.digest);
  if (others.length > 0) return refused('round_taken', [others]);
  return {
    status: 'written',
    digest,
    record,
    repeated: stored.includes(digest),
    stored: sortedUnique([...stored, digest]),
  };
}

// ---- The reader ------------------------------------------------------------------------------

export type ExpectedRead =
  | { readonly status: 'read'; readonly verdicts: readonly StoredFacts[] }
  | { readonly status: 'refused'; readonly code: VerdictReadRefusalCode; readonly named: Named };

/** The verdicts of one pull request by role and round; other pull requests are left out. */
export function expectRead(store: StoreFacts, query: ReviewedPullRequest): ExpectedRead {
  if (store.refusal !== null)
    return { status: 'refused', code: 'store_refused', named: storeNamed(store.refusal) };
  const mine = store.records.filter(
    ({ record }) =>
      record.binding.repository === query.repository &&
      record.binding.pullRequest === query.pullRequest,
  );
  const places = mine.map((entry) => coordinatesOf(entry.record));
  if (new Set(places).size < places.length)
    return { status: 'refused', code: 'round_conflict', named: [] };
  const verdicts = [...mine].sort(
    (left, right) =>
      byCodeUnits(left.record.binding.assignment.role, right.record.binding.assignment.role) ||
      left.record.binding.assignment.round - right.record.binding.assignment.round,
  );
  return { status: 'read', verdicts };
}

// Expected credit by change and assignment, derived from the order. No key
// construction or digest comparison. Columns are path list, whole repository, risk.
export const creditByChange = [
  ['unchanged', true, true, true],
  ['rename', false, false, false],
  ['executable', false, false, false],
  ['candidate', false, false, false],
  ['base', false, false, false],
  ['withheld', false, false, false],
  ['direct import', false, false, false],
  ['rules', false, false, false],
  ['scope', false, false, false],
  ['criteria', false, false, false],
  ['profile', false, false, false],
  ['label', true, true, true],
  ['documentation', true, false, false],
  ['test', true, false, false],
  ['neighbour', true, true, true],
] as const;
export function expectedCredit(
  row: (typeof creditByChange)[number],
  column: 1 | 2 | 3,
  readable: boolean,
) {
  return readable ? (row[column] ? 'effective' : 'stale') : 'unknown';
}
