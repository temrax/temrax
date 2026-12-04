import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { fixedSecretPatterns } from '@temrax/schema/config';
import { parseCiRecord } from '@temrax/schema/ci';
import { actionsApi, dealShards, githubActionsCi } from '@temrax/ci-github-actions';
import { binding, GitHubStub, head, otherHead, repository, step } from './support/github-stub.ts';

const refusal = (code: string) => (error: unknown) =>
  error instanceof CiRefusal && error.code === code;
const adapterOn = (stub: GitHubStub, changes: Partial<typeof binding> = {}) =>
  githubActionsCi({ ...binding, ...changes }, actionsApi(repository, stub), {
    nonce: () => 'c3'.repeat(16),
  });
const steps = ['4', '1', '3', '2', '5'].map(step);

test('dispatch: the branch head is checked, then one dispatch carries the record on stdin', async () => {
  const stub = new GitHubStub();
  const record = await adapterOn(stub).dispatch(head, steps);
  assert.deepEqual(stub.endpoints(), [
    `GET repos/${repository}/git/ref/heads/main`,
    `POST repos/${repository}/actions/workflows/temrax-verify.yml/dispatches`,
  ]);
  assert.deepEqual(stub.unexpected, []);
  assert.deepEqual(record.shards, [
    [step('1'), step('3'), step('5')],
    [step('2'), step('4')],
  ]);
  assert.equal(record.nonce, 'c3'.repeat(16));
  assert.deepEqual(parseCiRecord(JSON.stringify(record), 'ci-dispatch'), record);
  const body = JSON.parse(stub.calls[1]!.input!);
  assert.deepEqual(body, {
    ref: 'refs/heads/main',
    inputs: { request: JSON.stringify(record), nonce: record.nonce, shards: '[1,2]' },
  });
  // Request data travels on stdin only; no argument holds it or a secret shape.
  for (const { args } of stub.calls) {
    assert.ok(args.every((arg) => !arg.includes(record.nonce) && !arg.includes(steps[0]!)));
    assert.ok(args.every((arg) => !fixedSecretPatterns.some((pattern) => pattern.test(arg))));
  }
});

test('dispatch: a branch that does not point at the head starts nothing (ref_moved)', async () => {
  const stub = new GitHubStub();
  stub.branches.set('main', otherHead);
  await assert.rejects(adapterOn(stub).dispatch(head, steps), refusal('ref_moved'));
  assert.deepEqual(stub.endpoints(), [`GET repos/${repository}/git/ref/heads/main`]);
  // Twin: the same dispatch once the branch points at the head.
  stub.branches.set('main', head);
  await adapterOn(stub).dispatch(head, steps);
  assert.equal(stub.runs.length, 1);
});

test('dispatch: a missing branch or a failed dispatch call refuses with a fixed code', async () => {
  const stub = new GitHubStub();
  await assert.rejects(
    adapterOn(stub, { ref: 'gone' }).dispatch(head, steps),
    refusal('call_failed'),
  );
  stub.answers.push({ match: /dispatches$/, answer: { exit: 1, stdout: new Uint8Array() } });
  await assert.rejects(adapterOn(stub).dispatch(head, steps), refusal('call_failed'));
  assert.equal(stub.runs.length, 0);
});

test('dispatch: only a bound repository, workflow and branch, never another', () => {
  const stub = new GitHubStub();
  const unbound: Partial<typeof binding>[] = [
    { repository: 'other-owner/toy-repo' },
    { repository: 'toy-owner/../x' },
    { repository: 'toy-owner/toy-repo/extra' },
    { workflow: '../../x.yml' },
    { workflow: 'sub/ci.yml' },
    { ref: 'refs/../main' },
    { ref: 'main?x=1' },
    { ref: 'a b' },
    { ref: 'refs/tags/v1' },
    { ref: 'refs/heads/main' },
    { ref: 'HEAD' },
    { shards: 0 },
    { shards: 33 },
    { shards: 1.5 },
  ];
  for (const changes of unbound)
    assert.throws(
      () => adapterOn(stub, changes),
      refusal('invalid_request'),
      JSON.stringify(changes),
    );
  // The client is bound to the same repository as the adapter.
  assert.throws(
    () => githubActionsCi(binding, actionsApi('toy-owner/other-repo', stub)),
    refusal('invalid_request'),
  );
  assert.throws(() => actionsApi('toy-owner/toy-repo?x', stub), refusal('invalid_request'));
  assert.deepEqual(stub.calls, []);
});

test('dispatch: invalid heads and obligation lists refuse before any call', async () => {
  const stub = new GitHubStub();
  const adapter = adapterOn(stub);
  const cases: [string, readonly string[]][] = [
    [head.toUpperCase(), steps],
    ['a1'.repeat(32), steps],
    [head, []],
    [head, [step('1'), step('1')]],
    [head, ['1'.repeat(63)]],
    [head, [step('1') + '\n']],
  ];
  for (const [commit, obligations] of cases)
    await assert.rejects(adapter.dispatch(commit, obligations), refusal('invalid_request'));
  assert.deepEqual(stub.calls, []);
});

test('dispatch: a request beyond the workflow input limit refuses before any call', async () => {
  const stub = new GitHubStub();
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => index.toString(16).padStart(64, '0'));
  await assert.rejects(adapterOn(stub).dispatch(head, many(1000)), refusal('request_too_large'));
  assert.deepEqual(stub.calls, []);
  // Twin: 800 steps fit.
  const record = await adapterOn(stub).dispatch(head, many(800));
  assert.equal(record.shards.flat().length, 800);
});

test('dealShards: sorted steps in turn onto at most the bound count, never an empty shard', () => {
  assert.deepEqual(dealShards([step('2'), step('1')], 4), [[step('1')], [step('2')]]);
  assert.deepEqual(dealShards(steps, 1), [[...steps].sort()]);
  assert.deepEqual(dealShards(steps, 2), dealShards([...steps].reverse(), 2));
});
