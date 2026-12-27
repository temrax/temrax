// Counter-test of the verdict record: generated matrices of head, view and base changes, rounds,
// store states, write refusals and reads run `verdictValidity`, `writeVerdict` and `readVerdicts`
// against an oracle written from docs/design/verdict-record.md alone.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { EffectiveConfig } from '@temrax/core/config';
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import type { GovernanceStoreRefusalReason } from '@temrax/core/governance-store';
import { memoryObjects, type FileSpec } from '../../router/test/support/objects.ts';
import {
  configOf as gateConfig,
  contractHead,
  verdict as storedVerdict,
} from '../../gate/test/support/world.ts';
import { recordValidity, reviewContent } from '../../gate/src/index.ts';
import { buildView, resultText } from '@temrax/router';
import type { Billing, ReviewView, Switch, ViewBinding } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { GovernanceRecordRefusalCode, ReadProfile, Verdict } from '@temrax/schema/governance';
import {
  assignReview,
  contentKey,
  readVerdicts,
  verdictValidity,
  writeVerdict,
} from '../src/index.ts';
import type {
  Assigned,
  AssignmentInput,
  CurrentReview,
  ReviewedPullRequest,
  VerdictInput,
  VerdictRead,
  VerdictRefusalCode,
  VerdictWrite,
} from '../src/index.ts';
import {
  canonicalText,
  digestOf,
  expectedRecord,
  creditByChange,
  expectedCredit,
  expectRead,
  expectUsedProfile,
  expectValidity,
  expectWrite,
  GOVERNANCE_KINDS,
  isFinishedReview,
  sortedUnique,
} from './support/verdict-oracle.ts';
import type {
  ConfigFacts,
  ExpectedWrite,
  FinishedReview,
  Named,
  StoreFacts,
  StoredFacts,
} from './support/verdict-oracle.ts';
import {
  assignedOver,
  blockedJob,
  memoryStore,
  reviewConfig,
  verdictInput,
} from './support/verdict-world.ts';
import type { InputFields, MemoryStore } from './support/verdict-world.ts';
import { configOf, inputOf, otherCandidate, view, withheldView } from './support/world.ts';
import type { ConfigOptions } from './support/world.ts';

type ResultBinding = FinishedReview['binding'];
type Judged = string | null;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

// Shared inputs are frozen: a function that changes its input fails instead of skewing later
// cases.
function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) frozen(child);
  }
  return value;
}

function checkAll(misses: readonly Judged[]): void {
  const found = misses.filter((miss) => miss !== null);
  assert.ok(misses.length > 0, 'the matrix is empty');
  const first = found.slice(0, 12).join('\n');
  assert.equal(found.length, 0, `${found.length} of ${misses.length} cases disagree:\n${first}`);
}

/** Every key and string or number value of a detail: what it names. */
function tokensOf(value: unknown, into: Set<string> = new Set()): Set<string> {
  if (typeof value === 'string' || typeof value === 'number') into.add(String(value));
  else if (Array.isArray(value)) for (const item of value) tokensOf(item, into);
  else if (value !== null && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      into.add(key);
      tokensOf(child, into);
    }
  return into;
}

function unnamed(detail: unknown, named: Named): string[] {
  const tokens = tokensOf(detail);
  return named
    .filter((group) => !group.some((token) => tokens.has(token)))
    .map((group) => `the detail ${JSON.stringify(detail)} names none of ${group.join(' | ')}`);
}

// ---- Configurations ----------------------------------------------------------------------------

interface RefChoice {
  readonly approvalRef?: string;
  readonly markerRef?: string;
  readonly contractRef?: string;
  readonly namespace?: string;
}

function configWith(version: 4 | 5, refs: RefChoice = {}, options: ConfigOptions = {}) {
  const git = Object.fromEntries(
    Object.entries({
      approvalRef: refs.approvalRef,
      markerRef: refs.markerRef,
      contractRef: refs.contractRef,
    }).filter(([, ref]) => ref !== undefined),
  );
  const sections = {
    ...(Object.keys(git).length > 0 ? { evidence: { git } } : {}),
    ...(refs.namespace === undefined ? {} : { observation: { namespace: refs.namespace } }),
  };
  return version === 5
    ? reviewConfig({ ...options, sections })
    : configOf({ ...options, version: 4, sections });
}

/** What the writer reads of a configuration: its version and the refs it configures. */
function configFacts(config: EffectiveConfig): ConfigFacts {
  if (config.schemaVersion !== 4 && config.schemaVersion !== 5)
    return { version: config.schemaVersion, refs: [] };
  const { approvalRef, markerRef, contractRef } = config.evidence.git;
  const refs = [approvalRef, markerRef, ...(contractRef === undefined ? [] : [contractRef])];
  return {
    version: config.schemaVersion,
    refs: [...refs, `refs/temrax/${config.observation.namespace}`],
  };
}

// ---- Inputs ------------------------------------------------------------------------------------

const OTHER_ID = 'f'.repeat(40);
const OTHER_DIGEST = 'e'.repeat(64);
const OTHER_REPOSITORY = 'toy-org/other';
const SOME_DIGEST = 'a'.repeat(64);

const billingSwitch = (
  profile: string,
  from: Billing = 'api',
  to: Billing = 'subscription',
  reason: Switch['reason'] = 'credit_exhausted',
): Switch => ({
  kind: 'billing',
  reason,
  from: { profile, billing: from },
  to: { profile, billing: to },
});
const modelSwitch = (
  from: string,
  to: string,
  billing: Billing = 'api',
  reason: Switch['reason'] = 'unavailable',
): Switch => ({
  kind: 'model',
  reason,
  from: { profile: from, billing },
  to: { profile: to, billing },
});

/** An input whose job ran `switches` from `requested`: the job's list and the chain agree. */
function chainedInput(
  requested: string,
  switches: readonly Switch[],
  fields: InputFields = {},
): VerdictInput {
  return verdictInput({
    ...fields,
    job: { ...fields.job, switches },
    chain: { requested, switches },
  });
}

function assigned(input: AssignmentInput, config: EffectiveConfig): Assigned {
  const assignment = assignReview(input, config);
  if (assignment.status !== 'assigned') throw new Error(JSON.stringify(assignment.reason));
  return assignment;
}

const singleFamilyConfig = reviewConfig({ familyMode: 'single-family' });
const singleFamilyAssigned = assignedOver(view, singleFamilyConfig);
const auditConfig = reviewConfig({
  assignments: { review: ['sol', 'astra', 'opus'], audit: ['astra', 'sol'] },
  policies: { review: 'other-family', audit: 'other-family' },
});
const auditAssigned = assigned(inputOf({ role: 'audit' }), auditConfig);

/**
 * The SHA-256 of the `result.json` bytes of a finished review; null for any other result, and for
 * a result whose altered binding the router's result reader refuses (only mismatch cases have
 * one, and they never reach the record).
 */
function resultDigestOf(result: Result): string | null {
  if (!isFinishedReview(result)) return null;
  try {
    return sha256(resultText(result));
  } catch {
    return null;
  }
}

/** The oracle's record of an input that it expects to be written. */
function expectedRecordOf(input: VerdictInput): Verdict {
  const use = expectUsedProfile(input.assigned, input.chain);
  const digest = resultDigestOf(input.job.result);
  if (use.status !== 'eligible' || digest === null) throw new Error('no record for this input');
  return expectedRecord(input, use.used, digest);
}

