// Counter-test of the merge step of `temrax gate` (`docs/design/gate-command.md`, "Evidence": "An
// oracle written by a separate author from this note decides the merge step ... independently").
// It enumerates the scenario space up to the note's three judgements, drives `runMergeStep` with
// stubs of the adapter, the composition and the tips, and compares each run with the oracle of
// `support/merge-step-oracle.ts`, which was written from the note alone. The decided answers carry
// real decision records and reports of `@temrax/gate`. No repository is involved.
import assert from 'node:assert/strict';
import test from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import type {
  MergeRequest,
  MergeResult,
  PullRequest,
  RefusalReason,
  ReviewReport,
} from '@temrax/core/vcs';
import { decisionRecord, diffDigest, renderGateReport } from '@temrax/gate';
import type { GateAnswer, Judgement, Subject } from '@temrax/gate';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { VerifyRefusal, sha256 } from '@temrax/verify';
import { JUDGEMENTS, runMergeStep } from '../src/gate-merge.ts';
import type { MergeStep } from '../src/gate-merge.ts';
import {
  MOST_JUDGEMENTS,
  ScenarioTooShort,
  effectLevelOf,
  expectedRun,
} from './support/merge-step-oracle.ts';
import type {
  AnswerSpec,
  Decision,
  Expected,
  JudgementSpec,
  MergeSpec,
  ReportSpec,
  Scenario,
  TipsSpec,
} from './support/merge-step-oracle.ts';

const objectId = (seed: string) => sha256(seed).slice(0, 40);

const SUBJECT: Subject = {
  repository: 'example-org/example-repo',
  pullRequest: 7,
  base: objectId('invented base'),
  head: objectId('invented head'),
  tree: objectId('invented merge tree'),
};
const PULL: PullRequest = {
  version: 1,
  id: SUBJECT.pullRequest,
  base: SUBJECT.base,
  head: SUBJECT.head,
  state: 'ready',
};

// ---------------------------------------------------------------------------------------------
// The composition's answers: real decision records, one per judgement and decision, so the digest
// of every report names the judgement it belongs to.

function judgementOf(n: number, open: boolean): Judgement {
  return {
    open,
    required: { assignments: [{ role: 'review', paths: true, tags: [] }], acceptances: [] },
    counted: { verdicts: [sha256(`invented verdict ${n}`)], results: [], acceptances: [] },
    verify: open ? sha256('invented green record') : null,
    disclosures: [],
    reasons: open ? [] : [{ code: 'verify_missing', role: null, surface: null, record: null }],
  };
}

const answers = new Map<string, GateAnswer>();

function answerOf(n: number, spec: AnswerSpec): GateAnswer {
  const key = spec.status === 'refused' ? `${n}:refused` : `${n}:${spec.decision}:${spec.current}`;
  const known = answers.get(key);
  if (known !== undefined) return known;
  let answer: GateAnswer;
  if (spec.status === 'refused') {
    answer = {
      status: 'refused',
      reason: { code: 'store_refused', detail: { reason: 'invalid_record', judgement: n } },
    };
  } else {
    const open = spec.decision === 'merge' || spec.decision === 'would-merge';
    const judgement = judgementOf(n, open);
    const decision = decisionRecord({
      judgement,
      effectLevel: effectLevelOf(spec.decision),
      subject: SUBJECT,
      inputs: {
        contract: sha256('invented contract head'),
        configuration: sha256('invented base configuration'),
        diff: diffDigest(['src/a.ts']),
      },
    });
    assert.equal(decision.decision, spec.decision, 'the fixture builds the decision it names');
    const digest = governanceRecordDigest(decision);
    answer = {
      status: 'decided',
      decision,
      digest,
      repeated: false,
      current: spec.current,
      judgement,
      report: renderGateReport(decision, digest),
    };
  }
  answers.set(key, answer);
  return answer;
}

// ---------------------------------------------------------------------------------------------
// One run: the stubs answer per scenario and record every call in order.

const REFS = ['verdicts', 'results', 'acceptances', 'contracts'];

type Event =
  | { readonly kind: 'tips' }
  | { readonly kind: 'tips-failed' }
  | { readonly kind: 'judge'; readonly n: number }
  | { readonly kind: 'report'; readonly id: number; readonly report: ReviewReport }
  | { readonly kind: 'merge'; readonly request: MergeRequest };

