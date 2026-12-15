// `read` against recorded GitHub answers: one query of fixed text with checked variables, each
// state of the contract, and every answer that is not exactly the expected one refused.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { READ_QUERY } from '../src/answers.ts';
import { githubVcs, PlatformUnavailable } from '../src/github.ts';
import {
  adapter,
  MISSING,
  ok,
  platform,
  pullAnswer,
  records,
  REPOSITORY,
} from './support/world.ts';

const HEAD = 'f'.repeat(40);
const TIP = 'e'.repeat(40);
const LANDED = 'd'.repeat(40);

test('read sends one query of fixed text to the named host and repository, and maps an open pull request', async (t) => {
  const world = records(t);
  const github = platform({ read: () => ok(pullAnswer({})) });
  const vcs = adapter(github.runner, world.local);
  assert.deepEqual(await vcs.read(7), { version: 1, id: 7, base: TIP, head: HEAD, state: 'ready' });
  assert.equal(github.calls.length, 1);
  const [call] = github.calls;
  assert.deepEqual(call!.args.slice(0, 4), ['api', 'graphql', '--hostname', 'github.com']);
  assert.equal(call!.query, READ_QUERY);
  assert.deepEqual(call!.variables, {
    query: READ_QUERY,
    owner: 'example-owner',
    name: 'example-repo',
    number: '7',
    target: 'main',
  });
  // The number is sent typed, every other variable as a string.
  assert.ok(call!.args.includes('-F') && call!.args[call!.args.indexOf('-F') + 1] === 'number=7');
});

test('read maps draft, queued and merged; a merged request names the commit it landed on as base', async (t) => {
  const world = records(t);
  const cases: [Record<string, unknown>, string, string][] = [
    [{ isDraft: true }, 'draft', TIP],
    [{ mergeQueueEntry: { id: 'MQE_kwDOExample0001' } }, 'queued', TIP],
    [
      {
        state: 'MERGED',
        baseRef: { target: { oid: 'c'.repeat(40) } },
        mergeCommit: { oid: 'a'.repeat(40), parents: { nodes: [{ oid: LANDED }] } },
      },
      'merged',
      LANDED,
    ],
  ];
  for (const [pull, state, base] of cases) {
    const vcs = adapter(platform({ read: () => ok(pullAnswer(pull)) }).runner, world.local);
    assert.deepEqual(await vcs.read(7), { version: 1, id: 7, base, head: HEAD, state });
  }
});

test('a fast-forward keeps its original base across several commits and later branch updates', async (t) => {
  const world = records(t);
  const response = pullAnswer(
    {
      state: 'MERGED',
      baseRefOid: LANDED,
      headRefOid: HEAD,
      mergeCommit: { oid: HEAD, parents: { nodes: [{ oid: 'a'.repeat(40) }] } },
    },
    { mergeQueue: null },
  );
  const vcs = adapter(platform({ read: () => ok(response) }).runner, world.local);
  assert.deepEqual(await vcs.read(7), {
    version: 1,
    id: 7,
    base: LANDED,
    head: HEAD,
    state: 'merged',
  });
});

