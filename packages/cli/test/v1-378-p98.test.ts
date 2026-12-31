import assert from 'node:assert/strict';
import fs, { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { defaultBranchAnswer, platform } from '../../vcs-github/test/support/world.ts';
import { run } from '../src/cli.ts';
import { localMergeHint } from '../src/commands/deliver-main.ts';
import { criteriaStop, cures } from '../src/cures.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import { staleBaseHint, updateUnconfirmedMergeMessage } from '../src/gate.ts';
import { inspectRemoteBranches, parsePushOrigin } from '../src/git-push.ts';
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

const noExecution = {
  execution: () => assert.fail('unexpected test run'),
  wslExecution: () => assert.fail('unexpected WSL test run'),
};

function noPullRequest(host: Host, name: string, tip: string): Host {
  const { runner } = platform({
    defaultBranch: () => ({ exit: 0, stdout: defaultBranchAnswer('main', tip, name) }),
    read: () => assert.fail('unexpected pull request read'),
  });
  return {
    ...host,
    ...noExecution,
    gitPush: () => assert.fail('unexpected push'),
    github: () => ({
      async run(args, input, limit) {
        if (args.includes('graphql')) return runner.run(args, input, limit);
        assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com']);
        assert.match(args[3] ?? '', /\/pulls\?state=(open|closed)&/u);
        assert.deepEqual(args.slice(4, -1), ['--include', '--jq']);
        assert.equal(input, null);
        return { exit: 0, stdout: Buffer.from('[]') };
      },
    }),
  };
}

function unpublishedHost(setup: Awaited<ReturnType<typeof gitHostSetup>>): Host {
  const remote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: setup.world.base,
    branchName: setup.branch,
    branchTip: null,
  });
  return {
    ...setup.world.host,
    ...noExecution,
    github: () => assert.fail('unexpected GitHub call'),
    gitPush: () => ({
      run(invocation) {
        assert.equal(invocation.args[invocation.args.indexOf('-C') + 2], 'ls-remote');
        return remote.runner.run(invocation);
      },
    }),
  };
}

function noBranchAdvice(answer: { hint?: string; message?: string }) {
  assert.doesNotMatch(
    [answer.hint, answer.message].join(' '),
    /\bpush\b|pull request|resolve.*conflict|git merge/iu,
  );
}

