// Counter-test of the review command's pure parts: generated matrices of verdict lines, finding
// counts, fix levels, read profiles, allowances, role-result states, block reasons, effect levels
// and round plans run the implementation against an oracle written from
// docs/design/review-command.md alone. Every case runs; a test fails with the list of the cases
// where the implementation and the oracle disagree.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { buildView, changedItems, objectId, viewItems } from '@temrax/router';
import type { GitObject, ReviewView } from '@temrax/router';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import {
  domainAnswer,
  planRound,
  readProfileStanding,
  recordReasons,
  verdictOutcome,
} from '../src/index.ts';
import {
  expectDomainAnswer,
  expectOutcome,
  expectPlan,
  expectRecordReasons,
  expectStanding,
  sortedUnique,
} from './support/review-command-oracle.ts';
import type {
  DomainBlockCode,
  EffectLevel,
  NewestFacts,
  ReadProfile,
  RoleState,
  Severity,
  VerdictLine,
  ViewItemFacts,
} from './support/review-command-oracle.ts';
import { exampleResult, exampleVerdict, resultWith, verdictWith } from './support/records.ts';
import { view } from './support/world.ts';

type PlanInput = Parameters<typeof planRound>[0];

const SEVERITIES: readonly Severity[] = ['blocker', 'major', 'minor'];
const VERDICT_LINES: readonly VerdictLine[] = ['VERDICT: APPROVE', 'VERDICT: REQUEST_CHANGES'];
const READ_PROFILES: readonly ReadProfile[] = ['strict', 'non-strict'];
const ALLOWANCES: readonly boolean[] = [true, false];
const EFFECT_LEVELS: readonly EffectLevel[] = ['observing', 'required'];
const ROLE_STATES: readonly RoleState[] = ['finished', 'owner_needed', 'blocked'];
const OPERATIONS: readonly ('qa' | 'role')[] = ['qa', 'role'];
const BLOCK_CODES: readonly DomainBlockCode[] = [
  'changes_required',
  'state_owner_needed',
  'state_blocked',
  'non_strict_unaccepted',
  'rounds_exhausted',
];
// Finding counts per severity: none, one and more than one.
const FINDING_COUNTS = [0, 1, 2, 3];
const ROUND_LIMITS = [1, 2, 3, 4];
const SHORT_CHECKS: readonly boolean[] = [true, false];

// Shared inputs are frozen: a function that changes its input fails instead of skewing later
// cases.
function frozen<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) frozen(child);
  }
  return value;
}

/** Every non-empty subset of the severities, in their fixed order. */
function fixLevelSets(): Severity[][] {
  const sets: Severity[][] = [];
  for (let mask = 1; mask < 1 << SEVERITIES.length; mask += 1) {
    sets.push(SEVERITIES.filter((_, index) => (mask & (1 << index)) !== 0));
  }
  return sets;
}

function findingCounts(): Record<Severity, number>[] {
  return FINDING_COUNTS.flatMap((blocker) =>
    FINDING_COUNTS.flatMap((major) => FINDING_COUNTS.map((minor) => ({ blocker, major, minor }))),
  );
}

/** Every list of up to `length` codes, with repeats and in every order. */
function codeLists(length: number): DomainBlockCode[][] {
  if (length === 0) return [[]];
  const shorter = codeLists(length - 1);
  const longest = shorter.filter((list) => list.length === length - 1);
  return [...shorter, ...longest.flatMap((list) => BLOCK_CODES.map((code) => [...list, code]))];
}

interface Disagreement {
  readonly case: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

class Comparison {
  readonly disagreements: Disagreement[] = [];
  cases = 0;

  compare(label: string, expected: unknown, actual: unknown): void {
    this.cases += 1;
    if (!isDeepStrictEqual(actual, expected)) {
      this.disagreements.push({ case: label, expected, actual });
    }
  }

