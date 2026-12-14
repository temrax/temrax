// Counter-test of the queue run (`docs/design/queue-gate.md`, "The queue run of temrax gate"): an
// oracle written by a separate author from the design note alone decides every scenario of the
// run's steps and every path set of the change's classes; the implementation must agree on each.
// The run's own reads are scripted here, so the scenarios cover the steps' order, the outcome, the
// reported decision and the rounds, not Git; the Git-backed reads are covered in
// `queue-run-subject.test.ts`, `queue-run-decision.test.ts` and `queue-run-records.test.ts`.
// Commits, entries and paths are invented.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigRefusal } from '@temrax/core/config';
import type { GateDecision } from '@temrax/schema/governance';
import { ruleKindOf } from '@temrax/verify';
import type { GateAnswer } from '../src/compose.ts';
import { classifyChange } from '../src/content.ts';
import type { PublishedAnswer, PublishedTip } from '../src/published.ts';
import {
  queueRunWith,
  QueueRunSeamRefusal,
  type EntryRead,
  type QueueRunAnswer,
  type QueueRunInput,
  type QueueRunReads,
} from '../src/queue-run.ts';
import {
  expectedChange,
  expectedQueueRun,
  type QueueScenario,
  type RequiredPaths,
  type ScenarioRead,
  type ScenarioRound,
} from './support/queue-run-oracle.ts';
import { configOf, projectText } from './support/world.ts';
import { resolveConfig } from '@temrax/core/config';

const B = 'b'.repeat(40);
const Q = 'c'.repeat(40);
const H = 'a'.repeat(40);
const X = 'd'.repeat(40);
const T = 'e'.repeat(40);
const T2 = 'f'.repeat(40);
const ENTRY = 'MQE_lQDOExample0000000001';
const ENFORCING = ['scripts/ci/'];
const REQUIRED = [{ role: 'review', paths: ['src/'] }];
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
const config = configOf({
  required: REQUIRED,
  gateEffect: 'required',
  extra: { operation: teamProject.operation, delivery: teamProject.delivery },
});
// A version-5 configuration whose contract store collides with a governance ref: no published refs.
const colliding = resolveConfig({
  project: projectText({
    required: REQUIRED,
    extra: { evidence: { git: { contractRef: 'refs/temrax/choices' } } },
  }),
});
const CHANGED: Readonly<Record<QueueScenario['kind'], readonly string[]>> = {
  none: ['docs/a.md'],
  product: ['src/a.ts'],
  rule: ['scripts/ci/a.ts'],
  mixed: ['scripts/ci/a.ts', 'src/a.ts'],
};
const TIPS: readonly PublishedTip[] = [{ ref: 'refs/temrax/verdicts', commit: '1'.repeat(40) }];
const MOVED: readonly PublishedTip[] = [{ ref: 'refs/temrax/verdicts', commit: '2'.repeat(40) }];

function entryRead(read: ScenarioRead): EntryRead {
  if (read.outcome === 'current')
    return { outcome: 'current', entry: { entry: ENTRY, pull: 7, head: H } };
  return read;
}

function decided(round: number, decision: GateDecision['decision']): GateAnswer {
  return {
    status: 'decided',
    decision: { decision } as GateDecision,
    digest: `round-${round}`,
    repeated: false,
    current: true,
    judgement: {} as never,
    report: '',
  };
}

