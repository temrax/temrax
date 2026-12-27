// The decision and its record (REQ-GATE-001, -008, -019, REQ-CORE-012): the effect level of the
// base turns a judgement into a decision; observing always discloses that the merge guarantee does
// not hold; same-family and non-strict reviews are disclosed in the judgement, the record and the
// report; the record holds no time, so a replay gives the same text and digest.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import type { GateDecision } from '@temrax/schema/governance';
import { canonicalJson, sha256 } from '@temrax/verify';
import { decisionRecord, diffDigest, judgeDelivery, renderGateReport } from '../src/index.ts';
import type { EffectLevel, Judgement, JudgementInput } from '../src/index.ts';
import {
  accepted,
  configOf,
  contractDigest,
  deliveryOf,
  digestOf,
  firstReview,
  greenDigest,
  received,
  secondReview,
  subject,
  verdict,
} from './support/world.ts';
import type { ConfigOptions } from './support/world.ts';

const configuration = digestOf('configuration bytes');

function decide(
  input: Partial<JudgementInput>,
  effectLevel: EffectLevel,
  options: ConfigOptions = {},
): { judgement: Judgement; decision: GateDecision } {
  const delivery = deliveryOf(input);
  const judgement = judgeDelivery(delivery, configOf(options));
  const decision = decisionRecord({
    judgement,
    effectLevel,
    subject: delivery.subject,
    inputs: { contract: contractDigest, configuration, diff: diffDigest(delivery.changed) },
  });
  // Every record the gate builds is one its exact reader admits.
  assert.deepEqual(
    parseGovernanceRecord(canonicalGovernanceText(decision), 'gate-decision'),
    decision,
  );
  return { judgement, decision };
}

const blocked = { verify: null };

test('a required gate merges an open judgement and blocks any other', () => {
  const open = decide({}, 'required');
  assert.equal(open.decision.decision, 'merge');
  assert.deepEqual(open.decision.disclosures, []);
  assert.deepEqual(open.decision.reasons, []);
  const closed = decide(blocked, 'required');
  assert.equal(closed.decision.decision, 'block');
  assert.deepEqual(closed.decision.reasons, [
    { code: 'verify_missing', role: null, surface: null, record: null },
  ]);
});

test('an observing gate would merge or would block, always with the disclosure', () => {
  const open = decide({}, 'observing');
  assert.equal(open.decision.decision, 'would-merge');
  assert.deepEqual(open.decision.disclosures, ['observing-no-merge-guarantee']);
  // The judgement itself never carries the observing disclosure: it is the decision's.
  assert.deepEqual(open.judgement.disclosures, []);
  const closed = decide(blocked, 'observing');
  assert.equal(closed.decision.decision, 'would-block');
  assert.deepEqual(closed.decision.disclosures, ['observing-no-merge-guarantee']);
  for (const decision of [open.decision, closed.decision])
    assert.match(
      renderGateReport(decision, governanceRecordDigest(decision)),
      /Observing: no merge guarantee/u,
    );
  // A required gate's report names no such disclosure.
  const required = decide({}, 'required').decision;
  assert.doesNotMatch(renderGateReport(required, digestOf('x')), /Observing/u);
});

test('the pull request report explains each command omitted by path', () => {
  const decision = decide({}, 'required').decision;
  const report = renderGateReport(decision, governanceRecordDigest(decision), [
    { name: 'backend', reason: 'No changed path matched this command.' },
    { name: 'docs', reason: 'No changed path matched this command.' },
  ]);
  for (const name of ['backend', 'docs'])
    assert.ok(report.includes('Skipped `' + name + '`. No changed path matched this command.'));
});

