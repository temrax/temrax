// The round plan of one role on one pull request: round 1, no re-roll on an effective record, the
// delta review by the same role after a stale one, the short check and the round limit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewSettings } from '@temrax/core/config';
import { bindRequest, changedItems, readFunctions } from '@temrax/router';
import { roundBudget, planRound, scopeBlock, scopedPrompt } from '../src/index.ts';
import type { NewestRecord } from '../src/index.ts';
import { configOf, view } from './support/world.ts';

const DIGEST = 'd'.repeat(64);
const stale = (round: number, paths: string[]): NewestRecord => ({
  round,
  digest: DIGEST,
  validity: { status: 'stale', delta: { paths } },
});
const CHANGED = [...changedItems(view)].sort();

test('without a record the first round reviews every changed item', () => {
  assert.deepEqual(planRound({ newest: null, view, rounds: 2, shortCheck: true }), {
    status: 'review',
    round: 1,
    scope: CHANGED,
    delta: [],
    shortCheck: false,
  });
  assert.deepEqual(CHANGED, [
    'base:kept.ts',
    'base:old.ts',
    'candidate:kept.ts',
    'candidate:new.ts',
  ]);
});

test('an effective newest record runs no job, whatever its round; a stale one opens the next round', () => {
  for (const round of [1, 2, 10])
    assert.deepEqual(
      planRound({
        newest: { round, digest: DIGEST, validity: { status: 'effective' } },
        view,
        rounds: 2,
        shortCheck: true,
      }),
      { status: 'current', round, digest: DIGEST },
    );
  const next = planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true });
  assert.equal(next.status, 'review');
  assert.equal(next.status === 'review' && next.round, 2);
});

test('a round below the last takes the delta and every changed item; the last under short check the delta alone', () => {
  // Round 2 of 3: not the last, so the full changed scope stays.
  assert.deepEqual(planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true }), {
    status: 'review',
    round: 2,
    scope: CHANGED,
    delta: ['new.ts'],
    shortCheck: false,
  });
  // Round 2 of 2 with short check: the delta's view items alone.
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts', 'kept.ts']), view, rounds: 2, shortCheck: true }),
    {
      status: 'review',
      round: 2,
      scope: ['base:kept.ts', 'candidate:kept.ts', 'candidate:new.ts'],
      delta: ['kept.ts', 'new.ts'],
      shortCheck: true,
    },
  );
  // Its twin without short check: delta and every changed item.
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts']), view, rounds: 2, shortCheck: false }),
    {
      status: 'review',
      round: 2,
      scope: CHANGED,
      delta: ['new.ts'],
      shortCheck: false,
    },
  );
});

test('a delta with no path in the view falls back to every changed item', () => {
  assert.deepEqual(
    planRound({ newest: stale(1, ['gone.ts']), view, rounds: 2, shortCheck: true }),
    {
      status: 'review',
      round: 2,
      scope: CHANGED,
      delta: ['gone.ts'],
      shortCheck: false,
    },
  );
  // A visible delta path cannot hide another delta path that is absent from the view.
  const plan = planRound({
    newest: stale(1, ['old.ts', 'gone.ts']),
    view,
    rounds: 2,
    shortCheck: true,
  });
  assert.equal(plan.status, 'review');
  assert.deepEqual(plan.scope, CHANGED);
  assert.equal(plan.shortCheck, false);
  const prompt = scopeBlock('review', plan, 2);
  assert.match(prompt, /- old\.ts\n/u);
  assert.doesNotMatch(prompt, /gone\.ts/u);
});

test('a round above the limit is rounds_exhausted without a job; the last round itself still runs', () => {
  assert.deepEqual(planRound({ newest: stale(2, ['new.ts']), view, rounds: 2, shortCheck: true }), {
    status: 'blocked',
    reason: { code: 'rounds_exhausted', detail: { rounds: 2, round: 3 } },
  });
  assert.deepEqual(
    planRound({ newest: stale(1, ['new.ts']), view, rounds: 1, shortCheck: false }),
    {
      status: 'blocked',
      reason: { code: 'rounds_exhausted', detail: { rounds: 1, round: 2 } },
    },
  );
  assert.equal(
    planRound({ newest: stale(9, ['new.ts']), view, rounds: 10, shortCheck: true }).status,
    'review',
  );
});

