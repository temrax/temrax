// V1.409: Windows-valid Python venv hint, post-merge cleanup commands in `temrax deliver`,
// and verification that the bug-report form already lists all seven diagnostic fields.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { buildPostMergeNext, parseWorktreeList } from '../src/deliver-next.ts';
import { project } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { printedPath } from '../src/printed-path.ts';
import { previousProcedures, procedure } from '../src/procedure.ts';
import { git } from './support/gate-world.ts';
import { deliver, pullRule } from './support/deliver-protected.ts';
import { setup } from './support/delivery.ts';
import { gitHostSetup, makeFakeRemote, typedWithoutGh } from './support/git-host.ts';
import { gitPath, makeHost } from './support/world.ts';

function splitCommand(command: string): string[] {
  const parts: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|(\S+)/gu)) parts.push(match[1] ?? match[2]!);
  return parts;
}

test('V1.409(a): procedure, Python guide, and verify --python refusal hold on Windows too', async (t) => {
  const words = procedure.match(/\S+/gu)?.length ?? 0;
  assert.ok(words <= 525, `procedure has ${words} words (limit 525)`);
  assert.doesNotMatch(procedure, /`python3 -m venv`/u);
  assert.match(procedure, /python3.*py -3.*python.*-m venv/u);

  // Untouched 1.6.3 AGENTS.md (with `python3 -m venv`) is renewed cleanly; an edited copy is refused.
  const { root, host, lines } = makeHost(t);
  const dir = join(root, 'repo');
  mkdirSync(dir);
  git(dir, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(join(dir, 'package.json'), '{"name":"demo"}\n');
  git(dir, ['add', 'package.json']);
  git(dir, ['commit', '-qm', 'Initial']);
  assert.equal(await run(['init', '--repository', dir], host), EXIT.passed);
  const currentAgents = readFileSync(join(dir, 'AGENTS.md'), 'utf8');
  const prior = previousProcedures.findLast((text) => text.includes('`python3 -m venv`'))!;
  assert.match(prior, /`python3 -m venv`/u);
  const oldAgents = currentAgents.replace(procedure.trimEnd(), prior.trimEnd());
  assert.notEqual(oldAgents, currentAgents);
  writeFileSync(join(dir, 'AGENTS.md'), oldAgents);
  git(dir, ['add', '--all']);
  git(dir, ['commit', '-qm', '1.6.3 AGENTS.md']);
  assert.equal(await run(['init', '--repository', dir], host), EXIT.passed, lines.at(-1));
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), currentAgents);

  // Refusal counterpart: an edited 1.6.3 block is refused without overwriting.
  const editedOld = oldAgents.replace('Keep the main checkout clean.', 'Keep main tidy.');
  writeFileSync(join(dir, 'AGENTS.md'), editedOld);
  git(dir, ['add', 'AGENTS.md']);
  git(dir, ['commit', '-qm', 'Edited 1.6.3 AGENTS.md']);
  assert.equal(await run(['init', '--repository', dir], host), EXIT.refused);
  assert.equal(JSON.parse(lines.at(-1)!).refusal, 'init_conflict');
  assert.equal(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), editedOld);

  // Setup guide in docs/technologies/python.md names Windows alternatives too.
  const pythonDoc = readFileSync(
    new URL('../../../docs/technologies/python.md', import.meta.url),
    'utf8',
  );
  assert.match(pythonDoc, /`python3 -m venv`, on Windows `py -3 -m venv` or `python -m venv`/u);

  // Refusal for an invalid --python path names Windows alternatives too.
  const badPython = join(root, 'missing-python');
  writeFileSync(badPython, '');
  const base = git(dir, ['rev-parse', 'HEAD']).trim();
  assert.equal(
    await run(
      [
        'verify',
        'run',
        '--repository',
        dir,
        '--base',
        base,
        '--python',
        badPython,
        '--git',
        gitPath(),
      ],
      host,
    ),
    EXIT.refused,
  );
  const refusal = JSON.parse(lines.at(-1)!);
  assert.equal(refusal.refusal, 'invalid_option');
  assert.match(refusal.message, /python3 -m venv/u);
  assert.match(refusal.message, /py -3 -m venv/u);
  assert.match(refusal.message, /python -m venv/u);
});

