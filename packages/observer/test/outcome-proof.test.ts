// Local proof evidence never changes the meaning of a checked report.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as observer from '../src/index.ts';
import type {
  DeliveryMerge,
  LandingProof,
  ObservationReport,
  ProofRecord,
  OutcomeProof,
} from '../src/index.ts';

const since = '2026-12-20T00:00:00Z';
const old = '2026-12-19T23:59:59Z';
const merge = (commit: string, mergedAt = since): DeliveryMerge => ({
  delivery: 'one',
  commit,
  mergedAt,
  tree: 'tree',
  pullRequest: 7,
});
const record = (by: 'test' | 'file' | 'check', reviewed = false): ProofRecord => ({
  subject: { base: 'base', head: 'head', tree: 'tree' },
  verify: 'result',
  review: reviewed ? { request: true } : null,
  unreadable: 0,
  criteria: [{ state: 'proven', by }],
});
const tested = record('test');
const reviewed = record('test', true);
const open = { state: 'open', reason: 'criteria_open', record: null } as const;
const proven = (record: ProofRecord): LandingProof => ({ state: 'verified', record });
const results = (
  merges: DeliveryMerge[],
  proof: [string, LandingProof][],
  start: string | null = since,
) =>
  observer
    .outcomeProofs([{ delivery: 'one', checked: true, merges }], new Map(proof), start)
    .get('one');

test('a green decision or a manual landing without a proof is never enough', () => {
  const missing = { state: 'open', reason: 'no_record', record: null };
  assert.deepEqual(results([merge('a')], []), missing);
  assert.deepEqual(results([merge('a', old)], []), { state: 'earlier', check: null });
  assert.deepEqual(results([merge('a')], [], null), { state: 'earlier', check: null });
  assert.deepEqual(results([merge('a')], [['a', proven(tested)]]), {
    state: 'verified',
    record: tested,
    check: 'tests',
  });
  assert.equal(
    observer.outcomeProofs(
      [{ delivery: 'one', checked: false, merges: [merge('a')] }],
      new Map([['a', proven(tested)]]),
      since,
    ).size,
    0,
  );
});

test('a missing or earlier landing does not hide an open proof and a verified one needs all of them', () => {
  const both = [merge('a', old), merge('b')];
  assert.deepEqual(results(both, [['b', proven(reviewed)]]), { state: 'earlier', check: null });
  assert.deepEqual(results(both, [['b', open]]), open);
  assert.deepEqual(
    results(both, [
      ['a', open],
      ['b', proven(tested)],
    ]),
    open,
  );
  assert.deepEqual(
    results(both, [
      ['a', proven(tested)],
      ['b', proven(reviewed)],
    ]),
    { state: 'verified', record: reviewed, check: 'tests + review' },
  );
  const oldLevel = observer.outcomeProofs(
    [{ delivery: 'one', checked: true, level: 'tests + review', merges: [merge('a', old)] }],
    new Map(),
    since,
  );
  assert.deepEqual(oldLevel.get('one'), { state: 'earlier', check: 'tests + review' });
});

test('the check comes from the record even without a level, and a line or mandatory check is no test', () => {
  for (const by of ['file', 'check'] as const) {
    const proof = record(by, true);
    assert.deepEqual(results([merge('a')], [['a', proven(proof)]]), {
      state: 'verified',
      record: proof,
      check: 'no test',
    });
  }
  const proof = record('test', true);
  assert.deepEqual(results([merge('a')], [['a', proven(proof)]]), {
    state: 'verified',
    record: proof,
    check: 'tests + review',
  });
});

