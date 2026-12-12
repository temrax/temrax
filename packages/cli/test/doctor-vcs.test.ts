// `temrax doctor --vcs github`: the narrow check of the repository's GitHub settings, read only,
// from recorded API answers through the host's `gh` seam. No live call, no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { DOCTOR_OPTIONS } from '../src/doctor.ts';
import { doctorOutcome } from '../src/doctor-environment.ts';
import {
  VCS_SETTINGS_CHECK,
  platformChecks,
  vcsDoctorRequest,
  vcsSettingsCheck,
} from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { parseOptions } from '../src/options.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import {
  configured,
  fakeGh,
  ok,
  ORG_RULESET,
  PATHS,
  REPO_RULESET,
  repositoryRules,
  rulesAnswer,
  workflowsRule,
} from '../../vcs-github/test/support/settings-answers.ts';
import type { Answer } from '../../vcs-github/test/support/settings-answers.ts';

const GH = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';

// A host whose `gh` answers from `answers`; the check uses nothing else of it.
function hostWith(answers: ReadonlyMap<string, Answer>) {
  const gh = fakeGh(answers);
  const asked: string[] = [];
  const host = {
    platform: process.platform,
    github: (program: string) => {
      asked.push(program);
      return gh.runner;
    },
  } as unknown as Host;
  return { host, calls: gh.calls, asked };
}

const request = (argv: readonly string[]) =>
  vcsDoctorRequest(hostWith(new Map()).host, parseOptions(argv, DOCTOR_OPTIONS));

test('the check is asked for with --vcs github, its gh and the repository name only', () => {
  assert.equal(request([]), null);
  assert.equal(request(['--vcs', 'local']), null);
  assert.deepEqual(request(['--vcs', 'github', '--gh', GH, '--repository-name', 'temrax/temrax']), {
    gh: GH,
    repository: 'temrax/temrax',
  });
  for (const argv of [
    ['--vcs', 'github', '--repository-name', 'temrax/temrax'],
    ['--vcs', 'github', '--gh', GH],
    ['--vcs', 'github', '--gh', GH, '--repository-name', 'not a name'],
    ['--repository-name', 'temrax/temrax'],
    ['--gh', GH],
    ['--vcs', 'other'],
  ])
    assert.throws(() => request(argv), CliRefusal, argv.join(' '));
});

const single = resolveConfig({ project: '{"schemaVersion":7}' });
const team = resolveConfig({ project: JSON.stringify({ schemaVersion: 7, ...teamProject }) });

test('a team needs platform evidence even when the other configuration is single-user', async () => {
  const { host, calls } = hostWith(new Map());
  assert.deepEqual(await platformChecks(host, null, [single]), []);
  const configs = [single, team];
  const checks = await platformChecks(host, null, configs);
  assert.equal(checks[0]?.reason, 'settings_required');
  assert.equal(
    (await doctorOutcome(checks, configs, { launcher: 'native' }, [])).exit,
    EXIT.domainBlocked,
  );
  assert.deepEqual(calls, []);
});

test('team guarantees use the same settings reads and each fails independently', async () => {
  const unbound = workflowsRule();
  unbound.parameters.workflows[0]!.ref = 'refs/heads/topic';
  const direct = repositoryRules().filter((rule) => rule.type !== 'pull_request');
  for (const [rules, required, path] of [
    [rulesAnswer(), null, null],
    [rulesAnswer([unbound]), 'required_workflow_unbound', null],
    [rulesAnswer(undefined, direct), null, 'direct_path'],
  ] as const) {
    const answers = configured();
    answers.set(PATHS.rules, ok(rules));
    const { host, calls } = hostWith(answers);
    const checks = await platformChecks(host, { gh: GH, repository: 'temrax/temrax' }, [team]);
    assert.equal(calls.length, 4);
    const result = await doctorOutcome(checks, [team], { launcher: 'native' }, []);
    assert.equal(result.exit, required || path ? EXIT.domainBlocked : EXIT.passed);
    assert.deepEqual(
      result.environmentProbes
        .filter(({ id }) => id.startsWith('team.'))
        .map(({ id, status, reason }) => [id, status, reason]),
      [
        ['team.required-check', required ? 'failed' : 'passed', required],
        ['team.direct-path', path ? 'failed' : 'passed', path],
      ],
    );
  }
});

test('the configured settings pass the check, read with GETs through the given gh', async () => {
  const { host, calls, asked } = hostWith(configured());
  const check = await vcsSettingsCheck(host, { gh: GH, repository: 'temrax/temrax' });
  assert.equal(check.id, VCS_SETTINGS_CHECK);
  assert.equal(check.status, 'passed');
  assert.equal(check.reason, null);
  assert.deepEqual(check.detail, {
    repository: 'temrax/temrax',
    target: 'main',
    problems: [],
    workflows: [
      {
        path: '.github/workflows/queue-gate.yml',
        ref: 'refs/heads/main',
        pin: 'branch',
        ruleset: ORG_RULESET,
      },
    ],
    checks: [{ context: 'ci-gate', app: 15368 }],
    notes: [{ code: 'candidate_satisfiable', context: 'ci-gate' }],
    rulesets: [ORG_RULESET, REPO_RULESET],
  });
  assert.deepEqual(asked, [GH]);
  assert.equal(calls.length, 4);
});

test('a problem blocks the check with its code; every problem is in the detail', async () => {
  const answers = configured();
  const without = repositoryRules().filter(
    (rule) => rule.type !== 'merge_queue' && rule.type !== 'deletion',
  );
  answers.set(PATHS.rules, ok(rulesAnswer(undefined, without)));
  const check = await vcsSettingsCheck(hostWith(answers).host, {
    gh: GH,
    repository: 'temrax/temrax',
  });
  assert.equal(check.status, 'blocked');
  assert.equal(check.reason, 'queue_missing');
  assert.deepEqual(check.detail.problems, [
    { code: 'queue_missing' },
    { code: 'direct_path', rule: 'deletion' },
  ]);
});

test('a platform that gives no answer blocks the check as platform_unavailable', async () => {
  const answers = configured();
  answers.set(PATHS.repository, { exit: null, text: '' });
  const check = await vcsSettingsCheck(hostWith(answers).host, {
    gh: GH,
    repository: 'temrax/temrax',
  });
  assert.deepEqual(
    [check.status, check.reason, check.detail],
    ['blocked', 'platform_unavailable', {}],
  );
});
