// One row per condition of a submission: with all of them good it is submitted, with exactly one
// bad it is not, and the decision names that reason and whose it is.
import assert from 'node:assert/strict';
import test from 'node:test';

import type { Handoff, OwnBody, Pull, ReadBack } from '../delivery-controller/model.ts';
import { LIMITS } from '../delivery-controller/night.ts';
import { describeSteering } from '../delivery-controller/steering.ts';
import {
  BASE,
  begin,
  checks,
  decisionsOf,
  done,
  evidence,
  go,
  HANDOFF,
  HEAD,
  isSubmitted,
  LANDED,
  OLD_BASE,
  OLD_HEAD,
  play,
  pull,
  reasonsIn,
  records,
  ROWS,
  type Step,
} from './support/delivery-conditions.ts';

test('with every condition good the records are published first', () => {
  assert.deepEqual(decisionsOf(play({})), [
    {
      kind: 'submit',
      target: '7:refs/heads/main',
      attempt: '10-1',
      pullRequest: 10,
      effect: 'publish_records',
      head: HEAD,
      base: BASE,
    },
  ]);
});

for (const [reasons, ...steps] of ROWS)
  test(`not submitted: ${reasons}${steps.length > 1 ? ' (by a later reading)' : ''}`, () => {
    const on = play(...steps);
    assert.ok(!isSubmitted(on));
    assert.equal(reasonsIn(decisionsOf(on)), reasons);
  });

test('an answer that could not be read is forgotten once the same run is read again', () => {
  const on = play({}, checks({ ci: evidence('ci', HEAD, 'unreadable') }), checks({}));
  assert.ok(isSubmitted(on));
});

test('another reading under a known ID leaves no permission in force, the same one does', () => {
  const on = play();
  const first = begin(on);
  for (const reading of [first, first]) on.journal.record(reading);
  assert.ok(isSubmitted(on));
  on.journal.record({ ...begin(on, checks({ review: null })), id: first.id });
  assert.ok(!isSubmitted(on));
});

const LOOKED: OwnBody = { type: 'reconciled', by: 'owner', note: 'looked' };
const WHO = { session: 'architect-1', role: 'architect', by: 'owner' };
/** Everything that can happen between two readings, as far as it leaves the package submittable. */
const HAPPENED: Record<string, OwnBody> = {
  'a handoff': { type: 'handoff', handoff: { ...HANDOFF, pullRequest: 11, attempt: '11-1' } },
  'an authorised session': { type: 'session_authorised', ...WHO },
  'a refused command': {
    type: 'command',
    receivedAt: '2026-12-28T00:00:00Z',
    command: {
      ...{ version: 1, target: HANDOFF.target, id: 'one', session: 'nobody', basedOn: 0 },
      ...{ reason: 'r', kind: 'withdraw', command: 'two' },
    },
  },
};
for (const [name, body] of Object.entries(HAPPENED))
  test(`after ${name} nothing is submitted until the world was read again`, () => {
    const on = play({}, body);
    assert.ok(!isSubmitted(on));
    assert.match(reasonsIn(decisionsOf(on)), /^reading_outdated machine/u);
    go(on, {});
    assert.ok(isSubmitted(on));
  });

test('an entry of ours that landed with another head stops the target and counts nothing', () => {
  const landing = pull({ state: 'merged', head: OLD_HEAD, landed: LANDED });
  const on = play({}, ...done('enqueue', 'present'), landing);
  assert.deepEqual(decisionsOf(on), [
    {
      kind: 'hold',
      target: '7:refs/heads/main',
      missing: [{ reason: 'foreign_landing', detail: '#10', owner: 'repository_owner' }],
    },
    {
      kind: 'returned',
      target: '7:refs/heads/main',
      attempt: '10-1',
      pullRequest: 10,
      packageOwner: 'worker-1',
      reason: 'landed_with_another_head',
    },
  ]);
});