interface Observed {
  readonly run: Record<string, unknown> | undefined;
  readonly thrown: unknown;
  readonly events: readonly Event[];
  readonly answers: readonly GateAnswer[];
  readonly mergeResult: MergeResult | null;
}

function mergeResultOf(spec: MergeSpec): MergeResult | null {
  if (spec.kind === 'refused') return null;
  return {
    outcome: spec.kind,
    pull: { ...PULL, state: spec.kind === 'merged' ? 'merged' : 'queued' },
  };
}

async function drive(scenario: Scenario): Promise<Observed> {
  const events: Event[] = [];
  const given: GateAnswer[] = [];
  const state = REFS.map(() => 0);
  const mergeResult = mergeResultOf(scenario.merge);
  let judged = 0;
  const step: MergeStep = {
    pull: PULL,
    vcs: {
      async report(id, report) {
        events.push({ kind: 'report', id, report });
        if (scenario.report.kind === 'refused') throw new AdapterRefusal(scenario.report.reason);
        return { repeated: scenario.report.kind === 'repeated' };
      },
      async merge(request) {
        events.push({ kind: 'merge', request });
        if (scenario.merge.kind === 'refused') throw new AdapterRefusal(scenario.merge.reason);
        return mergeResult!;
      },
    },
    async tips() {
      const failing =
        judged === 0
          ? scenario.judgements[0]?.tips === 'unreadable-before'
          : scenario.judgements[judged - 1]?.tips === 'unreadable-after';
      if (failing) {
        events.push({ kind: 'tips-failed' });
        throw new VerifyRefusal('governance_store_broken');
      }
      events.push({ kind: 'tips' });
      return REFS.map((ref, index) => `${ref}@${state[index]}`);
    },
    async judge() {
      judged += 1;
      events.push({ kind: 'judge', n: judged });
      const spec = scenario.judgements[judged - 1];
      if (spec === undefined) throw new Error(`judged beyond the scenario: judgement ${judged}`);
      // A move after this judgement: each judgement moves another ref, the first the last one.
      if (spec.tips === 'moved') {
        const index = (REFS.length - judged) % REFS.length;
        state[index] = (state[index] ?? 0) + 1;
      }
      const answer = answerOf(judged, spec.answer);
      given.push(answer);
      return answer;
    },
  };
  try {
    const run = await runMergeStep(step);
    return {
      run: run as unknown as Record<string, unknown>,
      thrown: undefined,
      events,
      answers: given,
      mergeResult,
    };
  } catch (error) {
    return { run: undefined, thrown: error, events, answers: given, mergeResult };
  }
}

// ---------------------------------------------------------------------------------------------
// The comparison of one run with the oracle's expectation.