test('read refuses a missing, closed or malformed pull request; a call that fails is no answer', async (t) => {
  const world = records(t);
  const read = (answer: { exit: number | null; stdout: string }) =>
    adapter(platform({ read: () => answer }).runner, world.local).read(7);
  // GitHub ends a missing pull request with exit 1 and the answer on standard output.
  await assert.rejects(read({ exit: 1, stdout: MISSING }), { reason: 'missing_pr' });
  await assert.rejects(read(ok(pullAnswer({ state: 'CLOSED' }))), { reason: 'unknown_state' });
  const malformed: [Record<string, unknown>, Record<string, unknown>?][] = [
    [{ state: 'open' }],
    [{ isDraft: 'false' }],
    [{ headRefOid: HEAD.toUpperCase() }],
    [{ headRefOid: HEAD.slice(1) }],
    [{ id: 'MDExOlB1bGxSZXF1ZXN0' }],
    [{ baseRefName: '../main' }],
    [{ baseRef: { target: {} } }],
    [{ baseRef: null }],
    [{ mergeQueueEntry: { id: 7 } }],
    [{ mergeQueueEntry: { id: '' } }],
    [{ mergeQueueEntry: {} }],
    [{ isDraft: true, mergeQueueEntry: { id: 'MQE_kwDOExample0001' } }],
    [{ state: 'MERGED', mergeCommit: null }],
    [{ state: 'MERGED', mergeCommit: { oid: 'a'.repeat(40), parents: { nodes: [] } } }],
    [{ headRefOid: undefined }],
    [{ baseRefOid: undefined }],
    [{ state: 'MERGED', mergeCommit: { oid: 'bad', parents: { nodes: [{ oid: LANDED }] } } }],
    [{}, { mergeQueue: 'yes' }],
    [{}, { pullRequest: [] }],
    // Another pull request than the one asked for, and fields nobody asked for.
    [{ number: 8 }],
    [{ number: '7' }],
    [{ number: 7.5 }],
    [{ number: undefined }],
    [{ title: 'extra' }],
    [{}, { owner: 'extra' }],
    [{ baseRef: { target: { oid: TIP, abbreviatedOid: 'eeeeeee' } } }],
    // The entry's group commit is no field the adapter reads.
    [{ mergeQueueEntry: { id: 'MQE_kwDOExample0001', headCommit: { oid: HEAD } } }],
    [
      {
        state: 'MERGED',
        mergeCommit: {
          oid: 'a'.repeat(40),
          parents: { nodes: [{ oid: LANDED }] },
          abbreviatedOid: 'aaaaaaa',
        },
      },
    ],
  ];
  for (const [pull, repository] of malformed)
    await assert.rejects(
      read(ok(pullAnswer(pull, repository))),
      { reason: 'invalid_record' },
      JSON.stringify(pull),
    );
  for (const stdout of [
    '',
    'not json',
    '[]',
    JSON.stringify({ data: null }),
    JSON.stringify({ data: { repository: null }, errors: [{ type: 'FORBIDDEN' }] }),
    // A duplicate key is no exact answer.
    pullAnswer({}).replace('"state":"OPEN"', '"state":"OPEN","state":"MERGED"'),
    // A field beside the data is no exact answer either.
    JSON.stringify({ ...JSON.parse(pullAnswer({})), extensions: { cost: 1 } }),
  ])
    await assert.rejects(read(ok(stdout)), { reason: 'invalid_record' }, stdout);
  // Not found together with another error is no missing pull request.
  const mixed = JSON.parse(MISSING);
  mixed.errors.push({ type: 'FORBIDDEN', message: 'x' });
  await assert.rejects(read(ok(JSON.stringify(mixed))), { reason: 'invalid_record' });
  await assert.rejects(read({ exit: null, stdout: '' }), PlatformUnavailable);
  await assert.rejects(read({ exit: 1, stdout: '' }), PlatformUnavailable);
  await assert.rejects(read({ exit: 4, stdout: pullAnswer({}) }), PlatformUnavailable);
});

test('a bad number, repository, host or target refuses before any call', async (t) => {
  const world = records(t);
  const github = platform({ read: () => ok(pullAnswer({})) });
  const vcs = adapter(github.runner, world.local);
  for (const id of [0, -1, 1.5, 2_147_483_648, Number.NaN])
    await assert.rejects(vcs.read(id), { reason: 'invalid_input' });
  assert.equal(github.calls.length, 0);
  const options = {
    runner: github.runner,
    local: world.local,
    reports: { add: async () => ({ repeated: false }) },
  };
  for (const changed of [
    { repository: 'no-slash' },
    { repository: 'owner/name/extra' },
    { repository: '-owner/name x' },
    { host: 'GitHub.com' },
    { host: 'github.com/evil' },
    { target: '' },
    { target: 'main..x' },
    { target: 'a b' },
  ])
    assert.throws(
      () => githubVcs({ repository: REPOSITORY, ...options, ...changed }),
      (error) => error instanceof AdapterRefusal && error.reason === 'invalid_repository',
    );
});

test('openDraft and ready are not offered', async (t) => {
  const world = records(t);
  const github = platform({ read: () => ok(pullAnswer({})) });
  const vcs = adapter(github.runner, world.local);
  await assert.rejects(vcs.openDraft({ id: 7, base: TIP, head: HEAD }), { reason: 'unsupported' });
  await assert.rejects(vcs.ready(7), { reason: 'unsupported' });
  assert.equal(github.calls.length, 0);
});
