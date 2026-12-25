import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { checkoutsLeft, githubArgs, hostWith } from './support/gate-github.ts';
import { gateWorld } from './support/gate-world.ts';
import { landingAnswer, ok, platform, pullAnswer } from '../../vcs-github/test/support/world.ts';

test('without a queue the single-user gate distinguishes red', async (t) => {
  const world = await gateWorld(t, {
    config: {
      required: [],
      gateEffect: 'required',
      extra: { evidence: { verify: { effectLevel: 'required' } } },
    },
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs':
        "import test from 'node:test';\ntest('fails', () => { throw Error('red'); });",
    },
  });
  const { base, head } = world;
  const github = platform({
    read: () =>
      ok(
        pullAnswer({ headRefOid: head, baseRef: { target: { oid: base } } }, { mergeQueue: null }),
      ),
    landing: (n) => ok(JSON.stringify(landingAnswer(base, head, n === 2))),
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
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.equal(line.outcome, 'blocked');
  assert.equal(line.verification, 'red_evidence');
  assert.deepEqual(github.advances(), []);
  assert.deepEqual(github.enqueues(), []);
  assert.deepEqual(checkoutsLeft(world), []);
});
