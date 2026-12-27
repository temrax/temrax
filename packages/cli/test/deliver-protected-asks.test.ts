// Protected-branch hand-over demands wording and malformed rule parameter checks.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { deliver } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { branchRules, classicRule, pullParameters } from '../../vcs-github/test/support/world.ts';

test('the hand-over names what the branch asks, and a rule without a word by its own name', async (t) => {
  const at = await setup(t);
  const ruleset = (...nodes: object[]) => ({
    ...branchRules(),
    rules: { totalCount: nodes.length, nodes },
  });
  const checks = (...names: string[]) => ({
    type: 'REQUIRED_STATUS_CHECKS',
    parameters: { requiredStatusChecks: names.map((context) => ({ context })) },
  });
  const pull = (count: number | null, byOwner: boolean | null) => ({
    type: 'PULL_REQUEST',
    parameters: {
      ...pullParameters(null),
      requiredApprovingReviewCount: count,
      requireCodeOwnerReview: byOwner,
    },
  });
  const plain = (type: string) => ({ type, parameters: null });
  for (const [rules, asked] of [
    [
      ruleset(plain('DELETION'), pull(1, true), checks('build', 'docs / links'), checks('build')),
      'a pull request, enough approvals by others than its author, an approval by a code owner where a changed file has one, the passed checks "build", "docs / links"',
    ],
    [
      ruleset(pull(0, null), checks('only "one"'), plain('REQUIRED_SIGNATURES')),
      'a pull request, the passed check "only \\"one\\"", a signature that GitHub can verify on every commit',
    ],
    [
      ruleset(checks(), plain('REQUIRED_LINEAR_HISTORY'), plain('CODE_SCANNING')),
      'passed checks, no merge commit, "code scanning"',
    ],
    [
      ruleset(
        ...['UPDATE', 'LOCK_BRANCH', 'REQUIRED_DEPLOYMENTS', 'constructor'].map(plain),
        checks('a', 'b', 'c', 'd', 'e', 'f', 'g'),
      ),
      'an account that may push there, a branch that is not locked, a deployment, "constructor", the passed checks "a", "b", "c", "d", "e" and 2 more',
    ],
    [
      branchRules([], {
        ...classicRule(
          ...['requiresApprovingReviews', 'requiresStatusChecks', 'requiresConversationResolution'],
        ),
        requiredApprovingReviewCount: 2,
        requiredStatusCheckContexts: ['build'],
      }),
      'a pull request, enough approvals by others than its author, the passed check "build", resolved conversations',
    ],
    [
      { ...branchRules([], classicRule()), branchProtectionRule: null },
      'what only an administrator of the repository can read',
    ],
    [{ ...branchRules(), rules: { totalCount: 2, nodes: [] } }, 'more rules than GitHub listed'],
  ] as const) {
    at.remote.rules = rules;
    assert.equal(await deliver(at), EXIT.passed);
    const { hint, outcome } = at.world.last();
    assert.equal(outcome, 'verified');
    assert.ok(hint.includes(` They ask at least for: ${asked}. First check`), hint);
  }
  // Only a list of the form that GitHub documents is read.
  for (const parameters of [
    { requiredStatusChecks: [{ context: 7 }] },
    { requiredStatusChecks: ['build'] },
    { requiredStatusChecks: null },
    { requiredStatusChecks: [], extra: 1 },
  ]) {
    at.remote.rules = ruleset({ type: 'REQUIRED_STATUS_CHECKS', parameters });
    assert.equal(await deliver(at), EXIT.jobBlocked);
    assert.equal(at.world.last().merge.refused, 'invalid_record');
  }
  for (const [count, byOwner] of [
    ['1', false],
    [-1, false],
    [1.5, false],
    [1, 'true'],
  ]) {
    at.remote.rules = ruleset(pull(count as number, byOwner as boolean));
    assert.equal(await deliver(at), EXIT.jobBlocked);
    assert.equal(at.world.last().merge.refused, 'invalid_record');
  }
  // Also where the option that the count belongs to is off.
  at.remote.rules = branchRules([], { ...classicRule(), requiredApprovingReviewCount: '1' });
  assert.equal(await deliver(at), EXIT.jobBlocked);
  assert.equal(at.world.last().merge.refused, 'invalid_record');
  assert.deepEqual(at.service.advances(), []);
});