/** The run of `scenario` over scripted reads and seams. */
function runOf(scenario: QueueScenario): Promise<QueueRunAnswer> {
  let round = 0;
  const script = () => scenario.rounds[round - 1]!;
  const seam = (code: string) => {
    throw new QueueRunSeamRefusal(code);
  };
  const reads: QueueRunReads = {
    commit: async (revision) => {
      if (revision === Q) return scenario.commits === 'group_missing' ? null : Q;
      if (revision === B) return scenario.commits === 'base_missing' ? null : B;
      if (revision === `${Q}^1`) return { base: B, none: null, two: B, other: X }[scenario.parents];
      if (revision === `${Q}^2`) return scenario.parents === 'two' ? X : null;
      if (revision === H) return scenario.headFetch === 'missing' ? null : H;
      return null;
    },
    tree: async () => T,
    configuration: async () => {
      if (scenario.configuration === 'refused')
        throw new ConfigRefusal('invalid_document', 'project');
      return scenario.refs === 'refused' ? colliding : config;
    },
    changed: async () => [...CHANGED[scenario.kind]],
    check: async (): Promise<PublishedAnswer> =>
      script().check === 'refused'
        ? {
            status: 'refused',
            reason: { code: 'store_refused', ref: 'refs/temrax/verdicts', detail: {} },
          }
        : { status: 'checked', tips: TIPS, counts: {} },
    choices: async () => (script().choice === 'present' ? ['9'.repeat(64)] : []),
    judge: async () => {
      const { gate } = script();
      if (gate === 'refused')
        return { status: 'refused', reason: { code: 'git_failed', detail: {} } };
      return decided(round, gate === 'open' ? 'would-merge' : 'would-block');
    },
  };
  const input: QueueRunInput = {
    git: { repository: '/unused', git: '/unused' },
    repository: 'temrax/demo',
    base: B,
    group: Q,
    enforcing: ENFORCING,
    entry: async (expected) => entryRead(expected === undefined ? scenario.first : scenario.last),
    fetchCommit: async (commit) => {
      // A group commit that does not arrive: the fetch refuses, or (for the base) Git lacks it.
      if (commit === Q && scenario.commits === 'group_missing') seam('fetch_failed');
      if (commit === H && scenario.headFetch === 'refused') seam('fetch_failed');
    },
    mergeTree: async () => {
      if (scenario.merge === 'refused') seam('git_failed');
      if (scenario.merge === 'conflict') return { conflict: true };
      return { tree: scenario.merge === 'same' ? T : T2 };
    },
    fetchRecords: async () => {
      round += 1;
      const { fetch } = script();
      if (fetch === 'remote_moved') seam('remote_moved');
      if (fetch === 'refused') seam('listing_unreadable');
      return TIPS;
    },
    listRecords: async () => {
      const { listing } = script();
      if (listing === 'refused') seam('listing_unreadable');
      return listing === 'same' ? TIPS : MOVED;
    },
    viewOf: async () => {
      throw new Error('no view is built: the judgement is scripted');
    },
  };
  return queueRunWith(input, reads);
}

/** The implementation's answer in the oracle's terms. */
function observed(answer: QueueRunAnswer) {
  return {
    outcome: answer.outcome,
    reasons: answer.reasons.map((reason) =>
      reason.code.startsWith('entry_') && reason.code !== 'entry_landed'
        ? `${reason.code}/${String(reason.detail.read)}`
        : reason.code,
    ),
    decision:
      answer.decision === null ? null : Number(answer.decision.digest.replace('round-', '')),
    judgements: answer.judgements,
  };
}

const okRound: ScenarioRound = {
  fetch: 'ok',
  check: 'ok',
  choice: 'present',
  gate: 'closed',
  listing: 'same',
};

function* allRounds(): Generator<ScenarioRound> {
  for (const fetch of ['ok', 'remote_moved', 'refused'] as const)
    for (const check of ['ok', 'refused'] as const)
      for (const choice of ['present', 'absent'] as const)
        for (const gate of ['open', 'closed', 'refused'] as const)
          for (const listing of ['same', 'moved', 'refused'] as const)
            yield { fetch, check, choice, gate, listing };
}

/** The rounds that let the run judge again: a fetch that saw the remote move, or moved tips. */
const continuing: readonly ScenarioRound[] = [
  { ...okRound, fetch: 'remote_moved' },
  { ...okRound, gate: 'open', listing: 'moved' },
  { ...okRound, gate: 'closed', listing: 'moved' },
];

function* roundScripts(): Generator<QueueScenario['rounds']> {
  for (const first of allRounds()) yield [first, okRound, okRound];
  for (const first of continuing) for (const second of allRounds()) yield [first, second, okRound];
  for (const first of continuing)
    for (const second of continuing) for (const third of allRounds()) yield [first, second, third];
}

const firstReads: readonly ScenarioRead[] = [
  { outcome: 'current' },
  { outcome: 'stale', reason: 'entry_missing' },
  { outcome: 'stale', reason: 'landed' },
  { outcome: 'refused', reason: 'group_not_single' },
  { outcome: 'unreadable', code: 'platform_unavailable' },
];
const lastReads: readonly ScenarioRead[] = [
  { outcome: 'current' },
  { outcome: 'stale', reason: 'landed' },
  { outcome: 'stale', reason: 'head_moved' },
  { outcome: 'refused', reason: 'base_mismatch' },
  { outcome: 'unreadable', code: 'invalid_record' },
];
const kinds = ['none', 'product', 'rule', 'mixed'] as const;

