// `groupEntry` against recorded GitHub answers: one query of fixed text, the note's table row by
// row, each case with its twin, and every answer that is not exactly the expected one refused.
// Every recorded answer of a well-formed reading is checked against the query's own selection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { QUEUE_QUERY } from '../src/answers.ts';
import { PlatformUnavailable } from '../src/github.ts';
import { githubQueue, type GroupResult, type GroupSubject } from '../src/queue.ts';
import {
  B,
  entry,
  ENTRY_ID,
  H,
  H2,
  Q,
  queueAnswer,
  queuePlatform,
  reader,
  waiting,
  X,
  Y,
} from './support/queue-world.ts';
import { ok, REPOSITORY, type Answer } from './support/world.ts';

const SUBJECT: GroupSubject = { group: Q, base: B };
const SECOND: GroupSubject = { group: Q, base: B, expected: { entry: ENTRY_ID, head: H } };
const CURRENT: GroupResult = {
  outcome: 'current',
  entry: {
    entry: ENTRY_ID,
    position: 1,
    state: 'AWAITING_CHECKS',
    pull: 7,
    head: H,
    base: B,
    group: Q,
  },
};

/** The result of one read of `subject` against `answer`. */
async function readOnce(answer: Answer, subject: GroupSubject = SUBJECT) {
  return reader(queuePlatform(() => answer).runner).groupEntry(subject);
}

const stale = (reason: string) => ({ outcome: 'stale', reason });
const refused = (reason: string) => ({ outcome: 'refused', reason });

test('the read sends one query of fixed text with checked variables to the named host and repository', async () => {
  const github = queuePlatform(() => ok(queueAnswer([entry()], B, false, 'trunk')));
  const queue = githubQueue({
    repository: REPOSITORY,
    host: 'git.example.org',
    target: 'trunk',
    runner: github.runner,
  });
  await queue.groupEntry(SUBJECT);
  assert.equal(github.calls.length, 1);
  const [call] = github.calls;
  assert.deepEqual(call!.args.slice(0, 4), ['api', 'graphql', '--hostname', 'git.example.org']);
  assert.deepEqual(call!.variables, {
    query: QUEUE_QUERY,
    owner: 'example-owner',
    name: 'example-repo',
  });
  // Every variable is sent as a string; the read writes nothing.
  assert.ok(!call!.args.includes('-F'));
  assert.ok(!/mutation/u.test(call!.query));

  // A bound target that disagrees with GitHub's default branch refuses with `wrong_target`.
  const mismatched = githubQueue({
    repository: REPOSITORY,
    host: 'git.example.org',
    target: 'develop',
    runner: queuePlatform(() => ok(queueAnswer([entry()], B, false, 'trunk'))).runner,
  });
  await assert.rejects(() => mismatched.groupEntry(SUBJECT), { reason: 'wrong_target' });
});

test('malformed names refuse at construction, and a malformed subject refuses before any call', async () => {
  const github = queuePlatform(() => ok(queueAnswer([entry()])));
  for (const options of [
    { repository: 'no-slash' },
    { repository: REPOSITORY, host: 'bad host' },
    { repository: REPOSITORY, target: 'a..b' },
  ])
    assert.throws(
      () => githubQueue({ ...options, runner: github.runner }),
      (error: unknown) => error instanceof AdapterRefusal && error.reason === 'invalid_repository',
    );
  const queue = reader(github.runner);
  const subjects: unknown[] = [
    null,
    { group: Q.toUpperCase(), base: B },
    { group: Q, base: `${B}0` },
    { group: Q },
    { group: Q, base: B, expected: null },
    { group: Q, base: B, expected: { entry: ENTRY_ID } },
    { group: Q, base: B, expected: { entry: 'not an id', head: H } },
    { group: Q, base: B, expected: { entry: ENTRY_ID, head: 'h' } },
  ];
  for (const subject of subjects)
    await assert.rejects(
      queue.groupEntry(subject as GroupSubject),
      (error: unknown) => error instanceof AdapterRefusal && error.reason === 'invalid_input',
      JSON.stringify(subject),
    );
  assert.equal(github.calls.length, 0);
});