test('V1.409(b): GitHub deliver from a linked worktree offers exact update/remove commands without running either', async (t) => {
  const { world, service, row, hostFor } = await setup(t);
  const mainCheckout = realpathSync.native(world.work);
  // Put the main checkout on main (at base) and deliver from a linked worktree beside it.
  git(mainCheckout, ['switch', '--quiet', '--create', 'main', world.base]);
  assert.equal(git(mainCheckout, ['rev-parse', 'HEAD']).trim(), world.base);
  const worktree = join(dirname(mainCheckout), 'wt feature');
  git(mainCheckout, ['worktree', 'add', '--quiet', worktree, 'feature/first']);
  const realWorktree = realpathSync.native(worktree);

  const host = hostFor([row]);
  const target = await project(host, realWorktree, gitPath());
  const exit = await deliverProject(host, target);
  const answer = world.last();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.hint, undefined);
  assert.equal(service.advances().length, 1);

  const printedMain = printedPath(mainCheckout, process.platform);
  const printedWt = printedPath(realWorktree, process.platform);
  assert.ok(printedMain && printedWt);
  const expectedUpdate = `git -C ${printedMain} pull --ff-only origin refs/heads/main`;
  const expectedRemove = `git -C ${printedMain} worktree remove ${printedWt}`;
  assert.equal(answer.next?.updateMain, expectedUpdate, JSON.stringify(answer));
  assert.equal(answer.next?.removeWorktree, expectedRemove, JSON.stringify(answer));
  assert.equal(typeof answer.next?.note, 'string');
  assert.doesNotMatch(answer.next.note, /[\r\n]/u);
  assert.ok(answer.next.note.includes(expectedUpdate), answer.next.note);
  assert.ok(answer.next.note.includes(expectedRemove), answer.next.note);

  // Temrax ran neither command itself: main checkout stays at base, worktree stays on disk.
  assert.equal(git(mainCheckout, ['rev-parse', 'HEAD']).trim(), world.base);
  assert.equal(existsSync(realWorktree), true);

  // Running the offered commands updates the main checkout and removes the linked worktree.
  const bareOrigin = join(world.world.root, 'bare-origin.git');
  git(world.world.root, ['clone', '--quiet', '--bare', mainCheckout, bareOrigin]);
  git(bareOrigin, ['update-ref', 'refs/heads/main', world.head]);
  git(mainCheckout, ['remote', 'set-url', 'origin', bareOrigin]);

  const [, ...updateArgs] = splitCommand(answer.next.updateMain);
  execFileSync(gitPath(), updateArgs, { encoding: 'utf8', windowsHide: true });
  assert.equal(git(mainCheckout, ['rev-parse', 'HEAD']).trim(), world.head);

  const [, ...removeArgs] = splitCommand(answer.next.removeWorktree);
  execFileSync(gitPath(), removeArgs, { encoding: 'utf8', windowsHide: true });
  assert.equal(existsSync(realWorktree), false);
});

test('V1.409(b): non-GitHub deliver from a linked worktree offers exact commands without running either', async (t) => {
  const { world, branch } = await gitHostSetup(t, {
    origin: 'https://gitlab.example/team/app.git',
  });
  const mainCheckout = realpathSync.native(world.work);
  git(mainCheckout, ['switch', '--quiet', '--create', 'main', world.base]);
  const worktree = join(dirname(mainCheckout), 'wt-gitlab');
  git(mainCheckout, ['worktree', 'add', '--quiet', worktree, branch]);
  const realWorktree = realpathSync.native(worktree);

  const remote = makeFakeRemote({
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head,
  });
  typedWithoutGh(t, realWorktree);
  const host: Host = {
    ...world.host,
    github: () => assert.fail('non-GitHub deliver must never invoke gh'),
    gitPush: () => remote.runner,
  };

  const exit = await run(['deliver'], host);
  const answer = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');

  const printedMain = printedPath(mainCheckout, process.platform);
  const printedWt = printedPath(realWorktree, process.platform);
  assert.ok(printedMain && printedWt);
  const expectedUpdate = `git -C ${printedMain} pull --ff-only origin refs/heads/main`;
  const expectedRemove = `git -C ${printedMain} worktree remove ${printedWt}`;
  assert.equal(answer.next?.updateMain, expectedUpdate, JSON.stringify(answer));
  assert.equal(answer.next?.removeWorktree, expectedRemove, JSON.stringify(answer));
  assert.doesNotMatch(answer.next.note, /[\r\n]/u);
  assert.ok(answer.next.note.includes(expectedUpdate));
  assert.ok(answer.next.note.includes(expectedRemove));

  // Neither main checkout nor worktree was modified by deliver.
  assert.equal(git(mainCheckout, ['rev-parse', 'HEAD']).trim(), world.base);
  assert.equal(existsSync(realWorktree), true);
});