function* scenarios(): Generator<QueueScenario> {
  // Every combination of the steps before the judgement, with one plain round script.
  for (const commits of ['present', 'group_missing', 'base_missing'] as const)
    for (const parents of ['base', 'none', 'two', 'other'] as const)
      for (const first of firstReads)
        for (const headFetch of ['ok', 'refused', 'missing'] as const)
          for (const merge of ['same', 'differs', 'conflict', 'refused'] as const)
            for (const configuration of ['ok', 'refused'] as const)
              for (const kind of kinds)
                for (const refs of ['ok', 'refused'] as const)
                  for (const last of lastReads)
                    yield {
                      commits,
                      parents,
                      first,
                      headFetch,
                      merge,
                      configuration,
                      kind,
                      refs,
                      rounds: [okRound, okRound, okRound],
                      last,
                    };
  // Every round script for a subject that reaches the judgement.
  for (const rounds of roundScripts())
    for (const kind of kinds)
      for (const last of lastReads)
        yield {
          commits: 'present',
          parents: 'base',
          first: { outcome: 'current' },
          headFetch: 'ok',
          merge: 'same',
          configuration: 'ok',
          kind,
          refs: 'ok',
          rounds,
          last,
        };
}

test('the queue run agrees with the independent oracle on every scenario of its steps', async () => {
  let count = 0;
  const differences: string[] = [];
  for (const scenario of scenarios()) {
    count += 1;
    const actual = observed(await runOf(scenario));
    const expected = expectedQueueRun(scenario);
    try {
      assert.deepEqual(actual, {
        outcome: expected.outcome,
        reasons: [...expected.reasons],
        decision: expected.decision,
        judgements: expected.judgements,
      });
    } catch {
      if (differences.length < 20) differences.push(JSON.stringify({ scenario, actual, expected }));
    }
  }
  assert.deepEqual(differences, [], `${differences.length} differences in ${count} scenarios`);
  assert.ok(count > 70_000, String(count));
});

/** Paths for the change's classes: rule paths, enforcing paths, folded forms, product, neutral. */
const POOL = [
  'temrax.pin.json',
  'docs/AGENTS.md',
  'scripts/ci/gate.ts',
  'Scripts/CI./plan.ts',
  'scripts/ci',
  'scripts/pinned-gate.ts',
  'scripts/pinned-gate.tsx',
  'src/a.ts',
  'tests/a.test.ts',
  'docs/a.md',
  'scripts/other.ts',
];
const ENFORCING_LISTS: readonly (readonly string[])[] = [
  [],
  ['scripts/ci/', 'scripts/pinned-gate.ts'],
  ['scripts/', 'docs/a.md'],
];
const REQUIRED_LISTS: readonly { role: string; paths: 'repository' | string[] }[][] = [
  [{ role: 'review', paths: ['scripts/', 'src/'] }],
  [{ role: 'review', paths: 'repository' }],
  [
    { role: 'qa', paths: ['tests/'] },
    { role: 'review', paths: ['Src/A.ts', 'scripts/pinned-gate.ts'] },
  ],
];

test("the change's classes agree with the independent oracle on every subset of a path pool", () => {
  const isRulePath = (path: string) => ruleKindOf(path) !== null;
  let count = 0;
  const differences: string[] = [];
  for (const required of REQUIRED_LISTS) {
    const configured = configOf({ required });
    const paths: readonly RequiredPaths[] = required.map((entry) => entry.paths);
    for (const enforcing of ENFORCING_LISTS)
      for (let mask = 0; mask < 1 << POOL.length; mask += 1) {
        const changed = POOL.filter((_, index) => (mask & (1 << index)) !== 0).sort();
        count += 1;
        const actual = classifyChange(changed, configured, enforcing);
        const expected = expectedChange(changed, paths, enforcing, isRulePath);
        try {
          assert.deepEqual(actual, {
            kind: expected.kind,
            rule: [...expected.rule],
            product: [...expected.product],
          });
        } catch {
          if (differences.length < 20)
            differences.push(JSON.stringify({ changed, required, enforcing, actual, expected }));
        }
      }
  }
  assert.deepEqual(differences, [], `${differences.length} differences in ${count} path sets`);
});
