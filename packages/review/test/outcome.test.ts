// The outcome of a verdict under the fix levels, the read-profile standing, and the domain answer
// under the effect level: each a refusal and its twin.
import assert from 'node:assert/strict';
import test from 'node:test';
import { domainAnswer, readProfileStanding, recordReasons, verdictOutcome } from '../src/index.ts';
import { exampleResult, exampleVerdict, resultWith, verdictWith } from './support/records.ts';

const APPROVE = 'VERDICT: APPROVE' as const;
const CHANGES = 'VERDICT: REQUEST_CHANGES' as const;
const counts = (blocker: number, major: number, minor: number) => ({ blocker, major, minor });

test('an approval passes only without a finding of a fix level; the count per level decides', () => {
  const blockerMajor = ['blocker', 'major'] as const;
  assert.deepEqual(
    verdictOutcome({ verdictLine: APPROVE, findings: counts(0, 0, 5) }, blockerMajor),
    {
      outcome: 'approve',
      fix: 0,
    },
  );
  assert.deepEqual(
    verdictOutcome({ verdictLine: APPROVE, findings: counts(0, 1, 5) }, blockerMajor),
    {
      outcome: 'changes',
      fix: 1,
    },
  );
  assert.deepEqual(
    verdictOutcome({ verdictLine: APPROVE, findings: counts(2, 3, 0) }, blockerMajor),
    {
      outcome: 'changes',
      fix: 5,
    },
  );
  // Minor as a fix level: the same approval with minors now needs a fix; its twin without passes.
  const all = ['minor', 'blocker', 'major'] as const;
  assert.deepEqual(verdictOutcome({ verdictLine: APPROVE, findings: counts(0, 0, 5) }, all), {
    outcome: 'changes',
    fix: 5,
  });
  assert.deepEqual(verdictOutcome({ verdictLine: APPROVE, findings: counts(0, 0, 0) }, all), {
    outcome: 'approve',
    fix: 0,
  });
  // Only blocker: a major is listed, not fixed.
  assert.deepEqual(
    verdictOutcome({ verdictLine: APPROVE, findings: counts(0, 4, 1) }, ['blocker']),
    {
      outcome: 'approve',
      fix: 0,
    },
  );
  // A request for changes never passes, with or without findings.
  for (const findings of [counts(0, 0, 0), counts(0, 0, 3)])
    assert.equal(
      verdictOutcome({ verdictLine: CHANGES, findings }, blockerMajor).outcome,
      'changes',
    );
});

test('read-profile standing: strict counts; non-strict only with the explicit allowance, disclosed', () => {
  for (const acceptNonStrict of [false, true])
    assert.deepEqual(readProfileStanding('strict', { acceptNonStrict }), {
      counts: true,
      disclosure: null,
    });
  assert.deepEqual(readProfileStanding('non-strict', { acceptNonStrict: false }), {
    counts: false,
    reason: 'non_strict_unaccepted',
  });
  assert.deepEqual(readProfileStanding('non-strict', { acceptNonStrict: true }), {
    counts: true,
    disclosure: 'non-strict-read-review',
  });
  // Anything but the two profiles, or an allowance that is not exactly true, does not count.
  for (const [profile, allowance] of [
    ['Strict', true],
    ['', true],
    ['non-strict', 1],
    ['non-strict', 'true'],
  ] as const)
    assert.deepEqual(
      readProfileStanding(profile as never, { acceptNonStrict: allowance as never }),
      { counts: false, reason: 'non_strict_unaccepted' },
    );
});

test('the domain answer blocks only under required; observing reports what would block', () => {
  assert.deepEqual(domainAnswer([], 'required'), {
    reasons: [],
    effectLevel: 'required',
    blocks: false,
    wouldBlock: false,
  });
  assert.deepEqual(domainAnswer(['non_strict_unaccepted', 'changes_required'], 'required'), {
    reasons: ['changes_required', 'non_strict_unaccepted'],
    effectLevel: 'required',
    blocks: true,
    wouldBlock: false,
  });
  assert.deepEqual(domainAnswer(['changes_required', 'changes_required'], 'observing'), {
    reasons: ['changes_required'],
    effectLevel: 'observing',
    blocks: false,
    wouldBlock: true,
  });
  assert.deepEqual(domainAnswer([], 'observing'), {
    reasons: [],
    effectLevel: 'observing',
    blocks: false,
    wouldBlock: false,
  });
  // Only an explicit observing level lifts a block.
  assert.equal(domainAnswer(['state_blocked'], 'Observing' as never).blocks, true);
});

test('a record blocks for its outcome or state and for an unaccepted non-strict read', () => {
  const settings = { fixLevels: ['blocker', 'major'] as const, acceptNonStrict: false };
  // The example verdict approves with one major: changes required.
  assert.deepEqual(recordReasons(exampleVerdict, settings), ['changes_required']);
  assert.deepEqual(recordReasons(verdictWith({ findings: counts(0, 0, 2) }), settings), []);
  const nonStrict = verdictWith({ findings: counts(0, 0, 2), readProfile: 'non-strict' });
  assert.deepEqual(recordReasons(nonStrict, settings), ['non_strict_unaccepted']);
  assert.deepEqual(recordReasons(nonStrict, { ...settings, acceptNonStrict: true }), []);
  // Role results: a technically finished job with a blocked domain state blocks.
  assert.deepEqual(recordReasons(exampleResult, settings), [
    'state_owner_needed',
    'non_strict_unaccepted',
  ]);
  const strict = { readProfile: 'strict' } as const;
  assert.deepEqual(recordReasons(resultWith({ ...strict, state: 'blocked' }), settings), [
    'state_blocked',
  ]);
  assert.deepEqual(recordReasons(resultWith({ ...strict, state: 'finished' }), settings), []);
});
