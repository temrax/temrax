// One row per condition of a submission: with all of them good it is submitted, with exactly one
// bad it is not, and the decision names that reason and whose it is.
import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  ControllerEvent,
  EventBody,
  Handoff,
  ReadBack,
} from '../delivery-controller/model.ts';
import { LIMITS } from '../delivery-controller/night.ts';
import { decide, reduce } from '../delivery-controller/policy.ts';
import {
  BASE,
  decisionsAfter,
  done,
  evidence,
  GOOD,
  HANDOFF,
  HEAD,
  identified,
  LANDED,
  OLD_BASE,
  OLD_HEAD,
  pull,
  reasonsIn,
  records,
  ROWS,
  TARGET,
  withoutRun,
} from './support/delivery-conditions.ts';

test('with every condition good the records are published first', () => {
  assert.deepEqual(decisionsAfter({}), [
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

for (const [reasons, change, later] of ROWS)
  test(`not submitted: ${reasons}${later ? ' (by a later event)' : ''}`, () => {
    const decisions = decisionsAfter(change, later);
    assert.ok(!decisions.some(({ kind }) => kind === 'submit'));
    assert.equal(reasonsIn(decisions), reasons);
  });

test('an answer that could not be read is forgotten once the same run is read again', () => {
  const again = decisionsAfter({}, [withoutRun('unreadable'), evidence('ci', HEAD)]);
  assert.deepEqual(
    again.map(({ kind }) => kind),
    ['submit'],
  );
});

test('an entry of ours that landed with another head stops the target and counts nothing', () => {
  const landing = pull({ state: 'merged', head: OLD_HEAD, landed: LANDED });
  const decisions = decisionsAfter({}, [...done('enqueue', 'present'), landing]);
  assert.deepEqual(decisions, [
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

const merged = pull({ state: 'merged', landed: LANDED });
const queued = pull({ queued: true });
const group = (entry: string): EventBody => ({
  type: 'queue',
  entries: [{ pullRequest: 10, entry }],
});
const published = done('publish_records', 'present', 'tip-1');
const damaged = done('publish_records', 'presenT' as ReadBack);
const entered = done('enqueue', 'present');
const [open, isOurs] = entered as [EventBody, EventBody];
const isNotOurs = done('enqueue', 'absent')[1]!;
/** What holds and what is done after these events, with every condition good before them. */
const LATER: readonly [name: string, expected: string, ...events: EventBody[]][] = [
  ['records go after the entry', 'submission_in_flight', ...published, ...entered, records()],
  ['an answer is damaged', 'publish_records_unknown', ...damaged],
  ['our entry is open', 'queue_busy, read_back', open, group(LANDED), merged],
  ['an open entry was ours and landed', 'delivery', open, merged, isOurs],
  ['a foreign one waits', 'foreign_queue_entry, queue_busy', open, queued, isNotOurs],
  [
    'a person has accepted the foreign one',
    'queue_busy',
    ...[open, group(LANDED), queued, isNotOurs],
    ...[{ type: 'reconciled', by: 'owner', note: 'looked' } as const, group(LANDED)],
  ],
  ['our group landed', 'queue_busy, delivery', ...entered, group(OLD_BASE), group(LANDED), merged],
  [
    'another commit than our group landed',
    'foreign_landing, queue_busy, returned',
    ...entered,
    group(OLD_BASE),
    merged,
  ],
];

for (const [name, expected, ...events] of LATER)
  test(`after a submission: ${name}`, () => {
    const found = decisionsAfter({}, events).flatMap((decision) =>
      decision.kind === 'hold' ? decision.missing.map(({ reason }) => reason) : decision.kind,
    );
    assert.equal(found.filter((kind) => kind !== 'wait').join(', '), expected);
  });

test('an old observation that arrives again changes nothing', () => {
  const out = identified([...Object.values(GOOD), ...published]);
  const reading = out.length;
  const newBase = [{ type: 'tip', commit: OLD_BASE }, evidence('audit', OLD_BASE, 'red')] as const;
  const red = newBase.map((body, at) => ({ ...body, reading, id: `new-${at}`, target: TARGET }));
  const old = { id: 'old', target: TARGET };
  for (const [events, late] of [
    [[...out, ...red], { ...old, ...GOOD.tip, reading: reading - 1 }],
    // It said nothing new when it came first, so the reading after it had the same number.
    [[...out, ...red], { ...old, ...GOOD.tip, reading }],
    // Read before our records were out.
    [out, { ...old, ...records(), reading: reading - 2 }],
  ] as [ControllerEvent[], ControllerEvent][]) {
    const state = reduce(events);
    assert.deepEqual(decide(reduce([late], state)), decide(state));
  }
});

test('authorised priority goes first, then satisfied dependencies, then the order of handoffs', () => {
  const handoffs: Partial<Handoff>[] = [
    { pullRequest: 11, dependencies: [8] },
    { pullRequest: 12 },
    { pullRequest: 13 },
    { pullRequest: 14, priority: { value: 1, authorisedBy: 'architect-1' } },
    // Nobody gave this session a role, so its claim counts as none.
    { pullRequest: 15, priority: { value: 9, authorisedBy: 'architect-2' } },
  ];
  const bodies = handoffs.flatMap((changed): EventBody[] => {
    const { pullRequest = 0 } = changed;
    const checks = (['ci', 'queue_gate', 'review'] as const).map((fact): EventBody => {
      const about = { fact, pullRequest, subject: HEAD, run: 5, attempt: 1 };
      return { type: 'evidence', evidence: { ...about, result: 'green' } };
    });
    const attempt = `${pullRequest}-1`;
    const handoff = { ...HANDOFF, dependencies: [], ...changed, attempt };
    return [{ type: 'handoff', handoff }, pull({ pullRequest }), ...checks];
  });
  const granted: EventBody[] = [
    { type: 'limits', commit: BASE, limits: LIMITS },
    { type: 'session_authorised', session: 'architect-1', role: 'architect', by: 'owner' },
  ];
  // Three places in preparation, taken by those that lack only the work of a machine.
  assert.deepEqual(
    decide(reduce(identified([...bodies, GOOD.tip, ...granted]))).flatMap((decision) =>
      decision.kind === 'wait' ? [`${decision.pullRequest} ${decision.stock}`] : [],
    ),
    [
      '14 in_preparation',
      '12 in_preparation',
      '13 in_preparation',
      '15 handed_over',
      '11 handed_over',
    ],
  );
});
