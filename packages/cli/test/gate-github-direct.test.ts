import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { checkoutsLeft, githubArgs, hostWith } from './support/gate-github.ts';
import { gateWorld, git, NAME } from './support/gate-world.ts';
import {
  branchRules,
  landingAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../vcs-github/test/support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const state of ['red', 'merged', 'unconfirmed', 'protected'] as const) {
  test(`without a queue the single-user gate distinguishes ${state}`, async (t) => {
    const pass = state !== 'red';
    const world = await gateWorld(t, {
      config: {
        required: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' } } },
      },
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs':
          "import test from 'node:test';\n" +
          (pass ? "test('works', () => {});" : "test('fails', () => { throw Error('red'); });"),
      },
    });
    const { base, head } = world;
    const github = platform({
      read: () =>
        ok(
          pullAnswer(
            { headRefOid: head, baseRef: { target: { oid: base } } },
            { mergeQueue: null },
          ),
        ),
      landing: (n) => {
        const answer = landingAnswer(base, head, n === 2, 'main', NAME);
        if (state === 'protected')
          Object.assign(answer.data.repository.defaultBranchRef, branchRules(['UPDATE']));
        // GitHub can show the new tip before marking the PR merged.
        if (n === 2 && state === 'unconfirmed') {
          answer.data.repository.pullRequest.state = 'OPEN';
          answer.data.repository.pullRequest.mergeCommit = null;
        }
        return ok(JSON.stringify(answer));
      },
      advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
    });
    const args = githubArgs(world);
    args.splice(args.indexOf('--green'), 2);
    args.splice(args.indexOf('--contract'), 2);
    const exit = await world.run(
      args,
      hostWith(world, () => github.runner),
    );
    const line = world.last();
    if (state === 'unconfirmed') {
      assert.equal(exit, EXIT.jobBlocked, JSON.stringify(line));
      assert.equal(line.outcome, 'merge_refused');
      assert.deepEqual(line.merge, { refused: 'update_unconfirmed' });
      assert.equal(
        line.message,
        'GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, fetch the default branch, merge it into this branch, push the branch, and run "temrax deliver" again.',
      );
      assert.doesNotMatch(line.message, /&&/u);
    } else {
      assert.equal(exit, pass ? EXIT.passed : EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.outcome, state === 'protected' ? 'verified' : pass ? 'merged' : 'blocked');
      if (state === 'merged') assert.equal(line.message, undefined);
    }
    assert.equal(typeof line.next?.merge, state === 'protected' ? 'string' : 'undefined');
    if (pass) {
      assert.equal(line.tree, git(world.bare, ['rev-parse', head + '^{tree}']));
      assert.match(line.green, /^[a-f0-9]{64}$/u);
    } else assert.equal(line.verification, 'red_evidence');
    assert.deepEqual(
      github.advances().map(({ variables: { base, head } }) => [base, head]),
      pass && state !== 'protected' ? [[base, head]] : [],
    );
    assert.deepEqual(github.enqueues(), []);
    assert.deepEqual(checkoutsLeft(world), []);
  });
}