function differences(scenario: Scenario, observed: Observed, expected: Expected): string[] {
  const found: string[] = [];
  const { events, answers: given, run, thrown } = observed;
  const judges = events.filter((event) => event.kind === 'judge').length;
  if (judges !== expected.judgements)
    found.push(`judged ${judges} times, expected ${expected.judgements}`);

  // Reports: which judgement's report, in order, each for the subject's head.
  const reports = events.flatMap((event) => (event.kind === 'report' ? [event] : []));
  const reportedJudgements = reports.map((event) => {
    const index = given.findIndex(
      (answer) => answer.status === 'decided' && answer.digest === event.report.record,
    );
    return index === -1 ? 0 : index + 1;
  });
  if (JSON.stringify(reportedJudgements) !== JSON.stringify(expected.reports))
    found.push(
      `reported judgements ${JSON.stringify(reportedJudgements)}, expected ${JSON.stringify(expected.reports)}`,
    );
  for (const [index, event] of reports.entries()) {
    const answer = given[(reportedJudgements[index] ?? 0) - 1];
    if (answer === undefined || answer.status !== 'decided') continue;
    if (event.id !== PULL.id) found.push(`report ${index + 1} for request ${event.id}`);
    if (event.report.head !== SUBJECT.head) found.push(`report ${index + 1} for another head`);
    if (event.report.body !== renderGateReport(answer.decision, answer.digest))
      found.push(`report ${index + 1} is not the decision's rendered report`);
  }

  // The merge: once, with the decision record's base, head and tree, or not at all.
  const merges = events.flatMap((event) => (event.kind === 'merge' ? [event.request] : []));
  if (expected.merge === null) {
    if (merges.length > 0) found.push(`merge called ${merges.length} times, expected never`);
  } else if (merges.length !== 1) {
    found.push(`merge called ${merges.length} times, expected once`);
  } else {
    const request = merges[0]!;
    const wanted = expected.merge;
    if (
      request.id !== wanted.id ||
      request.base !== wanted.base ||
      request.head !== wanted.head ||
      request.tree !== wanted.tree
    )
      found.push(`merge request ${JSON.stringify(request)}, expected ${JSON.stringify(wanted)}`);
  }

  // The order: a tips read (T0, which may fail) before every judgement; the report, then a tips
  // read that answers, right before the merge.
  let readSinceJudge = false;
  let readSinceReport = false;
  for (const event of events) {
    if (event.kind === 'tips' || event.kind === 'tips-failed') {
      readSinceJudge = true;
      if (event.kind === 'tips') readSinceReport = true;
    } else if (event.kind === 'judge') {
      if (!readSinceJudge) found.push(`judgement ${event.n} without a tips read before it`);
      readSinceJudge = false;
      readSinceReport = false;
    } else if (event.kind === 'report') readSinceReport = false;
    else if (event.kind === 'merge') {
      if (!readSinceReport) found.push('merge without a tips read after the report');
    }
  }
  const lastReport = events.findLastIndex((event) => event.kind === 'report');
  const firstMerge = events.findIndex((event) => event.kind === 'merge');
  if (firstMerge !== -1 && lastReport > firstMerge) found.push('a report after the merge');

  if (thrown !== undefined || run === undefined) {
    found.push(`the run threw ${thrown instanceof Error ? thrown.name : String(thrown)}`);
    return found;
  }
  if (run['outcome'] !== expected.outcome)
    found.push(`outcome ${String(run['outcome'])}, expected ${expected.outcome}`);
  if (run['exit'] !== expected.exit)
    found.push(`exit ${String(run['exit'])}, expected ${expected.exit}`);
  if (run['judgements'] !== expected.judgements)
    found.push(`judgements ${String(run['judgements'])}, expected ${expected.judgements}`);

  if (expected.outcome === 'refused') {
    const answer = given[expected.judgements - 1];
    if (run['answer'] !== undefined) found.push('a refused run carries an answer');
    if (answer?.status === 'refused' && !isDeepEqual(run['reason'], answer.reason))
      found.push(`reason ${JSON.stringify(run['reason'])}, expected the composition's`);
    if (run['report'] !== undefined) found.push('a refused run carries a report status');
    if (run['merge'] !== undefined) found.push('a refused run carries a merge answer');
  } else {
    const answer = given[expected.final - 1];
    if (!isDeepEqual(run['answer'], answer))
      found.push(`the run's answer is not that of judgement ${expected.final}`);
  }
  // "that line carries the last decision and no report status" for `not_current`.
  if (!isDeepEqual(run['report'], expected.report ?? undefined))
    found.push(
      `report status ${JSON.stringify(run['report'])}, expected ${JSON.stringify(expected.report)}`,
    );
  if (expected.outcome === 'merged' || expected.outcome === 'enqueued') {
    if (!isDeepEqual(run['merge'], observed.mergeResult))
      found.push(`merge answer ${JSON.stringify(run['merge'])}, expected the adapter's`);
  }
  if (expected.outcome === 'merge_refused' && scenario.merge.kind === 'refused') {
    if (run['reason'] !== scenario.merge.reason)
      found.push(`reason ${JSON.stringify(run['reason'])}, expected ${scenario.merge.reason}`);
  }
  return found;
}