type Patch = (input: VerdictInput) => VerdictInput;
const patchAssigned =
  (change: (assigned: Assigned) => Partial<Assigned>): Patch =>
  (input) => ({ ...input, assigned: { ...input.assigned, ...change(input.assigned) } });
const patchRequest =
  (change: (request: ViewBinding) => Partial<ViewBinding>): Patch =>
  (input) => ({ ...input, request: { ...input.request, ...change(input.request) } });
const patchResult =
  (change: (binding: ResultBinding) => Partial<ResultBinding>): Patch =>
  (input) => {
    const result = input.job.result as FinishedReview;
    const binding = { ...result.binding, ...change(result.binding) };
    return { ...input, job: { ...input.job, result: { ...result, binding } } };
  };
const both =
  (first: Patch, second: Patch): Patch =>
  (input) =>
    second(first(input));

const blocked =
  (cause: string, withBinding = true): Patch =>
  (input) => {
    const job = blockedJob(input.request);
    const evidence = withBinding ? {} : { binding: null, attempts: [] };
    return { ...input, job: { ...job, result: { ...job.result, cause, ...evidence } as Result } };
  };
const roleReport: Patch = (input) => {
  const finished = input.job.result as FinishedReview;
  const { verdictLine: _line, findings: _findings, ...rest } = finished;
  const result = { ...rest, operation: 'role', reportState: 'finished' } as Result;
  return { ...input, job: { ...input.job, result, text: null } };
};

// ---- Records and stores ------------------------------------------------------------------------

interface Place {
  readonly repository?: string;
  readonly pullRequest?: number;
  readonly role?: string;
  readonly round?: number;
}

const movedTo = (record: Verdict, place: Place): Verdict => ({
  ...record,
  binding: {
    ...record.binding,
    repository: place.repository ?? record.binding.repository,
    pullRequest: place.pullRequest ?? record.binding.pullRequest,
    assignment: {
      role: place.role ?? record.binding.assignment.role,
      round: place.round ?? record.binding.assignment.round,
    },
  },
});
/** The same place with other content: another digest. */
const otherContent = (record: Verdict, minor = record.findings.minor + 5): Verdict => ({
  ...record,
  findings: { ...record.findings, minor },
});

interface StorePlan {
  readonly planted: readonly Verdict[];
  readonly refusal: GovernanceStoreRefusal | null;
}
const EMPTY: StorePlan = { planted: [], refusal: null };
const refusing = (
  reason: GovernanceStoreRefusalReason,
  digest: string | null = null,
  code: GovernanceRecordRefusalCode | null = null,
  planted: readonly Verdict[] = [],
): StorePlan => ({ planted, refusal: new GovernanceStoreRefusal(reason, digest, code) });

interface OpenStore {
  readonly store: MemoryStore;
  readonly facts: StoreFacts;
  readonly misses: string[];
}

function openStore(plan: StorePlan): OpenStore {
  const store = memoryStore();
  const records: StoredFacts[] = [];
  const misses: string[] = [];
  for (const record of plan.planted) {
    const digest = digestOf(record);
    const planted = store.plant(record);
    if (planted !== digest)
      misses.push(`the oracle digest ${digest} is not the store's ${planted}`);
    records.push({ digest, record });
  }
  const { refusal } = plan;
  if (refusal !== null) store.refuse(refusal);
  return {
    store,
    misses,
    facts: {
      records,
      refusal: refusal && {
        reason: refusal.reason,
        digest: refusal.digest,
        refusal: refusal.refusal,
      },
    },
  };
}

// ---- Judging -----------------------------------------------------------------------------------

interface WriteCase {
  readonly label: string;
  readonly config: EffectiveConfig;
  readonly input: VerdictInput;
  readonly store?: StorePlan;
}
interface WriteJudgement {
  readonly expected: ExpectedWrite;
  readonly actual: VerdictWrite | null;
  readonly miss: Judged;
}

const writeShape = (answer: VerdictWrite) =>
  answer.status === 'written'
    ? {
        status: answer.status,
        digest: answer.digest,
        repeated: answer.repeated,
        record: canonicalText(answer.record),
      }
    : { status: answer.status, code: answer.reason.code };
const expectedWriteShape = (expected: ExpectedWrite) =>
  expected.status === 'written'
    ? {
        status: expected.status,
        digest: expected.digest,
        repeated: expected.repeated,
        record: canonicalText(expected.record),
      }
    : { status: expected.status, code: expected.code };