  assertAgreement(context: TestContext): void {
    context.diagnostic(`${this.cases} cases, ${this.disagreements.length} disagreements`);
    const shown = this.disagreements.slice(0, 60).map((entry) => JSON.stringify(entry));
    assert.equal(
      this.disagreements.length,
      0,
      `${this.disagreements.length} of ${this.cases} cases disagree:\n${shown.join('\n')}`,
    );
    assert.ok(this.cases > 0, 'the matrix ran no case');
  }
}

/** The implementation's answer, or the error it threw, so that every case of a matrix runs. */
function answerOf(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

// The note fixes no order for one record's reasons; the comparison is on the sorted list, so a
// duplicate still shows.
function sortedReasons(answer: unknown): unknown {
  return Array.isArray(answer) ? [...(answer as string[])].sort() : answer;
}

const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');

// --- Records -----------------------------------------------------------------------------------

// Every verdict line, finding counts and read profile, then the schema's example itself.
const verdicts: readonly Verdict[] = [
  ...VERDICT_LINES.flatMap((verdictLine) =>
    findingCounts().flatMap((findings) =>
      READ_PROFILES.map((readProfile) =>
        frozen(verdictWith({ verdictLine, findings, readProfile })),
      ),
    ),
  ),
  frozen(exampleVerdict),
];

// Every state, operation and read profile, then the schema's example itself.
const results: readonly RoleResult[] = [
  ...ROLE_STATES.flatMap((state) =>
    OPERATIONS.flatMap((operation) =>
      READ_PROFILES.map((readProfile) => frozen(resultWith({ state, operation, readProfile }))),
    ),
  ),
  frozen(exampleResult),
];

const describeVerdict = (verdict: Verdict) =>
  `${verdict.verdictLine} findings=${JSON.stringify(verdict.findings)} read=${verdict.readProfile}`;

// --- Views ---------------------------------------------------------------------------------------

const security = {
  exclude: [],
  secretPatterns: [],
  readProfile: { denyPaths: [], allowedTools: [] },
};

// A second view that also holds a file both sides keep unchanged, so that a delta path can name a
// view item that is no changed item.
async function viewWithUnchangedFile(): Promise<ReviewView> {
  const objects = new Map<string, GitObject>();
  const put = (type: string, content: Uint8Array) => {
    const id = objectId(type, content, 40);
    objects.set(id, { type, bytes: content });
    return id;
  };
  const commit = (files: Readonly<Record<string, string>>) => {
    const entries = Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, text]) =>
        Buffer.concat([
          Buffer.from(`100644 ${name}\0`),
          Buffer.from(put('blob', new Uint8Array(Buffer.from(text, 'utf8'))), 'hex'),
        ]),
      );
    const tree = put('tree', Buffer.concat(entries));
    return put(
      'commit',
      new Uint8Array(
        Buffer.from(
          `tree ${tree}\nauthor A <a@example.invalid> 0 +0000\ncommitter A <a@example.invalid> 0 +0000\n\nm\n`,
        ),
      ),
    );
  };
  const base = commit({
    'kept.ts': 'export const kept = 1;\n',
    'old.ts': 'a\n',
    'same.ts': 'unchanged\n',
  });
  const candidate = commit({
    'kept.ts': 'export const kept = 2;\n',
    'new.ts': 'b\n',
    'same.ts': 'unchanged\n',
  });
  const read = async (id: string) => {
    const object = objects.get(id);
    if (!object) throw new Error(`missing object ${id}`);
    return object;
  };
  return buildView({ objects: { read }, base, candidate, security });
}

const viewWithUnchanged = await viewWithUnchangedFile();

// The items of a view, read from its shape as the note describes them: changed units on each side
// where they exist, and every released file and omission.
function itemFactsOf(reviewView: ReviewView): ViewItemFacts {
  const sides = ['base', 'candidate'] as const;
  return {
    changedItems: reviewView.changes.flatMap((change) =>
      sides.filter((side) => change[side] !== null).map((side) => `${side}:${change.path}`),
    ),
    viewItems: [
      ...sides.flatMap((side) => reviewView.files[side].map((file) => `${side}:${file.path}`)),
      ...reviewView.omissions.map((omission) => omission.item),
    ],
  };
}

const views: readonly { readonly name: string; readonly view: ReviewView }[] = [
  { name: 'world', view },
  { name: 'with-unchanged', view: viewWithUnchanged },
];

// Delta path sets: in the view on both sides, on one side, out of the view, mixed, empty, and a
// name that is only a prefix of a view path.
const DELTA_PATH_SETS: readonly (readonly string[])[] = [
  [],
  ['kept.ts'],
  ['old.ts'],
  ['new.ts'],
  ['gone.ts'],
  ['dir/gone.ts', 'gone.ts'],
  ['gone.ts', 'kept.ts'],
  ['new.ts', 'old.ts'],
  ['kept.ts', 'new.ts', 'old.ts'],
  ['gone.ts', 'new.ts', 'zz.ts'],
  ['same.ts'],
  ['kept.ts', 'same.ts'],
  ['gone.ts', 'same.ts'],
  ['kept'],
];

