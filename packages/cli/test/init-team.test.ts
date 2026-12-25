import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import type { Host } from '../src/host.ts';
import { runningTemraxVersion, TEAM_WORKFLOW_PATH } from '../src/init-team-template.ts';
import { CODEOWNERS_PATH, teamDoctorCommand } from '../src/init-team.ts';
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
  const version = runningTemraxVersion();
  assert.match(workflow, /^name: temrax$/mu);
  assert.match(workflow, /branches: \[main\]/u);
  assert.match(workflow, /^\s+merge_group:$/mu);
  assert.match(workflow, /^\s+workflow_dispatch:$/mu);
  assert.match(workflow, /contents: read/u);
  assert.match(workflow, /actions\/setup-node@[0-9a-f]{40}/u);
  assert.match(workflow, /actions\/setup-java@[0-9a-f]{40}/u);
  assert.ok(workflow.includes(`temrax@${version}`));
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

  // Placeholder doctor form when gh and repository name are unknown.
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
    'temrax doctor --verify-repository "/tmp/my app" --vcs github --gh <gh-path> --repository-name <owner/name>',
  );

  // Second run writes nothing in the repository and keeps ruleset files untouched.
  const exit2 = await repo.initTeam('--owner', '@acme/backend');
  assert.equal(exit2, EXIT.passed);
  const answer2 = repo.answer();
  assert.deepEqual(answer2.changed, []);
  assert.equal(answer2.message, 'Already set up.');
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
  assert.ok(workflow.includes('dotnet restore Shop.sln'));
  assert.ok(workflow.includes(`temrax@${runningTemraxVersion()}`));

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

  // Hints list target frameworks, solution path, and Windows runner / service container note.
  const notes = repo.terminalNotes.at(-1)!;
  assert.match(notes, /net10\.0, net8\.0, net8\.0-windows7\.0, net9\.0/u);
  assert.match(notes, /Shop\.sln/u);
  assert.match(notes, /Windows runner.*service containers/u);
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
  const pyCfg = JSON.parse(pyRepo.read('temrax.config.json'));
  assert.equal(pyCfg.schemaVersion, 10);
  assert.equal(pyCfg.teamCheck, 'workflow-pr');
  assert.equal(pyCfg.evidence.stack.adapter, 'python');
  const pyWf = pyRepo.read(TEAM_WORKFLOW_PATH);
  assert.match(pyWf, /actions\/setup-python@[0-9a-f]{40}/u);
  assert.ok(pyWf.includes('python -m venv --copies "$RUNNER_TEMP/venv"'));
  // pyproject.toml-only repo uses `pip install .` instead of missing requirements.txt.
  assert.ok(pyWf.includes('"$RUNNER_TEMP/venv/bin/python" -m pip install .'));
  assert.ok(!pyWf.includes('-r requirements.txt'));
  assert.ok(pyWf.includes('echo "VIRTUAL_ENV=$RUNNER_TEMP/venv" >> "$GITHUB_ENV"'));

  // requirements.txt repo keeps `pip install -r requirements.txt`.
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
      .includes('"$RUNNER_TEMP/venv/bin/python" -m pip install -r requirements.txt'),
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
