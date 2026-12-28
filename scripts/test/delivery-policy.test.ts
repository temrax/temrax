// One row per condition of a submission: with all of them good it is submitted, with exactly one
// bad it is not, and the decision names that reason and whose it is.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  POLICY_VERSION,
  preliminarySubject,
  type ControllerEvent,
  type EventBody,
  type Fact,
  type Handoff,
  type Pull,
  type Result,
} from '../delivery-controller/model.ts';
import { decide, reduce } from '../delivery-controller/policy.ts';

const TARGET = { repositoryId: 7, ref: 'refs/heads/main' };
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const OLD_BASE = 'd'.repeat(40);
const LANDED = 'e'.repeat(40);

const HANDOFF: Handoff = {
  target: TARGET,
  pullRequest: 10,
  head: HEAD,
  observedBase: BASE,
  policyVersion: POLICY_VERSION,
  pinVersion: 'pin-1',
  evidence: [],
  dependencies: [9],
  priority: null,
  owner: 'worker-1',
  attempt: '10-1',
};
const PULL: Pull = {
  pullRequest: 10,
  state: 'open',
  draft: false,
  head: HEAD,
  queued: false,
  landed: null,
};
const DEPENDENCY: Pull = { ...PULL, pullRequest: 9, state: 'merged', landed: LANDED };

const pull = (changed: Partial<Pull> = {}): EventBody => ({
  type: 'pull',
  pull: { ...PULL, ...changed },
});
function evidence(fact: Fact, subject: string, result: Result = 'green', attempt = 1): EventBody {
  const pullRequest = fact === 'audit' ? null : 10;
  return { type: 'evidence', evidence: { fact, pullRequest, subject, run: 5, attempt, result } };
}

function withoutRun(result: Result): EventBody {
  const about = { fact: 'ci', pullRequest: 10, subject: HEAD, run: null, attempt: 1 } as const;
  return { type: 'evidence', evidence: { ...about, result } };
}

/** Every condition by name; a row replaces one of them, and null leaves it out. */
const GOOD = {
  handoff: { type: 'handoff', handoff: HANDOFF },
  pull: pull(),
  dependency: { type: 'pull', pull: DEPENDENCY },
  dependencyAudit: evidence('audit', LANDED),
  tip: { type: 'tip', commit: BASE },
  queue: { type: 'queue', entries: [] },
  ci: evidence('ci', HEAD),
  queueGate: evidence('queue_gate', HEAD),
  review: evidence('review', HEAD),
  preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE)),
  audit: evidence('audit', BASE),
} satisfies Record<string, EventBody>;

type Change = Partial<Record<keyof typeof GOOD, EventBody | null>>;

function identified(bodies: readonly EventBody[]): ControllerEvent[] {
  return bodies.map((body, index) => ({ ...body, id: `event-${index}`, target: TARGET }));
}

function decisionsAfter(change: Change, later: readonly EventBody[] = []) {
  const bodies = Object.values({ ...GOOD, ...change }).filter((body) => body !== null);
  return decide(reduce(identified([...bodies, ...later])));
}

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

const other = { type: 'queue', entries: [{ pullRequest: 99, entry: 'x' }] } as const;

const ROWS: readonly [reasons: string, change: Change, later?: readonly EventBody[]][] = [
  ['pull_missing machine', { pull: null }],
  ['pull_closed package_owner', { pull: pull({ state: 'closed' }) }],
  ['pull_other_target package_owner', { pull: pull({ state: 'other_target' }) }],
  ['pull_draft package_owner', { pull: pull({ draft: true }) }],
  ['head_moved package_owner', { pull: pull({ head: OLD_HEAD }) }],
  ['ci_missing machine', { ci: null }],
  ['ci_pending machine', { ci: evidence('ci', HEAD, 'pending') }],
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red') }],
  ['ci_skipped package_owner', { ci: evidence('ci', HEAD, 'skipped') }],
  ['ci_ambiguous repository_owner', { ci: evidence('ci', HEAD, 'ambiguous') }],
  ['ci_superseded machine', { ci: evidence('ci', OLD_HEAD) }],
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red', 2) }, [evidence('ci', HEAD)]],
  ['ci_ambiguous repository_owner', {}, [evidence('ci', HEAD, 'red')]],
  // Evidence without a run behind it can take an answer away, never turn a red run green.
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red') }, [withoutRun('green')]],
  ['ci_unreadable machine', {}, [withoutRun('unreadable')]],
  ['queue_gate_missing machine', { queueGate: null }],
  ['queue_gate_skipped package_owner', { queueGate: evidence('queue_gate', HEAD, 'skipped') }],
  ['review_missing reviewer', { review: null }],
  ['review_red package_owner', { review: evidence('review', HEAD, 'red') }],
  ['review_superseded reviewer', { review: evidence('review', OLD_HEAD) }],
  ['preliminary_missing machine', { preliminary: null }],
  [
    'preliminary_red package_owner',
    { preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE), 'red') },
  ],
  [
    'preliminary_superseded machine',
    { preliminary: evidence('preliminary', preliminarySubject(HEAD, OLD_BASE)) },
  ],
  ['dependency_not_audited machine', { dependencyAudit: evidence('audit', LANDED, 'pending') }],
  ['queue_missing machine', { queue: null }],
  ['foreign_queue_entry repository_owner, queue_busy machine', { queue: other }],
  // Reconciled by a person, the entry no longer stops the target; it still fills the queue.
  ['queue_busy machine', { queue: other }, [{ type: 'reconciled', by: 'owner', note: 'known' }]],
  ['foreign_record repository_owner', {}, [{ type: 'records', attempts: ['unknown-1'] }]],
  ['audit_pending machine', { audit: evidence('audit', BASE, 'pending') }],
  ['audit_red repository_owner', { audit: evidence('audit', BASE, 'red') }],
  ['audit_superseded machine', { audit: evidence('audit', OLD_BASE) }],
];

for (const [reasons, change, later] of ROWS)
  test(`not submitted: ${reasons}${later ? ' (by a later event)' : ''}`, () => {
    const decisions = decisionsAfter(change, later);
    assert.ok(!decisions.some(({ kind }) => kind === 'submit'));
    const missing = decisions.flatMap((d) => ('missing' in d ? d.missing : []));
    assert.equal(missing.map(({ reason, owner }) => `${reason} ${owner}`).join(', '), reasons);
  });

test('an answer that could not be read is forgotten once the same run is read again', () => {
  const again = decisionsAfter({}, [withoutRun('unreadable'), evidence('ci', HEAD)]);
  assert.deepEqual(
    again.map(({ kind }) => kind),
    ['submit'],
  );
});

test('an entry of ours that landed with another head stops the target and counts nothing', () => {
  const effect = { effect: 'enqueue', attempt: '10-1' } as const;
  const later: EventBody[] = [
    { type: 'intent', ...effect, base: BASE },
    { type: 'result', ...effect, outcome: 'present' },
    pull({ state: 'merged', head: OLD_HEAD, landed: LANDED }),
  ];
  const decisions = decisionsAfter({}, later);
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

test('authorised priority goes first, then satisfied dependencies, then the order of handoffs', () => {
  const handoffs: Partial<Handoff>[] = [
    { pullRequest: 11, dependencies: [8] },
    { pullRequest: 12 },
    { pullRequest: 13 },
    { pullRequest: 14, priority: { value: 1, authorisedBy: 'owner' } },
    { pullRequest: 15 },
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
  // Three places in preparation, taken by those that lack only the work of a machine.
  assert.deepEqual(
    decide(reduce(identified([...bodies, GOOD.tip]))).flatMap((decision) =>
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