async function judgeWrite(c: WriteCase): Promise<WriteJudgement> {
  const { store, facts, misses } = openStore(c.store ?? EMPTY);
  const input = frozen(c.input);
  const expected = expectWrite({
    config: configFacts(c.config),
    input,
    resultDigest: resultDigestOf(input.job.result),
    store: facts,
  });
  const moves = store.moves;
  let actual: VerdictWrite;
  try {
    actual = await writeVerdict(store, input, c.config);
  } catch (error) {
    return { expected, actual: null, miss: `${c.label}: threw ${String(error)}` };
  }
  try {
    const [got, want] = [writeShape(actual), expectedWriteShape(expected)];
    if (!isDeepStrictEqual(got, want))
      misses.push(`\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
    else if (actual.status === 'refused' && expected.status === 'refused') {
      misses.push(...unnamed(actual.reason.detail, expected.named));
      const tokens = tokensOf(actual.reason.detail);
      const kinds = GOVERNANCE_KINDS.filter((kind) => tokens.has(kind));
      if (expected.kinds !== null && !isDeepStrictEqual(kinds, [...expected.kinds]))
        misses.push(`the detail names the kinds ${kinds.join(', ')}`);
    }
    const moved = store.moves - moves;
    const wantMoved = expected.status === 'written' && !expected.repeated ? 1 : 0;
    if (moved !== wantMoved) misses.push(`the store moved ${moved} times, not ${wantMoved}`);
    if (facts.refusal === null) {
      const after = (await store.list()).map((entry) => entry.digest);
      if (!isDeepStrictEqual(after, [...expected.stored]))
        misses.push(`the store holds ${after.length} records, not ${expected.stored.length}`);
    }
  } catch (error) {
    misses.push(`the answer could not be judged: ${String(error)}`);
  }
  return { expected, actual, miss: misses.length > 0 ? `${c.label}: ${misses.join('; ')}` : null };
}

async function judgeWrites(cases: readonly WriteCase[]): Promise<WriteJudgement[]> {
  const judged: WriteJudgement[] = [];
  for (const c of cases) judged.push(await judgeWrite(c));
  return judged;
}

const codeOf = (expected: ExpectedWrite) =>
  expected.status === 'written' ? 'written' : expected.code;

async function judgeRead(label: string, plan: StorePlan, query: ReviewedPullRequest) {
  const { store, facts, misses } = openStore(plan);
  const expected = expectRead(facts, query);
  let actual: VerdictRead;
  try {
    actual = await readVerdicts(store, frozen({ ...query }));
  } catch (error) {
    return { expected, miss: `${label}: threw ${String(error)}` };
  }
  const got =
    actual.status === 'read'
      ? actual.verdicts.map((entry) => [entry.digest, canonicalText(entry.record)])
      : actual.reason.code;
  const want =
    expected.status === 'read'
      ? expected.verdicts.map((entry) => [entry.digest, canonicalText(entry.record)])
      : expected.code;
  if (!isDeepStrictEqual(got, want))
    misses.push(`\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}`);
  else if (actual.status === 'refused' && expected.status === 'refused')
    misses.push(...unnamed(actual.reason.detail, expected.named));
  return { expected, miss: misses.length > 0 ? `${label}: ${misses.join('; ')}` : null };
}

// ---- The oracle against the note's own examples -------------------------------------------------

const BASE_INPUT = verdictInput();
const BASE_RECORD = frozen(expectedRecordOf(BASE_INPUT));

test('the oracle states the examples of the note', () => {
  const { binding } = BASE_RECORD;
  const now = (fields: Partial<CurrentReview>): CurrentReview => ({
    head: binding.head,
    base: binding.base,
    view: binding.view,
    baseChanges: [],
    headChanges: [],
    ...fields,
  });
  const role = binding.assignment.role;
  // A base move outside the view, such as a file the move adds, keeps the verdict effective.
  const outside = now({ base: OTHER_ID, baseChanges: ['added-by-the-move.ts'] });
  assert.deepEqual(expectValidity(BASE_RECORD, outside), { status: 'effective' });
  const inside = now({ base: OTHER_ID, baseChanges: ['kept.ts', 'zz.ts'] });
  assert.deepEqual(expectValidity(BASE_RECORD, inside), {
    status: 'stale',
    reasons: [{ code: 'base_moved_in_view', paths: ['kept.ts'] }],
    delta: { role, paths: ['kept.ts'] },
  });
  // Equal path lists under another hash: every path of the current view.
  const rehashed = now({ view: { sha256: OTHER_DIGEST, paths: binding.view.paths } });
  assert.deepEqual(expectValidity(BASE_RECORD, rehashed), {
    status: 'stale',
    reasons: [{ code: 'view_changed', paths: binding.view.paths }],
    delta: { role, paths: binding.view.paths },
  });
  const empty = { config: { version: 5, refs: [] }, resultDigest: null };
  const store = { records: [], refusal: null };
  const unconfigured = { ...empty, config: { version: 4, refs: [] }, input: BASE_INPUT, store };
  assert.equal(codeOf(expectWrite(unconfigured)), 'review_unconfigured');
  const colliding = { ...empty, config: { version: 5, refs: ['refs/temrax/verdicts/x'] } };
  const collision = expectWrite({ ...colliding, input: BASE_INPUT, store });
  assert.deepEqual(collision.status === 'refused' && collision.kinds, ['verdict']);
});

// ---- Validity ----------------------------------------------------------------------------------

const A_UMLAUT = String.fromCharCode(0xe4);
const GRINNING_FACE = String.fromCodePoint(0x1f600);
const FULLWIDTH_Z = String.fromCharCode(0xff5a);

interface Shape {
  readonly name: string;
  readonly length: 40 | 64;
  readonly role: string;
  readonly paths: readonly string[];
}
// Code-unit order puts the astral face before the full-width letter; code points would not.
const SHAPES: readonly Shape[] = [
  {
    name: 'mixed-script view, 40-hex ids',
    length: 40,
    role: 'review',
    paths: sortedUnique([
      'B.ts',
      'a.ts',
      'src/x.ts',
      `${A_UMLAUT}.ts`,
      `${GRINNING_FACE}.ts`,
      `${FULLWIDTH_Z}.ts`,
    ]),
  },
  { name: 'empty view, 64-hex ids', length: 64, role: 'second-review', paths: [] },
  {
    name: 'docs and source view',
    length: 40,
    role: 'audit',
    paths: ['docs/a.md', 'docs/b.md', 'src/index.ts'],
  },
];

interface Move {
  readonly name: string;
  readonly moved: boolean;
  readonly changes: (paths: readonly string[]) => readonly string[];
}
const HEADS: readonly Move[] = [
  { name: 'head unchanged', moved: false, changes: () => [] },
  {
    name: 'head moved with changes',
    moved: true,
    changes: (paths) => sortedUnique([...paths.slice(0, 1), 'zz/head-only.ts']),
  },
  { name: 'head moved without a changed path', moved: true, changes: () => [] },
];
const BASES: readonly Move[] = [
  { name: 'base unchanged', moved: false, changes: () => [] },
  {
    name: 'base moved inside and outside the view',
    moved: true,
    changes: (paths) => sortedUnique([...paths.slice(0, 2), 'zz/base-only.ts']),
  },
  // A path the current view may have gained does not count: only the verdict's own view does.
  {
    name: 'base moved outside the view only',
    moved: true,
    changes: () => ['new/gained.ts', 'zz/base-only.ts'],
  },
  { name: 'base moved without a changed path', moved: true, changes: () => [] },
  { name: 'base moved over every view path', moved: true, changes: (paths) => paths },
];
interface ViewMove {
  readonly name: string;
  readonly rehashed: boolean;
  readonly paths: (paths: readonly string[]) => readonly string[];
}
const VIEWS: readonly ViewMove[] = [
  { name: 'view unchanged', rehashed: false, paths: (paths) => paths },
  { name: 'view rehashed over the same paths', rehashed: true, paths: (paths) => paths },
  {
    name: 'view gains a path',
    rehashed: true,
    paths: (paths) => sortedUnique([...paths, 'new/gained.ts']),
  },
  { name: 'view loses a path', rehashed: true, paths: (paths) => paths.slice(0, -1) },
  {
    name: 'view gains one path and loses another',
    rehashed: true,
    paths: (paths) => sortedUnique([...paths.slice(1), 'new/gained.ts']),
  },
  { name: 'view replaced by a disjoint one', rehashed: true, paths: () => ['other/only.ts'] },
];

function verdictOf(shape: Shape): Verdict {
  return frozen({
    ...BASE_RECORD,
    binding: {
      ...BASE_RECORD.binding,
      base: '1'.repeat(shape.length),
      head: '2'.repeat(shape.length),
      view: { sha256: '3'.repeat(64), paths: shape.paths },
      assignment: { role: shape.role, round: 2 },
    },
  });
}

function judgeValidity(label: string, verdict: Verdict, current: CurrentReview): Judged {
  const expected = expectValidity(verdict, current);
  let answers: unknown[];
  try {
    // Pure: the same answer twice.
    answers = [verdictValidity(verdict, current), verdictValidity(verdict, current)];
  } catch (error) {
    return `${label}: threw ${String(error)}`;
  }
  const [got, again] = answers.map((answer) => JSON.parse(JSON.stringify(answer)) as unknown);
  if (!isDeepStrictEqual(got, again)) return `${label}: two calls answer differently`;
  if (isDeepStrictEqual(got, expected)) return null;
  return `${label}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(expected)}`;
}

test('legacy verdictValidity matches the oracle on every head, view and base change', (t) => {
  const misses: Judged[] = [];
  const reasons = new Set<string>();
  for (const shape of SHAPES)
    for (const head of HEADS)
      for (const viewMove of VIEWS)
        for (const base of BASES) {
          const verdict = verdictOf(shape);
          const { binding } = verdict;
          const current = frozen({
            head: head.moved ? 'c'.repeat(shape.length) : binding.head,
            base: base.moved ? 'd'.repeat(shape.length) : binding.base,
            view: {
              sha256: viewMove.rehashed ? OTHER_DIGEST : binding.view.sha256,
              paths: viewMove.paths(binding.view.paths),
            },
            baseChanges: base.changes(binding.view.paths),
            headChanges: head.changes(binding.view.paths),
          });
          const expected = expectValidity(verdict, current);
          if (expected.status === 'stale') for (const r of expected.reasons) reasons.add(r.code);
          else reasons.add('effective');
          const label = [shape.name, head.name, viewMove.name, base.name].join(' | ');
          misses.push(judgeValidity(label, verdict, current));
        }
  t.diagnostic(`${misses.length} validity cases`);
  assert.deepEqual([...reasons].sort(), [
    'base_moved_in_view',
    'effective',
    'head_changed',
    'view_changed',
  ]);
  checkAll(misses);
});

// ---- Writes: rounds against store states ---------------------------------------------------------

interface Content {
  readonly config: EffectiveConfig;
  readonly input: (round: number) => VerdictInput;
}
const CONTENTS: Readonly<Record<string, Content>> = {
  'an approval over the standard view': {
    config: reviewConfig(),
    input: (round) => verdictInput({ round }),
  },
  'changes requested after a fallback, withheld view, non-strict read': {
    config: reviewConfig(),
    input: (round) =>
      chainedInput('sol', [modelSwitch('sol', 'astra')], {
        round,
        view: withheldView,
        readProfile: 'non-strict',
        job: {
          id: 'review-job.9',
          verdictLine: 'VERDICT: REQUEST_CHANGES',
          findings: { blocker: 1, major: 2, minor: 3 },
        },
      }),
  },
  'single-family mode after a billing switch': {
    config: singleFamilyConfig,
    input: (round) =>
      chainedInput('sol', [billingSwitch('sol')], { round, assigned: singleFamilyAssigned }),
  },
  'another role on astra in another repository': {
    config: auditConfig,
    input: (round) =>
      chainedInput('astra', [], {
        round,
        assigned: auditAssigned,
        repository: OTHER_REPOSITORY,
        pullRequest: 12,
      }),
  },
};

const ROUNDS = [1, 2, 3];
const nextRound = (round: number) => (round % ROUNDS.length) + 1;
const otherRepository = (record: Verdict) =>
  record.binding.repository === OTHER_REPOSITORY ? 'toy-org/toy-repo' : OTHER_REPOSITORY;
const otherRole = (record: Verdict) =>
  record.binding.assignment.role === 'review' ? 'audit' : 'review';

const STORE_STATES: Readonly<Record<string, (record: Verdict) => readonly Verdict[]>> = {
  'an empty store': () => [],
  'the same verdict': (record) => [record],
  'another verdict in the same round': (record) => [otherContent(record)],
  'the same content in the next round': (record) => [
    movedTo(record, { round: nextRound(record.binding.assignment.round) }),
  ],
  'every other round taken': (record) =>
    ROUNDS.filter((round) => round !== record.binding.assignment.round).map((round) =>
      movedTo(otherContent(record), { round }),
    ),
  'the same round of the next pull request': (record) => [
    movedTo(otherContent(record), { pullRequest: record.binding.pullRequest + 1 }),
  ],
  'the same round in another repository': (record) => [
    movedTo(otherContent(record), { repository: otherRepository(record) }),
  ],
  'the same round of another role': (record) => [
    movedTo(otherContent(record), { role: otherRole(record) }),
  ],
  'the same verdict and another in its round': (record) => [record, otherContent(record)],
  'two verdicts in one round of the next pull request': (record) => {
    const next = movedTo(record, { pullRequest: record.binding.pullRequest + 1 });
    return [next, otherContent(next)];
  },
};

test('writeVerdict matches the oracle for rounds 1 to 3 against every store state', async (t) => {
  const cases: WriteCase[] = [];
  for (const [contentName, content] of Object.entries(CONTENTS))
    for (const round of ROUNDS)
      for (const [stateName, state] of Object.entries(STORE_STATES)) {
        const input = content.input(round);
        const planted = state(expectedRecordOf(input));
        const label = `${contentName} | round ${round} | ${stateName}`;
        cases.push({ label, config: content.config, input, store: { planted, refusal: null } });
      }
  const judged = await judgeWrites(cases);
  const outcomes = new Set(judged.map(({ expected }) => codeOf(expected)));
  const repeated = judged.some(
    ({ expected }) => expected.status === 'written' && expected.repeated,
  );
  t.diagnostic(`${judged.length} round and store cases`);
  assert.deepEqual([...outcomes].sort(), ['round_taken', 'written']);
  assert.ok(repeated, 'the matrix never expects an idempotent write');
  checkAll(judged.map(({ miss }) => miss));
});

// ---- Writes: every refusal of the note and its twin --------------------------------------------

const RECORD_FAULTS: readonly (readonly [string, InputFields])[] = [
  ['round 0', { round: 0 }],
  ['round -1', { round: -1 }],
  ['round 1.5', { round: 1.5 }],
  ['round 2^53', { round: 2 ** 53 }],
  ['pull request 0', { pullRequest: 0 }],
  ['pull request -3', { pullRequest: -3 }],
  ['pull request 2.5', { pullRequest: 2.5 }],
  ['an empty repository', { repository: '' }],
  ['a repository with a space', { repository: 'toy org/toy-repo' }],
  ['a repository with a leading slash', { repository: '/toy-org/toy-repo' }],
  ['a repository with an empty segment', { repository: 'toy-org//toy-repo' }],
  ['a repository segment led by a dot', { repository: 'toy-org/.toy' }],
  ['a repository of 201 characters', { repository: 'a'.repeat(201) }],
  // Joined at run time, so the file's text holds no secret shape and the router's view releases it.
  ['a secret-shaped repository', { repository: ['toy-org/sk', 'abcdefghijklmnop1234'].join('-') }],
  ['a read profile outside the two', { readProfile: 'lax' as ReadProfile }],
];
const RECORD_TWINS: readonly (readonly [string, InputFields])[] = [
  ['round 2^53 - 1', { round: Number.MAX_SAFE_INTEGER }],
  ['pull request 2^53 - 1', { pullRequest: Number.MAX_SAFE_INTEGER }],
  ['a repository of 200 characters', { repository: 'a'.repeat(200) }],
  ['a one-segment repository', { repository: 'toy' }],
  ['a repository of every allowed character', { repository: 'A.b_c-9/Z-y.x_0' }],
];

const ALTERNATING = (count: number): Switch[] =>
  Array.from({ length: count }, (_, index) =>
    index % 2 === 0 ? modelSwitch('sol', 'astra') : modelSwitch('astra', 'sol'),
  );
const CHAINS: readonly (readonly [string, string, readonly Switch[]])[] = [
  ['sol without a switch', 'sol', []],
  ['sol to subscription billing', 'sol', [billingSwitch('sol')]],
  ['sol falls back to astra', 'sol', [modelSwitch('sol', 'astra')]],
  [
    'sol to subscription, then astra',
    'sol',
    [billingSwitch('sol'), modelSwitch('sol', 'astra', 'subscription', 'spending_limit')],
  ],
  ['astra without a switch', 'astra', []],
  [
    'a first switch that starts on subscription',
    'sol',
    [modelSwitch('sol', 'astra', 'subscription')],
  ],
  ['64 switches ending on sol', 'sol', ALTERNATING(64)],
  ['opus requested', 'opus', []],
  ['an unknown profile requested', 'nobody', []],
  ['opus requested, falls back to astra', 'opus', [modelSwitch('opus', 'astra')]],
  ['opus requested, falls back to fable', 'opus', [modelSwitch('opus', 'fable')]],
  ['sol falls back to opus', 'sol', [modelSwitch('sol', 'opus')]],
  ['sol falls back to the unlisted sol-high', 'sol', [modelSwitch('sol', 'sol-high')]],
  ['sol, astra, then opus', 'sol', [modelSwitch('sol', 'astra'), modelSwitch('astra', 'opus')]],
  ['a chain that starts elsewhere', 'sol', [modelSwitch('astra', 'sol')]],
  [
    'a broken link',
    'sol',
    [modelSwitch('sol', 'astra'), modelSwitch('sol', 'astra', 'subscription')],
  ],
  [
    'a link on the wrong billing',
    'sol',
    [billingSwitch('sol'), modelSwitch('sol', 'astra', 'api')],
  ],
  [
    'a billing switch that changes the profile',
    'sol',
    [{ ...billingSwitch('sol'), to: { profile: 'astra', billing: 'subscription' } }],
  ],
  ['opus requested over a chain that starts elsewhere', 'opus', [modelSwitch('sol', 'astra')]],
  ['65 switches', 'sol', ALTERNATING(65)],
  // The used-profile check passes these; the record forms refuse them.
  ['a billing switch back to api', 'sol', [billingSwitch('sol', 'subscription', 'api')]],
  ['a model switch to the same profile', 'sol', [modelSwitch('sol', 'sol')]],
  ['a switch for a rate limit', 'sol', [modelSwitch('sol', 'astra', 'api', 'rate_limited')]],
];

const EXTRA_OMISSION = {
  item: 'base:extra.ts',
  reason: 'excluded',
  requiredForOperation: false,
} as const;
const MISMATCHES: readonly (readonly [string, ReviewView, Patch])[] = [
  ['base of the assignment', view, patchAssigned(() => ({ base: OTHER_ID }))],
  ['base of the request binding', view, patchRequest(() => ({ base: OTHER_ID }))],
  ['base of the result binding', view, patchResult(() => ({ base: OTHER_ID }))],
  ['candidate of the assignment', view, patchAssigned(() => ({ candidate: otherCandidate }))],
  ['candidate of the request binding', view, patchRequest(() => ({ candidate: otherCandidate }))],
  ['candidate of the result binding', view, patchResult(() => ({ candidate: otherCandidate }))],
  [
    'view hash of the assignment',
    view,
    patchAssigned((a) => ({ view: { ...a.view, sha256: OTHER_DIGEST } })),
  ],
  ['view hash of the request binding', view, patchRequest(() => ({ viewSha256: OTHER_DIGEST }))],
  ['view hash of the result binding', view, patchResult(() => ({ viewSha256: OTHER_DIGEST }))],
  [
    'base and view hash of the request binding',
    view,
    patchRequest(() => ({ base: OTHER_ID, viewSha256: OTHER_DIGEST })),
  ],
  [
    'request hash of the request binding',
    view,
    patchRequest(() => ({ requestSha256: OTHER_DIGEST })),
  ],
  [
    'request hash of the result binding',
    view,
    patchResult(() => ({ requestSha256: OTHER_DIGEST })),
  ],
  ['diff of the assignment', view, patchAssigned(() => ({ diff: OTHER_DIGEST }))],
  ['diff of the result binding', view, patchResult(() => ({ diffSha256: OTHER_DIGEST }))],
  [
    'attachments of the request binding reversed',
    view,
    patchRequest((r) => ({ attachments: [...r.attachments].reverse() })),
  ],
  [
    'attachments of the result binding reversed',
    view,
    patchResult((b) => ({ attachments: [...b.attachments].reverse() })),
  ],
  [
    'attachments of the result binding short of one',
    view,
    patchResult((b) => ({ attachments: b.attachments.slice(1) })),
  ],
  [
    'attachments of the result binding with one more',
    view,
    patchResult((b) => ({ attachments: [...b.attachments, OTHER_DIGEST] })),
  ],
  [
    'omissions of the request binding with one more',
    view,
    patchRequest((r) => ({ omissions: [...r.omissions, EXTRA_OMISSION] })),
  ],
  [
    'omissions of the result binding with one more',
    view,
    patchResult((b) => ({ omissions: [...b.omissions, EXTRA_OMISSION] })),
  ],
  [
    'omissions of the result binding with another reason',
    withheldView,
    patchResult((b) => ({
      omissions: b.omissions.map((o, i) => (i === 0 ? { ...o, reason: 'redacted' } : o)),
    })),
  ],
  [
    'omissions of the result binding short of one',
    withheldView,
    patchResult((b) => ({ omissions: b.omissions.slice(1) })),
  ],
];
// Both sides agree: the record keeps the router's attachment order and sorts the omissions.
const AGREEING: readonly (readonly [string, ReviewView, Patch])[] = [
  [
    'attachments reversed on both sides',
    view,
    both(
      patchRequest((r) => ({ attachments: [...r.attachments].reverse() })),
      patchResult((b) => ({ attachments: [...b.attachments].reverse() })),
    ),
  ],
  [
    'one attachment twice on both sides',
    view,
    both(
      patchRequest((r) => ({ attachments: [r.attachments[0]!, ...r.attachments] })),
      patchResult((b) => ({ attachments: [b.attachments[0]!, ...b.attachments] })),
    ),
  ],
  [
    'omissions reversed on both sides',
    withheldView,
    both(
      patchRequest((r) => ({ omissions: [...r.omissions].reverse() })),
      patchResult((b) => ({ omissions: [...b.omissions].reverse() })),
    ),
  ],
];

const COLLIDING_REFS = (
  ref: string,
  namespace: string,
): readonly (readonly [string, RefChoice])[] => [
  ['the approval ref', { approvalRef: ref }],
  ['an approval ref inside', { approvalRef: `${ref}/old` }],
  ['the marker ref', { markerRef: ref }],
  ['a marker ref inside', { markerRef: `${ref}/x` }],
  ['the contract ref', { contractRef: ref }],
  ['a contract ref inside', { contractRef: `${ref}/v1` }],
  ['the observation namespace', { namespace }],
];
const STORE_KINDS: readonly (readonly [string, string])[] = [
  ['refs/temrax/verdicts', 'verdicts'],
  ['refs/temrax/results', 'results'],
  ['refs/temrax/acceptances', 'acceptances'],
  ['refs/temrax/decisions', 'decisions'],
];
const NEAR_REFS: readonly (readonly [string, RefChoice])[] = [
  ['an approval ref that only shares a prefix', { approvalRef: 'refs/temrax/verdictsx' }],
  ['an approval ref one letter short', { approvalRef: 'refs/temrax/verdict' }],
  ['a marker ref one letter short', { markerRef: 'refs/temrax/result' }],
  ['a contract ref in another root', { contractRef: 'refs/other/verdicts' }],
  ['an observation namespace one letter short', { namespace: 'decision' }],
];

function refusalCases(): WriteCase[] {
  const standard = reviewConfig();
  const cases: WriteCase[] = [
    { label: 'version 5', config: standard, input: verdictInput() },
    { label: 'version 4', config: configOf({ version: 4 }), input: verdictInput() },
    {
      label: 'version 4 with a colliding approval ref',
      config: configWith(4, { approvalRef: 'refs/temrax/verdicts' }),
      input: verdictInput(),
    },
  ];
  for (const [ref, namespace] of STORE_KINDS)
    for (const [name, refs] of COLLIDING_REFS(ref, namespace))
      cases.push({
        label: `${name} at ${ref}`,
        config: configWith(5, refs),
        input: verdictInput(),
      });
  const everyKind = {
    approvalRef: 'refs/temrax/verdicts',
    markerRef: 'refs/temrax/results/x',
    contractRef: 'refs/temrax/acceptances',
    namespace: 'decisions',
  };
  cases.push(
    {
      label: 'an approval ref and a namespace of two kinds',
      config: configWith(5, { approvalRef: 'refs/temrax/verdicts', namespace: 'decisions' }),
      input: verdictInput(),
    },
    { label: 'refs of every kind', config: configWith(5, everyKind), input: verdictInput() },
  );
  for (const [name, refs] of NEAR_REFS)
    cases.push({ label: name, config: configWith(5, refs), input: verdictInput() });

  const finished = verdictInput({ round: 2 });
  const jobs: readonly (readonly [string, Patch])[] = [
    ['a job blocked for a missing key', blocked('key_missing')],
    ['a job stopped at its deadline', blocked('deadline')],
    ['a job blocked before any binding', blocked('key_missing', false)],
    ['a finished role report', roleReport],
  ];
  for (const [name, patch] of jobs)
    cases.push({ label: name, config: standard, input: patch(finished) });

  for (const [name, source, patch] of [...MISMATCHES, ...AGREEING])
    cases.push({ label: name, config: standard, input: patch(verdictInput({ view: source })) });

  for (const [name, requested, switches] of CHAINS)
    cases.push({ label: name, config: standard, input: chainedInput(requested, switches) });

  for (const [name, fields] of [...RECORD_FAULTS, ...RECORD_TWINS])
    cases.push({ label: name, config: standard, input: verdictInput(fields) });

  const planted = [movedTo(BASE_RECORD, { round: 2 })];
  const stores: readonly (readonly [string, StorePlan])[] = [
    ['a broken store', refusing('store_broken')],
    ['a store that kept losing its compare-and-set', refusing('store_conflict')],
    ['a store whose Git failed', refusing('git_failed', null, null, planted)],
    ['an unreadable record', refusing('record_unreadable', SOME_DIGEST, 'invalid_document')],
    ['a record in a secret shape', refusing('record_unreadable', SOME_DIGEST, 'secret_value')],
    ['a record of version 2', refusing('record_unreadable', SOME_DIGEST, 'unsupported_version')],
    ['a record without canonical text', refusing('record_unreadable')],
  ];
  for (const [name, store] of stores)
    cases.push({ label: name, config: standard, input: verdictInput(), store });
  return cases;
}

test('writeVerdict matches the oracle on every refusal of the note and its twins', async (t) => {
  const judged = await judgeWrites(refusalCases());
  const outcomes = new Set(judged.map(({ expected }) => codeOf(expected)));
  const all: (VerdictRefusalCode | 'written')[] = [
    'binding_mismatch',
    'fallback_ineligible',
    'invalid_record',
    'job_not_finished',
    'ref_collision',
    'requested_ineligible',
    'review_unconfigured',
    'store_refused',
    'switch_chain_invalid',
    'written',
  ];
  t.diagnostic(`${judged.length} refusal and twin cases`);
  assert.deepEqual([...outcomes].sort(), all);
  checkAll(judged.map(({ miss }) => miss));
});

// ---- Writes: of several failing checks the earliest decides --------------------------------------

// A fault is the code its check gives, the check's place in the note's order, and a change that
// makes that check fail. A recipe applies a subset of them to one standard case.
interface Recipe {
  readonly version: 4 | 5;
  readonly colliding: boolean;
  readonly blocked: boolean;
  readonly mismatched: boolean;
  readonly ineligible: boolean;
  readonly roundZero: boolean;
  readonly store: 'empty' | 'round taken' | 'refusing';
}
const FAULTS: readonly (readonly [string, number, (recipe: Recipe) => Recipe])[] = [
  ['review_unconfigured', 1, (r) => ({ ...r, version: 4 })],
  ['ref_collision', 2, (r) => ({ ...r, colliding: true })],
  ['job_not_finished', 3, (r) => ({ ...r, blocked: true })],
  ['binding_mismatch', 4, (r) => ({ ...r, mismatched: true })],
  ['requested_ineligible', 5, (r) => ({ ...r, ineligible: true })],
  ['invalid_record', 6, (r) => ({ ...r, roundZero: true })],
];
const STORE_FAULTS = [
  ['round_taken', 'round taken'],
  ['store_refused', 'refusing'],
] as const;

function caseOf(recipe: Recipe, label: string): WriteCase {
  const refs = recipe.colliding ? { approvalRef: 'refs/temrax/verdicts' } : {};
  let input = chainedInput(recipe.ineligible ? 'opus' : 'sol', [], {
    round: recipe.roundZero ? 0 : 1,
  });
  if (recipe.blocked) input = blocked('key_missing')(input);
  if (recipe.mismatched) input = patchAssigned(() => ({ diff: OTHER_DIGEST }))(input);
  const store: StorePlan =
    recipe.store === 'refusing'
      ? refusing('git_failed')
      : {
          planted: recipe.store === 'round taken' ? [otherContent(BASE_RECORD)] : [],
          refusal: null,
        };
  return { label, config: configWith(recipe.version, refs), input, store };
}

test('of several failing checks the earliest in the note decides, for every fault subset', async (t) => {
  const start: Recipe = {
    version: 5,
    colliding: false,
    blocked: false,
    mismatched: false,
    ineligible: false,
    roundZero: false,
    store: 'empty',
  };
  const cases: WriteCase[] = [];
  const earliest: string[] = [];
  for (let mask = 0; mask < 2 ** FAULTS.length; mask += 1)
    for (const storeFault of [null, ...STORE_FAULTS]) {
      const applied = FAULTS.filter((_, index) => (mask & (1 << index)) !== 0);
      const recipe = applied.reduce(
        (r, [, , apply]) => apply(r),
        storeFault === null ? start : { ...start, store: storeFault[1] },
      );
      const codes = [
        ...applied.map(([code, rank]) => [code, rank] as const),
        ...(storeFault === null ? [] : [[storeFault[0], 7] as const]),
      ].sort((a, b) => a[1] - b[1]);
      const label = codes.map(([code]) => code).join(' + ') || 'no fault';
      earliest.push(codes[0]?.[0] ?? 'written');
      cases.push(caseOf(recipe, label));
    }
  const judged = await judgeWrites(cases);
  const oracleMisses = judged
    .map(({ expected }, index) => [codeOf(expected), earliest[index], cases[index]!.label])
    .filter(([oracle, first]) => oracle !== first)
    .map(([oracle, , label]) => `${label}: the oracle gives ${oracle}`);
  t.diagnostic(`${judged.length} fault subsets`);
  assert.deepEqual(oracleMisses, []);
  checkAll(judged.map(({ miss }) => miss));
});

// The writer never stores two verdicts in one round, but anyone with access to the ref can: the
// round is then taken by another digest, whichever of the two sorts first in the store.
test('a verdict stored beside a planted second one in its round is refused in either digest order', async () => {
  const misses = new Map<boolean, Judged>();
  // The result digest also depends on the findings. Swap the complete records.
  const candidate = (minor: number) => {
    const input = verdictInput({ job: { findings: { blocker: 0, major: 0, minor } } });
    return { input, record: expectedRecordOf(input) };
  };
  const first = candidate(1);
  const second = candidate(2);
  for (const [{ input, record }, other] of [
    [first, second.record],
    [second, first.record],
  ] as const) {
    const storedFirst = digestOf(record) < digestOf(other);
    const label = `the written verdict sorts ${storedFirst ? 'before' : 'after'} the planted one`;
    const planted = [record, other];
    const { miss } = await judgeWrite({
      label,
      config: reviewConfig(),
      input,
      store: { planted, refusal: null },
    });
    misses.set(storedFirst, miss);
  }
  assert.equal(misses.size, 2, 'no pair in each digest order');
  checkAll([...misses.values()]);
});

// ---- Writes in sequence --------------------------------------------------------------------------

test('a job that did not finish writes nothing and leaves its round free for a later finished job', async () => {
  const store = memoryStore();
  const finished = verdictInput({ round: 2 });
  const stopped = blocked('key_missing')(finished);
  const first = await writeVerdict(store, stopped, reviewConfig());
  assert.equal(first.status === 'refused' && first.reason.code, 'job_not_finished');
  assert.equal(store.moves, 0);
  assert.deepEqual(await store.list(), []);
  const second = await writeVerdict(store, finished, reviewConfig());
  const expected = expectedRecordOf(finished);
  assert.equal(second.status, 'written');
  assert.equal(second.status === 'written' && second.repeated, false);
  assert.equal(second.status === 'written' && second.digest, digestOf(expected));
  assert.equal(store.moves, 1);
});

test('the same content again is idempotent, other content in its round is refused, the next round is free', async () => {
  const store = memoryStore();
  const config = reviewConfig();
  const approval = verdictInput({ round: 1 });
  const changes = {
    verdictLine: 'VERDICT: REQUEST_CHANGES',
    findings: { blocker: 1, major: 0, minor: 0 },
  } as const;
  const first = await writeVerdict(store, approval, config);
  const again = await writeVerdict(store, approval, config);
  const other = await writeVerdict(store, verdictInput({ round: 1, job: changes }), config);
  const next = await writeVerdict(store, verdictInput({ round: 2, job: changes }), config);
  assert.ok(first.status === 'written' && !first.repeated);
  assert.ok(again.status === 'written' && again.repeated && again.digest === first.digest);
  assert.equal(other.status === 'refused' && other.reason.code, 'round_taken');
  assert.ok(other.status === 'refused' && tokensOf(other.reason.detail).has(first.digest));
  assert.ok(next.status === 'written' && !next.repeated);
  assert.equal(store.moves, 2);
  const read = await readVerdicts(store, { repository: 'toy-org/toy-repo', pullRequest: 7 });
  assert.deepEqual(read.status === 'read' && read.verdicts.map((entry) => entry.digest), [
    first.digest,
    next.digest,
  ]);
});

// ---- Reads -------------------------------------------------------------------------------------

const READ_REPOSITORIES = ['toy-org/toy-repo', OTHER_REPOSITORY];
const READ_PULL_REQUESTS = [7, 8];
// In code-unit order: review < review-b < review2 < review_b; rounds 1 < 2 < 10 by number.
const READ_ROLES = ['review_b', 'review', 'audit', 'review2', 'review-b'];
const READ_ROUNDS = [10, 1, 2];
const POOL: readonly Verdict[] = READ_REPOSITORIES.flatMap((repository) =>
  READ_PULL_REQUESTS.flatMap((pullRequest) =>
    READ_ROLES.flatMap((role) =>
      READ_ROUNDS.map((round) =>
        frozen(movedTo(BASE_RECORD, { repository, pullRequest, role, round })),
      ),
    ),
  ),
);
const QUERIES: readonly ReviewedPullRequest[] = [
  { repository: 'toy-org/toy-repo', pullRequest: 7 },
  { repository: 'toy-org/toy-repo', pullRequest: 8 },
  { repository: OTHER_REPOSITORY, pullRequest: 7 },
  { repository: 'toy-org/toy-repo', pullRequest: 9 },
];
const STORE_COUNT = 30;
/** A fixed spread of about two in five pool records, different for each store number. */
const chosen = (store: number) => POOL.filter((_, index) => (index * 7 + store * 13) % 5 < 2);

test('readVerdicts matches the oracle on filters, order, round conflicts and store refusals', async (t) => {
  const plans: (readonly [string, StorePlan])[] = [['an empty store', EMPTY]];
  for (let number = 0; number < STORE_COUNT; number += 1) {
    const records = chosen(number);
    plans.push([`store ${number}`, { planted: records, refusal: null }]);
    const twin = otherContent(records[(number * 7) % records.length]!, 40 + number);
    plans.push([
      `store ${number} with a second verdict in a taken round`,
      { planted: [...records, twin], refusal: null },
    ]);
  }
  plans.push(
    ['a broken store', refusing('store_broken', null, null, POOL.slice(0, 3))],
    ['a store that kept losing its compare-and-set', refusing('store_conflict')],
    ['a store whose Git failed', refusing('git_failed')],
    ['an unreadable record', refusing('record_unreadable', SOME_DIGEST, 'invalid_json')],
    ['a record in a secret shape', refusing('record_unreadable', SOME_DIGEST, 'secret_value')],
  );
  const misses: Judged[] = [];
  const outcomes = new Set<string>();
  for (const [name, plan] of plans)
    for (const query of QUERIES) {
      const label = `${name} | ${query.repository}#${query.pullRequest}`;
      const { expected, miss } = await judgeRead(label, plan, query);
      outcomes.add(
        expected.status === 'read' ? `read ${expected.verdicts.length > 0}` : expected.code,
      );
      misses.push(miss);
    }
  t.diagnostic(`${misses.length} read cases`);
  assert.deepEqual([...outcomes].sort(), [
    'read false',
    'read true',
    'round_conflict',
    'store_refused',
  ]);
  checkAll(misses);
});

