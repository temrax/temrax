import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { project } from '../src/deliver.ts';
import { directCommitsSentence } from '../src/observe.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath, makeHost } from './support/world.ts';

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Hides every `gh` installation path across platforms (including Windows Program Files and Scoop). */
function hideGh(t: test.TestContext): void {
  const original = fs.realpathSync;
  fs.realpathSync = new Proxy(original, {
    apply(fn, self, args) {
      const target = String(args[0] ?? '');
      if (/(?:^|[\\/])gh(?:\.exe)?$/iu.test(target)) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return Reflect.apply(fn, self, args);
    },
  });
  syncBuiltinESMExports();
  t.after(() => {
    fs.realpathSync = original;
    syncBuiltinESMExports();
  });
}

function hostWithoutGh(t: test.TestContext): {
  readonly host: Host;
  readonly lines: string[];
} {
  hideGh(t);
  const { host, lines } = makeHost(t);
  return {
    lines,
    host: {
      ...host,
      environment: {
        ...host.environment,
        PATH: '',
        TEMRAX_GIT: gitPath(),
      },
      github: () => assert.fail('must not invoke gh when gh is absent'),
    },
  };
}

function initNodeRepo(root: string): void {
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'sample', version: '0.1.0', scripts: { test: 'node --test' } }),
  );
  writeFileSync(
    join(root, 'sample.test.mjs'),
    "import test from 'node:test';\ntest('ok', () => {});\n",
  );
  git(root, ['add', '.']);
  git(root, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Initial commit',
  ]);
}

test('P98.1: init without origin and non-GitHub checkouts do not ask for gh; real GitHub checkout still refuses missing_gh', async (t) => {
  const dir = realpathSync.native(tempDir(t, 'p98-no-origin-'));
  const noOriginRepo = join(dir, 'no-origin');
  mkdirSync(noOriginRepo);
  initNodeRepo(noOriginRepo);

  const { host, lines } = hostWithoutGh(t);
  let activeCwd = noOriginRepo;
  t.mock.method(process, 'cwd', () => activeCwd);

  // Refusal case 1: committed repo without origin and without gh -> checkout_refused naming origin, never missing_gh.
  const initExit = await run(['init'], host);
  const initJson = JSON.parse(lines.at(-1)!);
  assert.equal(initExit, EXIT.refused, JSON.stringify(initJson));
  assert.equal(initJson.refusal, 'checkout_refused', JSON.stringify(initJson));
  assert.match(initJson.message, /no "origin" remote/u);
  assert.doesNotMatch(initJson.message, /GitHub CLI|gh auth/iu);

  // Refusal case 2: origin on another host without gh -> never missing_gh (team_check_host / github_host_mismatch / otherHost).
  const otherHostRepo = join(dir, 'other-host');
  mkdirSync(otherHostRepo);
  initNodeRepo(otherHostRepo);
  git(otherHostRepo, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  activeCwd = otherHostRepo;

  const teamExit = await run(['init', '--team', '--owner', '@org/team'], host);
  const teamJson = JSON.parse(lines.at(-1)!);
  assert.equal(teamExit, EXIT.refused, JSON.stringify(teamJson));
  assert.equal(teamJson.refusal, 'team_check_host', JSON.stringify(teamJson));
  assert.doesNotMatch(teamJson.message, /GitHub CLI|gh auth/iu);

  await assert.rejects(project(host, otherHostRepo), (error: unknown) => {
    const refusal = error as { code?: string; message?: string };
    assert.equal(refusal.code, 'github_host_mismatch', JSON.stringify(refusal));
    assert.match(refusal.message ?? '', /gitlab\.example/u);
    assert.doesNotMatch(refusal.message ?? '', /GitHub CLI|gh auth/iu);
    return true;
  });

  const nestedOtherHostRepo = join(dir, 'nested-other-host');
  mkdirSync(nestedOtherHostRepo);
  initNodeRepo(nestedOtherHostRepo);
  git(nestedOtherHostRepo, ['remote', 'add', 'origin', 'https://gitlab.example/group/sub/app.git']);
  await assert.rejects(project(host, nestedOtherHostRepo), (error: unknown) => {
    const refusal = error as { code?: string; message?: string };
    assert.equal(refusal.code, 'checkout_refused', JSON.stringify(refusal));
    assert.match(refusal.message ?? '', /gitlab\.example/u);
    assert.doesNotMatch(refusal.message ?? '', /GitHub CLI|gh auth/iu);
    return true;
  });

  // Valid counterpart: real GitHub origin without gh still refuses with missing_gh.
  const githubRepo = join(dir, 'github-origin');
  mkdirSync(githubRepo);
  initNodeRepo(githubRepo);
  git(githubRepo, ['remote', 'add', 'origin', 'https://github.com/example/app.git']);
  activeCwd = githubRepo;
  const ghExit = await run(['init'], host);
  const ghJson = JSON.parse(lines.at(-1)!);
  assert.equal(ghExit, EXIT.refused, JSON.stringify(ghJson));
  assert.equal(ghJson.refusal, 'missing_gh', JSON.stringify(ghJson));
});

test('P98.2: deliver on an unpushed branch with uncommitted edits stops with dirty_tree before branch_unpushed; clean unpushed branch still refuses branch_unpushed', async (t) => {
  const setup = await gitHostSetup(t, {
    origin: 'https://gitlab.example/team/app.git',
  });
  const unpushedRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: setup.world.base,
    branchName: setup.branch,
    branchTip: null, // branch not pushed yet
  });
  const liveHost: Host = {
    ...setup.world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => unpushedRemote.runner,
  };

  // Case 1: untracked file on an unpushed branch -> dirty_tree first (not branch_unpushed).
  const untrackedFile = join(setup.world.work, 'uncommitted-note.txt');
  writeFileSync(untrackedFile, 'work in progress\n');
  const dirtyUntracked = await setup.invoke(liveHost);
  assert.equal(dirtyUntracked.exit, EXIT.domainBlocked, JSON.stringify(dirtyUntracked.answer));
  assert.equal(dirtyUntracked.answer.outcome, 'blocked', JSON.stringify(dirtyUntracked.answer));
  assert.equal(dirtyUntracked.answer.stage, 'admission', JSON.stringify(dirtyUntracked.answer));
  assert.equal(dirtyUntracked.answer.reason, 'dirty_tree', JSON.stringify(dirtyUntracked.answer));
  assert.match(String(dirtyUntracked.answer.hint ?? ''), /uncommitted-note\.txt/u);
  assert.equal(unpushedRemote.pushInvocations.length, 0);

  // Case 2: uncommitted modification to a tracked file on an unpushed branch -> dirty_tree first.
  rmSync(untrackedFile);
  const trackedFile = join(setup.world.work, 'package.json');
  writeFileSync(trackedFile, '{"dirty":true}\n');
  const dirtyTracked = await setup.invoke(liveHost);
  assert.equal(dirtyTracked.exit, EXIT.domainBlocked, JSON.stringify(dirtyTracked.answer));
  assert.equal(dirtyTracked.answer.outcome, 'blocked', JSON.stringify(dirtyTracked.answer));
  assert.equal(dirtyTracked.answer.stage, 'admission', JSON.stringify(dirtyTracked.answer));
  assert.equal(dirtyTracked.answer.reason, 'dirty_tree', JSON.stringify(dirtyTracked.answer));
  assert.match(String(dirtyTracked.answer.hint ?? ''), /package\.json/u);
  assert.equal(unpushedRemote.pushInvocations.length, 0);

  // Valid counterpart: restore tracked edit (clean unpushed branch) -> refuses with branch_unpushed.
  git(setup.world.work, ['checkout', '--', 'package.json']);
  const cleanUnpushed = await setup.invoke(liveHost);
  assert.equal(cleanUnpushed.exit, EXIT.refused, JSON.stringify(cleanUnpushed.answer));
  assert.equal(
    cleanUnpushed.answer.refusal,
    'branch_unpushed',
    JSON.stringify(cleanUnpushed.answer),
  );
  assert.match(String(cleanUnpushed.answer.message ?? ''), /Push your branch first/u);
  assert.equal(unpushedRemote.pushInvocations.length, 0);
});

