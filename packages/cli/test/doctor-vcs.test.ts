// `temrax doctor --vcs github`: the narrow check of the repository's GitHub settings, read only,
// from recorded API answers through the host's `gh` seam. No live call, no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DOCTOR_OPTIONS } from '../src/doctor.ts';
import { VCS_SETTINGS_CHECK, vcsDoctorRequest, vcsSettingsCheck } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { parseOptions } from '../src/options.ts';
import { CliRefusal } from '../src/outcome.ts';
import {
  configured,
  fakeGh,
  ok,
  ORG_RULESET,
  PATHS,
  REPO_RULESET,
  repositoryRules,
  rulesAnswer,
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
