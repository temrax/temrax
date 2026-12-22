// Each GraphQL text of the adapter selects exactly what its reader reads: the answer built from the
// text's own selection passes the exact reader, and nothing else is needed. A recorded answer in
// the other tests could drift from the text; this one cannot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeAnswer,
  ENQUEUE_MUTATION,
  enqueuedEntry,
  QUEUE_QUERY,
  READ_QUERY,
  readPullAnswer,
  readQueueAnswer,
} from '../src/answers.ts';
import { answerFor, selectionMismatch, selectionOf } from './support/graphql-shape.ts';

const HEAD = 'f'.repeat(40);
const TIP = 'e'.repeat(40);
const bytes = (text: string) => new TextEncoder().encode(text);

test('the read query selects exactly the fields the exact reader reads', () => {
  const answer = answerFor(READ_QUERY, {
    'defaultBranchRef.name': 'trunk',
    id: 'PR_kwDOExample0007',
    number: 7,
    state: 'OPEN',
    isDraft: false,
    headRefOid: HEAD,
    baseRefName: 'main',
    baseRefOid: TIP,
    oid: TIP,
  });
  assert.deepEqual(readPullAnswer(decodeAnswer(bytes(answer))!, 7), {
    target: 'trunk',
    node: 'PR_kwDOExample0007',
    state: 'OPEN',
    draft: false,
    head: HEAD,
    branch: 'main',
    branchTip: TIP,
    landedOn: TIP,
    queued: true,
    queue: true,
  });
});

test('the enqueue mutation selects the entry the reader reads; earlier selections name none', () => {
  const entry = (text: string, leaves: Record<string, unknown>) =>
    enqueuedEntry(decodeAnswer(bytes(answerFor(text, leaves))));
  assert.equal(entry(ENQUEUE_MUTATION, { id: 'MQE_kwDOExample0001' }), true);
  // The entry's position, and its group commit, which is not the pull request's head.
  for (const [selection, leaves] of [
    ['position', { position: 1 }],
    ['headCommit { oid }', { oid: HEAD }],
  ] as const) {
    const earlier = ENQUEUE_MUTATION.replace(
      'mergeQueueEntry { id }',
      `mergeQueueEntry { ${selection} }`,
    );
    assert.notEqual(earlier, ENQUEUE_MUTATION);
    assert.equal(entry(earlier, leaves), false, selection);
  }
});

test('the queue query selects exactly the fields the exact reader reads', () => {
  const GROUP = 'a'.repeat(40);
  const answer = answerFor(QUEUE_QUERY, {
    'defaultBranchRef.name': 'trunk',
    'target.oid': TIP,
    hasNextPage: false,
    id: 'MQE_lQDOExample0001',
    position: 1,
    'nodes.state': 'AWAITING_CHECKS',
    'baseCommit.oid': TIP,
    'headCommit.oid': GROUP,
    'nodes.oid': TIP,
    number: 7,
    headRefOid: HEAD,
    'pullRequest.state': 'OPEN',
  });
  assert.equal(selectionMismatch(QUEUE_QUERY, answer), null);
  assert.deepEqual(readQueueAnswer(decodeAnswer(bytes(answer))!), {
    target: 'trunk',
    tip: TIP,
    entries: [
      {
        id: 'MQE_lQDOExample0001',
        position: 1,
        state: 'AWAITING_CHECKS',
        base: TIP,
        group: { commit: GROUP, parents: [TIP] },
        pull: { number: 7, head: HEAD, state: 'OPEN' },
      },
    ],
  });
  // A selection without the parents, or with the tree, leaves the reader's fields.
  for (const [from, to] of [
    ['headCommit { oid parents(first: 2) { nodes { oid } } }', 'headCommit { oid }'],
    ['baseCommit { oid }', 'baseCommit { oid tree { oid } }'],
  ] as const) {
    const other = QUEUE_QUERY.replace(from, to);
    assert.notEqual(other, QUEUE_QUERY);
    const text = answerFor(other, {
      'defaultBranchRef.name': 'trunk',
      'target.oid': TIP,
      hasNextPage: false,
      id: 'MQE_lQDOExample0001',
      position: 1,
      'nodes.state': 'AWAITING_CHECKS',
      oid: TIP,
      number: 7,
      headRefOid: HEAD,
      'pullRequest.state': 'OPEN',
    });
    assert.throws(() => readQueueAnswer(decodeAnswer(bytes(text))!), /invalid_record/, to);
    assert.notEqual(selectionMismatch(QUEUE_QUERY, text), null);
  }
});

test('the selection check names every field outside the selection and accepts null fields', () => {
  const text = 'query { a { b c { d } nodes { e } } }';
  assert.equal(
    selectionMismatch(text, '{"data":{"a":{"b":1,"c":null,"nodes":[{"e":2},{"e":3}]}}}'),
    null,
  );
  assert.equal(selectionMismatch(text, '{"data":{"a":null}}'), null);
  for (const answer of [
    '{"data":{"a":{"b":1,"c":{"d":1},"nodes":[]}},"errors":[]}',
    '{"data":{"a":{"b":1,"c":{"d":1}}}}',
    '{"data":{"a":{"b":1,"c":{"d":1,"x":1},"nodes":[]}}}',
    '{"data":{"a":{"b":{"z":1},"c":{"d":1},"nodes":[]}}}',
    '{"data":{"a":{"b":1,"c":{"d":1},"nodes":{"e":1}}}}',
    '{"data":{"a":{"b":1,"c":{"d":1},"nodes":[{"e":1,"f":2}]}}}',
    '{"data":{"a":{"b":1,"c":[],"nodes":[]}}}',
  ])
    assert.notEqual(selectionMismatch(text, answer), null, answer);
});

test('the selection reader reads arguments, fragments and lists as GitHub answers them', () => {
  const text =
    'query($a: Int!) { x(first: $a, path: "p(q)") { ... on Commit { y z(k: "v") { nodes { w } } } } }';
  assert.deepEqual(JSON.parse(answerFor(text, { y: 1, w: 2 })), {
    data: { x: { y: 1, z: { nodes: [{ w: 2 }] } } },
  });
  assert.throws(() => answerFor(text, { y: 1 }), /no value for the leaf w/);
  assert.throws(() => selectionOf('query { x { y }'), /unclosed/);
});