const merged: Step = { queue: [], tip: LANDED, ...pull({ state: 'merged', landed: LANDED }) };
const queued = pull({ queued: true });
const group = (entry: string): Step => ({ ...queued, queue: [{ pullRequest: 10, entry }] });
const published = done('publish_records', 'present');
const entered = done('enqueue', 'present');
const [open, isOurs] = entered as [OwnBody, OwnBody];
const isNotOurs = done('enqueue', 'absent')[1]!;
const isUnknown = done('enqueue', 'unknown')[1]!;
const publishing = done('publish_records')[0]!;
const again: OwnBody = { type: 'handoff', handoff: { ...HANDOFF, attempt: '10-2' } };
/** What holds and what is done after these steps, with every condition good before them. */
const LATER: readonly [name: string, expected: string, ...steps: Step[]][] = [
  [
    'records go after the entry',
    'queue_busy, submission_in_flight',
    ...[...published, records('tip-1'), ...entered, { ...queued, ...records() }],
  ],
  [
    'an answer is damaged',
    'publish_records_unknown',
    ...[...done('publish_records', 'presenT' as ReadBack), {}],
  ],
  ['a reading finds the intended record', 'submit', publishing, records('tip-1')],
  ['the read-back finds none', 'submit', ...done('publish_records', 'absent'), {}],
  [
    'a reading finds another record',
    'records_changed, returned',
    ...[publishing, records('of-another')],
  ],
  [
    'the read-back finds another record',
    'records_changed, returned',
    ...[...done('publish_records', 'present', 'of-another'), records('of-another')],
  ],
  [
    'a person has looked at another record',
    'returned',
    ...[publishing, records('of-another'), LOOKED, {}],
  ],
  ['our entry is open', 'queue_busy, read_back', open, group(LANDED)],
  ['an entry landed while ours is open', 'read_back', open, group(LANDED), merged],
  ['an open entry was ours and landed', 'delivery', open, merged, isOurs, {}],
  ['a foreign one waits', 'foreign_queue_entry, queue_busy', open, queued, isNotOurs, {}],
  ['a foreign one came and went', 'foreign_queue_entry', open, queued, isNotOurs, pull()],
  [
    'a person has accepted the foreign one',
    'queue_busy',
    ...[open, group(LANDED), isNotOurs, LOOKED, {}],
  ],
  ['our group landed', 'delivery', ...entered, group(OLD_BASE), group(LANDED), merged],
  [
    'another commit than our group landed',
    'foreign_landing, returned',
    ...[...entered, group(OLD_BASE), merged],
  ],
  ['we never tried to enter it', 'delivery', merged],
  [
    'a second handoff came in between',
    'foreign_landing, delivery',
    ...[open, again, merged, isNotOurs, {}],
  ],
  [
    'a person has accepted a record that is named like the landing',
    'foreign_landing, delivery',
    ...[{ records: [{ attempt: 'landing-10', tip: 'x' }] }, LOOKED, {}],
    ...[open, again, merged, isNotOurs, {}],
  ],
  ['nobody knows whether it was ours', 'enqueue_unknown, delivery', open, isUnknown, merged],
  [
    'a person has looked, and it was ours',
    'delivery',
    ...[open, isUnknown, merged, LOOKED, isOurs, {}],
  ],
  [
    'a person has looked, and it was not ours',
    'delivery',
    ...[open, isUnknown, merged, LOOKED, isNotOurs, {}],
  ],
  [
    'it lands after the queue had dropped ours',
    'foreign_landing, returned',
    ...[...entered, queued, pull(), merged],
  ],
  [
    'the tip was read too early',
    'reading_outdated, delivery',
    ...[...entered, queued, { ...merged, tip: BASE }],
  ],
];

for (const [name, expected, ...steps] of LATER)
  test(`after a submission: ${name}`, () => {
    const found = decisionsOf(play({}, ...steps)).flatMap((decision) =>
      decision.kind === 'hold' ? decision.missing.map(({ reason }) => reason) : decision.kind,
    );
    assert.equal(found.filter((kind) => kind !== 'wait').join(', '), expected);
  });