test('the scope block names role, round, limit, delta and scope, and follows the caller prompt', () => {
  const plan = planRound({ newest: stale(1, ['new.ts']), view, rounds: 2, shortCheck: true });
  assert.equal(plan.status, 'review');
  if (plan.status !== 'review') return;
  const block = scopeBlock('review-of-claude', plan, 2);
  assert.equal(
    block,
    [
      '## Review scope',
      '',
      'Role: review-of-claude. Round 2. Head limit 2. This is a short check: review only the delta since round 1.',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      'Required items of the view:',
      '- candidate:new.ts',
      '',
    ].join('\n'),
  );
  // A role gets no findings argument. An approval or an unreadable report gives an empty list.
  assert.equal(scopeBlock('review-of-claude', plan, 2, []), block);
  assert.equal(scopedPrompt('Review it.', block), `Review it.\n\n${block}`);
  assert.equal(scopedPrompt('Review it.\n', block), `Review it.\n\n${block}`);
  const first = planRound({ newest: null, view, rounds: 2, shortCheck: true });
  if (first.status !== 'review') throw new Error('unreachable');
  assert.match(
    scopeBlock('r', first, 2),
    /^## Review scope\n\nRole: r\. Round 1\. Head limit 2\. This is the first review of the change\.\n\nRequired items/u,
  );
  const middle = planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: true });
  if (middle.status !== 'review') throw new Error('unreachable');
  assert.match(scopeBlock('r', middle, 3), /review the change again, at least the delta\./u);
});

test('the short second round checks each finding against the current view but requires only the delta', () => {
  const { rounds, shortCheck } = reviewSettings(configOf());
  const plan = planRound({ newest: stale(1, ['new.ts']), view, rounds, shortCheck });
  assert.equal(plan.status, 'review');
  if (plan.status !== 'review') return;
  const prompt = scopeBlock('review', plan, rounds, [
    'major | kept.ts:1 | the value is wrong',
    'minor | new.ts:1 | the name is unclear',
  ]);
  assert.equal(
    prompt,
    [
      '## Review scope',
      '',
      'Role: review. Round 2. Head limit 2. This is a short check: review only the delta since round 1.',
      '',
      'Check first whether the findings below are cured. If the delta does not show a cure, judge that finding from the current view. Then judge only the delta.',
      '',
      'Findings of round 1:',
      '- major | kept.ts:1 | the value is wrong',
      '- minor | new.ts:1 | the name is unclear',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      'Required items of the view:',
      '- candidate:new.ts',
      '',
    ].join('\n'),
  );
  const request = bindRequest(view, { operation: 'review', prompt, required: plan.scope });
  assert.equal(
    readFunctions(request.view).call('read_file', '{"path":"kept.ts"}'),
    '1: export const kept = 2;',
  );
});

test('a follow-up checks the findings of the last round and judges what moved', () => {
  const plan = planRound({ newest: stale(1, ['new.ts']), view, rounds: 3, shortCheck: false });
  assert.equal(plan.status, 'review');
  if (plan.status !== 'review') return;
  const scope = plan.scope.map((item) => `- ${item}`);
  const rule =
    'A finding in lines that did not change since that round is a blocker or a major only when something could land that is not verified, reviewed or approved, or when the change harms the data, secrets or repository of its users. Otherwise it is minor.';
  assert.equal(
    scopeBlock('review', plan, 3, ['major | new.ts:4 | the total ignores the tax']),
    [
      '## Review scope',
      '',
      'Role: review. Round 2. Head limit 3. The change moved since round 1.',
      '',
      'This is a follow-up. Check first whether the findings of round 1 below are cured. Then judge the delta and what it touches.',
      rule,
      '',
      'Findings of round 1:',
      '- major | new.ts:4 | the total ignores the tax',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      'Required items of the view:',
      ...scope,
      '',
    ].join('\n'),
  );
  // An approval that went stale has no findings left to check.
  const approved = scopeBlock('review', plan, 3, []);
  assert.match(approved, /This is a follow-up\. Judge the delta and what it touches\./u);
  assert.doesNotMatch(approved, /Findings of round/u);
});

