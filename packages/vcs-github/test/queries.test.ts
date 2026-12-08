// Each GraphQL text of the adapter selects exactly what its reader reads: the answer built from the
// text's own selection passes the exact reader, and nothing else is needed. A recorded answer in
// the other tests could drift from the text; this one cannot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeAnswer,
  ENQUEUE_MUTATION,
  enqueuedEntry,
  READ_QUERY,
  readPullAnswer,
} from '../src/answers.ts';
import { answerFor, selectionOf } from './support/graphql-shape.ts';

const HEAD = 'f'.repeat(40);
const TIP = 'e'.repeat(40);
const bytes = (text: string) => new TextEncoder().encode(text);

test('the read query selects exactly the fields the exact reader reads', () => {
  const answer = answerFor(READ_QUERY, {
    id: 'PR_kwDOExample0007',
    number: 7,
    state: 'OPEN',
    isDraft: false,
    headRefOid: HEAD,
    baseRefName: 'main',
    oid: TIP,
  });
  assert.deepEqual(readPullAnswer(decodeAnswer(bytes(answer))!, 7), {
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

test('the selection reader reads arguments, fragments and lists as GitHub answers them', () => {
  const text =
    'query($a: Int!) { x(first: $a, path: "p(q)") { ... on Commit { y z(k: "v") { nodes { w } } } } }';
  assert.deepEqual(JSON.parse(answerFor(text, { y: 1, w: 2 })), {
    data: { x: { y: 1, z: { nodes: [{ w: 2 }] } } },
  });
  assert.throws(() => answerFor(text, { y: 1 }), /no value for the leaf w/);
  assert.throws(() => selectionOf('query { x { y }'), /unclosed/);
});
