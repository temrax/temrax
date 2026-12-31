// The merge commit the gate judges a platform pull request at: computed locally, never pushed, the
// same for the same base and head.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  addCheckout,
  LocalGitFailure,
  mergeCommit,
  recoverCheckouts,
  removeCheckout,
} from '../src/git.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';
import { answeredCall } from '../../verify/test/support/broken-input.ts';
import { environment, records } from './support/world.ts';

test('the merge commit has base and head as parents and the merge tree, and is the same each time', async (t) => {
  const world = records(t);
  const first = await mergeCommit(world.local, world.base, world.head);
  assert.ok('commit' in first);
  assert.equal(first.tree, world.merged);
  assert.equal(world.git(['rev-parse', `${first.commit}^{tree}`]), world.merged);
  assert.equal(
    world.git(['rev-list', '--parents', '-n', '1', first.commit]),
    `${first.commit} ${world.base} ${world.head}`,
  );
  // A fixed, invented identity and date.
  const header = world.git(['cat-file', 'commit', first.commit]);
  assert.match(header, /^author Temrax gate <gate@temrax\.invalid> 946684800 \+0000$/mu);
  assert.match(header, /^committer Temrax gate <gate@temrax\.invalid> 946684800 \+0000$/mu);
  assert.deepEqual(await mergeCommit(world.local, world.base, world.head), first);
  // No ref names it.
  assert.equal(world.git(['for-each-ref', '--points-at', first.commit]), '');
});

test('a conflict writes no commit; bad inputs and a missing commit fail', async (t) => {
  const world = records(t);
  assert.deepEqual(await mergeCommit(world.local, world.base, world.clash), { conflict: true });
  await assert.rejects(mergeCommit(world.local, 'x', world.head), LocalGitFailure);
  await assert.rejects(mergeCommit(world.local, world.base, '0'.repeat(40)), LocalGitFailure);
  await assert.rejects(
    mergeCommit({ repository: world.local.repository, git: 'git' }, world.base, world.head),
    LocalGitFailure,
  );
});

test('the settings of an ordinary project neither sign the merge commit nor resolve a conflict', async (t) => {
  const world = records(t);
  const plain = await mergeCommit(world.local, world.base, world.head);
  for (const [key, value] of HARMLESS) world.git(['config', key, value]);
  // The user has resolved this conflict once, and Git has recorded how.
  const work = join(world.root, 'work');
  world.git(['worktree', 'add', '--quiet', '--detach', work, world.base]);
  const own = (...args: readonly string[]) =>
    execFileSync(world.local.git, ['-c', 'commit.gpgSign=false', ...args], {
      ...{ cwd: work, env: environment, stdio: 'ignore' },
    });
  assert.throws(() => own('merge', '--quiet', world.clash));
  writeFileSync(join(work, 'b.txt'), 'both\n');
  own('commit', '--quiet', '-am', 'Resolved');
  const recorded = readdirSync(join(world.local.repository, 'rr-cache'), { recursive: true });
  assert.ok(
    recorded.some((name) => String(name).endsWith('postimage')),
    recorded.join(),
  );
  assert.deepEqual(await mergeCommit(world.local, world.base, world.clash), { conflict: true });
  // The same commit as without them, so neither its tree nor a signature differs.
  assert.deepEqual(await mergeCommit(world.local, world.base, world.head), plain);
});

test('local attributes or an own merge driver of the records repository are refused, not merged with', async (t) => {
  // A union rule would turn the conflict of base and clash into a clean merge.
  const attributes = records(t);
  mkdirSync(join(attributes.local.repository, 'info'), { recursive: true });
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), 'b.txt merge=union\n');
  await assert.rejects(
    mergeCommit(attributes.local, attributes.base, attributes.clash),
    LocalGitFailure,
  );
  // Any content counts, a line that only looks like a comment included; an empty file is none.
  const lookAlike = String.fromCharCode(0xa0) + '#b.txt merge=union\n';
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), lookAlike);
  await assert.rejects(
    mergeCommit(attributes.local, attributes.base, attributes.clash),
    LocalGitFailure,
  );
  writeFileSync(join(attributes.local.repository, 'info', 'attributes'), '');
  assert.deepEqual(await mergeCommit(attributes.local, attributes.base, attributes.clash), {
    conflict: true,
  });
  // A merge setting of the repository's own, a driver or the default driver, is refused.
  for (const [key, value] of [
    ['merge.ours.driver', 'true'],
    ['merge.default', 'union'],
  ] as const) {
    const driver = records(t);
    driver.git(['config', key, value]);
    await assert.rejects(
      mergeCommit(driver.local, driver.base, driver.clash),
      LocalGitFailure,
      key,
    );
  }
  // A global attributes file the repository names cannot change the merge: the fixed one wins.
  const settings = records(t);
  settings.git(['config', 'core.attributesFile', join(settings.root, 'attributes')]);
  writeFileSync(join(settings.root, 'attributes'), 'b.txt merge=union\n');
  assert.deepEqual(await mergeCommit(settings.local, settings.base, settings.clash), {
    conflict: true,
  });
});