test('case: the entry is found and current, awaiting checks or mergeable; twin: the second read confirms it', async () => {
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
  assert.deepEqual(await readOnce(ok(queueAnswer([entry({ state: 'MERGEABLE' })]))), {
    outcome: 'current',
    entry: { ...CURRENT.entry, state: 'MERGEABLE' },
  });
  // Waiting entries behind it carry no group commit and change nothing.
  assert.deepEqual(
    await readOnce(ok(queueAnswer([entry(), waiting('MQE_2', 2, 8), waiting('MQE_3', 3, 9)]))),
    CURRENT,
  );
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()])), SECOND), CURRENT);
});

test('case: the head was pushed after the enqueue and the platform removed the entry; twin: no push', async () => {
  // The platform drops the pull request from the queue: no entry names Q any more.
  assert.deepEqual(
    await readOnce(ok(queueAnswer([waiting('MQE_2', 1, 8)]))),
    stale('entry_missing'),
  );
  // A push between the first read and the read before the result, while the entry still names Q.
  const pushed = ok(queueAnswer([entry({ pull: { head: H2 } })]));
  assert.deepEqual(await readOnce(pushed, SECOND), stale('head_moved'));
  // Twin: the same entry at the head of the first read is current.
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()])), SECOND), CURRENT);
  // The first read in that window reports the new head; the tree check of the gate binds it.
  assert.deepEqual(await readOnce(pushed), {
    outcome: 'current',
    entry: { ...CURRENT.entry, head: H2 },
  });
});

test('case: the entry was removed; twin: it is still there', async () => {
  assert.deepEqual(await readOnce(ok(queueAnswer([]))), stale('entry_missing'));
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
  // A pull request taken out and enqueued again has a new entry with a new group commit.
  const again = entry({ id: 'MQE_again', group: { commit: X, parents: [B] } });
  assert.deepEqual(await readOnce(ok(queueAnswer([again]))), stale('entry_missing'));
  assert.deepEqual(
    await reader(queuePlatform(() => ok(queueAnswer([again]))).runner).groupEntry({
      group: X,
      base: B,
    }),
    { outcome: 'current', entry: { ...CURRENT.entry, entry: 'MQE_again', group: X } },
  );
});

test('case: the queue reformed after its leader failed; the stale group finds nothing, the new group is current', async () => {
  // Before: the leader (pull request 3) builds Q; pull request 4 waits.
  const before = [entry({ id: 'MQE_3', pull: { number: 3 } }), waiting('MQE_4', 2, 4)];
  // After: the leader's run failed and its entry is gone; pull request 4 builds a new group X on B.
  const after = [
    entry({ id: 'MQE_4', pull: { number: 4, head: H2 }, group: { commit: X, parents: [B] } }),
  ];
  const github = queuePlatform((count) => ok(queueAnswer(count === 1 ? before : after)));
  const queue = reader(github.runner);
  const first = await queue.groupEntry(SUBJECT);
  assert.equal(first.outcome, 'current');
  assert.equal(first.outcome === 'current' && first.entry.pull, 3);
  // The leader's still running run reads again before its result: nothing to report.
  assert.deepEqual(
    await queue.groupEntry({ group: Q, base: B, expected: { entry: 'MQE_3', head: H } }),
    stale('entry_missing'),
  );
  // Twin: the new group is judged on its own subject.
  assert.deepEqual(await queue.groupEntry({ group: X, base: B }), {
    outcome: 'current',
    entry: {
      entry: 'MQE_4',
      position: 1,
      state: 'AWAITING_CHECKS',
      pull: 4,
      head: H2,
      base: B,
      group: X,
    },
  });
});

test('case: two pull requests in one group are refused; twin: one pull request', async () => {
  const two = [entry({ id: 'MQE_1' }), entry({ id: 'MQE_2', position: 2, pull: { number: 8 } })];
  assert.deepEqual(await readOnce(ok(queueAnswer(two))), refused('group_not_single'));
  assert.deepEqual(await readOnce(ok(queueAnswer(two)), SECOND), refused('group_not_single'));
  // Refused before every other row, even when the tip has moved.
  assert.deepEqual(await readOnce(ok(queueAnswer(two, X))), refused('group_not_single'));
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
  // A group stacked on another group: its parent is that group, not the target's tip.
  const stacked = [
    entry({ id: 'MQE_1', group: { commit: X, parents: [B] } }),
    entry({ id: 'MQE_2', position: 2, group: { commit: Q, parents: [X] } }),
  ];
  assert.deepEqual(await readOnce(ok(queueAnswer(stacked))), refused('base_mismatch'));
});