test('R1.4: dirty work stops branch advice on both hosts and a clean branch still needs a pull request', async (t) => {
  const dir = realpathSync.native(tempDir(t, 'r1-4-gh-dirty-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  initNodeRepo(repoDir);
  git(repoDir, ['remote', 'add', 'origin', 'https://github.com/example-org/demo.git']);
  const mainTip = git(repoDir, ['rev-parse', 'HEAD']).trim();
  git(repoDir, ['switch', '--quiet', '-c', 'feat/unpublished']);
  writeFileSync(join(repoDir, 'feature.txt'), 'committed\n');
  git(repoDir, ['add', 'feature.txt']);
  git(repoDir, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Feature commit',
  ]);
  const head = git(repoDir, ['rev-parse', 'HEAD']).trim();

  const { host, lines } = makeHost(t);
  const target = {
    repo: { repository: repoDir, git: gitPath() },
    gh: 'gh',
    name: 'example-org/demo',
    githubHost: 'github.com',
    hostBranch: undefined,
    branch: 'feat/unpublished',
    head,
  };
  const unpublished = noPullRequest(host, target.name, mainTip);

  // Untracked file on an unpublished GitHub branch.
  const untracked = join(repoDir, 'draft-note.txt');
  writeFileSync(untracked, 'wip\n');
  assert.equal(await deliverProject(unpublished, target), EXIT.domainBlocked);
  const untrackedAnswer = JSON.parse(lines.at(-1)!);
  noBranchAdvice(untrackedAnswer);
  assert.equal(untrackedAnswer.outcome, 'blocked', JSON.stringify(untrackedAnswer));
  assert.equal(untrackedAnswer.stage, 'admission', JSON.stringify(untrackedAnswer));
  assert.equal(untrackedAnswer.reason, 'dirty_tree', JSON.stringify(untrackedAnswer));
  assert.match(String(untrackedAnswer.hint ?? ''), /draft-note\.txt/u);

  // A tracked edit stops the same advice.
  rmSync(untracked);
  writeFileSync(join(repoDir, 'feature.txt'), 'modified\n');
  assert.equal(await deliverProject(unpublished, target), EXIT.domainBlocked);
  const trackedAnswer = JSON.parse(lines.at(-1)!);
  noBranchAdvice(trackedAnswer);
  assert.equal(trackedAnswer.outcome, 'blocked', JSON.stringify(trackedAnswer));
  assert.equal(trackedAnswer.stage, 'admission', JSON.stringify(trackedAnswer));
  assert.equal(trackedAnswer.reason, 'dirty_tree', JSON.stringify(trackedAnswer));
  assert.match(String(trackedAnswer.hint ?? ''), /feature\.txt/u);

  // A different host may inspect the branch but never push.
  const nonGh = await gitHostSetup(t, { origin: 'https://gitlab.example/team/app.git' });
  writeFileSync(join(nonGh.world.work, 'local-wip.txt'), 'wip\n');
  const nonGhDirty = await nonGh.invoke(unpublishedHost(nonGh));
  assert.equal(nonGhDirty.exit, EXIT.domainBlocked, JSON.stringify(nonGhDirty.answer));
  noBranchAdvice(nonGhDirty.answer);
  assert.equal(nonGhDirty.answer.reason, 'dirty_tree', JSON.stringify(nonGhDirty.answer));

  // Valid counterpart: clean unpublished GitHub branch checks PRs and refuses pull_refused.
  git(repoDir, ['checkout', '--', 'feature.txt']);
  await assert.rejects(deliverProject(unpublished, target), (error: unknown) => {
    const refusal = error as { code?: string; message?: string };
    assert.equal(refusal.code, 'pull_refused', JSON.stringify(refusal));
    assert.match(refusal.message ?? '', /Push this branch and open one pull request/u);
    return true;
  });
});

test('R1.6: non-GitHub first-contact refusals and deliver helpers use active npx prefix under _npx', async (t) => {
  const dir = realpathSync.native(tempDir(t, 'r1-6-npx-'));
  const repoDir = join(dir, 'repo');
  mkdirSync(repoDir);
  initNodeRepo(repoDir);
  const { host } = makeHost(t);
  const parsed = parsePushOrigin('https://gitlab.example/team/app.git');
  assert.equal(parsed.kind, 'push');
  const repo = { repository: repoDir, git: gitPath() };

  const originalArgv1 = process.argv[1];
  t.after(() => {
    process.argv[1] = originalArgv1!;
  });
  process.argv[1] = join(dir, '_npx', 'cache', 'node_modules', '.bin', 'temrax');

  // Auth refusal from inspectRemoteBranches (git-push.ts:746)
  await assert.rejects(
    inspectRemoteBranches(
      {
        ...host,
        gitPush: () => ({
          async run() {
            return {
              exit: 128,
              stdout: '',
              stderr: 'fatal: Authentication failed for https://gitlab.example/',
            };
          },
        }),
      },
      repo,
      parsed.origin,
      'feat/x',
      'sha1',
    ),
    (error: unknown) => {
      const refusal = error as { code?: string; message?: string };
      assert.equal(refusal.code, 'auth_required');
      assert.match(refusal.message ?? '', /"npx temrax@[^"]+ deliver"/u);
      assert.doesNotMatch(refusal.message ?? '', /"temrax deliver"/u);
      return true;
    },
  );

  // Network refusal from inspectRemoteBranches (git-push.ts:751)
  await assert.rejects(
    inspectRemoteBranches(
      {
        ...host,
        gitPush: () => ({
          async run() {
            return {
              exit: 128,
              stdout: '',
              stderr: 'fatal: unable to access https://gitlab.example/',
            };
          },
        }),
      },
      repo,
      parsed.origin,
      'feat/x',
      'sha1',
    ),
    (error: unknown) => {
      const refusal = error as { code?: string; message?: string };
      assert.equal(refusal.code, 'remote_unavailable');
      assert.match(refusal.message ?? '', /"npx temrax@[^"]+ deliver"/u);
      assert.doesNotMatch(refusal.message ?? '', /"temrax deliver"/u);
      return true;
    },
  );

  // Shared deliver helper sentences must also follow the active npx prefix.
  const sentences = [
    typeof localMergeHint === 'function'
      ? (localMergeHint as () => string)()
      : String(localMergeHint),
    cures.ownerMerge('main', 'a'.repeat(40), 'b'.repeat(40), 'Merge on GitHub.'),
    cures.reviewMissing('reviewer'),
    staleBaseHint('main'),
    updateUnconfirmedMergeMessage('main'),
    criteriaStop(
      {
        incomplete: true,
        missing: false,
        unreadable: [],
        tests: [],
        files: [],
        later: false,
      },
      { adapter: 'node' },
      false,
      false,
    ).next.join('\n'),
  ];
  for (const text of sentences) {
    assert.match(text, /npx temrax@[^\s"]+ deliver/u, text);
    assert.doesNotMatch(text, /(?:^|[\s"])temrax deliver\b/u, text);
  }
});

test('R1.4 EOL: line-ending-only checkout difference stops with dirty_tree_line_endings and the verify hint on GitHub and non-GitHub hosts', async (t) => {
  const dir = realpathSync.native(tempDir(t, 'r1-4-eol-'));

  // 1. GitHub origin with LF commit and CRLF working tree under core.autocrlf=false.
  const ghRepo = join(dir, 'gh-eol');
  mkdirSync(ghRepo);
  git(ghRepo, ['init', '--quiet', '--initial-branch', 'main']);
  git(ghRepo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(ghRepo, 'notes.txt'), 'first line\nsecond line\n');
  git(ghRepo, ['add', 'notes.txt']);
  git(ghRepo, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Initial LF commit',
  ]);
  git(ghRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/eol-demo.git']);
  git(ghRepo, ['switch', '--quiet', '-c', 'feat/eol']);
  writeFileSync(join(ghRepo, 'notes.txt'), 'first line\nsecond line\nthird line\n');
  git(ghRepo, ['add', 'notes.txt']);
  git(ghRepo, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Feature LF commit',
  ]);
  const mainTip = git(ghRepo, ['rev-parse', 'main']).trim();
  const ghHead = git(ghRepo, ['rev-parse', 'HEAD']).trim();

  // Overwrite only line endings (LF -> CRLF).
  writeFileSync(join(ghRepo, 'notes.txt'), 'first line\r\nsecond line\r\nthird line\r\n');

  const { host, lines } = makeHost(t);
  const ghTarget = {
    repo: { repository: ghRepo, git: gitPath() },
    gh: 'gh',
    name: 'example-org/eol-demo',
    githubHost: 'github.com',
    hostBranch: undefined,
    branch: 'feat/eol',
    head: ghHead,
  };
  assert.equal(
    await deliverProject(noPullRequest(host, ghTarget.name, mainTip), ghTarget),
    EXIT.domainBlocked,
  );
  const ghAnswer = JSON.parse(lines.at(-1)!);
  const expectedEolHint =
    'Line endings differ from the committed bytes and the Git checkout rules. Check git ls-files --eol, the committed text and eol attributes, core.autocrlf and core.eol.';
  noBranchAdvice(ghAnswer);
  assert.equal(ghAnswer.outcome, 'blocked', JSON.stringify(ghAnswer));
  assert.equal(ghAnswer.stage, 'admission', JSON.stringify(ghAnswer));
  assert.equal(ghAnswer.reason, 'dirty_tree_line_endings', JSON.stringify(ghAnswer));
  assert.equal(ghAnswer.hint, expectedEolHint);

  // 2. Non-GitHub origin with LF commit and CRLF working tree under core.autocrlf=false.
  const nonGh = await gitHostSetup(t, { origin: 'https://gitlab.example/team/eol-demo.git' });
  git(nonGh.world.work, ['config', 'core.autocrlf', 'false']);
  const nonGhFile = join(nonGh.world.work, 'notes.txt');
  writeFileSync(nonGhFile, 'first line\nsecond line\n');
  git(nonGh.world.work, ['add', 'notes.txt']);
  git(nonGh.world.work, [
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    'commit',
    '--quiet',
    '-m',
    'Add LF notes',
  ]);
  writeFileSync(nonGhFile, 'first line\r\nsecond line\r\n');
  const nonGhEol = await nonGh.invoke(unpublishedHost(nonGh));
  assert.equal(nonGhEol.exit, EXIT.domainBlocked, JSON.stringify(nonGhEol.answer));
  noBranchAdvice(nonGhEol.answer);
  assert.equal(nonGhEol.answer.stage, 'admission', JSON.stringify(nonGhEol.answer));
  assert.equal(nonGhEol.answer.reason, 'dirty_tree_line_endings', JSON.stringify(nonGhEol.answer));
  assert.equal(nonGhEol.answer.hint, expectedEolHint);

  // Counter-case: actual content change still reports dirty_tree with git status hint.
  writeFileSync(join(ghRepo, 'notes.txt'), 'first line\r\nmodified\r\nthird line\r\n');
  assert.equal(
    await deliverProject(noPullRequest(host, ghTarget.name, mainTip), ghTarget),
    EXIT.domainBlocked,
  );
  const contentAnswer = JSON.parse(lines.at(-1)!);
  noBranchAdvice(contentAnswer);
  assert.equal(contentAnswer.reason, 'dirty_tree', JSON.stringify(contentAnswer));
  assert.match(String(contentAnswer.hint ?? ''), /Run "git status"/u);
});