test('a checkout is refused and taken away when Git gives no answer on its links', async (t) => {
  const world = records(t);
  const work = join(world.root, 'plain');
  const git = (...args: string[]) =>
    execFileSync(world.local.git, ['-C', work, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  mkdirSync(work);
  git('init', '--quiet', '--initial-branch', 'main');
  writeFileSync(join(work, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit', '--quiet', '-m', 'a');
  const head = git('rev-parse', 'HEAD');
  // Only this question gets another answer, every other call reaches Git.
  const asked = answeredCall(t, (args) => args.at(-1) === 'core.symlinks');
  // 1 is a setting that nobody made and 128 one that is no boolean, as confirmation reads them.
  for (const [code, stands] of [
    [1, true],
    [128, true],
    [3, false],
  ] as const) {
    asked.answer(code);
    const folder = join(world.root, `checkout-${code}`);
    const local = { repository: work, git: world.local.git };
    if (stands) {
      await addCheckout(local, head, folder);
      assert.equal(readFileSync(join(folder, 'a.txt'), 'utf8'), 'a\n');
      await removeCheckout(local, folder);
    } else await assert.rejects(addCheckout(local, head, folder), LocalGitFailure);
    assert.equal(existsSync(folder), false);
    assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gmu)!.length, 1);
    assert.equal(asked.count(), 1, String(code));
  }
});

test(
  'Windows recovery recognizes a second spelling of the same home only',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const world = records(t);
    const parent = (home: string) =>
      join(world.root, home, '.temrax', 'state', 'gate', 'checkouts');
    const own = parent('Home');
    const other = parent('Other');
    for (const folder of [own, other]) {
      mkdirSync(folder, { recursive: true });
      const checkout = join(folder, 'merge-abc123');
      await addCheckout(world.local, world.head, checkout);
      rmSync(checkout, { recursive: true });
    }
    if (!existsSync(parent('HOME'))) return t.skip('case-sensitive directory');
    await recoverCheckouts(world.local, parent('HOME'));
    const list = world.git(['worktree', 'list', '--porcelain']);
    assert.doesNotMatch(list, /Home\/\.temrax\/state\/gate\/checkouts\/merge-abc123/iu);
    assert.match(list, /Other\/\.temrax\/state\/gate\/checkouts\/merge-abc123/iu);
  },
);

test('recovery through a linked home removes only the abandoned entry of its real parent', async (t) => {
  const world = records(t);
  const home = join(world.root, 'home');
  const alias = join(world.root, 'linked');
  const parent = (root: string) => join(root, '.temrax', 'state', 'verify', 'confirm');
  mkdirSync(parent(home), { recursive: true });
  symlinkSync(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const folder = join(parent(home), 'merge-abc123');
  await addCheckout(world.local, world.head, folder);
  rmSync(folder, { recursive: true });
  const unrelated = join(world.root, 'merge-abc123');
  await addCheckout(world.local, world.head, unrelated);
  rmSync(unrelated, { recursive: true });
  await recoverCheckouts(world.local, parent(alias));
  const list = world.git(['worktree', 'list', '--porcelain']);
  assert.doesNotMatch(list, /confirm\/merge-abc123/u);
  assert.equal(list.match(/\/merge-abc123$/gmu)?.length, 1);
});

test('a busy checkout still blocks delivery when Git cannot remove it', async (t) => {
  const world = records(t);
  const folder = join(world.root, 'busy');
  await addCheckout(world.local, world.head, folder);
  world.git(['worktree', 'lock', folder]);
  const busy = Object.assign(new Error('directory in use'), { code: 'EBUSY' });
  const remove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (path === folder) throw busy;
    remove(path, options);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(removeCheckout(world.local, folder), (error) => error === busy);
    assert.ok(existsSync(folder));
  } finally {
    fs.rmSync = remove;
    syncBuiltinESMExports();
  }
  await removeCheckout(world.local, folder);
  assert.equal(existsSync(folder), false);
  assert.equal(world.git(['worktree', 'list', '--porcelain']).match(/^worktree /gmu)!.length, 1);
});

test('addCheckout follows user global core.symlinks setting (true and false) when nothing is set locally', async (t) => {
  const world = records(t);
  const work = join(world.root, 'src-repo');
  mkdirSync(work, { recursive: true });
  execFileSync(world.local.git, ['init', '--quiet', '--initial-branch', 'main', work], {
    stdio: 'pipe',
  });
  mkdirSync(join(work, 'pkg', 'brew'), { recursive: true });
  writeFileSync(join(work, 'pkg', 'brew', 'formula.rb'), 'ok\n');
  const blob = execFileSync(world.local.git, ['-C', work, 'hash-object', '-w', '--stdin'], {
    input: 'pkg/brew',
    encoding: 'utf8',
  }).trim();
  execFileSync(world.local.git, ['-C', work, 'add', 'pkg/brew/formula.rb'], { stdio: 'pipe' });
  execFileSync(
    world.local.git,
    ['-C', work, 'update-index', '--add', '--cacheinfo', `120000,${blob},HomebrewFormula`],
    { stdio: 'pipe' },
  );
  execFileSync(
    world.local.git,
    ['-C', work, '-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'link'],
    { stdio: 'pipe' },
  );
  const head = execFileSync(world.local.git, ['-C', work, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  // Ensure core.symlinks is absent from local `.git/config`.
  try {
    execFileSync(
      world.local.git,
      ['-C', work, 'config', '--local', '--unset-all', 'core.symlinks'],
      {
        stdio: 'pipe',
      },
    );
  } catch {
    // Already unset locally.
  }

  const saved = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_SYSTEM: process.env.GIT_CONFIG_SYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_CONFIG_SYSTEM;
  const globalCfg = join(world.root, 'user.gitconfig');
  process.env.GIT_CONFIG_GLOBAL = globalCfg;

  const ownConfig = readFileSync(join(work, '.git', 'config'), 'utf8');
  const worktrees = () =>
    execFileSync(world.local.git, ['-C', work, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
    }).match(/^worktree /gmu)!.length;

  // 1) core.symlinks = false only in user global config -> addCheckout writes text stub.
  writeFileSync(globalCfg, '[core]\n\tsymlinks = false\n');
  const wtFalse = join(world.root, 'wt-false');
  await addCheckout({ repository: work, git: world.local.git }, head, wtFalse);
  try {
    const st = lstatSync(join(wtFalse, 'HomebrewFormula'));
    assert.equal(st.isFile(), true);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(readFileSync(join(wtFalse, 'HomebrewFormula'), 'utf8'), 'pkg/brew');
  } finally {
    await removeCheckout({ repository: work, git: world.local.git }, wtFalse);
  }

  // 2) core.symlinks = true only in user global config -> addCheckout writes a real symlink
  // whenever the host can create symbolic links (all POSIX hosts and Windows with Developer Mode).
  let canMakeSymlink = process.platform !== 'win32';
  if (!canMakeSymlink) {
    const probe = join(world.root, 'sym-probe');
    try {
      symlinkSync(join(work, 'pkg', 'brew'), probe, 'dir');
      canMakeSymlink = true;
      rmSync(probe);
    } catch {
      assert.ok(!process.env.CI, 'the runner of CI can make links');
      canMakeSymlink = false;
    }
  }
  if (canMakeSymlink) {
    writeFileSync(globalCfg, '[core]\n\tsymlinks = true\n');
    const wtTrue = join(world.root, 'wt-true');
    await addCheckout({ repository: work, git: world.local.git }, head, wtTrue);
    try {
      const st = lstatSync(join(wtTrue, 'HomebrewFormula'));
      assert.equal(st.isSymbolicLink(), true);
    } finally {
      await removeCheckout({ repository: work, git: world.local.git }, wtTrue);
    }
  }
  assert.equal(existsSync(wtFalse), false);
  assert.equal(worktrees(), 1);
  assert.equal(readFileSync(join(work, '.git', 'config'), 'utf8'), ownConfig);
});
