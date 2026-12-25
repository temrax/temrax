import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { checkoutsLeft, githubArgs, hostWith } from './support/gate-github.ts';
import { gateWorld, git } from './support/gate-world.ts';
import { landingAnswer, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';

for (const state of ['merged', 'unconfirmed'] as const) {
  test(`without a queue the single-user gate distinguishes ${state}`, async (t) => {
    const world = await gateWorld(t, {
      config: {
        required: [],
        gateEffect: 'required',
        extra: { evidence: { verify: { effectLevel: 'required' } } },
      },
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs': "import test from 'node:test';\ntest('works', () => {});",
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
        const answer = landingAnswer(base, head, n === 2);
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
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
    }
    assert.equal(line.tree, git(world.bare, ['rev-parse', head + '^{tree}']));
    assert.match(line.green, /^[a-f0-9]{64}$/u);
    assert.deepEqual(
      github.advances().map(({ variables: { base, head } }) => [base, head]),
      [[base, head]],
    );
    assert.deepEqual(github.enqueues(), []);
    assert.deepEqual(checkoutsLeft(world), []);
  });
}