test('the base decides which import edits matter across roles and whether the rules moved', async () => {
  const objects = memoryObjects();
  const file = 'src/main.ts';
  const helper = 'lib/helper.ts';
  const other = 'lib/other.ts';
  const before = { [file]: 'old', [helper]: 'first', [other]: 'first' };
  const patch = { [file]: "import '../lib/helper.ts'; import '../lib/other.ts';" };
  const security = { exclude: [], secretPatterns: [] };
  const view = (files: typeof before, exclude: string[] = []) =>
    buildView({
      objects,
      security: { ...security, exclude },
      base: objects.commit(files),
      candidate: objects.commit({ ...files, ...patch }),
    });
  const original = await view(before);
  const current = await view({ ...before, [helper]: 'second', [other]: 'second' });
  const contract = contractHead();
  const role = 'review';
  const legacy = storedVerdict({ role, base: original.base, head: original.candidate });
  const views =
    (prior: ReviewView, incoming: ReviewView) =>
    async ({ base, head }: { base: string; head: string }) => {
      const review = base === prior.base && head === prior.candidate ? prior : incoming;
      return { sha256: review.sha256, paths: [], review };
    };
  for (const [paths, expected] of [
    [['unrelated.ts'], []],
    [[helper], [helper]],
    [['LIB/helper.ts'], [helper]],
    [['lib./helper.ts'], [helper]],
    [['LIB/'], [helper, other]],
    ['repository', [helper, other]],
  ] as const) {
    const required = [
      { role, paths: [file] },
      { role: 'second-review', paths },
    ];
    const config = gateConfig({ version: 8, required });
    const record: Verdict = {
      ...legacy,
      schemaVersion: 4,
      team: null,
      toolRevision: '1.0.0',
      contentKey: contentKey(reviewContent(original, config, role, contract), legacy.profile.used),
    };
    assert.deepEqual(
      record.contentKey.imports.map((unit) => unit.path),
      [helper, other],
    );
    // A withheld directory is a single unit. It must still bind a protected child.
    if (paths !== 'repository') {
      const hidden = await view(before, ['lib']);
      const next = await view({ ...before, [helper]: 'second' }, ['lib']);
      const key = contentKey(reviewContent(hidden, config, role, contract), legacy.profile.used);
      assert.deepEqual(
        key.imports.map((unit) => unit.path),
        ['lib/'],
      );
      const answer = await recordValidity(
        { ...record, contentKey: key },
        { base: next.base, head: next.candidate },
        {
          content: { config, contract, configAt: async () => config },
          viewOf: views(hidden, next),
          changes: async () => assert.fail('unexpected pair fallback'),
        },
      );
      assert.equal(answer.status, expected.length ? 'stale' : 'effective');
    }
    const check = (configAt: (base: string) => Promise<typeof config>) =>
      recordValidity(
        record,
        { base: current.base, head: current.candidate },
        {
          content: { config, contract, configAt },
          viewOf: views(original, current),
          changes: async () => assert.fail('unexpected legacy comparison'),
        },
      );
    const answer = await check(async (base) => {
      assert.equal(base, original.base);
      return config;
    });
    assert.equal(answer.status, expected.length ? 'stale' : 'effective');
    if (answer.status === 'stale') assert.deepEqual(answer.delta.paths, expected);
    if (!expected.length) {
      // Older records must first match the original release and still bind every import.
      const historical = { sha256: original.sha256, paths: [helper, other, file] };
      const old = storedVerdict({
        role,
        base: original.base,
        head: original.candidate,
        view: historical,
      });
      assert.ok(old.schemaVersion < 4);
      for (const attestation of [
        { schemaVersion: 1, team: null },
        { schemaVersion: 2, team: { account: 'member' } },
        { schemaVersion: 3, team: { account: 'member' } },
      ] as const) {
        const compare = (next: typeof current) =>
          recordValidity(
            { ...old, ...attestation },
            { base: next.base, head: next.candidate },
            {
              content: { config, contract, configAt: async () => config },
              viewOf: async (pair) =>
                pair.head === original.candidate
                  ? { ...historical, review: original }
                  : { sha256: current.sha256, paths: [], review: current },
              changes: async () => assert.fail('unexpected pair fallback'),
            },
          );
        assert.equal((await compare(original)).status, 'effective');
        const previous = await compare(current);
        assert.equal(previous.status, 'stale');
        if (previous.status === 'stale') assert.deepEqual(previous.delta.paths, [helper, other]);
      }
      const withQa = gateConfig({
        version: 8,
        required,
        extra: { qa: { required: [{ role: 'qa', paths: ['tests/'] }] } },
      });
      assert.equal((await check(async () => withQa)).status, 'stale');
      // The author reverted the judged file while the order and required set both moved.
      const reverted = await buildView({
        objects,
        security,
        base: current.base,
        candidate: objects.commit({
          ...before,
          [helper]: 'second',
          [other]: 'second',
          'note.md': 'new',
        }),
      });
      const result = await recordValidity(
        record,
        { base: reverted.base, head: reverted.candidate },
        {
          content: {
            config,
            configAt: async () => withQa,
            contract: { ...contract, criteria: [] },
          },
          viewOf: views(original, reverted),
          changes: async () => assert.fail('unexpected legacy comparison'),
        },
      );
      assert.equal(result.status, 'stale');
      assert.deepEqual(
        result.reasons.map((reason) => reason.code),
        ['head_changed', 'view_changed', 'base_moved_in_view'],
      );
      assert.deepEqual(result.delta.paths, [file]);
      assert.equal(
        (
          await check(async () => {
            throw new Error('missing old configuration');
          })
        ).status,
        'unknown',
      );
    }
  }
});

