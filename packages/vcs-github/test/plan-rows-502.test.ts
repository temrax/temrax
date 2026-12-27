// QA plan rows for @temrax/vcs-github that no other test asserts in exact form.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ADVANCE_MUTATION } from '../src/answers.ts';
import { adapter, landingAnswer, ok, platform, records } from './support/world.ts';

function landingFixture(world: ReturnType<typeof records>, diverged: boolean) {
  const { git, head, merged, fork } = world;
  const base = diverged ? world.base : fork;
  const tree = diverged ? merged : git(['rev-parse', head + '^{tree}']);
  const target = diverged
    ? git(['commit-tree', tree, '-p', base, '-p', head, '-m', 'Server merge'])
    : head;
  const answer = (after = false) => {
    const reply = landingAnswer(base, head, after);
    const repo = reply.data.repository;
    if (after) {
      repo.defaultBranchRef.target.oid = target;
      repo.pullRequest.mergeCommit = { oid: target };
    } else if (diverged) {
      Object.assign(repo.pullRequest, {
        potentialMergeCommit: {
          oid: target,
          tree: { oid: tree },
          parents: { totalCount: 2, nodes: [{ oid: base }, { oid: head }] },
        },
      });
    }
    return reply;
  };
  return { request: { id: 7, base, head, tree }, answer };
}

test('row I4: a rate-limited confirmation read is the last one, with no pause after it', async (t) => {
  const { local, git, fork: base, head } = records(t);
  const tree = git(['rev-parse', head + '^{tree}']);
  const limited = '{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}';
  let reads = 0;
  const github = platform({
    read: () => assert.fail('unexpected queue read'),
    landing: () => ok(++reads === 1 ? JSON.stringify(landingAnswer(base, head)) : limited),
    advance: () => ok('{"data":{"updateRefs":{"clientMutationId":null}}}'),
  });
  const waits: number[] = [];
  const pause = async (wait: number) => waits.push(wait);
  const vcs = adapter(github.runner, local, undefined, { pause });
  await assert.rejects(vcs.fastForward!({ id: 7, base, head, tree }), {
    name: 'PlatformUnavailable',
    failure: 'rate_limit',
    afterWrite: true,
  });
  assert.equal(github.advances().length, 1);
  assert.equal(reads, 2);
  assert.deepEqual(waits, []);
});

test('row DB-1: real Git ref oracle moves only refs/heads/<default> (develop and release/1.0) and leaves refs/heads/main at base', async (t) => {
  for (const branch of ['develop', 'release/1.0'] as const) {
    const { local, git, commit, base } = records(t);
    const middle = commit({ 'a.txt': 'middle' }, [base]);
    const head = commit({ 'a.txt': 'new' }, [middle]);
    const tree = git(['rev-parse', head + '^{tree}']);
    const mainRef = 'refs/heads/main';
    const targetRef = `refs/heads/${branch}`;
    git(['update-ref', mainRef, base]);
    git(['update-ref', targetRef, base]);
    const tipOf = (ref: string) => git(['rev-parse', ref]);

    const github = platform({
      read: () => assert.fail('unexpected queue read'),
      landing: () => {
        const tip = tipOf(targetRef);
        const answer = landingAnswer(base, head, tip === head, branch);
        answer.data.repository.defaultBranchRef.target.oid = tip;
        return ok(JSON.stringify(answer));
      },
      advance: ({ repository, ref, base: before, head: after, query }) => {
        assert.equal(repository, 'R_example');
        assert.equal(ref, targetRef);
        assert.equal(before, base);
        assert.equal(after, head);
        assert.equal(query, ADVANCE_MUTATION);
        assert.match(query!, /force: false/u);
        git(['update-ref', ref!, after!, before!]);
        return ok('{"data":{"updateRefs":{"clientMutationId":null}}}');
      },
    });

    const result = await adapter(github.runner, local, undefined, { target: branch }).fastForward!({
      id: 7,
      base,
      head,
      tree,
    });
    assert.deepEqual(result, {
      outcome: 'merged',
      pull: { version: 1, id: 7, state: 'merged', base, head },
    });
    assert.equal(tipOf(targetRef), head, `${targetRef} must advance`);
    assert.equal(tipOf(mainRef), base, `refs/heads/main must remain untouched for ${branch}`);
    assert.equal(github.advances().length, 1);
    assert.equal(github.enqueues().length, 0);
  }
});

for (const diverged of [false, true]) {
  const kind = diverged ? 'server merge' : 'fast-forward';

  test(`row LR-1 (${kind}): lost-like write answers confirm merged in 1 write and 1 confirmation read`, async (t) => {
    const world = records(t);
    const { local } = world;
    const { request, answer: reply } = landingFixture(world, diverged);
    const lostAnswers = [
      ['exit null', { exit: null, stdout: '' }],
      ['exit 1 empty', { exit: 1, stdout: '' }],
      ['exit 1 HTML', { exit: 1, stdout: '<html><body>502 Bad Gateway</body></html>' }],
      ['exit 1 empty object', { exit: 1, stdout: '{}' }],
    ] as const;

    for (const [label, advanceReply] of lostAnswers) {
      let observed = 0;
      const github = platform({
        read: () => assert.fail('unexpected queue read'),
        landing: (n) => {
          if (n > 1) observed++;
          return ok(JSON.stringify(reply(n > 1)));
        },
        advance: () => advanceReply,
      });
      const result = await adapter(github.runner, local, undefined, {
        pause: async () => {},
      }).fastForward!(request);
      assert.equal(result.outcome, 'merged', `${kind} ${label}`);
      assert.equal(github.advances().length, 1, `${kind} ${label} writes`);
      assert.equal(observed, 1, `${kind} ${label} confirmation reads`);
    }
  });

  test(`row LR-2 (${kind}): lost write reply rejects update_unconfirmed when tip, PR state, or mergeCommit disagrees`, async (t) => {
    const world = records(t);
    const { local } = world;
    const { request, answer: reply } = landingFixture(world, diverged);
    const { base } = request;

    for (const fault of ['wrong tip', 'open pull', 'wrong mergeCommit'] as const) {
      let observed = 0;
      const github = platform({
        read: () => assert.fail('unexpected queue read'),
        landing: (n) => {
          const answer = reply(n > 1);
          if (n > 1) {
            observed++;
            const repo = answer.data.repository;
            if (fault === 'wrong tip') repo.defaultBranchRef.target.oid = base;
            if (fault === 'open pull') {
              repo.pullRequest.state = 'OPEN';
              repo.pullRequest.mergeCommit = null;
            }
            if (fault === 'wrong mergeCommit') repo.pullRequest.mergeCommit!.oid = base;
          }
          return ok(JSON.stringify(answer));
        },
        advance: () => ({ exit: null, stdout: '' }),
      });

      await assert.rejects(
        adapter(github.runner, local, undefined, { pause: async () => {} }).fastForward!(request),
        { name: 'AdapterRefusal', reason: 'update_unconfirmed' },
        `${kind} ${fault}`,
      );
      assert.equal(github.advances().length, 1, `${kind} ${fault} writes`);
      assert.equal(observed, fault === 'open pull' ? 6 : 1, `${kind} ${fault} reads`);
    }
  });
}
