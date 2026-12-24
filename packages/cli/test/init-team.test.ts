import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import type { Host } from '../src/host.ts';
import { runningTemraxVersion, TEAM_WORKFLOW_PATH } from '../src/init-team-template.ts';
import { CODEOWNERS_PATH } from '../src/init-team.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

interface FakeRepoResponse {
  readonly id: number;
  readonly private: boolean;
  readonly owner: { readonly login: string; readonly type: 'Organization' | 'User' };
  readonly plan?: string | null;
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
      const payload = {
        id: response.id,
        private: response.private,
        owner: response.owner,
        plan: response.plan ?? null,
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

test('T1.2: Maven project with wrapper writes concept 3.3 workflow, config, CODEOWNERS, and rulesets with repo id and zero GitHub writes', async (t) => {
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
    { id: 1509459499, private: true, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );

  const exit = await repo.initTeam('--owner', '@acme/backend');
  assert.equal(exit, EXIT.passed, repo.lines.at(-1));
  const answer = repo.answer();
  assert.equal(answer.teamCheck, 'workflow-pr');
  assert.equal(answer.warning, undefined);

  // Zero GitHub write calls; exactly one read call.
  assert.equal(repo.ghCalls.length, 1);
  assert.equal(repo.ghCalls.filter((call) => call.isWrite).length, 0);

  // temrax.config.json has teamCheck: "workflow-pr" and keeps single-user mode.
  const config = JSON.parse(repo.read('temrax.config.json'));
  assert.equal(config.schemaVersion, 10);
  assert.equal(config.operation.mode, 'single-user');
  assert.equal(config.teamCheck, 'workflow-pr');

  // Workflow matches concept 3.3: branches: [main], merge_group, workflow_dispatch, contents: read,
  // pinned SHAs, running Temrax version, exact team delimiters, Java setup example, checkout + check.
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
  assert.ok(workflow.includes('team checkout'));
  assert.ok(workflow.includes('team check'));
  // GITHUB_TOKEN is only on checkout, never on check.
  const afterTeamBlock = workflow.split('# Temrax: do not change')[1]!;
  assert.ok(!afterTeamBlock.includes('GITHUB_TOKEN'));
  // Existing workflows stay untouched.
  assert.equal(repo.read('.github/workflows/lint.yml'), 'name: lint\non: [push]\n');

  // CODEOWNERS covers CODEOWNERS itself, workflow, temrax.config.json and Maven wrapper paths.
  const codeowners = repo.read(CODEOWNERS_PATH);
  assert.ok(codeowners.includes('/.github/CODEOWNERS @acme/backend'));
  assert.ok(codeowners.includes('/.github/workflows/temrax.yml @acme/backend'));
  assert.ok(codeowners.includes('/temrax.config.json @acme/backend'));
  assert.ok(codeowners.includes('/mvnw @acme/backend'));
  assert.ok(codeowners.includes('/mvnw.cmd @acme/backend'));
  assert.ok(codeowners.includes('/.mvn/wrapper/ @acme/backend'));

  // Both ruleset files live outside the repository and hold the exact read repository id.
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
  assert.ok(mainRule.rules.some((r: { type: string }) => r.type === 'non_fast_forward'));
  assert.ok(mainRule.rules.some((r: { type: string }) => r.type === 'deletion'));
  const statusRule = mainRule.rules.find(
    (r: { type: string }) => r.type === 'required_status_checks',
  );
  assert.equal(statusRule.parameters.strict_required_status_checks_policy, true);
  assert.deepEqual(statusRule.parameters.required_status_checks, [
    { context: 'temrax', integration_id: 15368 },
  ]);

  // Private repo notes name Access prerequisite, team visibility/write access, and import path.
  const notes = repo.terminalNotes.at(-1)!;
  assert.match(notes, /visible and have write access/u);
  assert.match(notes, /Settings -> Actions -> General -> Access/u);
  assert.match(notes, /Import a ruleset/u);

  // Second run writes nothing in the repository and keeps ruleset files untouched.
  const exit2 = await repo.initTeam('--owner', '@acme/backend');
  assert.equal(exit2, EXIT.passed);
  const answer2 = repo.answer();
  assert.deepEqual(answer2.changed, []);
  assert.equal(answer2.message, 'Already set up.');
});

test('T1.2: .NET project with --queue writes setup-dotnet, restore, merge_queue ruleset, and prints target/solution/Windows hints', async (t) => {
  const repo = makeTeamRepo(
    t,
    {
      'Shop.sln':
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Shop.Tests", "Shop.Tests\\Shop.Tests.csproj", "{11111111-1111-1111-1111-111111111111}"\nEndProject\n',
      'Shop.Tests/Shop.Tests.csproj':
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFrameworks>net8.0;net8.0-windows7.0</TargetFrameworks></PropertyGroup>' +
        '<ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" /><PackageReference Include="xunit" /></ItemGroup></Project>\n',
      'Shop.Tests/UnitTest1.cs': 'public class UnitTest1 {}\n',
    },
    {
      id: 424242,
      private: false,
      owner: { login: 'acme', type: 'Organization' },
      plan: 'enterprise',
    },
  );

  const exit = await repo.initTeam('--queue', '--owner', '@alice', '--owner', '@bob');
  assert.equal(exit, EXIT.passed, repo.lines.at(-1));
  const answer = repo.answer();
  assert.equal(answer.teamCheck, 'workflow-queue');
  assert.equal(answer.warning, undefined);

  const config = JSON.parse(repo.read('temrax.config.json'));
  assert.equal(config.teamCheck, 'workflow-queue');

  const workflow = repo.read(TEAM_WORKFLOW_PATH);
  assert.match(workflow, /actions\/setup-dotnet@[0-9a-f]{40}/u);
  assert.ok(workflow.includes('dotnet restore Shop.sln'));
  assert.ok(workflow.includes(`temrax@${runningTemraxVersion()}`));

  const codeowners = repo.read(CODEOWNERS_PATH);
  assert.ok(codeowners.includes('/temrax.config.json @alice @bob'));

  const mainRule = JSON.parse(readFileSync(answer.rulesets.main, 'utf8'));
  const queueRule = mainRule.rules.find((r: { type: string }) => r.type === 'merge_queue');
  assert.ok(queueRule, 'expected merge_queue rule');
  assert.equal(queueRule.parameters.grouping_strategy, 'ALLGREEN');
  assert.equal(
    mainRule.rules.some((r: { type: string }) => r.type === 'required_status_checks'),
    false,
  );

  // Hints list target frameworks, solution path, and Windows runner / service container note.
  const notes = repo.terminalNotes.at(-1)!;
  assert.match(notes, /net8\.0, net8\.0-windows7\.0/u);
  assert.match(notes, /Shop\.sln/u);
  assert.match(notes, /Windows runner.*service containers/u);
  // Public repo omits the private Access prerequisite.
  assert.doesNotMatch(notes, /Private repository prerequisite/u);
});

test('T1.2: owner validation refuses one account with reason and accepts a team or two accounts', async (t) => {
  const repo = makeTeamRepo(
    t,
    { 'package.json': '{"name":"demo","scripts":{"test":"node --test"}}\n' },
    { id: 99, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );

  // Missing --owner refuses.
  assert.equal(await repo.initTeam(), EXIT.refused);
  assert.equal(repo.answer().refusal, 'missing_option');

  // Single account alone refuses with exact GitHub self-approval reason.
  assert.equal(await repo.initTeam('--owner', '@alice'), EXIT.refused);
  assert.equal(repo.answer().refusal, 'team_owner_single');
  assert.match(repo.answer().message, /approve their own pull request/u);
  assert.match(repo.answer().message, /visible and have write access/u);

  // Duplicate case-variant of one account still refuses.
  assert.equal(await repo.initTeam('--owner', '@alice', '--owner', '@Alice'), EXIT.refused);
  assert.equal(repo.answer().refusal, 'team_owner_single');

  // --queue or --owner without --team refuses.
  assert.equal(await run(['init', '--repository', repo.dir, '--queue'], repo.host), EXIT.refused);
  assert.equal(
    await run(['init', '--repository', repo.dir, '--owner', '@acme/team'], repo.host),
    EXIT.refused,
  );

  // Nothing was written during refusals.
  assert.equal(existsSync(join(repo.dir, TEAM_WORKFLOW_PATH)), false);
  assert.equal(existsSync(join(repo.dir, CODEOWNERS_PATH)), false);

  // Two distinct accounts succeed and write JavaScript example (`npm ci --ignore-scripts`).
  assert.equal(await repo.initTeam('--owner', '@alice', '--owner', '@bob'), EXIT.passed);
  assert.ok(repo.read(TEAM_WORKFLOW_PATH).includes('npm ci --ignore-scripts'));
});

test('T1.2: personal account and unpaid private repo warn in the first sentence and still write all files', async (t) => {
  const personal = makeTeamRepo(
    t,
    { 'package.json': '{"name":"solo"}\n' },
    { id: 1001, private: true, owner: { login: 'alice', type: 'User' } },
    'https://github.com/alice/solo.git',
  );
  assert.equal(await personal.initTeam('--owner', '@alice', '--owner', '@bob'), EXIT.passed);
  const pAns = personal.answer();
  assert.match(pAns.warning, /personal account/u);
  assert.ok(personal.terminalNotes.at(-1)!.startsWith(pAns.warning));
  assert.equal(existsSync(join(personal.dir, TEAM_WORKFLOW_PATH)), true);
  assert.equal(existsSync(join(personal.dir, CODEOWNERS_PATH)), true);
  assert.equal(
    JSON.parse(readFileSync(pAns.rulesets.check, 'utf8')).conditions.repository_id
      .repository_ids[0],
    1001,
  );

  const freePrivate = makeTeamRepo(
    t,
    {
      'go.mod': 'module example.com/demo\n',
      'demo_test.go': 'package demo\nfunc TestOk(t *testing.T) {}\n',
    },
    { id: 2002, private: true, owner: { login: 'smallorg', type: 'Organization' }, plan: 'free' },
    'https://github.com/smallorg/demo.git',
  );
  assert.equal(await freePrivate.initTeam('--owner', '@smallorg/devs'), EXIT.passed);
  const fAns = freePrivate.answer();
  assert.match(fAns.warning, /private repository without a paid plan/u);
  assert.ok(freePrivate.terminalNotes.at(-1)!.startsWith(fAns.warning));
  assert.ok(freePrivate.read(TEAM_WORKFLOW_PATH).includes('actions/setup-go@'));
  assert.equal(existsSync(join(freePrivate.dir, TEAM_WORKFLOW_PATH)), true);
  assert.equal(existsSync(join(freePrivate.dir, CODEOWNERS_PATH)), true);
});

test('T1.2: existing CODEOWNERS appends missing lines, unclear state prints proposal only, and existing team mode refuses', async (t) => {
  // Clean existing .github/CODEOWNERS gets missing lines appended without losing existing content.
  const appendRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      '.github/CODEOWNERS': '# Existing owners\n/src/ @acme/app\n',
    },
    { id: 3003, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await appendRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  const updated = appendRepo.read(CODEOWNERS_PATH);
  assert.ok(updated.startsWith('# Existing owners\n/src/ @acme/app\n'));
  assert.ok(updated.includes('/.github/CODEOWNERS @acme/core'));
  assert.ok(updated.includes('/.github/workflows/temrax.yml @acme/core'));
  assert.ok(updated.includes('/temrax.config.json @acme/core'));
  assert.equal(appendRepo.answer().codeownersAppended.length, 3);
  assert.match(appendRepo.terminalNotes.at(-1)!, /Appended to \.github\/CODEOWNERS/u);

  // Unclear state: root CODEOWNERS exists -> do NOT create .github/CODEOWNERS, only print proposal.
  const proposalRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      CODEOWNERS: '* @acme/everyone\n',
    },
    { id: 4004, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await proposalRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  assert.equal(existsSync(join(proposalRepo.dir, CODEOWNERS_PATH)), false);
  assert.equal(proposalRepo.read('CODEOWNERS'), '* @acme/everyone\n');
  assert.equal(proposalRepo.answer().codeownersProposal.lines.length, 3);
  assert.match(proposalRepo.terminalNotes.at(-1)!, /CODEOWNERS was left untouched/u);

  // Conflicting owner rule in .github/CODEOWNERS -> print proposal, leave file intact.
  const conflictCoRepo = makeTeamRepo(
    t,
    {
      'package.json': '{"name":"app"}\n',
      '.github/CODEOWNERS': '/temrax.config.json @acme/other\n',
    },
    { id: 5005, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await conflictCoRepo.initTeam('--owner', '@acme/core'), EXIT.passed);
  assert.equal(conflictCoRepo.read(CODEOWNERS_PATH), '/temrax.config.json @acme/other\n');
  assert.ok(conflictCoRepo.answer().codeownersProposal);

  // Existing operation.mode: "team" is refused with team_check_mode_conflict.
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
    { id: 6006, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await heavyTeamRepo.initTeam('--owner', '@acme/core'), EXIT.refused);
  assert.equal(heavyTeamRepo.answer().refusal, 'team_check_mode_conflict');
  assert.equal(existsSync(join(heavyTeamRepo.dir, TEAM_WORKFLOW_PATH)), false);
});

test('T1.2: Python example, other-stack empty block, single-user upgrade, and switching mode conflict', async (t) => {
  // Python project upgraded from existing single-user `temrax init`.
  const pyRepo = makeTeamRepo(
    t,
    {
      'pyproject.toml': '[project]\nname = "demo"\n',
      'tests/test_ok.py': 'def test_ok(): assert True\n',
    },
    { id: 7007, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await run(['init', '--repository', pyRepo.dir], pyRepo.host), EXIT.passed);
  assert.equal(JSON.parse(pyRepo.read('temrax.config.json')).schemaVersion, 7);
  // Commit the single-user setup before upgrading to --team (matches real workflow).
  git(pyRepo.dir, ['add', '-A']);
  git(pyRepo.dir, ['commit', '-m', 'Add single-user setup']);

  assert.equal(await pyRepo.initTeam('--owner', '@acme/py'), EXIT.passed);
  const pyCfg = JSON.parse(pyRepo.read('temrax.config.json'));
  assert.equal(pyCfg.schemaVersion, 10);
  assert.equal(pyCfg.teamCheck, 'workflow-pr');
  assert.equal(pyCfg.evidence.stack.adapter, 'python');
  const pyWf = pyRepo.read(TEAM_WORKFLOW_PATH);
  assert.match(pyWf, /actions\/setup-python@[0-9a-f]{40}/u);
  assert.ok(pyWf.includes('python -m pip install -r requirements.txt'));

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
    { id: 8008, private: false, owner: { login: 'acme', type: 'Organization' }, plan: 'team' },
  );
  assert.equal(await rustRepo.initTeam('--owner', '@acme/rust'), EXIT.passed);
  assert.ok(
    rustRepo
      .read(TEAM_WORKFLOW_PATH)
      .includes('# Install runtimes, tools, services and dependencies your tests need here.'),
  );
});