// Keep the original pair matrix for the historical reader. Exercise the content
// matrix through the public validity reader, on objects with independently varied IDs.
test('270 content cases across role scopes, Git movement and readability', async () => {
  const db = memoryObjects();
  const code = 'src/a.ts',
    hidden = 'src/hidden.ts',
    dep = 'src/lib.ts';
  const body = "import './lib.ts';";
  const before = { [code]: 'old', [hidden]: 'first', [dep]: 'lib', 'src/b.ts': 'sibling' };
  const rules = { exclude: [hidden], secretPatterns: [] };
  const original = await buildView({
    objects: db,
    base: db.commit(before),
    candidate: db.commit({ ...before, [code]: body, [hidden]: 'second' }),
    security: rules,
  });
  const order = contractHead();
  const reword = (id: string) =>
    db.put('commit', Buffer.concat([db.store.get(id)!.bytes, Buffer.from('another message')]));
  let count = 0;
  for (const column of [1, 2, 3] as const) {
    const role = column === 3 ? 'second-review' : 'review';
    const config = gateConfig({
      required: [{ role, paths: column === 2 ? 'repository' : ['src/'] }],
    });
    const legacy = storedVerdict({ role, base: original.base, head: original.candidate });
    const record: Verdict = {
      ...legacy,
      schemaVersion: 4,
      team: null,
      toolRevision: '1.0.0',
      contentKey: contentKey(reviewContent(original, config, role, order), legacy.profile.used),
    };
    for (const row of creditByChange) {
      const [factor] = row;
      const left = { ...before };
      if (factor === 'base') left[code] = 'prior';
      if (factor === 'neighbour') left['src/b.ts'] = 'different';
      if (factor === 'direct import') left[dep] = 'different';
      const right: Record<string, FileSpec> = { ...left, [code]: body, [hidden]: 'second' };
      if (factor === 'rename') {
        delete right[code];
        right['src/renamed.ts'] = body;
      }
      if (factor === 'candidate') right[code] = 'other';
      if (factor === 'executable') right[code] = { executable: body };
      if (factor === 'withheld') right[hidden] = 'third';
      if (factor === 'documentation') right['docs/help.md'] = 'new';
      if (factor === 'test') right['test/a.test.ts'] = 'new';
      const security = factor === 'rules' ? { ...rules, exclude: [hidden, 'unused'] } : rules;
      const contract = { ...order };
      if (factor === 'label') contract.package = 'relabeled';
      if (factor === 'scope') contract.scope = ['src/'];
      if (factor === 'criteria') contract.criteria = [];
      const current =
        factor === 'profile'
          ? { ...config, models: config.models.map((m) => ({ ...m, effort: 'low' as const })) }
          : config;
      for (const move of ['none', 'head', 'both']) {
        const base = move === 'both' ? reword(db.commit(left)) : db.commit(left);
        const head = move === 'none' ? db.commit(right) : reword(db.commit(right));
        if (move !== 'none') assert.notEqual(head, original.candidate);
        if (move === 'both') assert.notEqual(base, original.base);
        for (const readable of [true, false]) {
          const result = await recordValidity(
            record,
            { base, head },
            {
              content: { config: current, configAt: async () => config, contract },
              viewOf: async (pair) => {
                if (!readable) throw new Error('missing input');
                const review = await buildView({
                  objects: db,
                  base: pair.base,
                  candidate: pair.head,
                  security,
                });
                return { sha256: review.sha256, paths: [], review };
              },
              changes: async () => assert.fail('an old commit is not needed'),
            },
          );
          assert.equal(
            result.status,
            expectedCredit(row, column, readable),
            JSON.stringify({ factor, column, move, readable }),
          );
          count++;
        }
      }
    }
  }
  assert.equal(count, 270);
});