test('the first round, and one after new required paths, judge the whole change', () => {
  const first = planRound({ newest: null, view, rounds: 3, shortCheck: false });
  if (first.status !== 'review') throw new Error('unreachable');
  const found = ['major | new.ts:4 | x'];
  const items = [
    'Required items of the view:',
    '- base:kept.ts',
    '- base:old.ts',
    '- candidate:kept.ts',
    '- candidate:new.ts',
    '',
  ];
  assert.equal(
    scopeBlock('r', first, 3, found),
    [
      '## Review scope',
      '',
      'Role: r. Round 1. Head limit 3. This is the first review of the change.',
      '',
      ...items,
    ].join('\n'),
  );
  const validity = {
    status: 'stale',
    delta: { paths: ['new.ts'] },
    requiredPathsChanged: true,
  } as const;
  const widened = planRound({
    newest: { ...stale(1, ['new.ts']), validity },
    view,
    rounds: 3,
    shortCheck: false,
  });
  if (widened.status !== 'review') throw new Error('unreachable');
  assert.equal(widened.whole, true);
  assert.equal(
    scopeBlock('r', widened, 3, found),
    [
      '## Review scope',
      '',
      'Role: r. Round 2. Head limit 3. The change moved since round 1; review the change again, at least the delta.',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      ...items,
    ].join('\n'),
  );
});

const work = {
  repository: 'one/project',
  role: 'reader',
  operation: 'review',
  order: 'order',
  pullRequest: 7,
  judged: [{ path: 'new.ts', base: null, candidate: 'A' }],
} as const;

function entry(candidate: string, base: string | null = null) {
  return { ...work, judged: [{ path: 'new.ts', base, candidate }] };
}

test('the budget counts changes to judged entries independently of the sequence number', () => {
  // Each letter is the complete state of the judged entries. Each occurrence has a
  // different commit and profile. Expected counts are hand-enumerated.
  for (const [history, expected] of [
    ['A', 1],
    ['AA', 1],
    ['AAA', 1],
    ['AB', 2],
    ['AAB', 2],
    ['ABB', 2],
    ['AABBB', 2],
    ['ABC', 3],
    ['ABBC', 3],
    ['ABA', 3],
    ['AABBBA', 3],
  ] as const) {
    const records = [...history.slice(0, -1)].map((letter, i) => ({
      ...entry(letter),
      digest: String(i),
      head: String(i),
      profile: String(i),
      imports: [i],
    }));
    const budget = roundBudget(entry(history.at(-1)!), records);
    assert.equal(budget.units, expected, history);
    const newest = records.length ? stale(records.length, ['new.ts']) : null;
    for (const rounds of [1, 2, 3]) {
      const plan = planRound({ newest, budget, view, rounds, shortCheck: true });
      const label = history + ' with limit ' + rounds;
      assert.equal(plan.status, expected > rounds ? 'blocked' : 'review', label);
      if (plan.status === 'blocked') {
        assert.equal(plan.reason.code, 'rounds_exhausted', label);
      } else {
        assert.equal(plan.status, 'review');
        assert.equal(plan.round, history.length, label);
        const short = !!newest && expected === rounds;
        assert.equal(plan.shortCheck, short, label);
        assert.deepEqual(plan.scope, short ? ['candidate:new.ts'] : CHANGED, label);
      }
    }
  }
});

