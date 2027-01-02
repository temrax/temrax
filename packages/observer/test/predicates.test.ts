import assert from 'node:assert/strict';
import test from 'node:test';
import {
  readJournalEntry,
  readObserverEvent,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import {
  defaultPredicate,
  mergedWithRouterApprovalPredicate,
  predicateById,
  withQueueDecisions,
  type DeliveryFacts,
} from '../src/index.ts';
import { event, journal, reviewRound, sha256 } from './support/events.ts';

// Hand-classified examples (REQ-OBS-004). Delivery TOY.1 merged at 10:00; every time is invented.
const facts: DeliveryFacts = {
  delivery: 'TOY.1',
  merges: [
    {
      delivery: 'TOY.1',
      commit: 'a'.repeat(40),
      tree: 'b'.repeat(40),
      mergedAt: '2026-01-02T10:00:00.000Z',
      pullRequest: 11,
    },
  ],
};
const unmerged: DeliveryFacts = { delivery: 'TOY.1', merges: [] };
const own = { delivery: 'TOY.1' };

const verification = (
  at: string | null,
  status: 'passed' | 'failed' | 'blocked' = 'passed',
  extra: { complete?: boolean; gateValid?: boolean | null; delivery?: string } = {},
) =>
  event(
    'verification_outcome',
    {
      run: sha256(`toy-run-${at}-${status}`),
      status,
      complete: extra.complete ?? true,
      gateValid: extra.gateValid === undefined ? true : extra.gateValid,
      candidate: 'c'.repeat(40),
    },
    { adapter: 'verify-result', at, context: { delivery: extra.delivery ?? 'TOY.1' } },
  );

type Verdict = 'approve' | 'request_changes';
const review = (
  verdict: Verdict | 'blocked',
  at: string | null,
  extra: {
    role?: string;
    operation?: 'review' | 'qa' | 'role';
    adapter?: string;
    delivery?: string;
    major?: number;
    blocker?: number;
  } = {},
) =>
  event(
    'review_outcome',
    verdict === 'blocked'
      ? {
          operation: extra.operation ?? 'review',
          status: 'blocked',
          verdict: null,
          findings: null,
          result: sha256(`toy-${at}`),
        }
      : (extra.operation ?? 'review') === 'review'
        ? {
            operation: 'review',
            status: 'finished',
            verdict,
            findings: { blocker: extra.blocker ?? 0, major: extra.major ?? 0, minor: 1 },
            result: sha256(`toy-${at}-${verdict}`),
          }
        : {
            operation: extra.operation as 'qa' | 'role',
            status: 'finished',
            verdict: null,
            findings: null,
            result: sha256(`toy-${at}`),
          },
    {
      adapter: extra.adapter ?? 'router-result',
      at,
      context: {
        delivery: extra.delivery ?? 'TOY.1',
        ...(extra.role === undefined
          ? { role: 'code' }
          : extra.role === ''
            ? {}
            : { role: extra.role }),
      },
    },
  );

const green = verification('2026-01-02T09:00:00Z');
const approved = review('approve', '2026-01-02T09:30:00Z');
const judge = (events: readonly ObserverEvent[], with_: DeliveryFacts = facts) =>
  defaultPredicate.judge(with_, events);

test('default: checked with a merge, a last green verification with a valid gate and a last approval per assignment', () => {
  assert.deepEqual(judge([green, approved]), { checked: true, reasons: [] });
  // A review after the merge still counts (the record may arrive later); a verification must not.
  assert.equal(judge([green, review('approve', '2026-01-02T11:00:00Z')]).checked, true);
});

test('default: each missing part is named', () => {
  const cases: [string, readonly ObserverEvent[], DeliveryFacts, readonly string[]][] = [
    ['no merge', [green, approved], unmerged, ['merge_unknown']],
    [
      'verification only after the merge',
      [verification('2026-01-02T11:00:00Z'), approved],
      facts,
      ['verification_missing'],
    ],
    ['verification without time', [verification(null), approved], facts, ['verification_missing']],
    [
      'verification of another delivery',
      [verification('2026-01-02T09:00:00Z', 'passed', { delivery: 'TOY.2' }), approved],
      facts,
      ['verification_missing'],
    ],
    [
      'last verification red',
      [green, verification('2026-01-02T09:30:00Z', 'failed'), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green without a valid gate',
      [verification('2026-01-02T09:00:00Z', 'passed', { gateValid: null }), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green but incomplete',
      [verification('2026-01-02T09:00:00Z', 'passed', { complete: false }), approved],
      facts,
      ['verification_not_green'],
    ],
    [
      'green and red at the same last time',
      [green, verification('2026-01-02T09:00:00Z', 'failed'), approved],
      facts,
      ['verification_order_unknown'],
    ],
    ['no review', [green], facts, ['review_missing']],
    [
      'only QA and role calls',
      [
        green,
        review('approve', '2026-01-02T09:30:00Z', { operation: 'qa' }),
        review('approve', '2026-01-02T09:31:00Z', { operation: 'role' }),
      ],
      facts,
      ['review_missing'],
    ],
    [
      'approval then request for changes',
      [green, approved, review('request_changes', '2026-01-02T09:45:00Z')],
      facts,
      ['review_not_approved'],
    ],
    [
      'a blocked last review',
      [green, approved, review('blocked', '2026-01-02T09:45:00Z')],
      facts,
      ['review_not_approved'],
    ],
    [
      'a second assignment not approved',
      [green, approved, review('request_changes', '2026-01-02T09:30:00Z', { role: 'image' })],
      facts,
      ['review_not_approved'],
    ],
    [
      'outcomes without time that disagree',
      [green, review('request_changes', null), review('approve', null)],
      facts,
      ['review_order_unknown'],
    ],
    [
      'an approval that leaves a major finding open',
      [green, review('approve', '2026-01-02T09:30:00Z', { major: 1 })],
      facts,
      ['review_not_approved'],
    ],
    [
      'an approval that leaves a blocker open',
      [green, review('approve', '2026-01-02T09:30:00Z', { blocker: 1 })],
      facts,
      ['review_not_approved'],
    ],
    [
      'a red verification without time beside a timed green one',
      [green, verification(null, 'failed'), approved],
      facts,
      ['verification_order_unknown'],
    ],
  ];
  for (const [name, events, delivery, reasons] of cases)
    assert.deepEqual(judge(events, delivery), { checked: false, reasons }, name);
});

test('default: request for changes, then approval; outcomes without time that all approve', () => {
  assert.equal(
    judge([green, review('request_changes', '2026-01-02T09:00:00Z'), approved]).checked,
    true,
  );
  assert.equal(
    judge([green, review('approve', null), review('approve', null, { role: '' })]).checked,
    true,
  );
});

function stored(
  original: ReturnType<typeof review>,
  round: number,
  role = 'code',
  pullRequest = 11,
) {
  return readObserverEvent(
    JSON.stringify({
      ...original,
      schemaVersion: 2,
      occurredAt: null,
      eventId: sha256(original.eventId + '-store'),
      source: { ...original.source, adapter: 'review-verdict', clientVersion: null },
      context: { ...own, role },
      payload: {
        ...original.payload,
        record: sha256(original.eventId),
        round,
        binding: {
          repository: sha256('toy'),
          pullRequest,
          base: '1'.repeat(40),
          head: '2'.repeat(40),
        },
        profile: { id: 'toy', family: 'toy', provider: 'toy', model: 'example-1', effort: 'high' },
        roleState: null,
      },
    }),
  );
}

test('a squash needs tests and approval for the landed files', () => {
  const delivery = '7';
  const merge = { ...facts.merges[0]!, delivery, pullRequest: 7, base: '1'.repeat(40) };
  const landed = { delivery, merges: [merge] };
  const run = (candidate: string, tree: string) =>
    readObserverEvent(
      JSON.stringify({
        ...green,
        eventId: sha256(candidate),
        schemaVersion: 2,
        source: { ...green.source, clientVersion: null },
        context: { delivery, client: 'verify' },
        payload: { ...green.payload, candidate, tree, base: merge.base, mode: 'required' },
      }),
    );
  const earlier = '2'.repeat(40);
  const head = '4'.repeat(40);
  const stale = run(earlier, '3'.repeat(40));
  const current = run(head, merge.tree);
  const previous = reviewRound(2, delivery, green.observedAt, merge.base, earlier);
  const approved = reviewRound(3, delivery, green.observedAt, merge.base, head);
  assert.equal(judge([stale, ...previous], landed).checked, false);
  assert.equal(judge([stale, ...approved], landed).checked, false);
  assert.equal(judge([current, ...previous], landed).checked, false);
  assert.equal(judge([current, approved[0]!], landed).checked, false);
  const interim = mergedWithRouterApprovalPredicate;
  assert.equal(interim.judge(landed, [current, ...previous]).checked, false);
  assert.equal(interim.judge(landed, [current, ...approved]).checked, true);
  assert.equal(judge([stale, ...previous, current, ...approved], landed).checked, true);
  assert.equal(judge([current, approved[1]!], landed).checked, true);
});

test('a version 1 journal keeps its answer when the same reviews reach the store later', () => {
  const changes = review('request_changes', '2026-01-02T09:15:00Z');
  const original = journal([green, changes, approved]).map((line) => readJournalEntry(line).event);
  assert.ok(original.every((item) => item.schemaVersion === 1));
  assert.deepEqual(judge(original), { checked: true, reasons: [] });
  assert.deepEqual(judge([...original, stored(approved, 2)]), judge(original));
  // A recorded role can be more specific than the old router context. Match by result.
  assert.deepEqual(judge([stored(changes, 1, 'review'), ...original]), judge(original));
  const untimed = journal([green, review('request_changes', null), review('approve', null)]).map(
    (line) => readJournalEntry(line).event,
  );
  assert.deepEqual(judge(untimed), { checked: false, reasons: ['review_order_unknown'] });
});

test('only rounds of the same assignment on the same pull are comparable', () => {
  const changes = review('request_changes', null);
  const approval = stored(approved, 2);
  const first = stored(changes, 1);
  for (const order of [
    [first, approval],
    [approval, first],
  ])
    assert.equal(judge([green, ...order]).checked, true);
  for (const other of [
    stored(changes, 1, 'image'),
    stored(changes, 1, 'code', 12),
    stored(changes, 3),
  ]) {
    assert.deepEqual(judge([green, approval, other]), {
      checked: false,
      reasons: ['review_not_approved'],
    });
  }
});

test('interim: merged and one valid approval of the router bound to the delivery', () => {
  const interim = (events: readonly ObserverEvent[], with_: DeliveryFacts = facts) =>
    mergedWithRouterApprovalPredicate.judge(with_, events);
  // No verification or gate is needed; times are not needed either.
  assert.deepEqual(interim([review('request_changes', null), review('approve', null)]), {
    checked: true,
    reasons: [],
  });
  const missing = { checked: false, reasons: ['pinned_approval_missing'] };
  assert.deepEqual(interim([review('request_changes', null)]), missing);
  assert.deepEqual(interim([review('approve', null, { adapter: 'toy-adapter' })]), missing);
  assert.deepEqual(interim([review('approve', null, { delivery: 'TOY.2' })]), missing);
  assert.deepEqual(interim([review('approve', null, { major: 1 })]), missing);
  assert.deepEqual(interim([review('approve', null, { operation: 'qa' })]), missing);
  assert.deepEqual(interim([review('blocked', null)]), missing);
  assert.deepEqual(interim([review('approve', null)], unmerged), {
    checked: false,
    reasons: ['merge_unknown'],
  });
});

/** What the merge queue's gate decided about the commit that landed, as its run record says it. */
function queued(
  decision: 'would-merge' | 'would-block',
  { reasonCount = decision === 'would-merge' ? 0 : 1, attempt = 1, group = 'a' } = {},
) {
  const [merge] = facts.merges;
  const at = { schemaVersion: 2, stream: 'operational', occurredAt: null };
  return readObserverEvent(
    JSON.stringify({
      ...{ ...at, observedAt: '2026-02-01T00:00:00Z', kind: 'gate_decision' },
      eventId: sha256(`queued-${decision}-${attempt}-${group}`),
      source: {
        ...{ adapter: 'gate-queue', adapterVersion: 1 },
        ...{ formatVersion: 'queue-run-1', clientVersion: null },
      },
      context: { delivery: 'TOY.1', run: sha256('toy-queue-run') },
      payload: {
        ...{ origin: 'queue', group: group.repeat(40), attempt, digest: sha256('decision') },
        subject: {
          ...{ repository: sha256('repo'), pullRequest: merge!.pullRequest },
          ...{ base: 'd'.repeat(40), head: 'e'.repeat(40), tree: merge!.tree },
        },
        ...{ effectLevel: 'observing', decision, reasonCount },
      },
    }),
  );
}
const landed = (...events: ObserverEvent[]) => withQueueDecisions([facts], events)[0]!;

test('default: the decision of the merge queue for the landed commit needs no single event', () => {
  // Whether a review counted is not in the record, so the level needs a recorded approval.
  const decided = landed(queued('would-merge'));
  assert.deepEqual(judge([], decided), { checked: true, reasons: [] });
  const reviewed = { checked: true, reasons: [], level: 'tests + review' };
  assert.deepEqual(judge([approved], decided), reviewed);
  // The queue judged another commit, or its last attempt did not pass.
  const missing = judge([]);
  assert.equal(missing.checked, false);
  assert.deepEqual(judge([], landed(queued('would-merge', { group: 'f' }))), missing);
  const repeated = [queued('would-block', { attempt: 2 }), queued('would-merge')];
  assert.deepEqual(judge([], landed(...repeated)), missing);
});

test('interim: the decision of the merge queue counts, and an approval stays the second way', () => {
  const interim = mergedWithRouterApprovalPredicate;
  assert.deepEqual(interim.judge(landed(queued('would-merge')), []), {
    checked: true,
    reasons: [],
  });
  const blocked = landed(queued('would-block'));
  assert.deepEqual(interim.judge(blocked, []).reasons, ['pinned_approval_missing']);
  assert.deepEqual(interim.judge(blocked, [approved]), { checked: true, reasons: [] });
});

test('an observing gate that would merge has no reason against it', () => {
  assert.throws(() => queued('would-merge', { reasonCount: 1 }), /invalid_document/u);
  assert.equal(landed(queued('would-block')).merges[0]!.decision, undefined);
});

test('a configuration names its predicate by id', () => {
  assert.equal(predicateById('default'), defaultPredicate);
  assert.equal(predicateById('merged-router-approval'), mergedWithRouterApprovalPredicate);
  assert.equal(predicateById('toString'), null);
  assert.equal(predicateById(1 as unknown as string), null);
});

// Git stores whole seconds, a run milliseconds. TOY.1 and pull request 7 merged at 10:00:00.
const SAME_SECOND = '2026-01-02T10:00:00.286Z';
const HEAD = '4'.repeat(40);
const testedRun = (
  at: string,
  candidate: string,
  tree: string,
  { delivery = '7', status = 'passed' as 'passed' | 'failed' } = {},
) =>
  readObserverEvent(
    JSON.stringify({
      ...verification(at, status),
      eventId: sha256(`${at}-${candidate}-${tree}-${status}`),
      schemaVersion: 2,
      source: { ...green.source, clientVersion: null },
      context: { delivery, client: 'verify' },
      payload: {
        ...verification(at, status).payload,
        candidate,
        tree,
        base: '1'.repeat(40),
        mode: 'required',
      },
    }),
  );
const pull = (mergedAt: string): DeliveryFacts => ({
  delivery: '7',
  merges: [{ ...facts.merges[0]!, delivery: '7', pullRequest: 7, base: '1'.repeat(40), mergedAt }],
});
const LANDED = facts.merges[0]!;

test('a run in the second of the merge counts by what it tested, never by a guess', () => {
  const merged = pull(LANDED.mergedAt);
  const reasonsOf = (run: ObserverEvent, where = merged) => judge([run], where).reasons;
  const verificationOf = (run: ObserverEvent, where = merged) =>
    reasonsOf(run, where).filter((reason) => reason.startsWith('verification'));
  // The head of the branch, with the files that landed.
  assert.deepEqual(verificationOf(testedRun(SAME_SECOND, HEAD, LANDED.tree)), []);
  assert.deepEqual(verificationOf(testedRun('2026-01-02T10:00:00.999Z', HEAD, LANDED.tree)), []);
  for (const [label, run, where] of [
    [
      'the next second is after the merge',
      testedRun('2026-01-02T10:00:01.000Z', HEAD, LANDED.tree),
      merged,
    ],
    [
      'the merge commit was there only after the merge',
      testedRun(SAME_SECOND, LANDED.commit, LANDED.tree),
      merged,
    ],
    ['other files landed', testedRun(SAME_SECOND, HEAD, '3'.repeat(40)), merged],
    [
      'a merge time with milliseconds decides by itself',
      testedRun(SAME_SECOND, HEAD, LANDED.tree),
      pull('2026-01-02T10:00:00.100Z'),
    ],
  ] as const)
    assert.deepEqual(verificationOf(run, where), ['verification_missing'], label);
  // An approval of that head counts with the run that shows its files landed.
  const reviews = reviewRound(3, '7', green.observedAt, '1'.repeat(40), HEAD);
  assert.deepEqual(judge([testedRun(SAME_SECOND, HEAD, LANDED.tree), ...reviews], merged), {
    checked: true,
    reasons: [],
  });
});

test('a red run in the second of the merge is not passed over for an earlier green one', () => {
  const early = '2026-01-02T09:00:00Z';
  const merged = pull(LANDED.mergedAt);
  const reviews = reviewRound(3, '7', green.observedAt, '1'.repeat(40), HEAD);
  const red = { status: 'failed' } as const;
  const before = [testedRun(early, HEAD, LANDED.tree), ...reviews];
  assert.equal(judge(before, merged).checked, true);
  assert.deepEqual(
    judge([...before, testedRun(SAME_SECOND, HEAD, LANDED.tree, red)], merged).reasons,
    ['verification_not_green'],
  );
  // After the merge it says nothing about it.
  assert.equal(
    judge([...before, testedRun(SAME_SECOND, LANDED.commit, LANDED.tree, red)], merged).checked,
    true,
  );
  // A project with names of its own can record a run without its files: no order can be shown.
  const unnamed = verification(SAME_SECOND);
  assert.deepEqual(judge([unnamed, approved]).reasons, ['verification_missing']);
  assert.deepEqual(judge([green, approved, verification(SAME_SECOND, 'failed')]).reasons, [
    'verification_order_unknown',
  ]);
  assert.equal(judge([green, approved, unnamed]).checked, true);
});