test('V1.409(b): main-checkout delivery omits worktree removal, and unmerged/verified delivery omits cleanup', async (t) => {
  // Valid counterpart: delivering directly from a branch in the main checkout (no linked worktree).
  const { world, target, row, hostFor } = await setup(t);
  const mainCheckout = realpathSync.native(world.work);
  const exit = await deliverProject(hostFor([row]), target);
  const answer = world.last();
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  const printedMain = printedPath(mainCheckout, process.platform);
  assert.ok(printedMain);
  assert.equal(
    answer.next?.updateMain,
    `git -C ${printedMain} fetch origin refs/heads/main:refs/heads/main`,
  );
  assert.equal(answer.next?.removeWorktree, null);
  assert.doesNotMatch(answer.next.note, /[\r\n]/u);
  assert.doesNotMatch(answer.next.note, /worktree remove/u);

  // Refusal / non-merged counterpart: protected branch returns verified with next.merge/collect only.
  const at = await setup(t, 'pass', 'develop');
  at.remote.rules = pullRule('SQUASH');
  assert.equal(await deliver(at), EXIT.passed);
  const verified = at.world.last();
  assert.equal(verified.outcome, 'verified');
  assert.equal(verified.next?.updateMain, undefined);
  assert.equal(verified.next?.removeWorktree, undefined);
  assert.equal(typeof verified.next?.collect, 'string');
});

test('V1.409(b): buildPostMergeNext handles unsafe paths, spaces, bare repos, and non-main branches', () => {
  // Unsafe shell characters in path -> commands become null, note stays a single safe line.
  const unsafe = buildPostMergeNext(
    parseWorktreeList(
      'worktree /tmp/app$1\0HEAD 1111111\0branch refs/heads/main\0\0' +
        'worktree /tmp/wt!2\0HEAD 2222222\0branch refs/heads/feat\0\0',
    ),
    '/tmp/wt!2',
    'main',
    'linux',
  );
  assert.deepEqual(unsafe, {
    updateMain: null,
    removeWorktree: null,
    note: 'Your main checkout still sits behind origin/main and this worktree stays on disk (Temrax changed neither): update the main checkout and remove this worktree manually.',
  });

  // Bare repository + linked worktree with spaces, main checked out nowhere: the fetch updates its branch.
  const bare = buildPostMergeNext(
    parseWorktreeList(
      'worktree C:/work/my repo.git\0bare\0\0' +
        'worktree C:/work/wt one\0HEAD 2222222\0branch refs/heads/feat\0\0',
    ),
    'C:/work/wt one',
    'main',
    'win32',
  );
  assert.deepEqual(bare, {
    updateMain: 'git -C "C:/work/my repo.git" fetch origin refs/heads/main:refs/heads/main',
    removeWorktree: 'git -C "C:/work/my repo.git" worktree remove "C:/work/wt one"',
    note: 'Your local main branch still sits behind origin/main and this worktree stays on disk (Temrax changed neither): run `git -C "C:/work/my repo.git" fetch origin refs/heads/main:refs/heads/main` to update the branch, and `git -C "C:/work/my repo.git" worktree remove "C:/work/wt one"` to remove the worktree.',
  });

  // The same with a bare repository whose path no command can hold: words to do both by hand.
  const byHand = buildPostMergeNext(
    parseWorktreeList(
      'worktree /tmp/my!repo.git\0bare\0\0' +
        'worktree /tmp/wt\0HEAD 2222222\0branch refs/heads/feat\0\0',
    ),
    '/tmp/wt',
    'main',
    'linux',
  );
  assert.deepEqual(byHand, {
    updateMain: null,
    removeWorktree: null,
    note: 'Your local main branch still sits behind origin/main and this worktree stays on disk (Temrax changed neither): update the branch and remove this worktree manually.',
  });

  // Empty or unparseable worktree list returns null.
  assert.equal(buildPostMergeNext(parseWorktreeList(''), '/tmp/app', 'main', 'linux'), null);
});

