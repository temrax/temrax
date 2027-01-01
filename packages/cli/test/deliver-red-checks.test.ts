// V1.460: `temrax deliver` names red GitHub checks that are not required by the default branch,
// without stopping delivery. No answer from GitHub means no sentence and no stop. Required red
// checks keep their existing protected-branch behavior. All tests run against the GitHub stand-in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { nonRequiredRedChecksNote } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { deliverProject } from './support/deliver-command.ts';
import { setup } from './support/delivery.ts';
import { branchRules, headChecksAnswer, ok } from '../../vcs-github/test/support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('nonRequiredRedChecksNote formats one or more check names cleanly and sanitizes control chars', () => {
  assert.equal(nonRequiredRedChecksNote([]), null);
  assert.equal(
    nonRequiredRedChecksNote(['lint-optional']),
    'GitHub check "lint-optional" is red on this commit (not required by the default branch).',
  );
  assert.equal(
    nonRequiredRedChecksNote(['lint-optional', 'docs\ncheck', 'lint-optional']),
    'GitHub checks "lint-optional", "docs?check" are red on this commit (not required by the default branch).',
  );
});

test('deliver names a red non-required GitHub check and still merges', async (t) => {
  const { world, hostFor, row, remote, service, target } = await setup(t);
  remote.checks = ok(
    headChecksAnswer({
      contexts: [
        {
          __typename: 'CheckRun',
          name: 'optional-lint',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
        },
        { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ],
    }),
  );
  assert.equal(
    await deliverProject(hostFor([row]), target),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const answer = world.last();
  assert.equal(answer.outcome, 'merged');
  assert.equal(service.advances().length, 1);
  assert.equal(service.checkReads().length, 1);
  assert.match(
    answer.message,
    /GitHub check "optional-lint" is red on this commit \(not required by the default branch\)\.$/u,
  );
});

test('deliver does not stop and adds no sentence when GitHub gives no check answer', async (t) => {
  const { world, hostFor, row, remote, service, target } = await setup(t);
  remote.checks = { exit: 1, stdout: '' };
  assert.equal(
    await deliverProject(hostFor([row]), target),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const answer = world.last();
  assert.equal(answer.outcome, 'merged');
  assert.equal(service.advances().length, 1);
  assert.doesNotMatch(answer.message, /GitHub check/u);
});

test('a required red check behaves as today and only non-required red checks are named', async (t) => {
  const rulesWithRequired = {
    ...branchRules(),
    rules: {
      totalCount: 1,
      nodes: [
        {
          type: 'REQUIRED_STATUS_CHECKS',
          parameters: { requiredStatusChecks: [{ context: 'build' }] },
        },
      ],
    },
  };

  // Only a required check is red -> no non-required red-check sentence, normal handover hint.
  const onlyRequired = await setup(t);
  onlyRequired.remote.rules = rulesWithRequired;
  onlyRequired.remote.checks = ok(
    headChecksAnswer({
      requiredRules: ['build'],
      contexts: [
        { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' },
      ],
    }),
  );
  assert.equal(
    await deliverProject(onlyRequired.hostFor([onlyRequired.row]), onlyRequired.target),
    EXIT.passed,
  );
  const requiredLine = onlyRequired.world.last();
  assert.equal(requiredLine.outcome, 'verified');
  assert.equal(onlyRequired.service.advances().length, 0);
  assert.match(requiredLine.hint, /the passed check "build"/u);
  assert.equal(requiredLine.message, undefined);

  // Both a required check and a non-required check are red -> only the non-required check is named.
  const both = await setup(t);
  both.remote.rules = rulesWithRequired;
  both.remote.checks = ok(
    headChecksAnswer({
      requiredRules: ['build'],
      contexts: [
        { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' },
        { __typename: 'StatusContext', context: 'optional-docs', state: 'FAILURE' },
      ],
    }),
  );
  assert.equal(await deliverProject(both.hostFor([both.row]), both.target), EXIT.passed);
  const bothLine = both.world.last();
  assert.equal(bothLine.outcome, 'verified');
  assert.match(bothLine.hint, /the passed check "build"/u);
  assert.equal(
    bothLine.message,
    'GitHub check "optional-docs" is red on this commit (not required by the default branch).',
  );

  // Incomplete head check answer (defaultBranchRef null) must NOT call required or other checks optional.
  const incomplete = await setup(t);
  incomplete.remote.rules = rulesWithRequired;
  incomplete.remote.checks = ok(
    JSON.stringify({
      data: {
        repository: {
          defaultBranchRef: null,
          object: {
            statusCheckRollup: {
              contexts: {
                nodes: [
                  {
                    __typename: 'CheckRun',
                    name: 'build',
                    status: 'COMPLETED',
                    conclusion: 'FAILURE',
                  },
                  { __typename: 'StatusContext', context: 'docs-only', state: 'FAILURE' },
                ],
              },
            },
          },
        },
      },
    }),
  );
  assert.equal(
    await deliverProject(incomplete.hostFor([incomplete.row]), incomplete.target),
    EXIT.passed,
  );
  const incompleteLine = incomplete.world.last();
  assert.equal(incompleteLine.outcome, 'verified');
  assert.equal(incomplete.service.advances().length, 0);
  assert.match(incompleteLine.hint, /the passed check "build"/u);
  assert.equal(incompleteLine.message, undefined);
});