const earlier = { state: 'earlier', check: 'tests' } as const;
const checked = { state: 'verified', check: 'tests', record: tested } as const;
const second = { state: 'verified', check: 'tests + review', record: reviewed } as const;
function costLine(
  rows: readonly (readonly [OutcomeProof, number])[],
  start: string | null = since,
) {
  const deliveries = rows.map(([, usd], i) => ({
    delivery: String(i),
    state: 'checked',
    reasons: [],
    cost: { valued: 1, minUsd: String(usd), maxUsd: String(usd), method: 'exact', gaps: {} },
    costByPart: { worker: { valued: 1 } },
    coverage: { sources: {}, gapEvents: {}, sessionGapEvents: {} },
  }));
  const aggregate = String(rows.reduce((all, [, usd]) => all + usd, 0) / rows.length);
  const report = {
    deliveries,
    figures: {
      costPerCheckedDelivery: {
        state: 'complete',
        perDelivery: { minUsd: aggregate, maxUsd: aggregate },
        total: { method: 'exact', gaps: {} },
      },
      unattributed: { valued: 0 },
    },
  } as unknown as ObservationReport;
  const proofs = new Map(rows.map(([proof], i) => [String(i), proof]));
  return observer.outcomeLine(report, proofs, { proofsSince: start });
}
test('the twelve earlier costs do not enter the new average or the sum spent without verification', () => {
  const history = Array.from({ length: 12 }, () => [earlier, 1.1] as const);
  assert.equal(
    costLine([...history, [checked, 1.23], [open, 2]]),
    'Cost per verified outcome: 1.23 USD over 1 change checked by tests (estimate at API list prices). 2.00 USD more went into 1 change that did not land verified. 12 earlier changes are not in this figure.',
  );
  assert.equal(
    costLine(history),
    'Cost per verified outcome: unknown. No change has landed Verified yet. Cost per change with passed checks before 1.6: 1.10 USD over 12 changes.',
  );
  assert.doesNotMatch(costLine(history, null), /before 1\.6\.0/u);
});
test('the sentence separates the kinds of check and the open count', () => {
  assert.equal(
    costLine([
      [checked, 1.23],
      [second, 1.23],
      [checked, 1.23],
    ]),
    'Cost per verified outcome: 1.23 USD over 3 changes (2 checked by tests, 1 by tests and a second model) (estimate at API list prices).',
  );
  assert.match(
    costLine([
      [open, 2],
      [open, 1],
    ]),
    /^Cost per verified outcome: unknown\. No change has landed Verified yet\. 2 changes passed their checks with the proof open\./u,
  );
});

