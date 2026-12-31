// V1.368 tests: actionable recovery message when GitHub direct delivery ends with update_unconfirmed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { updateUnconfirmedMergeMessage } from '../src/gate.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { gitPath } from './support/world.ts';

test('updateUnconfirmedMergeMessage names plain targets and falls back safely otherwise', () => {
  for (const branch of ['main', 'develop', 'release/1.6'] as const) {
    assert.equal(
      updateUnconfirmedMergeMessage(branch),
      `GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, run "git fetch origin", "git merge origin/${branch}", push the branch, and run "temrax deliver" again.`,
    );
  }
  const generic =
    'GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, fetch the default branch, merge it into this branch, push the branch, and run "temrax deliver" again.';
  for (const unsafe of [undefined, '', '/main', 'main/', 'my main', 'main$bad', 'main"quote']) {
    assert.equal(updateUnconfirmedMergeMessage(unsafe), generic, String(unsafe));
  }
});

test('deliver reports one-sentence recovery on GitHub update_unconfirmed without retrying, and omits it when merged', async (t) => {
  for (const defaultBranch of ['main', 'develop'] as const) {
    const { world, service, row, hostFor } = await setup(t, 'pass', defaultBranch);
    const { work } = world;
    let refusedAdvances = 0;

    // Refused updateRefs (for example after another agent moved the target branch): PR stays OPEN,
    // Temrax does not retry the write, and the answer names the exact recovery steps.
    const baseRefusedHost = hostFor([row]);
    const refusedHost: Host = {
      ...baseRefusedHost,
      github: (gh) => {
        const inner = baseRefusedHost.github!(gh);
        return {
          run: async (args, input, options) => {
            if (args.some((arg) => arg.includes('updateRefs'))) {
              refusedAdvances++;
              return {
                exit: 1,
                stdout: Buffer.from(
                  JSON.stringify({ errors: [{ message: 'Reference cannot be updated' }] }),
                ),
                stderr: Buffer.alloc(0),
              };
            }
            return inner.run(args, input, options);
          },
        };
      },
    };
    const refusedExit = await deliverProject(
      refusedHost,
      await project(refusedHost, work, gitPath()),
    );
    const refusedLine = world.last();
    assert.equal(refusedExit, EXIT.jobBlocked, JSON.stringify(refusedLine));
    assert.equal(refusedLine.outcome, 'merge_refused');
    assert.deepEqual(refusedLine.merge, { refused: 'update_unconfirmed' });
    assert.equal(refusedLine.proof, undefined);
    assert.equal(refusedAdvances, 1, 'updateRefs must not be retried automatically');
    assert.equal(service.advances().length, 0);
    assert.equal(
      refusedLine.message,
      `GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, run "git fetch origin", "git merge origin/${defaultBranch}", push the branch, and run "temrax deliver" again.`,
    );
    assert.doesNotMatch(refusedLine.message, /&&/u);

    // Valid counterpart: GitHub confirms the update, PR merges, and the refusal sentence does not appear.
    const confirmedHost = hostFor([row]);
    const confirmedExit = await deliverProject(
      confirmedHost,
      await project(confirmedHost, work, gitPath()),
    );
    const confirmedLine = world.last();
    assert.equal(confirmedExit, EXIT.passed, JSON.stringify(confirmedLine));
    assert.equal(confirmedLine.outcome, 'merged');
    assert.deepEqual(confirmedLine.merge, { outcome: 'merged', state: 'merged' });
    assert.equal(service.advances().length, 1);
    assert.equal(typeof confirmedLine.message, 'string');
    assert.ok(
      confirmedLine.message.includes(
        `Pull request #${row.number} is merged into ${defaultBranch}.`,
      ),
      confirmedLine.message,
    );
    assert.doesNotMatch(confirmedLine.message, /did not confirm|git fetch origin/u);
  }
});