test('a same-family review is disclosed in result, record and report; cross-family is not', () => {
  const sameFamily = received(verdict({ used: 'fable' }));
  const single = { familyMode: 'single-family' } as const;
  for (const effectLevel of ['required', 'observing'] as const) {
    const { judgement, decision } = decide(
      { verdicts: [sameFamily, secondReview] },
      effectLevel,
      single,
    );
    assert.equal(judgement.open, true);
    assert.deepEqual(judgement.disclosures, ['same-family-review']);
    assert.ok(decision.disclosures.includes('same-family-review'));
    assert.match(renderGateReport(decision, digestOf('d')), /Same-family review/u);
  }
  // The permitted twin: a review from another family discloses nothing.
  const cross = decide({ verdicts: [firstReview, secondReview] }, 'required', single);
  assert.deepEqual(cross.decision.disclosures, []);
  assert.doesNotMatch(renderGateReport(cross.decision, digestOf('d')), /Same-family/u);
  // Without the configured mode the same review does not count, so the second review has no
  // first review either.
  const unconfigured = decide({ verdicts: [sameFamily, secondReview] }, 'required');
  assert.equal(unconfigured.decision.decision, 'block');
  assert.deepEqual(
    unconfigured.decision.reasons.map((entry) => entry.code),
    ['family_ineligible', 'first_review_missing'],
  );
});

test('a counted non-strict review is disclosed in the record and the report', () => {
  const nonStrict = received(verdict({ readProfile: 'non-strict' }), {
    standing: { counts: true, disclosure: 'non-strict-read-review' },
  });
  const { decision } = decide({ verdicts: [nonStrict, secondReview] }, 'observing', {
    acceptNonStrict: true,
  });
  assert.deepEqual(decision.disclosures, [
    'non-strict-read-review',
    'observing-no-merge-guarantee',
  ]);
  assert.match(renderGateReport(decision, digestOf('d')), /Non-strict read review/u);
});

test('the record names the subject, the inputs by digest and the counted records', () => {
  const acceptance = accepted();
  const changed = ['src/a.ts', 'ui/screen.ts'];
  const { judgement, decision } = decide({ changed, acceptances: [acceptance] }, 'required');
  assert.equal(decision.decision, 'merge');
  assert.deepEqual(decision.subject, subject);
  assert.deepEqual(decision.inputs, {
    contract: contractDigest,
    configuration,
    diff: sha256(canonicalJson(changed)),
    verify: greenDigest,
    verdicts: [...judgement.counted.verdicts],
    results: [],
    acceptances: [acceptance.digest],
  });
  assert.deepEqual(decision.required, {
    assignments: [
      { role: 'review', paths: true, tags: [] },
      { role: 'second-review', paths: false, tags: ['security'] },
    ],
    acceptances: ['screens'],
  });
  // No time field anywhere: the record has only the fields of its schema.
  assert.deepEqual(Object.keys(decision).sort(), [
    'decision',
    'disclosures',
    'effectLevel',
    'inputs',
    'kind',
    'reasons',
    'required',
    'schemaVersion',
    'subject',
  ]);
});

test('two replays of the same inputs give the identical record and digest', () => {
  const first = decide(blocked, 'observing').decision;
  const second = decide(blocked, 'observing').decision;
  assert.equal(canonicalGovernanceText(first), canonicalGovernanceText(second));
  assert.equal(governanceRecordDigest(first), governanceRecordDigest(second));
  const digest = governanceRecordDigest(first);
  assert.equal(renderGateReport(first, digest), renderGateReport(second, digest));
  // Any other input gives another record.
  const other = decide({ verify: null, changed: ['src/b.ts'] }, 'observing').decision;
  assert.notEqual(governanceRecordDigest(other), digest);
});

test('the report lists the reasons and the required set', () => {
  const { decision } = decide({ verify: null, verdicts: [firstReview] }, 'required');
  const report = renderGateReport(decision, digestOf('decision'));
  assert.match(report, /^# Gate decision: block$/mu);
  assert.match(report, /`verify_missing`/u);
  assert.match(report, /`assignment_missing`: role `second-review`/u);
  assert.match(report, /`second-review`, needed by tags `security`/u);
  assert.match(report, /Decision record: `[0-9a-f]{64}`/u);
  assert.match(report, /## Disclosures\n\nNone\./u);
});
