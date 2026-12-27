import assert from 'node:assert/strict';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import yamlPlugin from 'prettier/plugins/yaml';
import { resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import type { Host } from '../src/host.ts';
import {
  renderTeamWorkflow,
  TEAM_WORKFLOW_PATH,
  teamPresetHints,
} from '../src/init-team-template.ts';
import {
  CODEOWNERS_PATH,
  teamDoctorCommand,
  teamSetupNotes,
  type TeamRepositoryInfo,
} from '../src/init-team.ts';
import { defaultBranchAnswer } from '../../vcs-github/test/support/world.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

interface FakeRepoResponse {
  readonly id: number;
  readonly private: boolean;
  readonly owner: { readonly login: string; readonly type: 'Organization' | 'User' };
  /** Returned by `orgs/<owner>` only (never in `repos/<owner>/<name>`, matching real GitHub). */
  readonly orgPlan?: string | null | 'unreadable';
}

function makeGithubStandIn(
  response: FakeRepoResponse | null,
  calls: { readonly args: readonly string[]; readonly isWrite: boolean }[],
): Host['github'] {
  const isWriteCall = (args: readonly string[]) => {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (
        (arg === '-X' || arg === '--method') &&
        args[i + 1] &&
        args[i + 1]!.toUpperCase() !== 'GET'
      )
        return true;
      if (arg === '-f' || arg === '-F' || arg === '--input' || arg === '--field') return true;
      if (arg === 'create' || arg === 'edit' || arg === 'delete' || arg === 'merge') return true;
    }
    return false;
  };
  return () => ({
    run: async (args) => {
      calls.push({ args, isWrite: isWriteCall(args) });
      if (response === null) {
        return {
          exit: 1,
          stdout: new Uint8Array(),
          stderr: new TextEncoder().encode('not found'),
        };
      }
      const endpoint = args.find((arg) => arg.startsWith('repos/') || arg.startsWith('orgs/'));
      if (endpoint?.startsWith('orgs/')) {
        if (response.orgPlan === 'unreadable') {
          return {
            exit: 1,
            stdout: new Uint8Array(),
            stderr: new TextEncoder().encode('forbidden'),
          };
        }
        return {
          exit: 0,
          stdout: new TextEncoder().encode(JSON.stringify({ plan: response.orgPlan ?? null })),
          stderr: new Uint8Array(),
        };
      }
      // Real GitHub `repos/<owner>/<name>` carries no `organization.plan`.
      const payload = {
        id: response.id,
        private: response.private,
        owner: response.owner,
      };
      return {
        exit: 0,
        stdout: new TextEncoder().encode(JSON.stringify(payload)),
        stderr: new Uint8Array(),
      };
    },
  });
}

function makeTeamRepo(
  t: TestContext,
  files: Readonly<Record<string, string>>,
  repoMeta: FakeRepoResponse | null,
  remoteUrl = 'https://github.com/acme/shop.git',
) {
  const { root, host: baseHost, lines } = makeHost(t);
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', remoteUrl]);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'Initial commit']);

  const terminalNotes: string[] = [];
  const ghCalls: { readonly args: readonly string[]; readonly isWrite: boolean }[] = [];
  const host: Host = {
    ...baseHost,
    github: makeGithubStandIn(repoMeta, ghCalls),
    terminal: () => ({
      show: (text: string) => {
        terminalNotes.push(text);
      },
      ask: async () => '',
    }),
  };

  return {
    dir,
    host,
    lines,
    terminalNotes,
    ghCalls,
    read: (rel: string) => readFileSync(join(dir, rel), 'utf8'),
    answer: () => JSON.parse(lines.at(-1)!),
    initTeam: (...extra: string[]) => run(['init', '--repository', dir, '--team', ...extra], host),
  };
}