test('case: a group commit with two parents is refused; twin: one parent', async () => {
  const two = entry({ group: { commit: Q, parents: [B, X] } });
  assert.deepEqual(await readOnce(ok(queueAnswer([two]))), refused('parents_not_single'));
  const none = entry({ group: { commit: Q, parents: [] } });
  assert.deepEqual(await readOnce(ok(queueAnswer([none]))), refused('parents_not_single'));
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
});

test('the group landed: no entry names Q and the tip is Q; twin: the tip is still B', async () => {
  assert.deepEqual(await readOnce(ok(queueAnswer([], Q))), stale('landed'));
  assert.deepEqual(await readOnce(ok(queueAnswer([], B))), stale('entry_missing'));
  assert.deepEqual(await readOnce(ok(queueAnswer([], X))), stale('entry_missing'));
});

test('a parent or base commit other than B is refused; twin: both are B', async () => {
  for (const shape of [{ group: { commit: Q, parents: [X] } }, { base: X }, { base: null }])
    assert.deepEqual(await readOnce(ok(queueAnswer([entry(shape)]))), refused('base_mismatch'));
  // Before the tip check: a wrong parent is refused even on a moved tip.
  assert.deepEqual(
    await readOnce(ok(queueAnswer([entry({ base: X })], X))),
    refused('base_mismatch'),
  );
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
});

test('a moved tip of the target is stale; twin: the tip is B', async () => {
  for (const tip of [X, Q])
    assert.deepEqual(await readOnce(ok(queueAnswer([entry()], tip))), stale('base_moved'));
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()], B))), CURRENT);
});

test('an entry or pull request in another state is stale; twin: awaiting checks and open', async () => {
  for (const state of ['QUEUED', 'UNMERGEABLE', 'LOCKED'])
    assert.deepEqual(
      await readOnce(ok(queueAnswer([entry({ state })]))),
      stale('entry_not_current'),
      state,
    );
  for (const state of ['CLOSED', 'MERGED'])
    assert.deepEqual(
      await readOnce(ok(queueAnswer([entry({ pull: { state } })]))),
      stale('entry_not_current'),
      state,
    );
  // Before the expected entry and head.
  assert.deepEqual(
    await readOnce(ok(queueAnswer([entry({ state: 'LOCKED', pull: { head: H2 } })])), {
      group: Q,
      base: B,
      expected: { entry: 'MQE_other', head: H },
    }),
    stale('entry_not_current'),
  );
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()]))), CURRENT);
});

test('another entry than the first read named is stale, before a moved head; twin: the same entry', async () => {
  const other = { group: Q, base: B, expected: { entry: 'MQE_other', head: H2 } };
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()])), other), stale('entry_replaced'));
  assert.deepEqual(await readOnce(ok(queueAnswer([entry()])), SECOND), CURRENT);
});

test('a call that does not complete or fails throws; no queue on the target is queue_required', async () => {
  for (const answer of [
    { exit: null, stdout: '' },
    { exit: 1, stdout: queueAnswer([entry()]) },
    { exit: 1, stdout: JSON.stringify({ errors: [{ message: 'Resource not accessible' }] }) },
  ])
    await assert.rejects(readOnce(answer), PlatformUnavailable);
  await assert.rejects(
    readOnce(ok(queueAnswer(null))),
    (error: unknown) => error instanceof AdapterRefusal && error.reason === 'queue_required',
  );
  // An absent target branch is a deviation before the queue: invalid_record, with or without one.
  for (const entries of [null, [], [entry()]])
    await assert.rejects(
      readOnce(ok(queueAnswer(entries, null))),
      (error: unknown) => error instanceof AdapterRefusal && error.reason === 'invalid_record',
    );
});