// --- Tests ---------------------------------------------------------------------------------------

test('the view items of the world view are the four changed items the note names', () => {
  const facts = itemFactsOf(view);
  const expected = ['base:kept.ts', 'base:old.ts', 'candidate:kept.ts', 'candidate:new.ts'];
  assert.deepEqual(sortedUnique(facts.changedItems), expected);
  assert.deepEqual(sortedUnique(facts.viewItems), expected);
  for (const { view: reviewView } of views) {
    const own = itemFactsOf(reviewView);
    assert.deepEqual(sortedUnique(own.changedItems), sortedUnique(changedItems(reviewView)));
    assert.deepEqual(sortedUnique(own.viewItems), sortedUnique(viewItems(reviewView)));
  }
  assert.deepEqual(sortedUnique(itemFactsOf(viewWithUnchanged).viewItems), [
    'base:kept.ts',
    'base:old.ts',
    'base:same.ts',
    'candidate:kept.ts',
    'candidate:new.ts',
    'candidate:same.ts',
  ]);
});

test('the outcome and the fix count agree over verdict lines, finding counts and fix levels', (context) => {
  const comparison = new Comparison();
  for (const verdict of verdicts.filter((each) => each.readProfile === 'strict')) {
    for (const fixLevels of fixLevelSets()) {
      comparison.compare(
        `${describeVerdict(verdict)} fixLevels=${fixLevels.join(',')}`,
        expectOutcome(verdict, fixLevels),
        answerOf(() => verdictOutcome(verdict, frozen([...fixLevels]))),
      );
    }
  }
  comparison.assertAgreement(context);
});

test('the read-profile standing agrees over read profiles and the allowance', (context) => {
  const comparison = new Comparison();
  for (const readProfile of READ_PROFILES) {
    for (const acceptNonStrict of ALLOWANCES) {
      comparison.compare(
        `read=${readProfile} acceptNonStrict=${acceptNonStrict}`,
        expectStanding(readProfile, acceptNonStrict),
        answerOf(() => readProfileStanding(readProfile, frozen({ acceptNonStrict }))),
      );
    }
  }
  comparison.assertAgreement(context);
});

test('the reasons of a verdict agree over line, counts, read profile, fix levels and allowance', (context) => {
  const comparison = new Comparison();
  for (const verdict of verdicts) {
    for (const fixLevels of fixLevelSets()) {
      for (const acceptNonStrict of ALLOWANCES) {
        const settings = frozen({ fixLevels: [...fixLevels], acceptNonStrict });
        comparison.compare(
          `${describeVerdict(verdict)} fixLevels=${fixLevels.join(',')} acceptNonStrict=${acceptNonStrict}`,
          expectRecordReasons({ ...verdict, kind: 'verdict' }, settings),
          sortedReasons(answerOf(() => recordReasons(verdict, settings))),
        );
      }
    }
  }
  comparison.assertAgreement(context);
});

test('the reasons of a role result agree over state, operation, read profile and allowance', (context) => {
  const comparison = new Comparison();
  for (const result of results) {
    for (const fixLevels of fixLevelSets()) {
      for (const acceptNonStrict of ALLOWANCES) {
        const settings = frozen({ fixLevels: [...fixLevels], acceptNonStrict });
        comparison.compare(
          `state=${result.state} operation=${result.operation} read=${result.readProfile} fixLevels=${fixLevels.join(',')} acceptNonStrict=${acceptNonStrict}`,
          expectRecordReasons({ ...result, kind: 'role-result' }, settings),
          sortedReasons(answerOf(() => recordReasons(result, settings))),
        );
      }
    }
  }
  comparison.assertAgreement(context);
});

test('the domain answer agrees over reason lists and effect levels', (context) => {
  const comparison = new Comparison();
  const lists = [...codeLists(3), [...BLOCK_CODES].reverse(), [...BLOCK_CODES, ...BLOCK_CODES]];
  for (const reasons of lists) {
    for (const effectLevel of EFFECT_LEVELS) {
      comparison.compare(
        `reasons=${reasons.join(',')} effectLevel=${effectLevel}`,
        expectDomainAnswer(reasons, effectLevel),
        answerOf(() => domainAnswer(frozen([...reasons]), effectLevel)),
      );
    }
  }
  comparison.assertAgreement(context);
});