test('T1.2: Maven project with wrapper writes concept 3.3 workflow with shell: bash, config, CODEOWNERS, rulesets, and filled doctor line', async (t) => {
  const repo = makeTeamRepo(
    t,
    {
      'pom.xml': '<project><artifactId>shop</artifactId></project>\n',
      mvnw: '#!/bin/sh\n',
      'mvnw.cmd': '@echo off\r\n',
      '.mvn/wrapper/maven-wrapper.properties': 'distributionUrl=https://example.invalid/mvn.zip\n',
      'src/test/java/ShopTest.java': 'class ShopTest { @Test void ok() {} }\n',
      '.github/workflows/lint.yml': 'name: lint\non: [push]\n',
    },
    {
      id: 1509459499,
      private: true,
      owner: { login: 'acme', type: 'Organization' },
      orgPlan: 'team',
    },
  );

  const exit = await repo.initTeam('--owner', '@acme/backend');
  assert.equal(exit, EXIT.passed, repo.lines.at(-1));
  const answer = repo.answer();
  assert.equal(answer.teamCheck, 'workflow-pr');
  assert.equal(answer.warning, undefined);

  // Zero GitHub write calls; two read-only calls (`repos/acme/shop` then `orgs/acme`).
  assert.equal(repo.ghCalls.length, 2);
  assert.equal(repo.ghCalls.filter((call) => call.isWrite).length, 0);
  assert.ok(repo.ghCalls[0]!.args.includes('repos/acme/shop'));
  assert.ok(repo.ghCalls[1]!.args.includes('orgs/acme'));

  // temrax.config.json has teamCheck: "workflow-pr" and keeps single-user mode.
  const config = JSON.parse(repo.read('temrax.config.json'));
  assert.equal(config.schemaVersion, 10);
  assert.equal(config.operation.mode, 'single-user');
  assert.equal(config.teamCheck, 'workflow-pr');

  // Workflow matches concept 3.3 + shell: bash on all three Temrax steps.
  const workflow = repo.read(TEAM_WORKFLOW_PATH);
  const manifestVersion = (
    JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
  assert.match(workflow, /^name: temrax$/mu);
  assert.match(workflow, /branches: \[main\]/u);
  assert.match(workflow, /^\s+merge_group:$/mu);
  assert.match(workflow, /^\s+workflow_dispatch:$/mu);
  assert.match(workflow, /contents: read/u);
  assert.match(workflow, /actions\/setup-node@[0-9a-f]{40}/u);
  assert.match(workflow, /actions\/setup-java@[0-9a-f]{40}/u);
  assert.ok(workflow.includes(`temrax@${manifestVersion}`));
  assert.ok(workflow.includes('# Project setup: this block is yours'));
  assert.ok(workflow.includes('# Temrax: do not change'));
  assert.equal(workflow.match(/^\s+shell: bash$/gmu)?.length, 3);
  const afterTeamBlock = workflow.split('# Temrax: do not change')[1]!;
  assert.ok(!afterTeamBlock.includes('GITHUB_TOKEN'));
  assert.equal(repo.read('.github/workflows/lint.yml'), 'name: lint\non: [push]\n');

  // CODEOWNERS covers CODEOWNERS itself, workflow, temrax.config.json and Maven wrapper paths.
  const codeowners = repo.read(CODEOWNERS_PATH);
  assert.ok(codeowners.includes('/.github/CODEOWNERS @acme/backend'));
  assert.ok(codeowners.includes('/.github/workflows/temrax.yml @acme/backend'));
  assert.ok(codeowners.includes('/temrax.config.json @acme/backend'));
  assert.ok(codeowners.includes('/mvnw @acme/backend'));
  assert.ok(codeowners.includes('/mvnw.cmd @acme/backend'));
  assert.ok(codeowners.includes('/.mvn/wrapper/ @acme/backend'));

  // Both ruleset files live outside the repository and hold exact repo id and point-2 settings.
  assert.ok(!answer.rulesets.check.startsWith(repo.dir));
  assert.ok(!answer.rulesets.main.startsWith(repo.dir));
  const checkRule = JSON.parse(readFileSync(answer.rulesets.check, 'utf8'));
  const mainRule = JSON.parse(readFileSync(answer.rulesets.main, 'utf8'));
  assert.equal(checkRule.name, 'temrax-check');
  assert.equal(checkRule.source, 'acme');
  assert.equal(checkRule.enforcement, 'active');
  assert.deepEqual(checkRule.bypass_actors, []);
  assert.deepEqual(checkRule.conditions.repository_id.repository_ids, [1509459499]);
  assert.equal(checkRule.rules[0].type, 'workflows');
  assert.deepEqual(checkRule.rules[0].parameters.workflows, [
    {
      repository_id: 1509459499,
      path: '.github/workflows/temrax.yml',
      ref: 'refs/heads/main',
    },
  ]);
  assert.equal(mainRule.name, 'temrax-main');
  assert.equal(mainRule.enforcement, 'active');
  assert.deepEqual(mainRule.bypass_actors, []);
  const prRule = mainRule.rules.find((r: { type: string }) => r.type === 'pull_request');
  assert.equal(prRule.parameters.require_code_owner_review, true);
  assert.equal(prRule.parameters.required_approving_review_count, 0);
  assert.equal(prRule.parameters.dismiss_stale_reviews_on_push, true);
  assert.ok(mainRule.rules.some((r: { type: string }) => r.type === 'non_fast_forward'));
  assert.ok(mainRule.rules.some((r: { type: string }) => r.type === 'deletion'));
  const statusRule = mainRule.rules.find(
    (r: { type: string }) => r.type === 'required_status_checks',
  );
  assert.equal(statusRule.parameters.strict_required_status_checks_policy, true);
  assert.deepEqual(statusRule.parameters.required_status_checks, [
    { context: 'temrax', integration_id: 15368 },
  ]);

  // Private repo notes name Access prerequisite (without false separate-repo claim) and filled doctor command.
  const notes = repo.terminalNotes.at(-1)!;
  assert.match(notes, /visible and have write access/u);
  assert.match(notes, /Settings -> Actions -> General -> Access/u);
  assert.doesNotMatch(notes, /small separate repository instead/u);
  assert.match(notes, /Import a ruleset/u);
  assert.match(
    notes,
    /temrax doctor --verify-repository .+ --vcs github --gh .+ --repository-name acme\/shop/u,
  );

  // V1.189: teamDoctorCommand prints a pasteable double-quoted command when all values are safe
  // across PowerShell 5.1/7, cmd, bash and zsh, and returns null (prose fallback) for unknown or
  // shell-unsafe paths such as Price$label.
  assert.equal(
    teamDoctorCommand('/tmp/my app', {
      name: 'acme/shop',
      id: 42,
      ownerLogin: 'acme',
      ownerType: 'Organization',
      isPrivate: true,
      plan: 'team',
      ghProgram: 'C:\\Program Files\\GitHub CLI\\gh.exe',
    }),
    'temrax doctor --verify-repository "/tmp/my app" --vcs github --gh "C:/Program Files/GitHub CLI/gh.exe" --repository-name acme/shop',
  );
  assert.equal(
    teamDoctorCommand('/tmp/Price$label', {
      name: 'acme/shop',
      id: 42,
      ownerLogin: 'acme',
      ownerType: 'Organization',
      isPrivate: true,
      plan: 'team',
      ghProgram: '/usr/bin/gh',
    }),
    null,
  );
  assert.equal(
    teamDoctorCommand('/tmp/my app', {
      name: null,
      id: null,
      ownerLogin: null,
      ownerType: null,
      isPrivate: null,
      plan: null,
      ghProgram: null,
    }),
    null,
  );

  // Second run writes nothing in the repository and keeps both identical ruleset files untouched.
  const sentinel = new Date('2020-01-01T00:00:00.000Z');
  utimesSync(answer.rulesets.check, sentinel, sentinel);
  utimesSync(answer.rulesets.main, sentinel, sentinel);
  const exit2 = await repo.initTeam('--owner', '@acme/backend');
  assert.equal(exit2, EXIT.passed);
  const answer2 = repo.answer();
  assert.deepEqual(answer2.changed, []);
  assert.equal(answer2.message, 'Already set up.');
  assert.equal(statSync(answer.rulesets.check).mtimeMs, sentinel.getTime());
  assert.equal(statSync(answer.rulesets.main).mtimeMs, sentinel.getTime());
});

test('T1.2: .NET project with --queue writes setup-dotnet, restore, merge_queue with 60m timeout, and prints hints', async (t) => {
  const repo = makeTeamRepo(
    t,
    {
      'Shop.sln':
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Shop.Tests", "Shop.Tests\\Shop.Tests.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
      'Shop.Tests/Shop.Tests.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net8.0;net9.0;net10.0;net8.0-windows7.0</TargetFrameworks></PropertyGroup>' +
        '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>\n',
      'Shop.Tests/UnitTest1.cs': 'public class UnitTest1 {}\n',
    },
    {
      id: 424242,
      private: true,
      owner: { login: 'acme', type: 'Organization' },
      orgPlan: 'enterprise',
    },
  );

  const exit = await repo.initTeam('--queue', '--owner', '@alice', '--owner', '@bob');
  assert.equal(exit, EXIT.passed, repo.lines.at(-1));
  const answer = repo.answer();
  assert.equal(answer.teamCheck, 'workflow-queue');
  // Enterprise Cloud private repo with --queue emits NO false warning.
  assert.equal(answer.warning, undefined);

  const config = JSON.parse(repo.read('temrax.config.json'));
  assert.equal(config.teamCheck, 'workflow-queue');

  const workflow = repo.read(TEAM_WORKFLOW_PATH);
  assert.match(workflow, /actions\/setup-dotnet@[0-9a-f]{40}/u);
  assert.ok(
    workflow.includes(
      'dotnet-version: |\n            8.0.x\n            9.0.x\n            10.0.x',
    ),
  );
  const manifestVersion = (
    JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as {
      version: string;
    }
  ).version;
  assert.ok(workflow.includes('dotnet restore Shop.sln'));
  assert.ok(workflow.includes(`temrax@${manifestVersion}`));

  const codeowners = repo.read(CODEOWNERS_PATH);
  assert.ok(codeowners.includes('/temrax.config.json @alice @bob'));

  const mainRule = JSON.parse(readFileSync(answer.rulesets.main, 'utf8'));
  const queueRule = mainRule.rules.find((r: { type: string }) => r.type === 'merge_queue');
  assert.ok(queueRule, 'expected merge_queue rule');
  assert.equal(queueRule.parameters.check_response_timeout_minutes, 60);
  assert.equal(queueRule.parameters.grouping_strategy, 'ALLGREEN');
  assert.equal(
    mainRule.rules.some((r: { type: string }) => r.type === 'required_status_checks'),
    false,
  );

  // Hints list configured target frameworks, solution path, and Windows runner / service container note.
  // On non-Windows hosts, .NET setup omits `-windows` TFMs from configured commands and reports why.
  const notes = repo.terminalNotes.at(-1)!;
  assert.match(notes, /Shop\.sln/u);
  if (process.platform === 'win32') {
    assert.match(notes, /net10\.0, net8\.0, net8\.0-windows7\.0, net9\.0/u);
    assert.match(notes, /Windows runner.*service containers/u);
  } else {
    assert.match(notes, /net10\.0, net8\.0, net9\.0/u);
    assert.match(notes, /leaves out target framework "net8\.0-windows7\.0"/u);
  }

  // Regardless of host OS, configured `-windows` or .NET Framework targets emit the Windows runner hint.
  const windowsHints = teamPresetHints(
    [
      {
        name: 'dotnet-1',
        tool: 'dotnet',
        args: ['test', './Shop.Tests/Shop.Tests.csproj', '-f', 'net8.0-windows7.0'],
        format: 'trx',
        reports: [{ files: '{reports}/dotnet-1.trx' }],
      },
      {
        name: 'dotnet-2',
        tool: 'dotnet',
        args: ['test', './Shop.Tests/Shop.Tests.csproj', '-f', 'net48'],
        format: 'trx',
        reports: [{ files: '{reports}/dotnet-2.trx' }],
      },
    ],
    ['Shop.sln'],
  ).join('\n');
  assert.match(windowsHints, /net48, net8\.0-windows7\.0/u);
  assert.match(windowsHints, /Windows runner.*service containers/u);
});

test('T1.2: owner validation refuses one account with reason and JS block follows package manager (npm, pnpm, yarn, bun)', async (t) => {
  const repo = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo","scripts":{"test":"node --test"}}\n' },
    { id: 99, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );

  assert.equal(await repo.initTeam(), EXIT.refused);
  assert.equal(repo.answer().refusal, 'missing_option');

  assert.equal(await repo.initTeam('--owner', '@alice'), EXIT.refused);
  assert.equal(repo.answer().refusal, 'team_owner_single');
  assert.match(repo.answer().message, /approve their own pull request/u);
  assert.match(repo.answer().message, /visible and have write access/u);

  assert.equal(await repo.initTeam('--owner', '@alice', '--owner', '@Alice'), EXIT.refused);
  assert.equal(repo.answer().refusal, 'team_owner_single');

  assert.equal(await run(['init', '--repository', repo.dir, '--queue'], repo.host), EXIT.refused);
  assert.equal(
    await run(['init', '--repository', repo.dir, '--owner', '@acme/team'], repo.host),
    EXIT.refused,
  );
  assert.equal(existsSync(join(repo.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(existsSync(join(repo.dir, CODEOWNERS_PATH)), false);

  // npm / node -> npm ci --ignore-scripts.
  assert.equal(await repo.initTeam('--owner', '@alice', '--owner', '@bob'), EXIT.passed);
  assert.ok(repo.read(TEAM_WORKFLOW_PATH).includes('npm ci --ignore-scripts'));

  // pnpm -> corepack enable + pnpm install --frozen-lockfile --ignore-scripts.
  const pnpmRepo = makeTeamRepo(
    t,
    {
      'package.json': JSON.stringify({
        name: 'demo',
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '4.0.0' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
      'src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    },
    { id: 101, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await pnpmRepo.initTeam('--owner', '@acme/js'), EXIT.passed);
  const pnpmWf = pnpmRepo.read(TEAM_WORKFLOW_PATH);
  assert.ok(pnpmWf.includes('corepack enable'));
  assert.ok(pnpmWf.includes('pnpm install --frozen-lockfile --ignore-scripts'));

  // yarn -> corepack enable + yarn install --immutable.
  const yarnRepo = makeTeamRepo(
    t,
    {
      'package.json': JSON.stringify({
        name: 'demo',
        scripts: { test: 'jest' },
        devDependencies: { jest: '30.0.0' },
      }),
      'yarn.lock': '# yarn lockfile v1\n',
      'src/app.test.js': 'test("ok", () => {});\n',
    },
    { id: 102, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await yarnRepo.initTeam('--owner', '@acme/js'), EXIT.passed);
  const yarnWf = yarnRepo.read(TEAM_WORKFLOW_PATH);
  assert.ok(yarnWf.includes('corepack enable'));
  assert.ok(yarnWf.includes('yarn install --immutable'));

  // bun -> empty placeholder block with its one line.
  const bunRepo = makeTeamRepo(
    t,
    {
      'package.json': JSON.stringify({
        name: 'demo',
        scripts: { test: 'bun test' },
      }),
      'bun.lock': '{}\n',
      'src/app.test.ts': 'import { test } from "bun:test"; test("ok", () => {});\n',
    },
    { id: 103, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await bunRepo.initTeam('--owner', '@acme/js'), EXIT.passed);
  assert.ok(
    bunRepo
      .read(TEAM_WORKFLOW_PATH)
      .includes('# Install runtimes, tools, services and dependencies your tests need here.'),
  );
  assert.ok(!bunRepo.read(TEAM_WORKFLOW_PATH).includes('npm ci'));
});

test('T1.2: personal account, unpaid private org, Team queue, and unreadable org plan warnings stay factual', async (t) => {
  // Personal account: only 1 GitHub call (no `orgs/` lookup), warns in first sentence, writes files.
  const personal = makeTeamRepo(
    t,
    { 'package.json': '{"name":"solo"}\n' },
    { id: 1001, private: true, owner: { login: 'alice', type: 'User' } },
    'https://github.com/alice/solo.git',
  );
  assert.equal(await personal.initTeam('--owner', '@alice', '--owner', '@bob'), EXIT.passed);
  assert.equal(personal.ghCalls.length, 1);
  const pAns = personal.answer();
  assert.match(pAns.warning, /personal account/u);
  assert.ok(personal.terminalNotes.at(-1)!.startsWith(pAns.warning));
  assert.equal(existsSync(join(personal.dir, TEAM_WORKFLOW_PATH)), true);
  assert.equal(existsSync(join(personal.dir, CODEOWNERS_PATH)), true);

  // Free organization with private repo: org plan read via `orgs/smallorg` -> warns accurately.
  const freePrivate = makeTeamRepo(
    t,
    {
      'go.mod': 'module example.com/demo\n',
      'demo_test.go': 'package demo\nfunc TestOk(t *testing.T) {}\n',
    },
    {
      id: 2002,
      private: true,
      owner: { login: 'smallorg', type: 'Organization' },
      orgPlan: 'free',
    },
    'https://github.com/smallorg/demo.git',
  );
  assert.equal(await freePrivate.initTeam('--owner', '@smallorg/devs'), EXIT.passed);
  const fAns = freePrivate.answer();
  assert.match(fAns.warning, /private repository without a paid plan/u);
  assert.ok(freePrivate.terminalNotes.at(-1)!.startsWith(fAns.warning));
  assert.ok(freePrivate.read(TEAM_WORKFLOW_PATH).includes('actions/setup-go@'));

  // Private repo with --queue on GitHub Team plan: confirmed non-Enterprise warning.
  const teamQueue = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo"}\n' },
    { id: 2003, private: true, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await teamQueue.initTeam('--queue', '--owner', '@acme/devs'), EXIT.passed);
  assert.match(teamQueue.answer().warning, /require GitHub Enterprise Cloud/u);

  // Private repo with --queue when `orgs/<owner>` fails (non-member): never states plan as a fact.
  const unknownPlanQueue = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo"}\n' },
    {
      id: 2004,
      private: true,
      owner: { login: 'acme', type: 'Organization' },
      orgPlan: 'unreadable',
    },
  );
  assert.equal(await unknownPlanQueue.initTeam('--queue', '--owner', '@acme/devs'), EXIT.passed);
  assert.match(
    unknownPlanQueue.answer().warning,
    /A merge queue on a private repository needs GitHub Enterprise Cloud\. The plan of the organization could not be read\./u,
  );
});

test('T1.2: existing CODEOWNERS appends missing lines, unclear state prints proposal only, and existing team mode refuses', async (t) => {
  const appendRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      '.github/CODEOWNERS': '# Existing owners\n/src/ @acme/app\n',
    },
    { id: 3003, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await appendRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  const updated = appendRepo.read(CODEOWNERS_PATH);
  assert.ok(updated.startsWith('# Existing owners\n/src/ @acme/app\n'));
  assert.ok(updated.includes('/.github/CODEOWNERS @acme/core'));
  assert.ok(updated.includes('/.github/workflows/temrax.yml @acme/core'));
  assert.ok(updated.includes('/temrax.config.json @acme/core'));
  assert.equal(appendRepo.answer().codeownersAppended.length, 3);
  assert.match(appendRepo.terminalNotes.at(-1)!, /Appended to \.github\/CODEOWNERS/u);

  const proposalRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      CODEOWNERS: '* @acme/everyone\n',
    },
    { id: 4004, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await proposalRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  assert.equal(existsSync(join(proposalRepo.dir, CODEOWNERS_PATH)), false);
  assert.equal(proposalRepo.read('CODEOWNERS'), '* @acme/everyone\n');
  assert.equal(proposalRepo.answer().codeownersProposal.lines.length, 3);
  assert.match(proposalRepo.terminalNotes.at(-1)!, /CODEOWNERS was left untouched/u);

  const conflictCoRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      '.github/CODEOWNERS': '/temrax.config.json @acme/other\n',
    },
    { id: 5005, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await conflictCoRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  assert.equal(conflictCoRepo.read(CODEOWNERS_PATH), '/temrax.config.json @acme/other\n');
  assert.ok(conflictCoRepo.answer().codeownersProposal);

  const heavyTeamRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      'temrax.config.json':
        JSON.stringify({
          schemaVersion: 7,
          operation: { mode: 'team' },
          evidence: { verify: { effectLevel: 'required' } },
          mergeGovernance: { gate: { effectLevel: 'required' } },
        }) + '\n',
    },
    { id: 6006, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await heavyTeamRepo.initTeam('--owner', '@acme/core'), EXIT.refused);
  assert.equal(heavyTeamRepo.answer().refusal, 'team_check_mode_conflict');
  assert.equal(existsSync(join(heavyTeamRepo.dir, TEAM_WORKFLOW_PATH)), false);
});

test('T1.2: Python adapter sets venv --copies + VIRTUAL_ENV, command-adapter Python keeps pip install, other stack gets empty block', async (t) => {
  // Python adapter upgraded from existing single-user `temrax init`.
  const pyRepo = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7007, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await run(['init', '--repository', pyRepo.dir], pyRepo.host), EXIT.passed);
  assert.equal(JSON.parse(pyRepo.read('temrax.config.json')).schemaVersion, 7);
  git(pyRepo.dir, ['add', '-A']);
  git(pyRepo.dir, ['commit', '-m', 'Add single-user setup']);

  assert.equal(await pyRepo.initTeam('--owner', '@acme/py'), EXIT.passed);
  const pyCfgText = pyRepo.read('temrax.config.json');
  const pyCfg = JSON.parse(pyCfgText);
  assert.equal(pyCfg.schemaVersion, 10);
  assert.equal(pyCfg.teamCheck, 'workflow-pr');
  assert.equal(pyCfg.evidence.stack.adapter, 'python');
  // Upgraded v10 configuration loads cleanly through the real schema/config reader (`#614`).
  const loaded = resolveConfig({ project: pyCfgText });
  assert.equal(loaded.schemaVersion, 10);
  assert.equal(loaded.teamCheck, 'workflow-pr');
  const pyWf = pyRepo.read(TEAM_WORKFLOW_PATH);
  assert.match(pyWf, /actions\/setup-python@[0-9a-f]{40}/u);
  assert.ok(pyWf.includes('python -m venv --copies "$RUNNER_TEMP/venv"'));
  // pyproject.toml-only repo uses `pip install . pytest` so pytest is installed even if only in dev extras.
  assert.ok(pyWf.includes('"$RUNNER_TEMP/venv/bin/python" -m pip install . pytest'));
  assert.ok(!pyWf.includes('-r requirements.txt'));
  assert.ok(pyWf.includes('echo "VIRTUAL_ENV=$RUNNER_TEMP/venv" >> "$GITHUB_ENV"'));

  // requirements.txt repo installs `-r requirements.txt pytest`.
  const pyReqRepo = makeTeamRepo(
    t,
    {
      'requirements.txt': 'pytest==8.3.0\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7009, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await pyReqRepo.initTeam('--owner', '@acme/py'), EXIT.passed);
  assert.ok(
    pyReqRepo
      .read(TEAM_WORKFLOW_PATH)
      .includes('"$RUNNER_TEMP/venv/bin/python" -m pip install -r requirements.txt pytest'),
  );

  // Command-adapter Python with `uv` installs uv and keeps UV_* outside $GITHUB_WORKSPACE.
  const uvRepo = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'uv.lock': 'version = 1\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7010, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(
    await uvRepo.initTeam(
      '--owner',
      '@acme/py',
      '--test-command',
      'uv run --offline --no-sync python -B -m pytest --junitxml={reports}/pytest.xml',
      '--test-reports',
      '{reports}/pytest.xml',
    ),
    EXIT.passed,
  );
  const uvWf = uvRepo.read(TEAM_WORKFLOW_PATH);
  assert.ok(uvWf.includes('python -m pip install uv'));
  assert.ok(uvWf.includes('UV_PROJECT_ENVIRONMENT=$RUNNER_TEMP/uv-venv'));
  assert.ok(uvWf.includes('UV_PYTHON_INSTALL_DIR=$RUNNER_TEMP/uv-python'));
  assert.ok(uvWf.includes('uv sync --frozen'));

  // Command-adapter Python with `poetry` gets the empty block with its one line.
  const poetryRepo = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[tool.poetry]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7011, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(
    await poetryRepo.initTeam(
      '--owner',
      '@acme/py',
      '--test-command',
      'poetry run python -B -m pytest --junitxml={reports}/pytest.xml',
      '--test-reports',
      '{reports}/pytest.xml',
    ),
    EXIT.passed,
  );
  const poetryWf = poetryRepo.read(TEAM_WORKFLOW_PATH);
  assert.ok(
    poetryWf.includes('# Install runtimes, tools, services and dependencies your tests need here.'),
  );
  assert.ok(!poetryWf.includes('pip install'));

  // Command-adapter Python with plain pytest keeps the simpler pip install block.
  const pyCmdRepo = makeTeamRepo(
    t,
    {
      'requirements.txt': 'pytest==8.3.0\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7008, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(
    await pyCmdRepo.initTeam(
      '--owner',
      '@acme/py',
      '--test-command',
      'pytest --junitxml={reports}/pytest.xml',
      '--test-reports',
      '{reports}/pytest.xml',
    ),
    EXIT.passed,
  );
  const pyCmdWf = pyCmdRepo.read(TEAM_WORKFLOW_PATH);
  assert.ok(pyCmdWf.includes('python -m pip install -r requirements.txt'));
  assert.ok(!pyCmdWf.includes('python -m venv --copies'));

  // Switching mode on an existing team config refuses instead of silently overwriting.
  git(pyRepo.dir, ['add', '-A']);
  git(pyRepo.dir, ['commit', '-m', 'Add team setup']);
  assert.equal(await pyRepo.initTeam('--queue', '--owner', '@acme/py'), EXIT.refused);
  assert.equal(pyRepo.answer().refusal, 'init_conflict');

  // Other technology (Rust) gets the empty placeholder block with one guiding comment line.
  const rustRepo = makeTeamRepo(
    t,
    {
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n',
      'src/lib.rs': '#[test] fn ok() { assert_eq!(1, 1); }\n',
    },
    { id: 8008, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await rustRepo.initTeam('--owner', '@acme/rust'), EXIT.passed);
  assert.ok(
    rustRepo
      .read(TEAM_WORKFLOW_PATH)
      .includes('# Install runtimes, tools, services and dependencies your tests need here.'),
  );
});

test('T1.2 trial QA: pre-flight barriers, malformed owners, v10 upgrade, Gradle, single-TFM .NET, uv/untracked Python, Find #13 order, and compatibility.md row', async (t) => {
  // T1.2-01 & T1.2-02: pre-flight refusals make 0 GitHub calls, write 0 files/rulesets, and reject malformed owners without echoing raw text.
  const gateRepo = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo","scripts":{"test":"node --test"}}\n' },
    { id: 9001, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'free' },
  );
  for (const badOwner of ['', '@', '@acme/team/sub', '@alice\nbob', 'bad owner']) {
    assert.equal(await gateRepo.initTeam('--owner', badOwner), EXIT.refused);
    assert.equal(gateRepo.answer().refusal, 'invalid_option');
    if (badOwner.trim().length > 1) assert.ok(!gateRepo.answer().message.includes(badOwner));
  }
  assert.equal(await gateRepo.initTeam(), EXIT.refused);
  assert.equal(
    await run(['init', '--repository', gateRepo.dir, '--queue'], gateRepo.host),
    EXIT.refused,
  );
  assert.equal(gateRepo.ghCalls.length, 0);
  assert.equal(existsSync(join(gateRepo.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(existsSync(join(gateRepo.host.home, '.temrax', 'state', 'team-rulesets')), false);

  // T1.2-02 & T1.2-10: @-omitted normalization + case-insensitive team dedup + Free org warns on org rulesets.
  assert.equal(
    await gateRepo.initTeam('--owner', 'acme/devs', '--owner', '@ACME/DEVS'),
    EXIT.passed,
  );
  assert.match(gateRepo.answer().warning, /organization rulesets on the Free plan/u);
  assert.ok(gateRepo.read(CODEOWNERS_PATH).includes('/temrax.config.json @acme/devs\n'));
  assert.ok(!gateRepo.read(CODEOWNERS_PATH).includes('@ACME/DEVS'));

  // Public org repo on Team plan with --queue has NO enforcement warning.
  const publicTeamQueue = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo","scripts":{"test":"node --test"}}\n' },
    { id: 9010, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await publicTeamQueue.initTeam('--queue', '--owner', '@acme/devs'), EXIT.passed);
  assert.equal(publicTeamQueue.answer().warning, undefined);

  // T1.2-04: editing `.github/workflows/temrax.yml` refuses `init_conflict` without overwriting user edits.
  git(gateRepo.dir, ['add', '-A']);
  git(gateRepo.dir, ['commit', '-m', 'Add team setup']);
  const editedWf = `${gateRepo.read(TEAM_WORKFLOW_PATH)}# team custom note\n`;
  writeFileSync(join(gateRepo.dir, TEAM_WORKFLOW_PATH), editedWf, 'utf8');
  git(gateRepo.dir, ['add', TEAM_WORKFLOW_PATH]);
  git(gateRepo.dir, ['commit', '-m', 'Edit team workflow']);
  assert.equal(await gateRepo.initTeam('--owner', '@acme/devs'), EXIT.refused);
  assert.equal(gateRepo.answer().refusal, 'init_conflict');
  assert.equal(gateRepo.read(TEAM_WORKFLOW_PATH), editedWf);

  // T1.2-03: v10 command-adapter upgrade preserves commands & environment verbatim and loads via resolveConfig.
  const v10Repo = makeTeamRepo(
    t,
    {
      'temrax.config.json':
        JSON.stringify({
          schemaVersion: 10,
          operation: { mode: 'single-user' },
          evidence: {
            verify: { effectLevel: 'required' },
            stack: {
              adapter: 'command',
              commands: [
                {
                  name: 'unit',
                  tool: 'custom-runner',
                  args: ['--out', '{reports}/out.xml'],
                  format: 'junit-xml',
                  reports: [{ files: '{reports}/out.xml' }],
                },
              ],
              environment: ['CUSTOM_FLAG'],
            },
          },
          mergeGovernance: { gate: { effectLevel: 'required' } },
        }) + '\n',
    },
    { id: 9002, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await v10Repo.initTeam('--owner', '@acme/core'), EXIT.passed);
  const upgradedText = v10Repo.read('temrax.config.json');
  const upgraded = resolveConfig({ project: upgradedText });
  assert.equal(upgraded.schemaVersion, 10);
  assert.equal(upgraded.teamCheck, 'workflow-pr');
  assert.equal(upgraded.evidence.stack.adapter, 'command');
  assert.deepEqual(upgraded.evidence.stack.environment, ['CUSTOM_FLAG']);
  assert.equal(upgraded.evidence.stack.commands?.[0]?.tool, 'custom-runner');

  // T1.2-03: operation.mode === 'team' makes 0 GitHub calls before refusing `team_check_mode_conflict`.
  const modeConflictRepo = makeTeamRepo(
    t,
    {
      'temrax.config.json':
        JSON.stringify({
          schemaVersion: 7,
          operation: { mode: 'team' },
          evidence: { verify: { effectLevel: 'required' } },
          mergeGovernance: { gate: { effectLevel: 'required' } },
        }) + '\n',
    },
    { id: 9003, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await modeConflictRepo.initTeam('--owner', '@acme/core'), EXIT.refused);
  assert.equal(modeConflictRepo.answer().refusal, 'team_check_mode_conflict');
  assert.equal(modeConflictRepo.ghCalls.length, 0);

  // T1.2-05: Gradle project emits pinned actions/setup-java Temurin 21.
  const gradleRepo = makeTeamRepo(
    t,
    {
      'build.gradle.kts': 'plugins { java }\n',
      'settings.gradle.kts': 'rootProject.name = "demo"\n',
      gradlew: '#!/bin/sh\n',
      'gradlew.bat': '@echo off\r\n',
      'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https://example.invalid/g.zip\n',
      'src/test/java/AppTest.java': 'class AppTest { @Test void ok() {} }\n',
    },
    { id: 9004, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await gradleRepo.initTeam('--owner', '@acme/java'), EXIT.passed);
  const gradleWf = gradleRepo.read(TEAM_WORKFLOW_PATH);
  assert.match(gradleWf, /actions\/setup-java@[0-9a-f]{40}/u);
  assert.ok(gradleWf.includes('distribution: temurin'));
  assert.ok(gradleWf.includes("java-version: '21'"));

  // T1.2-06: single-TFM .NET with no .sln emits single-line dotnet-version, restores the selected project (avoiding MSB1003), and prints no Windows-runner hint.
  const singleDotnet = makeTeamRepo(
    t,
    {
      'App.Tests/App.Tests.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>' +
        '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>\n',
      'App.Tests/UnitTest1.cs': 'public class UnitTest1 {}\n',
    },
    { id: 9005, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await singleDotnet.initTeam('--owner', '@acme/dotnet'), EXIT.passed);
  const singleWf = singleDotnet.read(TEAM_WORKFLOW_PATH);
  assert.ok(singleWf.includes("dotnet-version: '8.0.x'"));
  assert.ok(singleWf.includes('- run: |\n          dotnet restore ./App.Tests/App.Tests.csproj\n'));
  assert.doesNotMatch(singleDotnet.terminalNotes.at(-1)!, /Windows runner/u);

  // T1.2-08: uv without uv.lock runs `uv sync` (no --frozen); Python adapter ignores untracked requirements.txt.
  const uvNoLock = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 9006, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(
    await uvNoLock.initTeam(
      '--owner',
      '@acme/py',
      '--test-command',
      'uv run --offline --no-sync python -B -m pytest --junitxml={reports}/pytest.xml',
      '--test-reports',
      '{reports}/pytest.xml',
    ),
    EXIT.passed,
  );
  const uvNoLockWf = uvNoLock.read(TEAM_WORKFLOW_PATH);
  assert.ok(uvNoLockWf.includes('uv sync\n') || uvNoLockWf.includes(' uv sync\n'));
  assert.ok(!uvNoLockWf.includes('uv sync --frozen'));

  const pyUntrackedReq = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 9007, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  writeFileSync(join(pyUntrackedReq.dir, 'requirements.txt'), 'pytest==8.3.0\n', 'utf8');
  assert.equal(await pyUntrackedReq.initTeam('--owner', '@acme/py'), EXIT.passed);
  assert.ok(
    pyUntrackedReq
      .read(TEAM_WORKFLOW_PATH)
      .includes('"$RUNNER_TEMP/venv/bin/python" -m pip install . pytest'),
  );

  // T1.2-09: docs/CODEOWNERS triggers proposal only; repeat after append writes nothing.
  const docsCoRepo = makeTeamRepo(
    t,
    { 'package.json': '{"name":"app"}\n', 'docs/CODEOWNERS': '* @acme/everyone\n' },
    { id: 9008, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await docsCoRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  assert.equal(existsSync(join(docsCoRepo.dir, CODEOWNERS_PATH)), false);
  assert.ok(docsCoRepo.answer().codeownersProposal);

  // T1.2-10 & Find #13: personal account + missing tests -> enforcement warning opens terminal notes strictly before `Setup is in place. The tests cannot run yet:`.
  const find13Repo = makeTeamRepo(
    t,
    { 'package.json': '{"name":"solo"}\n' },
    { id: 9009, private: true, owner: { login: 'alice', type: 'User' } },
    'https://github.com/alice/solo.git',
  );
  assert.equal(await find13Repo.initTeam('--owner', '@alice', '--owner', '@bob'), EXIT.passed);
  const f13Ans = find13Repo.answer();
  const f13Notes = find13Repo.terminalNotes.at(-1)!;
  assert.ok(typeof f13Ans.warning === 'string' && typeof f13Ans.hint === 'string');
  assert.ok(f13Notes.startsWith(f13Ans.warning));
  assert.ok(f13Notes.includes('Setup is in place. The tests cannot run yet:'));
  assert.ok(
    f13Notes.indexOf(f13Ans.warning) <
      f13Notes.indexOf('Setup is in place. The tests cannot run yet:'),
  );

  // T1.2-13: docs/delivery/compatibility.md init row lists --team, --queue, and --owner.
  const compat = readFileSync(
    join(import.meta.dirname, '..', '..', '..', 'docs', 'delivery', 'compatibility.md'),
    'utf8',
  );
  const initRow = compat.split(/\r?\n/u).find((line) => line.startsWith('| `init` |'));
  assert.ok(initRow, 'expected init row in docs/delivery/compatibility.md');
  for (const flag of ['--team', '--queue', '--owner']) {
    assert.ok(initRow.includes(flag), `docs/delivery/compatibility.md init row missing ${flag}`);
  }
});

test('V1.189: init-team prints pasteable double-quoted commands or prose fallback for shell-unsafe paths', () => {
  const baseRepo: TeamRepositoryInfo = {
    name: 'acme/shop',
    id: 42,
    ownerLogin: 'acme',
    ownerType: 'Organization',
    isPrivate: false,
    plan: 'team',
    ghProgram: '/usr/bin/gh',
  };
  const notes = (root: string, repo: TeamRepositoryInfo = baseRepo) =>
    teamSetupNotes({
      warning: null,
      root,
      team: { mode: 'workflow-queue', owners: ['@acme/core'], hasTeamHandle: true },
      repo,
      commands: [],
      paths: [],
      codeowners: {
        kind: 'write',
        name: CODEOWNERS_PATH,
        file: '',
        previous: '',
        stat: undefined,
        write: '',
        appended: [],
      },
      rulesets: { directory: '/tmp/rs', check: '/tmp/rs/check.json', main: '/tmp/rs/main.json' },
    }).join('\n');

  // Safe path with space gets double-quoted pasteable doctor command.
  assert.match(
    notes('/tmp/my app'),
    /verify the active rules with: temrax doctor --verify-repository "\/tmp\/my app" --vcs github --gh \/usr\/bin\/gh --repository-name acme\/shop/u,
  );
  // Dollar-bearing path (Price$label) declines a command and names the values in prose instead.
  const dollarNotes = notes('/tmp/Price$label');
  assert.doesNotMatch(dollarNotes, /verify the active rules with: temrax doctor/u);
  assert.match(dollarNotes, /--verify-repository for \/tmp\/Price\$label/u);
  assert.match(dollarNotes, /--gh for \/usr\/bin\/gh/u);
  assert.match(dollarNotes, /--repository-name for acme\/shop/u);
  // Unknown gh / repo name also uses prose instead of unpasteable <gh-path> placeholders.
  const unknownNotes = notes('/tmp/my app', { ...baseRepo, ghProgram: null, name: null });
  assert.doesNotMatch(unknownNotes, /<gh-path>|<owner\/name>/u);
  assert.match(unknownNotes, /run temrax doctor with --vcs github/u);

  // .NET workflow template emits `run: |` so YAML never truncates `#` or rejects `: ` in quoted
  // solution names, and falls back to bare `dotnet restore` when shellWord refuses (`$`).
  const parseYamlRuns = (workflowText: string): string[] => {
    const parser = (
      yamlPlugin as unknown as { parsers: { yaml: { parse: (text: string) => unknown } } }
    ).parsers.yaml;
    const ast = parser.parse(workflowText);
    const runs: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      const record = node as {
        type?: string;
        children?: { children?: { value?: unknown }[] }[];
      };
      if (
        record.type === 'mappingItem' &&
        record.children?.[0]?.children?.[0]?.value === 'run' &&
        typeof record.children?.[1]?.children?.[0]?.value === 'string'
      ) {
        runs.push(record.children[1].children[0].value);
      }
      for (const value of Object.values(record)) {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') walk(value);
      }
    };
    walk(ast);
    return runs;
  };
  const dotnetCmd = [
    {
      name: 'tests',
      tool: 'dotnet',
      args: ['test', '-f', 'net9.0'],
      reports: [{ files: '{reports}/a.trx' }],
      format: 'trx' as const,
    },
  ];
  for (const [sln, expectedRun] of [
    ['Shop One.sln', 'dotnet restore "Shop One.sln"\n'],
    ['Shop #1.sln', 'dotnet restore "Shop #1.sln"\n'],
    ['Shop: One.sln', 'dotnet restore "Shop: One.sln"\n'],
    ['Price$label.sln', 'dotnet restore\n'],
  ] as const) {
    const workflow = renderTeamWorkflow({
      version: '1.1.0',
      stack: 'command',
      commands: dotnetCmd,
      paths: [sln],
    });
    const runs = parseYamlRuns(workflow);
    assert.ok(
      runs.includes(expectedRun),
      `expected parsed YAML run ${JSON.stringify(expectedRun)} for ${sln}, got ${JSON.stringify(runs)}`,
    );
  }
  // Without a solution, multiple selected .NET test projects each get an explicit restore line.
  const multiProjWf = renderTeamWorkflow({
    version: '1.1.0',
    stack: 'command',
    commands: [
      {
        name: 't1',
        tool: 'dotnet',
        args: ['test', '--project', './App.Tests/App #1.csproj', '-f', 'net10.0', '--no-restore'],
        reports: [{ files: '{reports}/a.trx' }],
        format: 'trx' as const,
      },
      {
        name: 't2',
        tool: 'dotnet',
        args: ['test', './More.Tests/More.Tests.csproj', '-f', 'net10.0', '--no-restore'],
        reports: [{ files: '{reports}/b.trx' }],
        format: 'trx' as const,
      },
    ],
    paths: ['App.Tests/App #1.csproj', 'More.Tests/More.Tests.csproj'],
  });
  assert.ok(
    parseYamlRuns(multiProjWf).includes(
      'dotnet restore "./App.Tests/App #1.csproj"\ndotnet restore ./More.Tests/More.Tests.csproj\n',
    ),
  );
});

test('T1.2: partial nested .slnx restores all selected projects explicitly; full .slnx restores the solution', async (t) => {
  const parseYamlRuns = (workflowText: string): string[] => {
    const parser = (
      yamlPlugin as unknown as { parsers: { yaml: { parse: (text: string) => unknown } } }
    ).parsers.yaml;
    const ast = parser.parse(workflowText);
    const runs: string[] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== 'object') return;
      const record = node as {
        type?: string;
        children?: { children?: { value?: unknown }[] }[];
      };
      if (
        record.type === 'mappingItem' &&
        record.children?.[0]?.children?.[0]?.value === 'run' &&
        typeof record.children?.[1]?.children?.[0]?.value === 'string'
      ) {
        runs.push(record.children[1].children[0].value);
      }
      for (const value of Object.values(record)) {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === 'object') walk(value);
      }
    };
    walk(ast);
    return runs;
  };
  const csproj =
    '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>' +
    '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>\n';
  const partialRepo = makeTeamRepo(
    t,
    {
      'Shop/Shop.slnx':
        '<Solution>\n  <Project Path="Shop.Tests/Shop.Tests.csproj" />\n</Solution>\n',
      'Shop/Shop.Tests/Shop.Tests.csproj': csproj,
      'Shop/Shop.Tests/UnitTest1.cs': 'public class ShopTest {}\n',
      'Cart.Tests/Cart.Tests.csproj': csproj,
      'Cart.Tests/UnitTest1.cs': 'public class CartTest {}\n',
    },
    { id: 9020, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await partialRepo.initTeam('--owner', '@acme/dev'), EXIT.passed);
  const partialRuns = parseYamlRuns(partialRepo.read(TEAM_WORKFLOW_PATH));
  assert.ok(
    partialRuns.includes(
      'dotnet restore ./Cart.Tests/Cart.Tests.csproj\ndotnet restore ./Shop/Shop.Tests/Shop.Tests.csproj\n',
    ),
    `expected explicit restores for partial nested .slnx, got ${JSON.stringify(partialRuns)}`,
  );

  const coveredRepo = makeTeamRepo(
    t,
    {
      'Shop/Shop.slnx':
        '<Solution>\n  <Project Path="Shop.Tests/Shop.Tests.csproj" />\n  <Project Path="../Cart.Tests/Cart.Tests.csproj" />\n</Solution>\n',
      'Shop/Shop.Tests/Shop.Tests.csproj': csproj,
      'Shop/Shop.Tests/UnitTest1.cs': 'public class ShopTest {}\n',
      'Cart.Tests/Cart.Tests.csproj': csproj,
      'Cart.Tests/UnitTest1.cs': 'public class CartTest {}\n',
    },
    { id: 9021, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await coveredRepo.initTeam('--owner', '@acme/dev'), EXIT.passed);
  const coveredRuns = parseYamlRuns(coveredRepo.read(TEAM_WORKFLOW_PATH));
  assert.ok(
    coveredRuns.includes('dotnet restore Shop/Shop.slnx\n'),
    `expected solution restore when .slnx covers all selected projects, got ${JSON.stringify(coveredRuns)}`,
  );
});

test('T1.2 step 1 without --repository: init --team succeeds on a setup branch at GitHub main tip and refuses a stale branch', async (t) => {
  const { root, host: baseHost, lines } = makeHost(t);
  const dir = join(root, 'repo');
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/acme/shop.git']);
  writeFileSync(join(dir, 'package.json'), '{"name":"shop","scripts":{"test":"node --test"}}\n');
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(
    join(dir, 'test', 'ok.test.mjs'),
    'import test from "node:test"; test("ok", () => {});\n',
  );
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'Initial commit']);
  const mainHead = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['switch', '-c', 'temrax-team-setup']);

  let remoteMainSha = mainHead;
  const ghCalls: string[][] = [];
  const host: Host = {
    ...baseHost,
    github: () => ({
      run: async (args) => {
        ghCalls.push([...args]);
        if (args.includes('graphql')) {
          return {
            exit: 0,
            stdout: new TextEncoder().encode(
              defaultBranchAnswer('main', remoteMainSha, 'acme/shop'),
            ),
            stderr: new Uint8Array(),
          };
        }
        const endpoint =
          args.find((arg) => arg.startsWith('repos/') || arg.startsWith('orgs/')) ?? '';
        if (endpoint === 'repos/acme/shop') {
          return {
            exit: 0,
            stdout: new TextEncoder().encode(
              JSON.stringify({
                id: 4242,
                private: false,
                owner: { login: 'acme', type: 'Organization' },
              }),
            ),
            stderr: new Uint8Array(),
          };
        }
        if (endpoint === 'orgs/acme') {
          return {
            exit: 0,
            stdout: new TextEncoder().encode(JSON.stringify({ plan: 'team' })),
            stderr: new Uint8Array(),
          };
        }
        return {
          exit: 1,
          stdout: new Uint8Array(),
          stderr: new TextEncoder().encode('unexpected'),
        };
      },
    }),
    terminal: () => ({ show: () => {}, ask: async () => '' }),
  };

  const program =
    process.platform === 'win32' ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh';
  const before = process.cwd();
  const originalRealpath = fs.realpathSync;
  fs.realpathSync = new Proxy(originalRealpath, {
    apply: (fn, self, args) =>
      args[0] === program ? process.execPath : Reflect.apply(fn, self, args),
  });
  try {
    syncBuiltinESMExports();
    process.chdir(dir);

    // Plain `temrax init` (without --team) still refuses a non-main branch.
    assert.equal(await run(['init'], host), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'base_changed');
    assert.equal(existsSync(join(dir, TEAM_WORKFLOW_PATH)), false);

    // `temrax init --team` on a stale setup branch (GitHub main moved) refuses before metadata calls.
    remoteMainSha = 'a'.repeat(40);
    ghCalls.length = 0;
    assert.equal(await run(['init', '--team', '--owner', '@acme/dev'], host), EXIT.refused);
    assert.equal(JSON.parse(lines.at(-1)!).refusal, 'base_changed');
    assert.equal(
      ghCalls.some((call) => call.includes('repos/acme/shop')),
      false,
      'must not fetch repo metadata when base_changed refuses',
    );
    assert.equal(existsSync(join(dir, TEAM_WORKFLOW_PATH)), false);

    // Exact typed step-1 command on clean `temrax-team-setup` at GitHub main tip succeeds!
    remoteMainSha = mainHead;
    ghCalls.length = 0;
    assert.equal(
      await run(['init', '--team', '--owner', '@acme/dev'], host),
      EXIT.passed,
      lines.at(-1),
    );
    const ans = JSON.parse(lines.at(-1)!);
    assert.equal(ans.teamCheck, 'workflow-pr');
    assert.equal(existsSync(join(dir, TEAM_WORKFLOW_PATH)), true);
    assert.equal(existsSync(join(dir, CODEOWNERS_PATH)), true);
    assert.ok(ghCalls.some((call) => call.includes('graphql')));
    assert.ok(ghCalls.some((call) => call.includes('repos/acme/shop')));
    assert.ok(ghCalls.some((call) => call.includes('orgs/acme')));
  } finally {
    fs.realpathSync = originalRealpath;
    syncBuiltinESMExports();
    process.chdir(before);
  }
});

const UNTOUCHED_NODE_V7 = `{
  "schemaVersion": 7,
  "operation": {
    "mode": "single-user"
  },
  "evidence": {
    "verify": {
      "effectLevel": "required"
    }
  },
  "mergeGovernance": {
    "gate": {
      "effectLevel": "required"
    }
  }
}
`;

test('init --team upgrades untouched v7 Java default consistently and refuses hand-edited replacements', async (t) => {
  // Finding A: untouched 1.0.0 default v7 config in a Java Maven repo must upgrade to command + Maven
  // so saved temrax.config.json, JSON stack, and .github/workflows/temrax.yml all agree.
  for (const eol of ['\n', '\r\n'] as const) {
    const javaUpgrade = makeTeamRepo(
      t,
      {
        'pom.xml': '<project/>\n',
        'src/test/java/AppTest.java': 'class AppTest {}\n',
        'temrax.config.json': UNTOUCHED_NODE_V7.replaceAll('\n', eol),
      },
      { id: 9101, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
    );
    assert.equal(
      await javaUpgrade.initTeam('--owner', '@acme/dev'),
      EXIT.passed,
      javaUpgrade.lines.at(-1),
    );
    const ans = javaUpgrade.answer();
    assert.equal(ans.stack, 'command');
    const saved = resolveConfig({ project: javaUpgrade.read('temrax.config.json') });
    assert.equal(saved.schemaVersion, 10);
    assert.equal(saved.teamCheck, 'workflow-pr');
    assert.equal(saved.evidence.stack.adapter, 'command');
    assert.ok(
      saved.evidence.stack.commands?.some((cmd) => ['mvn', 'mvnw'].includes(cmd.tool)),
      JSON.stringify(saved.evidence.stack),
    );
    const workflow = javaUpgrade.read(TEAM_WORKFLOW_PATH);
    assert.match(workflow, /actions\/setup-java@[0-9a-f]{40}/u);
    assert.equal(javaUpgrade.read('temrax.config.json').includes('\r\n'), eol === '\r\n');
  }

  // Whole-class refusal twin: a hand-edited v7 config in a Java repo is never silently overwritten.
  const handEditedConfig =
    JSON.stringify(
      { ...JSON.parse(UNTOUCHED_NODE_V7), observation: { collectAfterDelivery: false } },
      null,
      2,
    ) + '\n';
  const customJava = makeTeamRepo(
    t,
    {
      'pom.xml': '<project/>\n',
      'src/test/java/AppTest.java': 'class AppTest {}\n',
      'temrax.config.json': handEditedConfig,
    },
    { id: 9102, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await customJava.initTeam('--owner', '@acme/dev'), EXIT.refused);
  assert.equal(customJava.answer().refusal, 'init_conflict');
  assert.equal(customJava.read('temrax.config.json'), handEditedConfig);
  assert.equal(existsSync(join(customJava.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(existsSync(join(customJava.dir, CODEOWNERS_PATH)), false);
  assert.equal(existsSync(join(customJava.host.home, '.temrax', 'state', 'team-rulesets')), false);
});

test('init --team validates retained command configs before any write and preserves valid custom fields', async (t) => {
  const commandConfig = (overrides: Record<string, unknown>) =>
    JSON.stringify({
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        verify: { effectLevel: 'required' },
        stack: {
          adapter: 'command',
          commands: [
            {
              name: 'unit',
              tool: 'custom-runner',
              args: ['--out', '{reports}/out.xml'],
              format: 'junit-xml',
              reports: [{ files: '{reports}/out.xml' }],
            },
          ],
          environment: ['CUSTOM_FLAG'],
        },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
      ...overrides,
    }) + '\n';

  // Finding B: unsupported schemaVersion 11 with saved commands must refuse with zero writes,
  // zero exported rulesets, and zero GitHub calls.
  const v11Text = commandConfig({ schemaVersion: 11 });
  const v11Repo = makeTeamRepo(
    t,
    { 'temrax.config.json': v11Text },
    { id: 9201, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await v11Repo.initTeam('--owner', '@acme/core'), EXIT.refused);
  assert.equal(v11Repo.answer().refusal, 'init_conflict');
  assert.match(String(v11Repo.answer().message), /schemaVersion/u);
  assert.equal(v11Repo.read('temrax.config.json'), v11Text);
  assert.equal(existsSync(join(v11Repo.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(existsSync(join(v11Repo.dir, CODEOWNERS_PATH)), false);
  assert.equal(existsSync(join(v11Repo.host.home, '.temrax', 'state', 'team-rulesets')), false);
  assert.equal(v11Repo.ghCalls.length, 0);

  // Whole-class refusal twin: invalid retained format with saved commands refuses before any write.
  const badFormatText = commandConfig({
    evidence: {
      verify: { effectLevel: 'required' },
      stack: {
        adapter: 'command',
        commands: [
          {
            name: 'unit',
            tool: 'custom-runner',
            format: 'bogus-format',
            reports: [{ files: '{reports}/out.xml' }],
          },
        ],
      },
    },
  });
  const badFormatRepo = makeTeamRepo(
    t,
    { 'temrax.config.json': badFormatText },
    { id: 9202, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await badFormatRepo.initTeam('--owner', '@acme/core'), EXIT.refused);
  assert.equal(badFormatRepo.answer().refusal, 'init_conflict');
  assert.equal(badFormatRepo.read('temrax.config.json'), badFormatText);
  assert.equal(existsSync(join(badFormatRepo.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(
    existsSync(join(badFormatRepo.host.home, '.temrax', 'state', 'team-rulesets')),
    false,
  );
  assert.equal(badFormatRepo.ghCalls.length, 0);

  // Valid counterpart: valid schemaVersion 10 command config with custom settings succeeds and
  // preserves all saved fields verbatim while adding teamCheck.
  const validText = commandConfig({ observation: { collectAfterDelivery: false } });
  const validRepo = makeTeamRepo(
    t,
    { 'temrax.config.json': validText },
    { id: 9203, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(
    await validRepo.initTeam('--owner', '@acme/core'),
    EXIT.passed,
    validRepo.lines.at(-1),
  );
  const upgraded = resolveConfig({ project: validRepo.read('temrax.config.json') });
  assert.equal(upgraded.schemaVersion, 10);
  assert.equal(upgraded.teamCheck, 'workflow-pr');
  assert.equal(upgraded.evidence.stack.adapter, 'command');
  assert.equal(upgraded.evidence.stack.commands?.[0]?.tool, 'custom-runner');
  assert.deepEqual(upgraded.evidence.stack.environment, ['CUSTOM_FLAG']);
  assert.equal(
    (
      JSON.parse(validRepo.read('temrax.config.json')) as {
        observation?: { collectAfterDelivery?: boolean };
      }
    ).observation?.collectAfterDelivery,
    false,
  );
});

test('T1.2: CODEOWNERS respects last-match precedence, ownerless rules, globs, directory overrides, and valid counterparts', async (t) => {
  // Exact Round 1 finding: ownerless `/.github/workflows/` after an exact workflow rule clears
  // ownership; init must leave `.github/CODEOWNERS` untouched for a human decision instead of
  // appending only the remaining entries.
  const ownerlessAfterExact = '/.github/workflows/temrax.yml @acme/dev\n/.github/workflows/\n';
  const unownedWf = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      '.github/CODEOWNERS': ownerlessAfterExact,
    },
    { id: 9301, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await unownedWf.initTeam('--owner', '@acme/dev'), EXIT.passed);
  assert.equal(unownedWf.read(CODEOWNERS_PATH), ownerlessAfterExact);
  assert.ok(unownedWf.answer().codeownersProposal);
  assert.equal(unownedWf.answer().codeownersAppended, undefined);

  // Whole class: broader glob override, inline-comment ownerless rule, and section syntax all
  // leave `.github/CODEOWNERS` untouched with a proposal.
  for (const [id, content] of [
    [9302, '/.github/workflows/temrax.yml @acme/dev\n*.yml @acme/other\n'],
    [9303, '/.github/workflows/ # intentionally unowned\n'],
    [9304, '[Workflows] @acme/dev\n/src/ @acme/app\n'],
  ] as const) {
    const repo = makeTeamRepo(
      t,
      { 'package.json': '{"name":"app"}\n', '.github/CODEOWNERS': content },
      { id, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
    );
    assert.equal(await repo.initTeam('--owner', '@acme/dev'), EXIT.passed);
    assert.equal(repo.read(CODEOWNERS_PATH), content);
    assert.ok(repo.answer().codeownersProposal);
    assert.equal(repo.answer().codeownersAppended, undefined);
  }

  // Whole class (directory target): an ownerless child entry inside `/.mvn/wrapper/` overrides
  // ownership of that wrapper file even after `/.mvn/wrapper/ @acme/dev`.
  const wrapperOverride = '/.mvn/wrapper/ @acme/dev\n/.mvn/wrapper/maven-wrapper.jar\n';
  const mavenRepo = makeTeamRepo(
    t,
    {
      'pom.xml': '<project><artifactId>shop</artifactId></project>\n',
      mvnw: '#!/bin/sh\n',
      'mvnw.cmd': '@echo off\r\n',
      '.mvn/wrapper/maven-wrapper.properties': 'distributionUrl=https://example.invalid/mvn.zip\n',
      'src/test/java/ShopTest.java': 'class ShopTest { @Test void ok() {} }\n',
      '.github/CODEOWNERS': wrapperOverride,
    },
    { id: 9305, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await mavenRepo.initTeam('--owner', '@acme/dev'), EXIT.passed);
  assert.equal(mavenRepo.read(CODEOWNERS_PATH), wrapperOverride);
  assert.ok(mavenRepo.answer().codeownersProposal);
  assert.equal(mavenRepo.answer().codeownersAppended, undefined);

  // Valid counterpart 1: earlier conflicting entry overridden by later matching entry (with inline
  // comment) plus disjoint `/src/` rule appends only the two missing entries; repeat is a no-op.
  const laterWins =
    '/.github/workflows/temrax.yml @acme/other\n/.github/workflows/temrax.yml @acme/dev # active\n/src/ @acme/app\n';
  const validLater = makeTeamRepo(
    t,
    { 'package.json': '{"name":"app"}\n', '.github/CODEOWNERS': laterWins },
    { id: 9306, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await validLater.initTeam('--owner', '@acme/dev'), EXIT.passed);
  assert.deepEqual(validLater.answer().codeownersAppended, [
    '/.github/CODEOWNERS @acme/dev',
    '/temrax.config.json @acme/dev',
  ]);
  assert.equal(validLater.answer().codeownersProposal, undefined);
  const afterFirst = validLater.read(CODEOWNERS_PATH);
  assert.ok(afterFirst.startsWith(laterWins));
  assert.ok(afterFirst.includes('/.github/CODEOWNERS @acme/dev\n'));
  assert.ok(afterFirst.includes('/temrax.config.json @acme/dev\n'));
  assert.equal(await validLater.initTeam('--owner', '@acme/dev'), EXIT.passed);
  assert.equal(validLater.read(CODEOWNERS_PATH), afterFirst);
  assert.equal(validLater.answer().codeownersAppended, undefined);
  assert.equal(validLater.answer().codeownersProposal, undefined);

  // Valid counterpart 2: broader `/.github/ @acme/dev` already covers both `.github` targets, so
  // only `/temrax.config.json @acme/dev` is appended.
  const broaderSame = '/.github/ @acme/dev\n';
  const validBroader = makeTeamRepo(
    t,
    { 'package.json': '{"name":"app"}\n', '.github/CODEOWNERS': broaderSame },
    { id: 9307, private: false, owner: { login: 'acme', type: 'Organization' }, orgPlan: 'team' },
  );
  assert.equal(await validBroader.initTeam('--owner', '@acme/dev'), EXIT.passed);
  assert.deepEqual(validBroader.answer().codeownersAppended, ['/temrax.config.json @acme/dev']);
  assert.equal(validBroader.answer().codeownersProposal, undefined);
});
