// REQ-REVIEW-011: `doctor` reports the role-list entries the family policy always skips. The probe
// is a faulty role list (a role without a family policy) beside its twin with one; the check only
// reads the configuration and starts no process.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { ROLE_ENTRIES_SKIPPED, roleListCheck, skippedRoleEntries } from '../src/doctor-review.ts';

const model = (id: string, family: string) => ({
  id,
  provider: family === 'claude' ? 'anthropic' : 'openai',
  family,
  model: `${id}-model`,
  effort: 'high',
});
const models = [
  model('toy-gpt', 'gpt'),
  model('toy-gpt-two', 'gpt'),
  model('toy-claude', 'claude'),
];
const assignments = [
  { role: 'review-of-claude', profiles: ['toy-gpt', 'toy-gpt-two'] },
  { role: 'second-review', profiles: ['toy-claude'] },
];
function config(review: unknown, schemaVersion = 5, routed = assignments) {
  return resolveConfig({
    project: JSON.stringify({
      schemaVersion,
      router: { assignments: routed },
      models,
      ...(review === undefined ? {} : { review }),
    }),
  });
}
const policy = (role: string, value = 'other-family') => ({ role, policy: value });

test('a role list whose role has no family policy is reported with every entry it skips', () => {
  const steps: string[] = [];
  const faulty = config({ familyPolicy: [policy('second-review', 'other-model')] });
  assert.deepEqual(roleListCheck('review.roles', faulty, steps), {
    id: 'review.roles',
    status: 'blocked',
    reason: ROLE_ENTRIES_SKIPPED,
    detail: {
      roles: [{ role: 'review-of-claude', policy: null, skipped: ['toy-gpt', 'toy-gpt-two'] }],
    },
  });
  assert.equal(steps.length, 1);
  assert.match(steps[0]!, /review-of-claude/u);
  assert.match(steps[0]!, /review\.familyPolicy/u);
});

test('the twin with a family policy for every role list passes and adds no step', () => {
  const steps: string[] = [];
  const twin = config({
    familyPolicy: [policy('review-of-claude'), policy('second-review', 'other-model')],
  });
  assert.deepEqual(roleListCheck('review.roles', twin, steps), {
    id: 'review.roles',
    status: 'passed',
    reason: null,
    detail: { roles: 2 },
  });
  assert.deepEqual(steps, []);
  // Every policy value keeps its entries; a policy for a role without a list changes nothing.
  for (const value of ['other-family', 'other-model', 'any'])
    assert.deepEqual(
      skippedRoleEntries(
        config({
          familyPolicy: [
            policy('review-of-claude', value),
            policy('second-review', value),
            policy('unlisted-role'),
          ],
        }),
      ),
      [],
      value,
    );
});

test('each role without a policy is named in the order of the role lists', () => {
  const steps: string[] = [];
  const none = config({ familyMode: 'single-family' });
  const check = roleListCheck('review.roles.base', none, steps);
  assert.equal(check.status, 'blocked');
  assert.deepEqual(
    (check.detail.roles as { role: string }[]).map((entry) => entry.role),
    ['review-of-claude', 'second-review'],
  );
  assert.equal(steps.length, 2);
  // The version-5 defaults name no policy: every role list is skipped.
  assert.deepEqual(
    skippedRoleEntries(config(undefined)).map((entry) => entry.skipped),
    [['toy-gpt', 'toy-gpt-two'], ['toy-claude']],
  );
});

test('a configuration without role lists passes; one before version 5 is not run', () => {
  assert.equal(roleListCheck('review.roles', config({}, 5, []), []).status, 'passed');
  for (const version of [1, 4]) {
    const steps: string[] = [];
    assert.deepEqual(roleListCheck('review.roles', config(undefined, version), steps), {
      id: 'review.roles',
      status: 'not_run',
      reason: 'review_unconfigured',
      detail: { version },
    });
    assert.deepEqual(steps, []);
  }
});