// The newest record of the role: none, effective in several rounds, or stale in several rounds
// with each delta path set.
function newestRecords(): (NewestFacts | null)[] {
  const effective = [1, 2, 3, 4, 5].map((round): NewestFacts => ({
    round,
    digest: digestOf(`effective ${round}`),
    validity: { status: 'effective' },
  }));
  const stale = [1, 2, 3, 4].flatMap((round) =>
    DELTA_PATH_SETS.map((deltaPaths): NewestFacts => ({
      round,
      digest: digestOf(`stale ${round} ${deltaPaths.join(',')}`),
      validity: { status: 'stale', deltaPaths },
    })),
  );
  return [null, ...effective, ...stale];
}

function planInputOf(
  newest: NewestFacts | null,
  reviewView: ReviewView,
  rounds: number,
  shortCheck: boolean,
): PlanInput {
  const record =
    newest === null
      ? null
      : {
          round: newest.round,
          digest: newest.digest,
          validity:
            newest.validity.status === 'effective'
              ? ({ status: 'effective' } as const)
              : ({
                  status: 'stale',
                  delta: { paths: [...newest.validity.deltaPaths] },
                } as const),
        };
  return { newest: frozen(record), view: reviewView, rounds, shortCheck };
}

function describeNewest(newest: NewestFacts | null): string {
  if (newest === null) return 'newest=none';
  const validity =
    newest.validity.status === 'effective'
      ? 'effective'
      : `stale delta=[${newest.validity.deltaPaths.join(',')}]`;
  return `newest=round ${newest.round} ${validity}`;
}

interface PlanCase {
  readonly label: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

// Every plan case runs once; the tests below compare parts of the same answers, so that a
// disagreement on the scope stays apart from one on the plan's `delta` and `shortCheck` fields,
// which the note's paragraph on the plan of a round fixes (see the oracle).
const planCases: readonly PlanCase[] = views.flatMap(({ name, view: reviewView }) => {
  const itemFacts = itemFactsOf(reviewView);
  return newestRecords().flatMap((newest) =>
    ROUND_LIMITS.flatMap((rounds) =>
      SHORT_CHECKS.map((shortCheck) => ({
        label: `view=${name} ${describeNewest(newest)} rounds=${rounds} shortCheck=${shortCheck}`,
        expected: expectPlan({
          newest,
          units: (newest?.round ?? 0) + 1,
          view: itemFacts,
          rounds,
          shortCheck,
        }),
        actual: answerOf(() => planRound(planInputOf(newest, reviewView, rounds, shortCheck))),
      })),
    ),
  );
});

const isReviewPlan = (plan: unknown): plan is Record<string, unknown> =>
  typeof plan === 'object' && plan !== null && (plan as { status?: unknown }).status === 'review';

// A plan without its `delta` and `shortCheck` fields: the status, the round, the scope, the
// exhausted detail and any other field.
function withoutDeltaFields(plan: unknown): unknown {
  if (!isReviewPlan(plan)) return plan;
  const { delta: _delta, shortCheck: _shortCheck, ...rest } = plan;
  return rest;
}

function comparePlanField(read: (plan: Record<string, unknown>) => unknown): Comparison {
  const comparison = new Comparison();
  for (const { label, expected, actual } of planCases) {
    if (isReviewPlan(expected) && isReviewPlan(actual)) {
      comparison.compare(label, read(expected), read(actual));
    }
  }
  return comparison;
}

test('the round plan agrees on status, round, scope and exhaustion over the plan matrix', (context) => {
  const comparison = new Comparison();
  for (const { label, expected, actual } of planCases) {
    comparison.compare(label, withoutDeltaFields(expected), withoutDeltaFields(actual));
  }
  comparison.assertAgreement(context);
});

test('the round plan agrees on its delta field over the plan matrix', (context) => {
  comparePlanField((plan) => plan['delta']).assertAgreement(context);
});

test('the round plan agrees on its shortCheck field over the plan matrix', (context) => {
  comparePlanField((plan) => plan['shortCheck']).assertAgreement(context);
});