function isDeepEqual(actual: unknown, expected: unknown): boolean {
  try {
    assert.deepStrictEqual(actual, expected);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// The scenario space.

const DECISIONS: readonly Decision[] = ['merge', 'block', 'would-merge', 'would-block'];
const ANSWERS: readonly AnswerSpec[] = [
  { status: 'refused' },
  ...DECISIONS.flatMap((decision) =>
    [true, false].map((current) => ({ status: 'decided' as const, decision, current })),
  ),
];
const FIRST_TIPS: readonly TipsSpec[] = [
  'steady',
  'moved',
  'unreadable-before',
  'unreadable-after',
];
const LATER_TIPS: readonly TipsSpec[] = ['steady', 'moved', 'unreadable-after'];

const scenarioOf = (
  judgements: readonly JudgementSpec[],
  report: ReportSpec,
  merge: MergeSpec,
): Scenario => ({
  subject: {
    pullRequest: SUBJECT.pullRequest,
    base: SUBJECT.base,
    head: SUBJECT.head,
    tree: SUBJECT.tree,
  },
  judgements,
  report,
  merge,
});

/** Whether the oracle judges again after `sequence`; an accepted report continues the furthest. */
function judgesAgain(sequence: readonly JudgementSpec[]): boolean {
  try {
    expectedRun(scenarioOf(sequence, { kind: 'accepted' }, { kind: 'merged' }));
    return false;
  } catch (error) {
    if (error instanceof ScenarioTooShort) return true;
    throw error;
  }
}

/** Every sequence of judgements up to the note's most, continued wherever the run judges again. */
function* sequences(prefix: readonly JudgementSpec[] = []): Generator<readonly JudgementSpec[]> {
  const n = prefix.length + 1;
  for (const answer of ANSWERS)
    for (const tips of n === 1 ? FIRST_TIPS : LATER_TIPS) {
      const sequence = [...prefix, { answer, tips }];
      if (judgesAgain(sequence)) yield* sequences(sequence);
      else yield sequence;
    }
}

const REFUSAL_REASONS: readonly RefusalReason[] = [
  'invalid_input',
  'invalid_repository',
  'invalid_record',
  'missing_pr',
  'unknown_state',
  'duplicate_id',
  'wrong_state',
  'base_mismatch',
  'head_mismatch',
  'tree_mismatch',
  'stale_base',
  'non_fast_forward',
  'concurrent_edit',
];
const REPORTS: readonly ReportSpec[] = [
  { kind: 'accepted' },
  { kind: 'repeated' },
  { kind: 'refused', reason: 'head_mismatch' },
];
const MERGES: readonly MergeSpec[] = [
  { kind: 'merged' },
  { kind: 'enqueued' },
  ...REFUSAL_REASONS.map((reason) => ({ kind: 'refused' as const, reason })),
];

const SEQUENCES = [...sequences()];

const label = (scenario: Scenario) =>
  [
    ...scenario.judgements.map((spec, index) => {
      const answer =
        spec.answer.status === 'refused'
          ? 'refused'
          : `${spec.answer.decision}${spec.answer.current ? '' : ' not current'}`;
      return `J${index + 1} ${answer}, tips ${spec.tips}`;
    }),
    `report ${scenario.report.kind === 'refused' ? `refused ${scenario.report.reason}` : scenario.report.kind}`,
    `merge ${scenario.merge.kind === 'refused' ? `refused ${scenario.merge.reason}` : scenario.merge.kind}`,
  ].join(' | ');

let compared = 0;

test('the merge step judges at most three times', () => {
  assert.equal(JUDGEMENTS, MOST_JUDGEMENTS);
});

test('the scenario space holds every judgement sequence the note allows', () => {
  // The first judgement: 36 cases, 7 of them judged again (`merge` not current with any tips, or
  // current with T0 failed, moved or failed before the merge). The second: 27 cases each, 5 judged
  // again after a readable T0, 6 after a failed one (2 of the 7 leave the next T0 unreadable).
  // So 29 + (5 × 22 + 2 × 21) + (5 × 5 + 2 × 6) × 27 = 29 + 152 + 999.
  assert.equal(SEQUENCES.length, 1180);
});

for (const report of REPORTS)
  for (const merge of MERGES) {
    const group = `report ${report.kind === 'refused' ? 'refused' : report.kind}, merge ${merge.kind === 'refused' ? `refused ${merge.reason}` : merge.kind}`;
    test(`the merge step follows the note: ${group}`, async () => {
      const mismatches: string[] = [];
      for (const judgements of SEQUENCES) {
        const scenario = scenarioOf(judgements, report, merge);
        const observed = await drive(scenario);
        compared += 1;
        const found = differences(scenario, observed, expectedRun(scenario));
        if (found.length > 0) mismatches.push(`${label(scenario)}\n    ${found.join('; ')}`);
      }
      assert.equal(
        mismatches.length,
        0,
        `${mismatches.length} of ${SEQUENCES.length} scenarios differ from the note:\n` +
          mismatches.slice(0, 20).join('\n'),
      );
    });
  }

test('every scenario was compared', (t) => {
  t.diagnostic(`scenarios compared: ${compared}`);
  assert.equal(compared, SEQUENCES.length * REPORTS.length * MERGES.length);
});
