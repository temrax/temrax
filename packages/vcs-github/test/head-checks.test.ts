// Reading non-required red GitHub status checks for a commit against the platform stand-in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { githubHeadRedChecks, readNonRequiredRedChecks } from '../src/index.ts';
import { headChecksAnswer, ok, platform, pullAnswer, REPOSITORY } from './support/world.ts';

const HEAD = 'a'.repeat(40);

test('githubHeadRedChecks names non-required red CheckRuns and StatusContexts and skips required or green ones', async () => {
  const service = platform({
    read: () => ok(pullAnswer({})),
    checks: (oid) => {
      assert.equal(oid, HEAD);
      return ok(
        headChecksAnswer({
          requiredRules: ['ci-required'],
          classicRequired: ['classic-required'],
          contexts: [
            {
              __typename: 'CheckRun',
              name: 'ci-required',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
            },
            { __typename: 'StatusContext', context: 'classic-required', state: 'ERROR' },
            {
              __typename: 'CheckRun',
              name: 'lint-optional',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
            },
            {
              __typename: 'CheckRun',
              name: 'slow-optional',
              status: 'COMPLETED',
              conclusion: 'TIMED_OUT',
            },
            { __typename: 'StatusContext', context: 'docs-preview', state: 'ERROR' },
            {
              __typename: 'CheckRun',
              name: 'green-check',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
            },
            {
              __typename: 'CheckRun',
              name: 'running-check',
              status: 'IN_PROGRESS',
              conclusion: null,
            },
            {
              __typename: 'CheckRun',
              name: 'skipped-check',
              status: 'COMPLETED',
              conclusion: 'SKIPPED',
            },
            { __typename: 'StatusContext', context: 'pending-status', state: 'PENDING' },
            // Duplicate name appears once.
            {
              __typename: 'CheckRun',
              name: 'lint-optional',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
            },
          ],
        }),
      );
    },
  });
  const red = await githubHeadRedChecks({
    repository: REPOSITORY,
    head: HEAD,
    runner: service.runner,
  });
  assert.deepEqual(red, ['lint-optional', 'slow-optional', 'docs-preview']);
  assert.equal(service.checkReads().length, 1);
});

test('classic requiredStatusCheckContexts only count when requiresStatusChecks is true', async () => {
  const service = platform({
    read: () => ok(pullAnswer({})),
    checks: () =>
      ok(
        headChecksAnswer({
          classicRequired: ['old-check'],
          requiresStatusChecks: false,
          contexts: [
            {
              __typename: 'CheckRun',
              name: 'old-check',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
            },
          ],
        }),
      ),
  });
  const red = await githubHeadRedChecks({
    repository: REPOSITORY,
    head: HEAD,
    runner: service.runner,
  });
  assert.deepEqual(red, ['old-check']);
});

test('no answer, malformed JSON, incomplete branch rules, or transport error returns an empty list without throwing', async () => {
  const redContexts = [
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'StatusContext', context: 'docs-only', state: 'FAILURE' },
  ];
  const commit = { statusCheckRollup: { contexts: { nodes: redContexts } } };
  for (const answer of [
    { exit: 1, stdout: '' },
    { exit: 0, stdout: 'not json' },
    { exit: 0, stdout: JSON.stringify({ data: { repository: null } }) },
    { exit: 0, stdout: JSON.stringify({ data: { repository: { object: null } } }) },
    // defaultBranchRef null -> never call any red check optional.
    {
      exit: 0,
      stdout: JSON.stringify({ data: { repository: { defaultBranchRef: null, object: commit } } }),
    },
    // Non-admin viewer sees refUpdateRule while branchProtectionRule is null (hidden classic rules).
    {
      exit: 0,
      stdout: headChecksAnswer({
        refUpdateRule: { __typename: 'RefUpdateRule' },
        contexts: redContexts,
      }),
    },
    // Rules truncated (totalCount > nodes.length).
    {
      exit: 0,
      stdout: headChecksAnswer({
        requiredRules: ['build'],
        rulesTotalCount: 2,
        contexts: redContexts,
      }),
    },
    // GraphQL partial error alongside data.
    {
      exit: 0,
      stdout: JSON.stringify({
        ...JSON.parse(headChecksAnswer({ contexts: redContexts })),
        errors: [{ message: 'Resource not accessible' }],
      }),
    },
    // Classic protection with missing requiredStatusCheckContexts when requiresStatusChecks is true.
    {
      exit: 0,
      stdout: JSON.stringify({
        data: {
          repository: {
            defaultBranchRef: {
              branchProtectionRule: {
                requiresStatusChecks: true,
                requiredStatusCheckContexts: null,
              },
              refUpdateRule: null,
              rules: { totalCount: 0, nodes: [] },
            },
            object: commit,
          },
        },
      }),
    },
  ]) {
    const service = platform({
      read: () => ok(pullAnswer({})),
      checks: () => answer,
    });
    const red = await githubHeadRedChecks({
      repository: REPOSITORY,
      head: HEAD,
      runner: service.runner,
    });
    assert.deepEqual(red, [], answer.stdout);
  }
  assert.deepEqual(readNonRequiredRedChecks(null), []);
});