test('P98.3: deliver refusals use active npx invocation prefix when started from _npx and plain temrax otherwise', async (t) => {
  const dir = realpathSync.native(tempDir(t, 'p98-npx-'));
  const nonGitDir = join(dir, 'plain');
  const repoDir = join(dir, 'repo');
  const subDir = join(repoDir, 'sub');
  mkdirSync(nonGitDir);
  mkdirSync(repoDir);
  initNodeRepo(repoDir);
  mkdirSync(subDir);

  const { host, lines } = hostWithoutGh(t);
  let activeCwd = nonGitDir;
  t.mock.method(process, 'cwd', () => activeCwd);

  // Outside _npx: keeps plain "temrax deliver".
  assert.equal(await run(['deliver'], host), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /"temrax deliver"/u);

  const originalArgv1 = process.argv[1];
  t.after(() => {
    process.argv[1] = originalArgv1!;
  });
  process.argv[1] = join(dir, '_npx', 'cache', 'node_modules', '.bin', 'temrax');

  // Outside Git repo
  activeCwd = nonGitDir;
  assert.equal(await run(['deliver'], host), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /"npx temrax@[^"]+ deliver"/u);

  // No origin remote
  activeCwd = repoDir;
  assert.equal(await run(['deliver'], host), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /"npx temrax@[^"]+ deliver"/u);

  // Subfolder of a non-GitHub checkout
  git(repoDir, ['remote', 'add', 'origin', 'https://gitlab.example/team/app.git']);
  activeCwd = subDir;
  assert.equal(await run(['deliver'], host), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /"npx temrax@[^"]+ deliver"/u);

  // Non-GitHub default branch refusal (deliverGitHost)
  activeCwd = repoDir;
  const fakeRemote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: git(repoDir, ['rev-parse', 'HEAD']).trim(),
    branchName: 'main',
    branchTip: git(repoDir, ['rev-parse', 'HEAD']).trim(),
  });
  assert.equal(await run(['deliver'], { ...host, gitPush: () => fakeRemote.runner }), EXIT.refused);
  assert.match(JSON.parse(lines.at(-1)!).message, /"npx temrax@[^"]+ deliver"/u);
});

test('P80 (V1.378 second addition #4): direct commits note does not claim without Temrax and matches between observe and outcomes page', () => {
  const one = directCommitsSentence(1);
  const two = directCommitsSentence(2);
  assert.equal(
    one,
    'At least 1 commit on the main branch has no matching delivery record in this clone since the first recorded delivery; it is not in the table.',
  );
  assert.equal(
    two,
    'At least 2 commits on the main branch have no matching delivery record in this clone since the first recorded delivery; they are not in the table.',
  );
  assert.doesNotMatch(one, /without Temrax/iu);
  assert.doesNotMatch(two, /without Temrax/iu);
});
