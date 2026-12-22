// REQ-REVIEW-011: `doctor` reports the role-list entries the family policy always skips. The probe
// is a faulty role list (a role without a family policy) beside its twin with one; the check only
// reads the configuration and starts no process.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { realGitBehind } from '../../supervisor/test/support/real-git.ts';
import { ROLE_ENTRIES_SKIPPED, roleListCheck, skippedRoleEntries } from '../src/doctor-review.ts';
import { verifyChecks } from '../src/doctor-verify.ts';
import type { Host } from '../src/host.ts';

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

const gitExecutable =
  process.platform === 'win32'
    ? realGitBehind(String.raw`C:\Program Files\Git\cmd\git.exe`)
    : '/usr/bin/git';
// A repository whose one commit holds `configuration` as its configuration file.
function repositoryWith(t: TestContext, configuration: unknown): string {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-review-roles-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, ['-C', folder, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      },
    });
  git('init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(folder, 'temrax.config.json'), JSON.stringify(configuration));
  git('add', '--all');
  git(
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '--message',
    'invented',
  );
  return folder;
}
// The verify checks of doctor with the launcher not qualified: no adapter and no helper starts.
async function baseChecks(t: TestContext, configuration: unknown) {
  const steps: string[] = [];
  // Without a qualified launcher the verify checks read only the platform and the environment.
  const host = { platform: process.platform, environment: { PATH: process.env.PATH } };
  const { checks } = await verifyChecks(
    host as unknown as Host,
    { candidate: { repository: repositoryWith(t, configuration), git: gitExecutable }, base: null },
    false,
    () => {
      throw new Error('no adapter may start');
    },
    steps,
  );
  const find = (id: string) => checks.find((entry) => entry.id === id)!;
  return { configuration: find('verify.configuration'), roles: find('review.roles.base'), steps };
}
const routed = { assignments: [{ role: 'review-of-claude', profiles: ['toy-gpt'] }] };
const skipped = { roles: [{ role: 'review-of-claude', policy: null, skipped: ['toy-gpt'] }] };

test('the base configuration: a role list without a policy is reported, also when verify cannot use the configuration', async (t) => {
  for (const evidence of [
    {},
    { store: { destination: 'ci-artifact' } },
    { stack: { adapter: 'toy-stack' } },
  ]) {
    const { configuration, roles, steps } = await baseChecks(t, {
      schemaVersion: 5,
      router: routed,
      models: [models[0]],
      evidence,
    });
    const label = JSON.stringify(evidence);
    assert.deepEqual(
      [roles.status, roles.reason, roles.detail],
      ['blocked', ROLE_ENTRIES_SKIPPED, skipped],
      label,
    );
    assert.equal(steps.length, 1, label);
    assert.equal(configuration.reason === null, Object.keys(evidence).length === 0, label);
  }
  // The twin with a policy passes, whatever verify says of the configuration.
  const twin = await baseChecks(t, {
    schemaVersion: 5,
    router: routed,
    models: [models[0]],
    review: { familyPolicy: [policy('review-of-claude')] },
    evidence: { store: { destination: 'ci-artifact' } },
  });
  assert.deepEqual([twin.configuration.reason, twin.roles.status], ['store_unsupported', 'passed']);
});

test('the base configuration: before version 5 the check is not run as unconfigured; a refused one names the refusal', async (t) => {
  const older = await baseChecks(t, {
    schemaVersion: 4,
    router: routed,
    models: [models[0]],
    evidence: { store: { destination: 'ci-artifact' } },
  });
  assert.equal(older.configuration.reason, 'store_unsupported');
  assert.deepEqual(
    [older.roles.status, older.roles.reason, older.roles.detail],
    ['not_run', 'review_unconfigured', { version: 4 }],
  );
  const refused = await baseChecks(t, { schemaVersion: 11 });
  assert.equal(refused.configuration.reason, 'configuration_refused');
  assert.deepEqual(
    [refused.roles.status, refused.roles.reason],
    ['not_run', 'configuration_refused'],
  );
  assert.deepEqual(refused.steps, []);
});

test('the doctor checks roles in every supported base configuration from version 5', async (t) => {
  const project = {
    schemaVersion: 5,
    router: routed,
    models: [models[0]],
    review: { familyPolicy: [policy('review-of-claude')] },
    evidence: { store: { destination: 'ci-artifact' } },
  };
  const five = await baseChecks(t, project);
  assert.equal(five.roles.status, 'passed');
  for (const schemaVersion of [6, 7]) {
    const later = await baseChecks(t, { ...project, schemaVersion });
    assert.deepEqual(
      [later.configuration.reason, later.roles.status],
      [five.configuration.reason, five.roles.status],
    );
  }
});