test('a replacement links through either an equal base entry or two absent entries', () => {
  const other = { path: 'withheld/', base: 'p', candidate: 'x' };
  const a = { ...work, digest: 'a' };
  const b = { ...entry('B'), digest: 'b' };
  const next = { ...entry('B'), pullRequest: 8 };
  const history = [a, b];
  assert.equal(roundBudget({ ...entry('C'), order: 'new' }, history).units, 3);
  const replacement = (budget: ReturnType<typeof roundBudget>) =>
    planRound({ newest: null, budget, view, rounds: 2, shortCheck: true });
  const same = roundBudget(next, history);
  assert.equal(same.units, 2);
  assert.deepEqual(replacement(same), {
    status: 'review',
    round: 1,
    delta: [],
    scope: CHANGED,
    shortCheck: false,
  });
  const extra = { ...next, judged: [...next.judged, other] };
  const changed = roundBudget(extra, history);
  assert.equal(changed.units, 3);
  assert.deepEqual(changed.delta, ['withheld/']);
  assert.equal(replacement(changed).status, 'blocked');
  const added = { ...extra, digest: 'c' };
  const unchangedAfterClaim = roundBudget({ ...extra, pullRequest: 10 }, [a, b, added]);
  assert.equal(unchangedAfterClaim.units, 3);
  assert.equal(replacement(unchangedAfterClaim).status, 'review');
  const onlyOther = { ...next, pullRequest: 9, judged: [other] };
  assert.equal(roundBudget(onlyOther, history).units, 1);
  assert.equal(roundBudget(onlyOther, [a, b, added]).units, 4);
  assert.equal(
    roundBudget({ ...onlyOther, judged: [{ ...other, candidate: 'y' }] }, [added]).units,
    2,
  );
  assert.equal(roundBudget(entry('B', 'p'), history).units, 3);
  const left = { ...entry('B', 'p'), digest: 'left' };
  const right = { ...entry('C', 'q'), pullRequest: 8 };
  assert.equal(roundBudget(right, [left]).units, 1);
  const local = { ...work, judged: [other] };
  const remote = { ...entry('C', 'p'), pullRequest: 8, digest: 'remote' };
  assert.equal(roundBudget(local, [left, remote]).units, 3);
  const localOnly = roundBudget(local, [{ ...left, legacy: true }, remote]);
  assert.deepEqual(localOnly.history, ['left']);
  assert.equal(localOnly.units, 2);
  assert.ok(!localOnly.links.some((link) => roundBudget(remote, []).links.includes(link)));
  assert.equal(roundBudget({ ...entry('C', 'B'), pullRequest: 9 }, history).units, 1);
  for (const independent of [
    { ...next, repository: 'two/project' },
    { ...next, role: 'second' },
    { ...next, operation: 'role' as const },
    { ...next, order: 'different' },
  ])
    assert.equal(roundBudget(independent, history).units, 1);
});

test('a narrow exception takes only its delta even with regular short checks disabled', () => {
  const budget = roundBudget(entry('C'), [
    { ...work, digest: 'a' },
    { ...entry('B'), digest: 'b' },
  ]);
  const input = { newest: stale(2, ['new.ts']), budget, view, rounds: 2, shortCheck: false };
  assert.equal(planRound(input).status, 'blocked');
  const first = planRound({ ...input, newest: null, authorized: true });
  assert.equal(first.status, 'review');
  if (first.status !== 'review') return;
  assert.equal(
    scopeBlock('r', first, 2, ['major | new.ts:4 | x']),
    [
      '## Review scope',
      '',
      'Role: r. Round 1. Head limit 2. This is a short check: review only the authorized delta.',
      '',
      'Delta paths:',
      '- new.ts',
      '',
      'Required items of the view:',
      '- candidate:new.ts',
      '',
    ].join('\n'),
  );
  const plan = planRound({ ...input, authorized: true });
  assert.deepEqual(plan, {
    status: 'review',
    round: 3,
    delta: ['new.ts'],
    scope: ['candidate:new.ts'],
    shortCheck: true,
  });
  assert.equal(
    planRound({ ...input, authorized: true, budget: { ...budget, delta: ['missing'] } }).status,
    'blocked',
  );
});