test('an answer that is not exactly the selection, or does not show the whole queue, is invalid_record', async () => {
  const good = JSON.parse(queueAnswer([entry(), waiting('MQE_2', 2, 8)])) as {
    data: { repository: Record<string, any> };
  };
  const variants: [string, (document: any) => void][] = [
    ['errors beside data', (d) => (d.errors = [{ message: 'partial' }])],
    ['a foreign field', (d) => (d.data.repository.extra = 1)],
    ['the default branch missing', (d) => delete d.data.repository.defaultBranchRef],
    [
      'a foreign field in the default branch',
      (d) => (d.data.repository.defaultBranchRef.id = 'REF_1'),
    ],
    ['no name of the default branch', (d) => delete d.data.repository.defaultBranchRef.name],
    ['a name with a space', (d) => (d.data.repository.defaultBranchRef.name = 'my main')],
    ['the queue as a list', (d) => (d.data.repository.mergeQueue = [])],
    [
      'more entries than one page',
      (d) => (d.data.repository.mergeQueue.entries.pageInfo.hasNextPage = true),
    ],
    ['no page information', (d) => delete d.data.repository.mergeQueue.entries.pageInfo],
    [
      'a page flag that is no boolean',
      (d) => (d.data.repository.mergeQueue.entries.pageInfo.hasNextPage = 'false'),
    ],
    ['nodes that are no list', (d) => (d.data.repository.mergeQueue.entries.nodes = {})],
    ['an entry that is no object', (d) => d.data.repository.mergeQueue.entries.nodes.push(null)],
    [
      'an entry ID twice',
      (d) =>
        (d.data.repository.mergeQueue.entries.nodes[1].id =
          d.data.repository.mergeQueue.entries.nodes[0].id),
    ],
    [
      'an unknown entry state',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].state = 'PENDING'),
    ],
    ['a position of zero', (d) => (d.data.repository.mergeQueue.entries.nodes[0].position = 0)],
    ['a position as text', (d) => (d.data.repository.mergeQueue.entries.nodes[0].position = '1')],
    [
      'an upper-case commit',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].headCommit.oid = Q.toUpperCase()),
    ],
    [
      'a short base commit',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].baseCommit.oid = B.slice(1)),
    ],
    [
      'three parents',
      (d) =>
        d.data.repository.mergeQueue.entries.nodes[0].headCommit.parents.nodes.push(
          { oid: X },
          { oid: Y },
        ),
    ],
    [
      'a parent that is no object',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].headCommit.parents.nodes = [B]),
    ],
    [
      'a foreign field in the group commit',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].headCommit.tree = { oid: X }),
    ],
    ['no pull request', (d) => (d.data.repository.mergeQueue.entries.nodes[0].pullRequest = null)],
    [
      'an unknown pull request state',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].pullRequest.state = 'DRAFT'),
    ],
    [
      'a pull request number below one',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].pullRequest.number = -7),
    ],
    [
      'a malformed head',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].pullRequest.headRefOid = 'HEAD'),
    ],
    [
      'a foreign field in the pull request',
      (d) => (d.data.repository.mergeQueue.entries.nodes[0].pullRequest.isDraft = false),
    ],
    [
      'a malformed waiting entry',
      (d) => (d.data.repository.mergeQueue.entries.nodes[1].pullRequest.number = 1.5),
    ],
  ];
  for (const [label, change] of variants) {
    const document = structuredClone(good);
    change(document);
    await assert.rejects(
      readOnce(ok(JSON.stringify(document))),
      (error: unknown) => error instanceof AdapterRefusal && error.reason === 'invalid_record',
      label,
    );
  }
  for (const text of [
    'not json',
    '[]',
    `{"data":{"repository":{"ref":null,"ref":null,"mergeQueue":null}}}`,
    queueAnswer([entry()]).replace('"position":1', '"position":1.0'),
  ])
    await assert.rejects(
      readOnce(ok(text)),
      (error: unknown) => error instanceof AdapterRefusal && error.reason === 'invalid_record',
      text,
    );
  // Twin: the unchanged answer is read.
  assert.deepEqual(await readOnce(ok(JSON.stringify(good))), CURRENT);
});
