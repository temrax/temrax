// The independent oracle is Git's checked ref update. Even an intervening commit
// already in the verified history must stop a write that names the old base.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADVANCE_MUTATION, LANDING_QUERY } from '../src/answers.ts';
import { selectionMismatch } from './support/graphql-shape.ts';
import { adapter, landingAnswer, ok, platform, records } from './support/world.ts';

for (const race of [false, true]) {
  test(`the update of main ${race ? 'refuses an intervening fast-forward' : 'lands the checked two-commit head'}`, async (t) => {
    const { local, git, commit, base } = records(t);
    const middle = commit({ 'a.txt': 'middle' }, [base]);
    const head = commit({ 'a.txt': 'new' }, [middle]);
    const tree = git(['rev-parse', head + '^{tree}']);
    const main = 'refs/heads/main';
    git(['update-ref', main, base]);
    const tip = () => git(['rev-parse', main]);
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: () => {
        const answer = landingAnswer(base, head, tip() === head);
        answer.data.repository.defaultBranchRef.target.oid = tip();
        const document = JSON.stringify(answer);
        assert.equal(selectionMismatch(LANDING_QUERY, document), null);
        return ok(document);
      },
      advance: ({ repository, base: before, head: after, query }) => {
        assert.equal(repository, 'R_example');
        assert.equal(before, base);
        assert.equal(after, head);
        assert.equal(query, ADVANCE_MUTATION);
        assert.match(
          query!,
          /updateRefs\(input: \{ repositoryId: \$repository, refUpdates: \[\{ name: "refs\/heads\/main", beforeOid: \$base, afterOid: \$head, force: false \}\]/u,
        );
        if (race) {
          git(['update-ref', main, middle, base]);
          assert.throws(() => git(['update-ref', main, after, before]));
          return { exit: 1, stdout: '{}' };
        }
        git(['update-ref', main, after, before]);
        return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
      },
    });
    const request = { id: 7, base, head, tree };
    const landing = adapter(github.runner, local).fastForward!(request);
    if (race) await assert.rejects(landing, { reason: 'update_unconfirmed' });
    else
      assert.deepEqual(await landing, {
        outcome: 'merged',
        pull: { version: 1, id: 7, state: 'merged', base, head },
      });
    assert.equal(tip(), race ? middle : head);
    assert.equal(github.advances().length, 1);
    assert.equal(github.enqueues().length, 0);
  });
}

test('a stale decision, another target or an uncertain protection read cannot advance any ref', async (t) => {
  const { local, git, fork, base, head } = records(t);
  const request = { id: 7, base: fork, head, tree: git(['rev-parse', head + '^{tree}']) };
  const answer = landingAnswer(fork, head);
  const repo = answer.data.repository;
  const github = platform({
    read: () => assert.fail('unexpected queue read'),
    landing: () => ok(JSON.stringify(answer)),
  });
  const forward = adapter(github.runner, local).fastForward!;
  await assert.rejects(forward({ ...request, tree: git(['rev-parse', base + '^{tree}']) }), {
    reason: 'tree_mismatch',
  });
  await assert.rejects(forward({ ...request, base }), { reason: 'non_fast_forward' });
  assert.equal(github.calls.length, 0);
  for (const [target, field, value, reason] of [
    [repo.pullRequest, 'number', 9, 'wrong_target'],
    [repo.pullRequest, 'headRefOid', base, 'head_mismatch'],
    [repo.pullRequest, 'baseRefOid', base, 'stale_base'],
    [repo.pullRequest, 'state', 'CLOSED', 'wrong_state'],
    [repo.pullRequest, 'isDraft', true, 'wrong_state'],
    [repo.pullRequest, 'isMergeQueueEnabled', true, 'queue_required'],
    [repo.pullRequest, 'isCrossRepository', true, 'wrong_target'],
    [repo.pullRequest, 'baseRefName', 'other', 'wrong_target'],
    [repo.defaultBranchRef, 'name', 'other', 'wrong_target'],
    [repo.defaultBranchRef, 'branchProtectionRule', { id: 'rule' }, 'queue_required'],
    [repo.defaultBranchRef, 'refUpdateRule', { __typename: 'RefUpdateRule' }, 'queue_required'],
    [repo.defaultBranchRef.rules, 'totalCount', 1, 'queue_required'],
    [repo.defaultBranchRef, 'rules', null, 'invalid_record'],
    [repo.defaultBranchRef.target, 'oid', base, 'stale_base'],
    [answer, 'errors', [{ type: 'FORBIDDEN' }], 'invalid_record'],
  ] as const) {
    const original = Object.getOwnPropertyDescriptor(target, field);
    Object.assign(target, { [field]: value });
    await assert.rejects(forward(request), { reason }, field);
    if (original) Object.defineProperty(target, field, original);
    else Reflect.deleteProperty(target, field);
  }
  assert.equal(github.advances().length, 0);
  assert.equal(
    adapter(github.runner, local, undefined, { target: 'other' }).fastForward,
    undefined,
  );
});

test('a write response alone never establishes a merge or produces a second mutation', async (t) => {
  const { local, git, fork: base, head } = records(t);
  const tree = git(['rev-parse', head + '^{tree}']);
  for (const field of [
    'repository',
    'state',
    'commit',
    'head',
    'tip',
    'rejected',
    'ambiguous',
    'lost response',
    'lost read',
  ]) {
    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: (n) => {
        if (n === 2 && field === 'lost read') return { exit: null, stdout: '' };
        const answer = landingAnswer(base, head, n === 2);
        if (n === 2) {
          const repo = answer.data.repository;
          if (field === 'repository') repo.id = 'R_other';
          if (field === 'state') repo.pullRequest.state = 'OPEN';
          if (field === 'commit') repo.pullRequest.mergeCommit!.oid = base;
          if (field === 'head') repo.pullRequest.headRefOid = base;
          if (field === 'tip') repo.defaultBranchRef.target.oid = base;
        }
        return ok(JSON.stringify(answer));
      },
      advance: () =>
        field === 'lost response'
          ? { exit: null, stdout: '' }
          : field === 'rejected'
            ? { exit: 1, stdout: '{}' }
            : field === 'ambiguous'
              ? ok('{"data":{"updateRefs":null}}')
              : ok('{"data":{"updateRefs":{"clientMutationId":null}}}'),
    });
    await assert.rejects(
      adapter(github.runner, local).fastForward!({ id: 7, base, head, tree }),
      { name: 'AdapterRefusal', reason: 'update_unconfirmed' },
      field,
    );
    assert.equal(github.advances().length, 1);
  }
});
