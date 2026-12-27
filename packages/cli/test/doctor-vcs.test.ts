// Recorded GitHub settings and local target capabilities for doctor. No live call or process.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import type { VcsCapabilities } from '@temrax/core/vcs';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../src/cli.ts';
import { makeWorld } from './support/world.ts';
import { ciChoice } from '../src/ci.ts';
import { DOCTOR_OPTIONS } from '../src/doctor.ts';
import { doctorOutcome } from '../src/doctor-environment.ts';
import {
  VCS_SETTINGS_CHECK,
  ciCheck,
  platformChecks,
  vcsDoctorRequest,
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
import { selectionMismatch } from '../../vcs-github/test/support/graphql-shape.ts';
import { branchRules, classicRule } from '../../vcs-github/test/support/world.ts';

const MERGES = { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true };

const GH = process.platform === 'win32' ? 'C:\\tools\\gh.exe' : '/usr/bin/gh';

// A host whose `gh` answers from `answers`; the check uses nothing else of it.
function hostWith(
  answers: ReadonlyMap<string, Answer>,
  signedIn = true,
  target?: unknown,
  expectedHost = 'github.com',
) {
  const gh = fakeGh(answers, expectedHost);
  const asked: string[] = [];
  const host = {
    platform: process.platform,
    github: (program: string) => {
      asked.push(program);
      return {
        async run(...args: Parameters<typeof gh.runner.run>) {
          if (args[0].includes('/user')) {
            assert.deepEqual(args[0], [
              'api',
              '--hostname',
              expectedHost,
              '-X',
              'GET',
              '/user',
              '--silent',
              '--include',
            ]);
            return { exit: signedIn ? 0 : 1, stdout: new Uint8Array() };
          }
          if (args[0][1] === 'graphql') {
            assert.equal(args[0][args[0].indexOf('--hostname') + 1], expectedHost);
            const query = args[0].find((field) => field.startsWith('query='));
            assert.ok(query && query.startsWith('query=query'));
            assert.doesNotMatch(query, /mutation/u);
            assert.ok(args[0].includes('owner=temrax'));
            assert.ok(args[0].includes('name=temrax'));
            const document = target ?? {
              data: {
                repository: {
                  viewerPermission: 'ADMIN',
                  mergeQueue: { id: 'MQ_example' },
                  ...MERGES,
                  defaultBranchRef: {
                    name: 'main',
                    target: { oid: 'a'.repeat(40) },
                    ...branchRules(['MERGE_QUEUE']),
                  },
                },
              },
            };
            if (target === undefined)
              assert.equal(selectionMismatch(query.slice(6), JSON.stringify(document)), null);
            return { exit: 0, stdout: new TextEncoder().encode(JSON.stringify(document)) };
          }
          return gh.runner.run(...args);
        },
      };
    },
  } as unknown as Host;
  return { host, calls: gh.calls, asked };
}

const request = (argv: readonly string[]) =>
  vcsDoctorRequest(hostWith(new Map()).host, parseOptions(argv, DOCTOR_OPTIONS));

test('doctor needs the GitHub settings source or an explicit local pull target', () => {
  assert.equal(request([]), null);
  assert.equal(request(['--vcs', 'local']), null);
  const local = ['--vcs', 'local', '--repository', process.cwd(), '--pull-request', '1'];
  assert.ok('localTarget' in request(local)!);
  assert.deepEqual(request(['--vcs', 'github', '--gh', GH, '--repository-name', 'temrax/temrax']), {
    gh: GH,
    repository: 'temrax/temrax',
  });
  for (const argv of [
    ['--vcs', 'github', '--repository-name', 'temrax/temrax'],
    ['--vcs', 'github', '--gh', GH],
    ['--vcs', 'github', '--gh', GH, '--repository-name', 'not a name'],
    ['--repository-name', 'temrax/temrax'],
    local.slice(2),
    local.slice(0, -2),
    ['--gh', GH],
    ['--vcs', 'other'],
  ])
    assert.throws(() => request(argv), CliRefusal, argv.join(' '));
});

const single = resolveConfig({ project: '{"schemaVersion":7}' });
const team = resolveConfig({ project: JSON.stringify({ schemaVersion: 7, ...teamProject }) });
const github = { gh: GH, repository: 'temrax/temrax' };

test('doctor names CI independently of VCS and blocks none for either team configuration', async () => {
  const provider = (args: string[]) => ciChoice(parseOptions(args, DOCTOR_OPTIONS));
  assert.equal(provider([]), 'github-actions');
  assert.throws(() => provider(['--ci', 'unknown']), CliRefusal);
  const none = provider(['--vcs', 'github', '--ci', 'none']);
  assert.deepEqual(ciCheck(none, [single]), {
    id: 'ci.adapter',
    status: 'passed',
    reason: null,
    detail: { provider: 'none' },
  });
  const enabled = provider(['--vcs', 'local', '--ci', 'github-actions']);
  assert.equal(ciCheck(enabled, [team]).status, 'passed');
  for (const configs of [
    [single, team],
    [team, single],
  ]) {
    const check = ciCheck(none, configs);
    assert.equal(check.reason, 'team_ci_required');
    assert.equal((await doctorOutcome([check], configs)).exit, EXIT.domainBlocked);
  }
});

async function singleUserCheck(host: Host) {
  const checks = await platformChecks(host, github, [single]);
  assert.ok(checks[0]?.id === VCS_SETTINGS_CHECK);
  assert.equal(checks.length, 1);
  return checks[0]!;
}

const branch = { name: 'main', target: { oid: 'a'.repeat(40) }, ...branchRules() };
const writable = {
  viewerPermission: 'WRITE',
  mergeQueue: null,
  ...MERGES,
  defaultBranchRef: branch,
};

test('standalone doctor outside Git checks public GitHub with and without a config directory', async (t) => {
  const world = makeWorld(t);
  t.mock.method(process, 'cwd', () => world.root);
  const { host, asked } = hostWith(new Map(), true, { data: { repository: writable } });
  for (const extra of [[], ['--config-dir', world.repository]]) {
    await run(
      ['doctor', '--vcs', 'github', '--repository-name', github.repository, '--gh', GH, ...extra],
      { ...world.host, github: host.github! },
    );
    const report = JSON.parse(world.lines.at(-1)!);
    const settings = report.checks?.find(
      (check: { id: string }) => check.id === VCS_SETTINGS_CHECK,
    );
    assert.equal(settings?.status, 'passed', JSON.stringify(settings ?? report.refusal));
    assert.equal(settings.detail.target, 'main');
  }
  assert.deepEqual(asked, [GH, GH]);
});

test('a nested or explicit checkout with a missing Enterprise origin makes no public request', async (t) => {
  const world = makeWorld(t, {
    config: { schemaVersion: 10, githubHost: 'division.ghe.com' },
    candidateFiles: { 'sub/note.md': 'example' },
  });
  let cwd = join(world.repository, 'sub');
  t.mock.method(process, 'cwd', () => cwd);
  const { host, asked } = hostWith(new Map());
  for (const extra of [[], ['--verify-repository', world.repository]]) {
    const exit = await run(
      ['doctor', '--vcs', 'github', '--repository-name', github.repository, '--gh', GH, ...extra],
      { ...world.host, github: host.github! },
    );
    const report = JSON.parse(world.lines.at(-1)!);
    assert.equal(exit, EXIT.refused);
    assert.equal(report.refusal, 'github_host_mismatch');
    assert.deepEqual(asked, []);
    cwd = world.root;
  }
});

test('a single user needs a writable default branch, and its rules say who lands the change', async () => {
  const repository = writable;
  const check = (fields: Record<string, unknown>) =>
    singleUserCheck(
      hostWith(new Map(), true, { data: { repository: { ...repository, ...fields } } }).host,
    );
  const allowed = await check({});
  assert.equal(allowed.status, 'passed');
  assert.equal(allowed.detail.path, 'fast-forward');
  assert.equal(allowed.detail.target, 'main');
  for (const name of ['other', 'release/2.x']) {
    const named = await check({ defaultBranchRef: { ...branch, name } });
    assert.equal(named.status, 'passed', name);
    assert.equal(named.detail.path, 'fast-forward', name);
    assert.equal(named.detail.target, name);
  }
  const unsupportedBranch = await check({ defaultBranchRef: { ...branch, name: 'my main' } });
  assert.equal(unsupportedBranch.status, 'blocked');
  assert.equal(unsupportedBranch.reason, 'default_branch_unsupported');
  assert.equal(unsupportedBranch.detail.path, 'blocked');
  for (const [rules, path] of [
    [branchRules(['DELETION', 'NON_FAST_FORWARD']), 'fast-forward'],
    [branchRules([], classicRule()), 'fast-forward'],
    [branchRules(['PULL_REQUEST']), 'hand-over'],
    [branchRules([], classicRule('requiresApprovingReviews')), 'hand-over'],
    [{ ...branchRules([], classicRule()), branchProtectionRule: null }, 'hand-over'],
  ] as const) {
    const { status, detail } = await check({ defaultBranchRef: { ...branch, ...rules } });
    assert.deepEqual([status, detail.path, detail.target], ['passed', path, 'main']);
  }
  // Most changes have several commits. Where only squashes are allowed GitHub lands those.
  for (const [merges, path] of [
    [{ mergeCommitAllowed: false, rebaseMergeAllowed: false }, 'hand-over'],
    [{ mergeCommitAllowed: false }, 'fast-forward'],
    [{ squashMergeAllowed: false, rebaseMergeAllowed: false }, 'fast-forward'],
  ] as const) {
    const { status, detail } = await check(merges);
    assert.deepEqual([status, detail.path], ['passed', path], JSON.stringify(merges));
  }
  for (const fields of [
    { viewerPermission: 'READ' },
    { viewerPermission: 'READ', defaultBranchRef: { ...branch, ...branchRules(['PULL_REQUEST']) } },
    { viewerPermission: null },
    { squashMergeAllowed: null },
    { defaultBranchRef: { ...branch, branchProtectionRule: { id: 'rule' } } },
    { defaultBranchRef: { ...branch, rules: { totalCount: 1 } } },
    { defaultBranchRef: { ...branch, rules: null } },
    { defaultBranchRef: null },
  ]) {
    const result = await check(fields);
    assert.equal(result.status, 'blocked', JSON.stringify(fields));
    assert.equal(result.detail.path, 'blocked');
  }
  const error = await singleUserCheck(
    hostWith(new Map(), true, { data: { repository }, errors: [{}] }).host,
  );
  assert.equal(error.status, 'blocked');
});

test('a signed-in single user can use a queue without a required server workflow', async () => {
  const answers = configured();
  answers.set(PATHS.rules, ok(rulesAnswer([])));
  const check = await singleUserCheck(hostWith(answers).host);
  assert.equal(check.status, 'passed', JSON.stringify(check));
  assert.equal(check.detail.path, 'queue');
  const signedOut = hostWith(answers, false);
  assert.equal((await singleUserCheck(signedOut.host)).reason, 'gh_sign_in_required');
  assert.equal(signedOut.calls.length, 0);

  const required = resolveConfig({
    project: JSON.stringify({
      schemaVersion: 7,
      delivery: {
        stages: [
          {
            component: 'queue-gate',
            stage: 'required',
            date: '2026-12-01',
            evidence: 'docs/check.md',
            decision: 'Require server verification',
          },
        ],
      },
    }),
  });
  await assert.rejects(
    platformChecks(hostWith(answers).host, github, [required], null, 'division.ghe.com'),
    /queue server check is unavailable/,
  );
  for (const pair of [
    [single, required],
    [required, single],
  ]) {
    const [server] = await platformChecks(hostWith(answers).host, github, pair);
    assert.equal(server?.reason, 'required_workflow_missing');
    assert.equal(server?.detail.path, 'blocked');
    const [configuredServer] = await platformChecks(hostWith(configured()).host, github, pair);
    assert.equal(configuredServer?.status, 'passed');
    assert.equal(configuredServer?.detail.path, 'queue');
  }
});

test('Enterprise doctor checks the personal queue and names the host for sign-in', async () => {
  const host = 'source.example.org';
  const answers = configured();
  const [check] = await platformChecks(
    hostWith(answers, true, undefined, host).host,
    github,
    [single],
    null,
    host,
  );
  assert.equal(check?.status, 'passed', JSON.stringify(check));
  assert.equal(check.detail.actionsApp, 'unknown');
  const [signIn] = await platformChecks(
    hostWith(answers, false, undefined, host).host,
    github,
    [single],
    null,
    host,
  );
  assert.equal(signIn?.detail.action, 'gh auth login --hostname ' + host);
});

test('Enterprise refuses team mode before asking the platform', async () => {
  const { host, asked } = hostWith(new Map());
  await assert.rejects(
    platformChecks(host, github, [team], null, 'division.ghe.com'),
    /Team mode is unavailable/,
  );
  assert.deepEqual(asked, []);
});

test('a team needs platform evidence even when the other configuration is single-user', async () => {
  const { host, calls } = hostWith(new Map());
  assert.deepEqual(await platformChecks(host, null, [single]), []);
  const configs = [single, team];
  const checks = await platformChecks(host, null, configs);
  assert.equal(checks[0]?.reason, 'settings_required');
  assert.equal((await doctorOutcome(checks, configs)).exit, EXIT.domainBlocked);
  assert.deepEqual(calls, []);
});

test('team guarantees use the same settings reads and each fails independently', async () => {
  const unbound = workflowsRule();
  unbound.parameters.workflows[0]!.ref = 'refs/heads/topic';
  const direct = repositoryRules().filter((rule) => rule.type !== 'pull_request');
  const withoutQueue = repositoryRules().filter((rule) => rule.type !== 'merge_queue');
  for (const [rules, required, path, queue] of [
    [rulesAnswer(), null, null, null],
    [rulesAnswer([unbound]), 'required_workflow_unbound', null, null],
    [rulesAnswer(undefined, direct), null, 'direct_path', null],
    [rulesAnswer(undefined, withoutQueue), null, null, 'queue_missing'],
  ] as const) {
    const answers = configured();
    answers.set(PATHS.rules, ok(rules));
    const { host, calls } = hostWith(answers);
    const checks = await platformChecks(host, github, [team]);
    assert.equal(calls.length, 4);
    const result = await doctorOutcome(checks, [team]);
    assert.equal(result.exit, required || path || queue ? EXIT.domainBlocked : EXIT.passed);
    assert.equal(
      checks.find(({ id }) => id === 'team.merge-path')?.detail.path,
      queue ? 'blocked' : 'queue',
    );
    assert.equal(checks.filter(({ reason }) => reason === 'queue_missing').length, queue ? 1 : 0);
    assert.deepEqual(
      result.environmentProbes
        .filter(({ id }) => id.startsWith('team.'))
        .map(({ id, status, reason }) => [id, status, reason]),
      [
        ['team.required-check', required ? 'failed' : 'passed', required],
        ['team.direct-path', path ? 'failed' : 'passed', path],
        ['team.merge-path', queue ? 'failed' : 'passed', queue],
      ],
    );
  }
});

test('the recorded local target passes through serialization only with both guarantees', async () => {
  const local: VcsCapabilities = {
    queue: 'serialized-merge',
    requiredCheck: 'local-gate',
    checkStatusWithSha: 'local-ci',
    draftStatus: 'available',
    codeOwnerApproval: 'blocked',
    soleWriter: 'single-user-repository',
    conditionalUpdate: 'available',
  };
  const { host, calls } = hostWith(new Map());
  const inspect = (target: VcsCapabilities) =>
    platformChecks(host, { localTarget: async () => target }, [team]);
  const checks = await inspect(local);
  assert.equal(checks.find(({ id }) => id === 'team.merge-path')?.detail.path, 'serialized');
  assert.equal((await doctorOutcome(checks, [team])).exit, EXIT.passed);
  for (const missing of ['soleWriter', 'conditionalUpdate'] as const) {
    const refused = await inspect({ ...local, [missing]: 'blocked' });
    const merge = refused.find(({ id }) => id === 'team.merge-path');
    assert.equal(merge?.status, 'blocked', missing);
    assert.equal(merge?.reason, 'queue_missing', missing);
  }
  assert.deepEqual(calls, []);
});

test('unreadable branch rules cannot establish a team merge path', async () => {
  const answers = configured();
  answers.set(PATHS.rules, ok(null));
  const checks = await platformChecks(hostWith(answers).host, github, [team]);
  assert.deepEqual(
    checks.map(({ id, status, reason }) => [id, status, reason]),
    [[VCS_SETTINGS_CHECK, 'blocked', 'settings_unreadable']],
  );
});

test('the configured queue passes the read-only check through the given gh', async () => {
  const { host, calls, asked } = hostWith(configured());
  const check = await singleUserCheck(host);
  assert.equal(check.id, VCS_SETTINGS_CHECK);
  assert.equal(check.status, 'passed');
  assert.equal(check.reason, null);
  assert.deepEqual(check.detail, {
    path: 'queue',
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
  const check = await singleUserCheck(hostWith(answers).host);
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
  const check = await singleUserCheck(hostWith(answers).host);
  assert.deepEqual(
    [check.status, check.reason, check.detail],
    ['blocked', 'platform_unavailable', { path: 'blocked' }],
  );
});

test('T14: doctor checks a merge queue and team workflow on non-main default branch develop', async () => {
  const developRepo = {
    id: 1477678189,
    name: 'temrax',
    full_name: 'temrax/temrax',
    private: false,
    default_branch: 'develop',
  };
  const developRulesPath = '/repos/temrax/temrax/rules/branches/develop?per_page=100';
  const developWorkflow = workflowsRule();
  developWorkflow.parameters.workflows[0]!.ref = 'refs/heads/develop';
  const answers = configured();
  answers.set(PATHS.repository, ok(developRepo));
  answers.delete(PATHS.rules);
  answers.set(developRulesPath, ok(rulesAnswer([developWorkflow])));

  const developTarget = {
    data: {
      repository: {
        viewerPermission: 'ADMIN',
        mergeQueue: { id: 'MQ_develop' },
        ...MERGES,
        defaultBranchRef: {
          name: 'develop',
          target: { oid: 'a'.repeat(40) },
          ...branchRules(['MERGE_QUEUE']),
        },
      },
    },
  };

  // Single-user queue on develop passes and reads rules at develop.
  const singleHost = hostWith(answers, true, developTarget);
  const check = await singleUserCheck(singleHost.host);
  assert.equal(check.status, 'passed', JSON.stringify(check));
  assert.equal(check.detail.path, 'queue');
  assert.equal(check.detail.target, 'develop');
  assert.ok(singleHost.calls.some((call) => call.includes(developRulesPath)));

  // Team mode on develop: workflow bound to refs/heads/develop passes; bound to refs/heads/main blocks.
  const teamPass = await platformChecks(hostWith(answers, true, developTarget).host, github, [
    team,
  ]);
  assert.ok(
    teamPass.every((entry) => entry.status === 'passed'),
    JSON.stringify(teamPass),
  );

  const mainWorkflowAnswers = new Map(answers);
  mainWorkflowAnswers.set(developRulesPath, ok(rulesAnswer([workflowsRule()])));
  const teamUnbound = await platformChecks(
    hostWith(mainWorkflowAnswers, true, developTarget).host,
    github,
    [team],
  );
  assert.equal(
    teamUnbound.find((entry) => entry.id === 'team.required-check')?.reason,
    'required_workflow_unbound',
    JSON.stringify(teamUnbound),
  );

  // A protected develop without a queue (even if main had one) is left to GitHub.
  const protectedNoQueue = {
    data: {
      repository: {
        viewerPermission: 'WRITE',
        mergeQueue: null,
        ...MERGES,
        defaultBranchRef: {
          name: 'develop',
          target: { oid: 'a'.repeat(40) },
          ...branchRules([], classicRule('requiresStatusChecks')),
        },
      },
    },
  };
  const left = await singleUserCheck(hostWith(answers, true, protectedNoQueue).host);
  assert.deepEqual(
    [left.status, left.detail.path, left.detail.target],
    ['passed', 'hand-over', 'develop'],
  );
});

test('doctor asks github.com nothing about a project that is on another server', async () => {
  const other = { host: 'git.example.invalid', path: 'Temrax/temrax' };
  for (const configurations of [[single], [team]]) {
    const { host, asked } = hostWith(new Map());
    const [check, ...rest] = await platformChecks(host, github, configurations, other);
    assert.deepEqual(
      [check, ...rest],
      [
        {
          id: VCS_SETTINGS_CHECK,
          status: 'blocked',
          reason: 'host_unsupported',
          detail: {
            message:
              'Temrax works with repositories on github.com. This one is on git.example.invalid.',
          },
        },
      ],
    );
    assert.deepEqual(asked, []);
  }
  // The named project is another one than the folder doctor is started in.
  const { host, asked } = hostWith(new Map(), false);
  const elsewhere = { ...other, path: 'example-org/another' };
  const [check] = await platformChecks(host, github, [single], elsewhere);
  assert.equal(check!.reason, 'gh_sign_in_required');
  assert.deepEqual(asked, [GH]);
});

test('standalone doctor honors the configured host and refuses a conflicting checkout before calls', async () => {
  const site = 'division.ghe.com';
  const config = resolveConfig({
    project: JSON.stringify({ schemaVersion: 10, githubHost: site }),
  });
  const client = hostWith(configured(), true, undefined, site);
  const [answer] = await platformChecks(client.host, github, [config]);
  assert.equal(answer?.status, 'passed');
  assert.equal(answer.detail.githubHost, site);
  const { host, asked } = hostWith(new Map());
  await assert.rejects(platformChecks(host, github, [config], null, 'github.com'), {
    code: 'github_host_mismatch',
  });
  await assert.rejects(platformChecks(host, github, [config, team]), {
    code: 'enterprise_unsupported',
  });
  assert.deepEqual(asked, []);
});
