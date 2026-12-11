// Row M7.7a: the preliminary judgement's table, its answer, the queue gate's stage, and
// `judgePreliminary` beside `judgeGate` on one world: the same judgement, nothing written.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EffectiveConfig } from '@temrax/core/config';
import { gitGovernanceStore, refTips } from '@temrax/verify';
import {
  judgeGate,
  judgePreliminary,
  preliminaryAnswer,
  queueGateStage,
  reasonClass,
  reasonClasses,
  reasonCodes,
  snapshotRefs,
  type GateReason,
  type PreliminaryJudged,
} from '../src/index.ts';
import { fixedWorld } from './support/fixed-world.ts';
import { configOf } from './support/world.ts';

const reason = (code: string, role: string | null = null): GateReason =>
  ({ code, role, surface: null, record: null }) as GateReason;

const judged = (...reasons: GateReason[]): PreliminaryJudged => ({
  status: 'judged',
  subject: {
    repository: 'temrax/demo',
    pullRequest: 7,
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    tree: 'c'.repeat(40),
  },
  judgement: {
    open: reasons.length === 0,
    required: { assignments: [], acceptances: [] } as never,
    counted: { verdicts: [], results: [], acceptances: [] },
    verify: null,
    disclosures: [],
    reasons,
  },
  unknownValidity: [],
});

test('the table names every reason code of the gate and nothing else, in both directions', () => {
  assert.deepEqual(Object.keys(reasonClasses).sort(), [...reasonCodes].sort());
  const pending = Object.entries(reasonClasses)
    .filter(([, value]) => value === 'pending')
    .map(([code]) => code)
    .sort();
  assert.deepEqual(pending, ['verify_missing', 'verify_observing']);
  // A stale or mismatched green record stops; a code outside the table stops.
  assert.equal(reasonClass('verify_stale'), 'stop');
  assert.equal(reasonClass('verify_contract_mismatch'), 'stop');
  assert.equal(reasonClass('a_code_of_tomorrow'), 'stop');
  assert.equal(reasonClass('scope_exceeded'), 'stop');
  assert.equal(reasonClass('__proto__'), 'stop');
});

test('only pending reasons and no path outside the scope are evidence_pending; any stop stops', () => {
  assert.deepEqual(preliminaryAnswer(judged(), []), {
    state: 'evidence_pending',
    reasons: [],
    pending: [],
  });
  const missing = reason('verify_missing');
  assert.deepEqual(preliminaryAnswer(judged(missing), []), {
    state: 'evidence_pending',
    reasons: [],
    pending: [missing],
  });
  // The twin: one stop reason beside it.
  const first = reason('first_review_missing', 'second-review');
  const stale = reason('verify_stale');
  assert.deepEqual(preliminaryAnswer(judged(first, missing, stale), []), {
    state: 'stopped',
    reasons: [first, stale],
    pending: [missing],
  });
});

test('paths outside the scope stop as scope_exceeded, sorted and unique, after the gate reasons', () => {
  const missing = reason('verify_missing');
  const outside = ['ui/b.ts', 'docs/a.md', 'ui/b.ts'];
  assert.deepEqual(preliminaryAnswer(judged(missing), outside), {
    state: 'stopped',
    reasons: [{ code: 'scope_exceeded', paths: ['docs/a.md', 'ui/b.ts'] }],
    pending: [missing],
  });
  const kinds = reason('kinds_mixed', 'review');
  const answer = preliminaryAnswer(judged(kinds, missing), ['x.ts']);
  assert.equal(answer.state, 'stopped');
  if (answer.state !== 'stopped') return;
  assert.deepEqual(
    answer.reasons.map((entry) => entry.code),
    ['kinds_mixed', 'scope_exceeded'],
  );
});

test('a judgement that could not be made is refused with its code and detail', () => {
  assert.deepEqual(
    preliminaryAnswer(
      { status: 'refused', reason: { code: 'store_refused', detail: { store: 'verdicts' } } },
      ['ignored.ts'],
    ),
    { state: 'refused', refusal: { code: 'store_refused', detail: { store: 'verdicts' } } },
  );
});

const withStages = (...stages: string[]): EffectiveConfig => {
  const base = configOf();
  return {
    ...base,
    delivery: {
      stages: stages.map((stage, index) => ({
        component: index % 2 === 0 ? 'queue-gate' : 'gate',
        stage,
        date: '2026-12-11',
        evidence: 'docs/delivery/self-hosting.md',
        decision: 'an invented decision',
      })),
    },
  } as EffectiveConfig;
};

test("the queue gate's stage is the last queue-gate record: absent, observing or required; any other refuses", () => {
  assert.deepEqual(queueGateStage(configOf()), { status: 'read', stage: 'absent' });
  assert.deepEqual(queueGateStage(withStages('observing')), { status: 'read', stage: 'observing' });
  assert.deepEqual(queueGateStage(withStages('required')), { status: 'read', stage: 'required' });
  // The last queue-gate record wins; the gate's own record in between is not read.
  assert.deepEqual(queueGateStage(withStages('observing', 'required', 'required')), {
    status: 'read',
    stage: 'required',
  });
  for (const stage of ['built', 'accepted', 'suspended'])
    assert.deepEqual(queueGateStage(withStages('observing', 'observing', stage)), {
      status: 'refused',
      stage,
    });
});

test('judgePreliminary judges as judgeGate does on one world and writes nothing', async (t) => {
  const world = await fixedWorld();
  t.after(world.remove);
  const git = world.repository.git;
  const refs = [...snapshotRefs(configOf()), 'refs/temrax/decisions'];
  const before = await refTips(git, refs);
  const allBefore = world.repository.run('for-each-ref', '--format=%(refname) %(objectname)');
  const preliminary = await judgePreliminary(world.input);
  assert.equal(preliminary.status, 'judged', JSON.stringify(preliminary));
  assert.deepEqual(await refTips(git, refs), before);
  assert.equal(
    world.repository.run('for-each-ref', '--format=%(refname) %(objectname)'),
    allBefore,
  );
  assert.deepEqual(await gitGovernanceStore(git, 'gate-decision').list(), []);
  // The same world through judgeGate: the same judgement.
  const decided = await judgeGate(world.input);
  assert.equal(decided.status, 'decided');
  if (preliminary.status !== 'judged' || decided.status !== 'decided') return;
  assert.deepEqual(preliminary.judgement, decided.judgement);
  assert.equal(preliminary.subject.tree, decided.decision.subject.tree);
  // A green record or recheck sources in the input are not read: verify stays missing.
  const green = await judgePreliminary({ ...world.input, green: 'f'.repeat(64) });
  assert.equal(green.status, 'judged');
  if (green.status !== 'judged') return;
  assert.deepEqual(green.judgement, preliminary.judgement);
});