test('a failure to list the worktrees after the merge leaves the merged answer without commands', async (t) => {
  const { world, service, row, hostFor } = await setup(t);
  const spawn = childProcess.spawnSync;
  let failed = 0;
  t.mock.method(childProcess, 'spawnSync', ((program: string, args: string[], options: object) => {
    if (service.advances().length === 0 || !args.includes('list') || !args.includes('worktree'))
      return spawn(program, args, options);
    failed++;
    return { status: 128, stdout: '' };
  }) as typeof spawn);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const host = hostFor([row]);
  const exit = await deliverProject(host, await project(host, world.work, gitPath()));
  const answer = world.last();
  assert.equal(failed, 1);
  assert.equal(exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'merged');
  assert.equal(answer.next, undefined, JSON.stringify(answer));
});

test('a backslash is part of a name outside Windows, so another worktree is never offered for removal', () => {
  const list = parseWorktreeList(
    'worktree /tmp/app\0HEAD 1111111\0branch refs/heads/main\0\0' +
      'worktree /tmp/wt/a/b\0HEAD 2222222\0branch refs/heads/one\0\0' +
      'worktree /tmp/wt/a\\b\0HEAD 3333333\0branch refs/heads/two\0\0',
  );
  for (const platform of ['linux', 'darwin'] as const) {
    assert.equal(buildPostMergeNext(list, '/tmp/wt/a\\b', 'main', platform)?.removeWorktree, null);
    assert.equal(
      buildPostMergeNext(list, '/tmp/wt/a/b', 'main', platform)?.removeWorktree,
      'git -C /tmp/app worktree remove /tmp/wt/a/b',
    );
  }
});

test('the update names the branch in full, also one whose own name starts with refs/heads', () => {
  for (const [holder, command] of [
    ['refs/heads/refs/heads/release', 'pull --ff-only origin refs/heads/refs/heads/release'],
    [
      'refs/heads/release',
      'fetch origin refs/heads/refs/heads/release:refs/heads/refs/heads/release',
    ],
  ]) {
    const list = parseWorktreeList(`worktree /tmp/app\0HEAD 1111111\0branch ${holder}\0\0`);
    const next = buildPostMergeNext(list, '/tmp/app', 'refs/heads/release', 'linux');
    assert.equal(next?.updateMain, `git -C /tmp/app ${command}`);
  }
});

test('a checkout that Git does not list is the main one and is not offered for removal', () => {
  const list = parseWorktreeList(
    'worktree /tmp/store/app.git\0HEAD 1111111\0branch refs/heads/feat\0\0',
  );
  const next = buildPostMergeNext(list, '/tmp/app', 'main', 'linux');
  assert.equal(next?.removeWorktree, null);
  assert.equal(next?.updateMain, 'git -C /tmp/app fetch origin refs/heads/main:refs/heads/main');
});

test('two folders that differ only in case are two worktrees, also on Windows', () => {
  const list = parseWorktreeList(
    'worktree C:/w/app\0HEAD 1111111\0branch refs/heads/main\0\0' +
      'worktree C:/w/Feature\0HEAD 2222222\0branch refs/heads/one\0\0' +
      'worktree C:/w/feature\0HEAD 3333333\0branch refs/heads/two\0\0',
  );
  assert.equal(
    buildPostMergeNext(list, 'C:/w/feature', 'main', 'win32')?.removeWorktree,
    'git -C C:/w/app worktree remove C:/w/feature',
  );
});

test('V1.409(c): bug report template already lists all seven diagnostic fields from CHANGELOG 1.6.0', () => {
  const bugForm = readFileSync(
    new URL('../../../.github/ISSUE_TEMPLATE/bug.yml', import.meta.url),
    'utf8',
  );
  for (const field of ['command', 'exit', 'outcome', 'stage', 'refusal', 'reason', 'message']) {
    assert.ok(bugForm.includes(`\`${field}\``), `missing field ${field}`);
  }
});