test('a landing moves to the attempt whose entry the read-back confirms', () => {
  const delivered = (on: ReturnType<typeof play>) =>
    decisionsOf(on).flatMap((decision) => (decision.kind === 'delivery' ? decision.attempt : []));
  const on = play({}, open, isUnknown, again, merged);
  assert.deepEqual(delivered(on), ['10-2']);
  go(on, LOOKED, isOurs, {});
  assert.deepEqual(delivered(on), ['10-1']);
});

test('an old reading that arrives again after a landing does not bring its tip back', () => {
  const on = play({}, ...entered, queued);
  // It says nothing new, so no line of the journal knows that it was there.
  const unchanged = begin(on);
  assert.equal(on.journal.record(unchanged), null);
  go(
    on,
    merged,
    { type: 'handoff', handoff: { ...HANDOFF, pullRequest: 11, attempt: '11-1' } },
    {},
  );
  const decided = reasonsIn(decisionsOf(on));
  on.journal.record(unchanged);
  assert.equal(on.journal.state.targets[0]!.base, LANDED);
  assert.equal(reasonsIn(decisionsOf(on)), `reading_outdated machine, ${decided}`);
  go(on, {});
  assert.equal(reasonsIn(decisionsOf(on)), decided);
});

for (const [name, between] of [
  ['something happened', { type: 'session_authorised', ...WHO }],
  ['another reading was applied', { limits: LIMITS }],
] satisfies [string, Step][])
  test(`a reading counts as a whole or not at all: not after ${name}`, () => {
    const on = play({});
    const red = checks({ audit: evidence('audit', BASE, 'red', 2) });
    const late = begin({ ...on }, { ...red, ...queued });
    go(on, between);
    on.journal.record(late);
    const { pulls, evidence: known } = on.journal.state.targets[0]!;
    assert.ok(!pulls.some((one) => one.queued) && !known.some(({ attempt }) => attempt > 1));
    assert.ok(!isSubmitted(on), 'the permission from before is not in force either');
    go(on, red);
    assert.match(reasonsIn(decisionsOf(on)), /audit_red repository_owner/u);
  });

test('satisfied dependencies go first, then the order of handoffs; a priority is only shown', () => {
  const handoffs: Partial<Handoff>[] = [
    { pullRequest: 11, dependencies: [8] },
    { pullRequest: 12 },
    { pullRequest: 13 },
    { pullRequest: 14, priority: { value: 1, authorisedBy: 'architect-1' } },
  ];
  const [first] = pull().pulls!;
  const pulls: Pull[] = [];
  const seen = [evidence('audit', BASE)];
  const on = play({ type: 'session_authorised', ...WHO });
  for (const changed of handoffs) {
    const { pullRequest = 0 } = changed;
    const attempt = `${pullRequest}-1`;
    const handoff = { ...HANDOFF, dependencies: [], ...changed, attempt };
    go(on, { type: 'handoff', handoff });
    pulls.push({ ...first!, pullRequest });
    for (const fact of ['ci', 'queue_gate', 'review'] as const)
      seen.push({ ...evidence(fact, HEAD), pullRequest });
  }
  go(on, { limits: LIMITS, pulls, evidence: seen });
  // Three places in preparation, taken by those that lack only the work of a machine.
  assert.deepEqual(
    decisionsOf(on).flatMap((decision) =>
      decision.kind === 'wait' && decision.pullRequest !== 10
        ? [`${decision.pullRequest} ${decision.stock}`]
        : [],
    ),
    ['12 in_preparation', '13 in_preparation', '14 in_preparation', '11 handed_over'],
  );
  assert.equal(
    describeSteering(on.journal.state.targets[0]!).at(-1),
    'wish of 14-1: priority 1 by architect-1, no effect',
  );
});