test('a merged delivery with Criterion none is named apart and never called unverified', () => {
  const planRecord: ProofRecord = {
    subject: { base: 'base', head: 'head', tree: 'tree' },
    verify: 'result',
    review: null,
    unreadable: 0,
    criteria: [],
    none: 'only the plan',
  };
  const planOpen: OutcomeProof = { state: 'open', reason: 'no_criteria', record: planRecord };
  const unnamedOpen: OutcomeProof = {
    state: 'open',
    reason: 'no_criteria',
    record: { ...planRecord, none: null },
  };
  const unreviewedPlan: OutcomeProof = {
    state: 'open',
    reason: 'no_criteria',
    record: { ...planRecord, review: { request: false } },
  };

  // Verified changes alongside merged Criterion-none plan deliveries: named apart, never "did not land verified".
  assert.equal(
    costLine([
      [checked, 0.5],
      [planOpen, 0.7],
      [planOpen, 0.5],
    ]),
    'Cost per verified outcome: 0.50 USD over 1 change checked by tests (estimate at API list prices). 1.20 USD more went into 2 changes without a criterion.',
  );

  // Verified, Criterion-none plan, and an unverified change together: every amount stays accounted for.
  assert.equal(
    costLine([
      [checked, 0.5],
      [planOpen, 0.7],
      [open, 0.3],
    ]),
    'Cost per verified outcome: 0.50 USD over 1 change checked by tests (estimate at API list prices). 0.70 USD more went into 1 change without a criterion. 0.30 USD more went into 1 change that did not land verified.',
  );

  // Refusal twins: no_criteria without Criterion none (none: null) or with review.request=false stay unverified.
  assert.equal(
    costLine([
      [checked, 0.5],
      [unnamedOpen, 0.4],
      [unreviewedPlan, 0.6],
    ]),
    'Cost per verified outcome: 0.50 USD over 1 change checked by tests (estimate at API list prices). 1.00 USD more went into 2 changes that did not land verified.',
  );

  // Only a delivered plan and an unverified change (no verified changes yet).
  assert.equal(
    costLine([
      [planOpen, 0.8],
      [open, 0.2],
    ]),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 1 change passed its checks with the proof open. 0.80 USD went into 1 change without a criterion. 0.20 USD more went into 1 change that did not land verified.',
  );

  // Unpriced merged Criterion-none plan stays named with no dollar figure.
  const entry = (name: string, usd: string | null, state: 'checked' | 'not_checked' = 'checked') =>
    ({
      delivery: name,
      state,
      reasons: [],
      cost: {
        state: usd === null ? 'unknown' : 'known',
        longContextPossible: 0,
        valued: usd === null ? 0 : 1,
        gaps: {},
        minUsd: usd,
        maxUsd: usd,
        method: usd === null ? null : 'exact',
      },
      coverage: { sources: {}, gapEvents: {}, sessionGapEvents: {} },
      costByPart: { worker: { valued: usd === null ? 0 : 1 } },
    }) as never;

  const unpricedProofs = new Map<string, OutcomeProof>([
    ['a', planOpen],
    ['b', planOpen],
    ['c', planOpen],
  ]);
  assert.equal(
    observer.outcomeLine(
      { deliveries: [entry('b', null)], figures: { unattributed: { valued: 0 } } } as never,
      unpricedProofs,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 1 change without a criterion (cost unknown).',
  );

  // Mixed priced + unpriced plans alongside an unverified not_checked change keep both counts and price groups exact.
  assert.equal(
    observer.outcomeLine(
      {
        deliveries: [entry('a', '0.32'), entry('b', null), entry('c', '0.43', 'not_checked')],
        figures: { unattributed: { valued: 0 } },
      } as never,
      unpricedProofs,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 0.32 USD went into 1 of 2 changes without a criterion (cost unknown for 1). 0.43 USD more went into 1 change that did not land verified.',
  );

  // Unpriced plan before a priced unverified change does not say "more" without an earlier dollar amount.
  assert.equal(
    observer.outcomeLine(
      {
        deliveries: [entry('b', null), entry('c', '0.43', 'not_checked')],
        figures: { unattributed: { valued: 0 } },
      } as never,
      unpricedProofs,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 1 change without a criterion (cost unknown). 0.43 USD went into 1 change that did not land verified.',
  );

  // Mixed landings under one delivery ID: Criterion none + open criteria (or verified) stays unverified,
  // while two Criterion-none landings stay "without a criterion".
  const mixedMerges = [merge('commit-plan', since), merge('commit-open', '2026-12-20T00:05:00Z')];
  const mixedOpen = observer.outcomeProofs(
    [{ delivery: 'one', checked: true, merges: mixedMerges }],
    new Map<string, LandingProof>([
      ['commit-plan', planOpen],
      ['commit-open', open],
    ]),
    since,
  );
  assert.deepEqual(mixedOpen.get('one'), open);
  assert.equal(
    observer.outcomeLine(
      { deliveries: [entry('one', '0.90')], figures: { unattributed: { valued: 0 } } } as never,
      mixedOpen,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 1 change passed its checks with the proof open. 0.90 USD went into 1 change that did not land verified.',
  );

  const mixedVerified = observer.outcomeProofs(
    [{ delivery: 'one', checked: true, merges: mixedMerges }],
    new Map<string, LandingProof>([
      ['commit-plan', planOpen],
      ['commit-open', proven(tested)],
    ]),
    since,
  );
  assert.equal(
    observer.outcomeLine(
      { deliveries: [entry('one', '0.90')], figures: { unattributed: { valued: 0 } } } as never,
      mixedVerified,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 1 change passed its checks with the proof open. 0.90 USD went into 1 change that did not land verified.',
  );

  const bothPlans = observer.outcomeProofs(
    [{ delivery: 'one', checked: true, merges: mixedMerges }],
    new Map<string, LandingProof>([
      ['commit-plan', planOpen],
      ['commit-open', planOpen],
    ]),
    since,
  );
  assert.equal(
    observer.outcomeLine(
      { deliveries: [entry('one', '0.90')], figures: { unattributed: { valued: 0 } } } as never,
      bothPlans,
    ),
    'Cost per verified outcome: unknown. No change has landed Verified yet. 0.90 USD went into 1 change without a criterion.',
  );
});
