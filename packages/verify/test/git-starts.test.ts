// The Git processes verification starts, counted: the binding check before and after a dispatch
// and the read of a stored record. The counter is in support/git-starts.ts. On Windows a Git start costs tens of milliseconds, so
// these counts are product cost; the same checks still run at the same moments (execution tests
// and the claim 3 and 18 oracles).
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  canonicalText,
  executePlan,
  gitMarkerStore,
  indexJournals,
  readApproval,
  readStoredRecord,
  recordDigest,
} from '../src/index.ts';
import {
  checkSubmodules,
  commitIndex,
  workingTreeDifference,
  type GitRepository,
} from '../src/git.ts';
import { approvalOf, toyWorld } from './support/approved.ts';
import { earlierRuns } from './support/earlier-runs.ts';
import { executionWorld } from './support/execution.ts';
import { allGreen, executed } from './support/execution-cases.ts';
import { countGitStarts, subcommands, type GitStart } from './support/git-starts.ts';
import { gitExecutable } from './support/world.ts';

const marker = canonicalText({
  schemaVersion: 1,
  kind: 'marker',
  revision: 1,
  lastGreen: null,
  running: null,
  updatedAt: '2026-12-04T10:00:00Z',
});

// Each moment of the check starts by resolving `HEAD`.
const resolvesHead = (start: GitStart) =>
  start.args[0] === 'rev-parse' && start.args.includes('HEAD^{commit}');

const beforeDispatch = [
  'rev-parse',
  // The tree names the submodules and is what the staged entries are compared with.
  'ls-tree',
  // The staged entries, with the untracked files and folders beside them.
  'ls-files',
  // Every untracked file, then every untracked entry with no ignore rule applied.
  'ls-files',
  'ls-files',
  // Listed again after the stale outputs are removed, for the inputs right before the command.
  'ls-files',
];
// An index of version 4 is not asked for its entries: Git compares it, and lists beside a fresh one.
const beforeDispatchWithFreshIndex = [
  'rev-parse',
  'ls-tree',
  'diff-index',
  'read-tree',
  'ls-files',
  'ls-files',
  'ls-files',
  'ls-files',
];

for (const [version, before, perDispatch] of [
  [2, beforeDispatch, 11],
  [4, beforeDispatchWithFreshIndex, 15],
] as const)
  test(`a dispatch starts ${perDispatch} Git processes with an index of version ${version} (was 17)`, async (t) => {
    const world = await executionWorld(t);
    world.world.toy.run('update-index', '--index-version', String(version));
    const { result, starts } = await countGitStarts(
      world.world.toy.git,
      () => executePlan(world.input(allGreen)),
      () => world.witnessed.length,
    );
    assert.equal(executed(result).verdict, 'passed');
    assert.equal(world.witnessed.length, 3);
    // The run's start, then for each dispatch the check before and the check after its command.
    const moments: GitStart[][] = [];
    for (const start of starts) {
      if (resolvesHead(start) || moments.length === 0) moments.push([]);
      moments.at(-1)!.push(start);
    }
    assert.equal(moments.length, 1 + 2 * 3, subcommands(starts).join(' '));
    // The start keeps the very tree listing that it has compared with the disk.
    assert.equal(subcommands(moments[0]!).filter((name) => name === 'ls-tree').length, 1);
    const after = before.slice(0, -1);
    const indexes = new Set<string>();
    for (let dispatch = 1; dispatch <= 3; dispatch += 1) {
      const checks = [moments[2 * dispatch - 1]!, moments[2 * dispatch]!];
      assert.deepEqual(checks.map(subcommands), [before, after]);
      assert.equal(checks.flat().length, perDispatch);
      assert.ok(checks[0]!.every((start) => start.commands === dispatch - 1));
      assert.ok(checks[1]!.every((start) => start.commands === dispatch));
      if (version === 2) {
        assert.ok(checks.flat().every((start) => start.index === null));
        // Each listing that has no index of its own shows again what the checkout's index holds.
        const listings = checks.flat().filter((start) => start.args[0] === 'ls-files');
        assert.ok(listings.every((start) => start.args.includes('--stage')));
        continue;
      }
      // One temporary index per moment: read once from the bound commit, then every listing uses it.
      const own = checks.map((check) => {
        const named = check.filter((start) => start.index !== null);
        assert.deepEqual(subcommands(named), [
          'read-tree',
          ...Array(named.length - 1).fill('ls-files'),
        ]);
        assert.equal(new Set(named.map((start) => start.index)).size, 1);
        return named[0]!.index!;
      });
      assert.notEqual(own[0], own[1]);
      for (const index of own) indexes.add(index);
    }
    assert.equal(indexes.size, version === 2 ? 0 : 6);
    // Every temporary index is gone once its moment is over.
    for (const index of indexes) assert.equal(existsSync(dirname(index)), false);
  });

test('the check of a clean working tree starts these Git commands and no other', async (t) => {
  const { toy } = await toyWorld(t);
  const head = toy.run('rev-parse', 'HEAD');
  // Then with a folder that a rule of the commit ignores whole.
  for (const isIgnoredFolder of [false, true]) {
    if (isIgnoredFolder) toy.write({ 'toy-build-output/deep/notes.txt': 'x\n' });
    const { result, starts } = await countGitStarts(toy.git, () =>
      workingTreeDifference(toy, head),
    );
    assert.equal(result, null);
    assert.deepEqual(subcommands(starts).sort(), ['ls-tree', 'ls-files'].sort());
  }
  // What is clean only since folders without a file and with ignored ones alone pass costs up to two more.
  for (const [path, most] of [
    ['toy/static', 3],
    ['toy/cache/a.pyc', 4],
  ] as const) {
    const { toy, head } = await toyWorld(t, {
      baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
    });
    if (path.endsWith('.pyc')) toy.write({ [path]: 'x' });
    else mkdirSync(join(toy.repository, path));
    const { result, starts } = await countGitStarts(toy.git, () =>
      workingTreeDifference(toy, head),
    );
    assert.equal(result, null, path);
    assert.equal(starts.length, most, subcommands(starts).join());
  }
});

test('a record read starts 4 Git processes (was 7)', async (t) => {
  const world = await toyWorld(t);
  const digest = recordDigest(approvalOf(world.scaffold));
  const store = { ...world.store };
  const first = await countGitStarts(world.toy.git, () => readApproval(store, digest));
  const again = await countGitStarts(world.toy.git, () =>
    readStoredRecord(store, recordDigest(world.plan), 'base-plan'),
  );
  assert.deepEqual(first.result, approvalOf(world.scaffold));
  assert.deepEqual(again.result, world.plan);
  const read = ['for-each-ref', 'ls-tree', 'cat-file', 'cat-file'];
  assert.deepEqual(subcommands(first.starts), read);
  assert.deepEqual(subcommands(again.starts), read);
  // The entries' types in one batch, then the record's type and bytes together.
  assert.match(again.starts[2]!.args[1]!, /^--batch-check=/u);
  assert.deepEqual(again.starts[3]!.args, ['cat-file', '--batch']);
  // A ref the listing does not name is asked for as a symbolic ref before it counts as absent.
  const absent = { ...world.store, ref: 'refs/temrax/none' };
  const none = await countGitStarts(world.toy.git, () => readApproval(absent, digest));
  assert.equal(none.result, null);
  assert.deepEqual(subcommands(none.starts), ['for-each-ref', 'symbolic-ref']);
});

test('the plans of 5 earlier runs start as many Git processes as the plan of 1 (was 4 for each)', async (t) => {
  const readings: unknown[] = [];
  for (const versions of [[1], [1, 2, 3, 4, 5]]) {
    const world = await toyWorld(t);
    const { evidence, journal } = await earlierRuns(t, world, versions.length);
    const { result, starts } = await countGitStarts(world.toy.git, () =>
      indexJournals(journal, '', evidence, { ...world.store }),
    );
    assert.deepEqual(
      result?.map((entry) => entry.adapter.version),
      versions,
    );
    assert.equal(starts.length, 4);
    readings.push(subcommands(starts));
  }
  assert.deepEqual(readings[1], readings[0]);
});

test('a marker read starts 3 Git processes (was 7)', async (t) => {
  const world = await toyWorld(t);
  const markers = gitMarkerStore({ ...world.store, ref: 'refs/temrax/marker' });
  assert.equal(await markers.compareAndSet(null, marker), true);
  const read = await countGitStarts(world.toy.git, () => markers.read());
  assert.equal(read.result, marker);
  assert.deepEqual(subcommands(read.starts), ['for-each-ref', 'ls-tree', 'cat-file']);
});

test('tree check with 1 and 50 tracked links starts identical Git sequences and zero hash-object --stdin', async (t) => {
  const hasStdinHash = (starts: readonly GitStart[]) =>
    starts.some(
      (start) =>
        start.args[0] === 'hash-object' &&
        start.args.includes('--stdin') &&
        !start.args.includes('--stdin-paths'),
    );
  /** No start names a link, its target or its object, neither as an argument nor on its input. */
  const carriesNoLink = (starts: readonly GitStart[], blob: string) =>
    starts.every(({ args, asked }) =>
      [...args, ...asked].every(
        (word) => !['link-', 'target.txt', blob].some((part) => word.includes(part)),
      ),
    );

  // Stubs under core.symlinks=false on every platform.
  {
    const world = await toyWorld(t);
    world.toy.run('config', 'core.symlinks', 'false');
    const blob = world.toy.feed('target.txt', 'hash-object', '-w', '--stdin');
    const measure = async (count: number) => {
      for (let i = 0; i < count; i++) {
        const name = `stubs/link-${i}.txt`;
        world.toy.run('update-index', '--add', '--cacheinfo', `120000,${blob},${name}`);
        world.toy.write({ [name]: 'target.txt' });
      }
      world.toy.run(
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        `Stubs ${count}`,
      );
      const head = world.toy.run('rev-parse', 'HEAD');
      const run = await countGitStarts(world.toy.git, () => workingTreeDifference(world.toy, head));
      assert.equal(run.result, null);
      assert.equal(hasStdinHash(run.starts), false);
      assert.ok(carriesNoLink(run.starts, blob));
      const settings = run.starts.filter(
        ({ args }) => args[0] === 'config' && args.includes('--get'),
      );
      asked.push(settings.map(({ args }) => args.at(-1)!));
      return subcommands(run.starts).sort();
    };
    const asked: string[][] = [];
    const none = await measure(0);
    const one = await measure(1);
    const fifty = await measure(50);
    assert.ok(one.includes('ls-tree'), one.join());
    assert.deepEqual(fifty, one);
    // One question more, whether links lie as plain files here.
    assert.deepEqual(one, [...none, 'config'].sort());
    assert.deepEqual(asked, [[], ['core.symlinks'], ['core.symlinks']]);
  }

  // Real symbolic links wherever the host can make them, as every runner of CI can.
  {
    const world = await toyWorld(t);
    try {
      symlinkSync('target.txt', join(dirname(world.toy.repository), 'probe'), 'file');
    } catch {
      assert.ok(!process.env.CI, 'the runner of CI can make links');
      t.diagnostic('without the half with real links: this host refuses to make one');
      return;
    }
    world.toy.run('config', 'core.symlinks', 'true');
    const blob = world.toy.feed('target.txt', 'hash-object', '--stdin');
    let created = 0;
    const measure = async (count: number) => {
      for (let i = created; i < count; i++) {
        const rel = `real-links/link-${i}.txt`;
        mkdirSync(join(world.toy.repository, 'real-links'), { recursive: true });
        symlinkSync('target.txt', join(world.toy.repository, rel), 'file');
        world.toy.run('add', rel);
      }
      created = count;
      world.toy.run(
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        `Real ${count}`,
      );
      const head = world.toy.run('rev-parse', 'HEAD');
      const run = await countGitStarts(world.toy.git, () => workingTreeDifference(world.toy, head));
      assert.equal(run.result, null);
      assert.equal(hasStdinHash(run.starts), false);
      assert.ok(carriesNoLink(run.starts, blob));
      return subcommands(run.starts).sort();
    };
    const none = await measure(0);
    const one = await measure(1);
    const fifty = await measure(50);
    assert.deepEqual(one, none);
    assert.deepEqual(fifty, one);
  }
});

function gitSync(git: string, cwd: string, args: readonly string[]): string {
  return execFileSync(git, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  }).trim();
}

function makeSubmoduleFixture(t: TestContext, fileCount: number) {
  const git = gitExecutable;
  const root = mkdtempSync(join(tmpdir(), `temrax-submodule-batch-${fileCount}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const sub = join(repo, 'library');
  mkdirSync(sub, { recursive: true });
  gitSync(git, repo, ['init', '-q', '-b', 'main']);
  gitSync(git, repo, ['config', 'core.autocrlf', 'false']);
  gitSync(git, sub, ['init', '-q', '-b', 'main']);
  gitSync(git, sub, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(sub, 'src'), { recursive: true });
  writeFileSync(join(sub, 'src', 'nested.txt'), 'nested\n');
  for (let i = 0; i < fileCount; i++) {
    writeFileSync(join(sub, `file-${String(i).padStart(3, '0')}.txt`), `body-${i}\n`);
  }
  gitSync(git, sub, ['add', '.']);
  gitSync(git, sub, ['commit', '-qm', 'Seed submodule']);
  const subHead = gitSync(git, sub, ['rev-parse', 'HEAD']);
  writeFileSync(
    join(repo, '.gitmodules'),
    '[submodule "library"]\n\tpath = library\n\turl = https://example.invalid/library.git\n',
  );
  gitSync(git, repo, ['add', 'library', '.gitmodules']);
  gitSync(git, repo, ['commit', '-qm', 'Pin submodule']);
  gitSync(git, repo, ['submodule', 'absorbgitdirs', '--', 'library']);
  gitSync(git, repo, ['submodule', 'init', '--', 'library']);
  const base = gitSync(git, repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(repo, 'app.txt'), 'app v2\n');
  gitSync(git, repo, ['add', 'app.txt']);
  gitSync(git, repo, ['commit', '-qm', 'Change app']);
  const head = gitSync(git, repo, ['rev-parse', 'HEAD']);
  const store = gitSync(git, sub, ['rev-parse', '--absolute-git-dir']);
  return { git, root, repo, sub, store, base, head, subHead };
}

async function runCheckpoint(target: GitRepository, head: string) {
  const index = commitIndex(target, head);
  try {
    const diff = await index.difference();
    if (diff !== null) return diff;
    await index.untrackedFiles(true);
    await index.untrackedEntries();
    return null;
  } finally {
    await index.close();
  }
}

test('submodule checks keep equal Git starts for 1 vs 100 files and read blobs once per command', async (t) => {
  const measure = async (fileCount: number) => {
    const f = makeSubmoduleFixture(t, fileCount);
    const target: GitRepository = { repository: f.repo, git: f.git };
    const direct = await countGitStarts(f.git, async () => {
      const check = await checkSubmodules(target, f.head, f.base);
      assert.equal(check.issue, null, JSON.stringify(check));
      for (let step = 0; step < 4; step++) {
        assert.equal(await runCheckpoint(target, f.head), null);
      }
    });
    // A second command uses a fresh GitRepository instance and verifies blobs anew.
    const freshCommand = await countGitStarts(f.git, async () => {
      assert.equal(await runCheckpoint({ repository: f.repo, git: f.git }, f.head), null);
    });
    // Private copy creation reads and hashes each submodule blob once (not twice).
    const copyDir = join(f.root, 'copy');
    gitSync(f.git, f.repo, [
      '-c',
      'core.autocrlf=false',
      'worktree',
      'add',
      '--detach',
      copyDir,
      f.head,
    ]);
    const copyOut = await countGitStarts(f.git, async () => {
      const out = await checkSubmodules({ repository: f.repo, git: f.git }, f.head, f.base, {
        output: copyDir,
      });
      assert.equal(out.issue, null, JSON.stringify(out));
    });
    assert.equal(readFileSync(join(copyDir, 'library', 'file-000.txt'), 'utf8'), 'body-0\n');
    const copyTarget: GitRepository = { repository: copyDir, git: f.git, moduleSource: f.repo };
    const copySteps = await countGitStarts(f.git, async () => {
      const check = await checkSubmodules(copyTarget, f.head, f.base);
      assert.equal(check.issue, null, JSON.stringify(check));
      for (let step = 0; step < 4; step++) {
        assert.equal(await runCheckpoint(copyTarget, f.head), null);
      }
    });
    return {
      directCmds: subcommands(direct.starts).sort(),
      directCatFile: direct.starts.filter((s) => s.args[0] === 'cat-file').length,
      freshCatFile: freshCommand.starts.filter((s) => s.args[0] === 'cat-file').length,
      copyOutCmds: subcommands(copyOut.starts).sort(),
      copyOutCatFile: copyOut.starts.filter((s) => s.args[0] === 'cat-file').length,
      copyStepsCmds: subcommands(copySteps.starts).sort(),
      copyStepsCatFile: copySteps.starts.filter((s) => s.args[0] === 'cat-file').length,
    };
  };

  const small = await measure(1);
  const large = await measure(100);

  assert.deepEqual(large.directCmds, small.directCmds);
  assert.equal(small.directCatFile, 2);
  assert.equal(large.directCatFile, 2);
  assert.equal(small.freshCatFile, 2);
  assert.equal(large.freshCatFile, 2);

  assert.deepEqual(large.copyOutCmds, small.copyOutCmds);
  assert.equal(small.copyOutCatFile, 2);
  assert.equal(large.copyOutCatFile, 2);

  assert.deepEqual(large.copyStepsCmds, small.copyStepsCmds);
  // The index of a submodule, also of its private copy, answers for itself.
  for (const commands of [small.directCmds, small.copyOutCmds, small.copyStepsCmds])
    assert.ok(!commands.includes('diff-index') && !commands.includes('read-tree'), commands.join());
  assert.equal(small.copyStepsCatFile, 2);
  assert.equal(large.copyStepsCatFile, 2);
});

test('in-between working-tree, index, HEAD, config, copy and object-store changes still refuse', async (t) => {
  const f = makeSubmoduleFixture(t, 3);
  const target: GitRepository = { repository: f.repo, git: f.git };
  assert.equal((await checkSubmodules(target, f.head, f.base)).issue, null);
  assert.equal(await runCheckpoint(target, f.head), null);

  // 1. Tracked file modified in submodule between steps.
  const tracked = join(f.sub, 'file-001.txt');
  writeFileSync(tracked, 'tampered\n');
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  writeFileSync(tracked, 'body-1\n');
  assert.equal(await runCheckpoint(target, f.head), null);

  // 2. Untracked file added in submodule between steps.
  const extra = join(f.sub, 'stray.txt');
  writeFileSync(extra, 'untracked\n');
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  unlinkSync(extra);
  assert.equal(await runCheckpoint(target, f.head), null);

  // 3. Staged index change in submodule between steps.
  writeFileSync(tracked, 'staged\n');
  gitSync(f.git, f.sub, ['add', 'file-001.txt']);
  writeFileSync(tracked, 'body-1\n');
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  gitSync(f.git, f.sub, ['reset', '-q', '--', 'file-001.txt']);
  assert.equal(await runCheckpoint(target, f.head), null);

  // 4. Submodule HEAD moved between steps.
  gitSync(f.git, f.sub, ['commit', '--allow-empty', '-qm', 'Move HEAD']);
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  gitSync(f.git, f.sub, ['reset', '--hard', '-q', f.subHead]);
  assert.equal(await runCheckpoint(target, f.head), null);

  // 5. Untrusted local Git setting added to submodule between steps.
  gitSync(f.git, f.sub, ['config', 'core.pager', 'cat']);
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  gitSync(f.git, f.sub, ['config', '--unset', 'core.pager']);
  assert.equal(await runCheckpoint(target, f.head), null);

  // 5b. Nested .git repo (with non-inert setting) inside a tracked source subfolder must refuse.
  const nestedSrc = join(f.sub, 'src');
  gitSync(f.git, nestedSrc, ['init', '-q', '-b', 'main']);
  gitSync(f.git, nestedSrc, ['config', 'core.pager', 'cat']);
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  assert.deepEqual((await checkSubmodules(target, f.head, f.base)).issue?.submodules, ['library']);
  rmSync(join(nestedSrc, '.git'), { recursive: true, force: true });
  assert.equal(await runCheckpoint(target, f.head), null);

  // 6. Object-store changes between steps: corrupted/deleted loose blob, symlink/junction/non-regular
  // entry (all refused), and a valid repack (re-verifies blobs once, then resumes reuse).
  const blobOid = gitSync(f.git, f.sub, ['rev-parse', 'HEAD:file-002.txt']);
  const loosePath = join(f.store, 'objects', blobOid.slice(0, 2), blobOid.slice(2));
  const originalBytes = readFileSync(loosePath);
  chmodSync(loosePath, 0o644);
  writeFileSync(loosePath, Buffer.alloc(originalBytes.length + 1, 0xff));
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  assert.deepEqual((await checkSubmodules(target, f.head, f.base)).issue?.submodules, ['library']);
  unlinkSync(loosePath);
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  assert.deepEqual((await checkSubmodules(target, f.head, f.base)).issue?.submodules, ['library']);
  writeFileSync(loosePath, originalBytes);
  assert.equal(await runCheckpoint(target, f.head), null);

  // Symlink / junction introduced inside <store>/objects between steps must refuse.
  const externalDir = join(f.root, 'outside-store');
  mkdirSync(externalDir);
  const storeLink = join(f.store, 'objects', 'linked-bucket');
  symlinkSync(externalDir, storeLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
  assert.deepEqual((await checkSubmodules(target, f.head, f.base)).issue?.submodules, ['library']);
  rmSync(storeLink, { recursive: true, force: true });
  assert.equal(await runCheckpoint(target, f.head), null);

  // On POSIX, a non-regular entry (FIFO) inside <store>/objects must also refuse.
  if (process.platform !== 'win32') {
    const fifoPath = join(f.store, 'objects', 'pipe-entry');
    execFileSync('mkfifo', [fifoPath]);
    assert.equal(await runCheckpoint(target, f.head), 'dirty_tree');
    assert.deepEqual((await checkSubmodules(target, f.head, f.base)).issue?.submodules, [
      'library',
    ]);
    unlinkSync(fifoPath);
    assert.equal(await runCheckpoint(target, f.head), null);
  }

  // Valid repack changes the object-store stamp: blobs re-verify once, then reuse resumes.
  gitSync(f.git, f.sub, ['repack', '-ad', '-q']);
  const afterRepack = await countGitStarts(f.git, () => runCheckpoint(target, f.head));
  assert.equal(afterRepack.result, null);
  assert.equal(
    afterRepack.starts.filter((s) => s.args[0] === 'cat-file').length,
    2,
    'valid repack must re-verify submodule blobs',
  );
  const afterReuse = await countGitStarts(f.git, () => runCheckpoint(target, f.head));
  assert.equal(afterReuse.result, null);
  assert.equal(
    afterReuse.starts.filter((s) => s.args[0] === 'cat-file').length,
    0,
    'reuse must resume after repacked store is verified',
  );

  // 7. Private copy mutations between steps (file edit or introduced .git state) are caught
  // even when the source submodule stays clean.
  const copyDir = join(f.root, 'copy');
  gitSync(f.git, f.repo, [
    '-c',
    'core.autocrlf=false',
    'worktree',
    'add',
    '--detach',
    copyDir,
    f.head,
  ]);
  assert.equal((await checkSubmodules(target, f.head, f.base, { output: copyDir })).issue, null);
  const copyTarget: GitRepository = { repository: copyDir, git: f.git, moduleSource: f.repo };
  assert.equal((await checkSubmodules(copyTarget, f.head, f.base)).issue, null);
  assert.equal(await runCheckpoint(copyTarget, f.head), null);
  const copyFile = join(copyDir, 'library', 'file-000.txt');
  writeFileSync(copyFile, 'edited in copy\n');
  assert.equal(await runCheckpoint(copyTarget, f.head), 'dirty_tree');
  writeFileSync(copyFile, 'body-0\n');
  assert.equal(await runCheckpoint(copyTarget, f.head), null);

  // Initializing a .git repo (with non-inert setting) inside the copied submodule must refuse.
  const copySub = join(copyDir, 'library');
  gitSync(f.git, copySub, ['init', '-q', '-b', 'main']);
  gitSync(f.git, copySub, ['config', 'core.pager', 'cat']);
  assert.equal(await runCheckpoint(copyTarget, f.head), 'dirty_tree');
  assert.deepEqual((await checkSubmodules(copyTarget, f.head, f.base)).issue?.submodules, [
    'library',
  ]);
  rmSync(join(copySub, '.git'), { recursive: true, force: true });
  assert.equal(await runCheckpoint(copyTarget, f.head), null);

  // A gitfile (.git file) introduced inside the copied submodule must also refuse.
  writeFileSync(join(copySub, '.git'), `gitdir: ${f.store}\n`);
  assert.equal(await runCheckpoint(copyTarget, f.head), 'dirty_tree');
  unlinkSync(join(copySub, '.git'));
  assert.equal(await runCheckpoint(copyTarget, f.head), null);
});

test('deduplicated blob checks still validate each file mode including non-portable symlinks', async (t) => {
  for (const [linkTarget, shouldPass] of [
    ['inside.txt', true],
    ['../outside.txt', false],
  ] as const) {
    const git = gitExecutable;
    const root = mkdtempSync(join(tmpdir(), 'temrax-submodule-dup-oid-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    const sub = join(repo, 'library');
    mkdirSync(sub, { recursive: true });
    gitSync(git, repo, ['init', '-q', '-b', 'main']);
    gitSync(git, repo, ['config', 'core.autocrlf', 'false']);
    gitSync(git, sub, ['init', '-q', '-b', 'main']);
    gitSync(git, sub, ['config', 'core.autocrlf', 'false']);
    gitSync(git, sub, ['config', 'core.symlinks', 'false']);
    writeFileSync(join(sub, 'a-plain.txt'), linkTarget);
    gitSync(git, sub, ['add', 'a-plain.txt']);
    const oid = gitSync(git, sub, ['hash-object', 'a-plain.txt']);
    // Same blob OID stored both as a regular file and as a 120000 symlink.
    gitSync(git, sub, ['update-index', '--add', '--cacheinfo', `120000,${oid},z-link`]);
    writeFileSync(join(sub, 'z-link'), linkTarget);
    gitSync(git, sub, ['commit', '-qm', 'Mixed mode shared blob']);
    writeFileSync(
      join(repo, '.gitmodules'),
      '[submodule "library"]\n\tpath = library\n\turl = https://example.invalid/library.git\n',
    );
    gitSync(git, repo, ['add', 'library', '.gitmodules']);
    gitSync(git, repo, ['commit', '-qm', 'Pin mixed-mode submodule']);
    gitSync(git, repo, ['submodule', 'absorbgitdirs', '--', 'library']);
    gitSync(git, repo, ['submodule', 'init', '--', 'library']);
    const head = gitSync(git, repo, ['rev-parse', 'HEAD']);
    const target: GitRepository = { repository: repo, git };
    const result = await checkSubmodules(target, head, head);
    if (shouldPass) {
      assert.equal(result.issue, null, JSON.stringify(result));
    } else {
      assert.deepEqual(result.issue?.submodules, ['library']);
      assert.match(result.issue!.hint, /stay in the submodule/u);
    }
  }

  // Unsupported mode (100664) sharing an already-checked 100644 blob OID must refuse.
  {
    const git = gitExecutable;
    const root = mkdtempSync(join(tmpdir(), 'temrax-submodule-bad-mode-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    const sub = join(repo, 'library');
    mkdirSync(sub, { recursive: true });
    gitSync(git, repo, ['init', '-q', '-b', 'main']);
    gitSync(git, repo, ['config', 'core.autocrlf', 'false']);
    gitSync(git, sub, ['init', '-q', '-b', 'main']);
    gitSync(git, sub, ['config', 'core.autocrlf', 'false']);
    writeFileSync(join(sub, 'a-plain.txt'), 'shared content\n');
    writeFileSync(join(sub, 'z-weird.txt'), 'shared content\n');
    gitSync(git, sub, ['add', 'a-plain.txt', 'z-weird.txt']);
    gitSync(git, sub, ['commit', '-qm', 'Shared blob files']);
    const subHead = gitSync(git, sub, ['rev-parse', 'HEAD']);
    const blobOid = gitSync(git, sub, ['rev-parse', 'HEAD:a-plain.txt']);
    writeFileSync(
      join(repo, '.gitmodules'),
      '[submodule "library"]\n\tpath = library\n\turl = https://example.invalid/library.git\n',
    );
    gitSync(git, repo, ['add', 'library', '.gitmodules']);
    gitSync(git, repo, ['commit', '-qm', 'Pin shared-blob submodule']);
    gitSync(git, repo, ['submodule', 'absorbgitdirs', '--', 'library']);
    gitSync(git, repo, ['submodule', 'init', '--', 'library']);
    const head = gitSync(git, repo, ['rev-parse', 'HEAD']);
    // Clean twin with both entries at 100644 passes.
    assert.equal((await checkSubmodules({ repository: repo, git }, head, head)).issue, null);
    // Rewriting z-weird.txt's tree mode to unsupported 100664 while sharing blobOid must refuse.
    const targetObj = childProcess as unknown as Record<
      'execFile',
      (...args: unknown[]) => unknown
    >;
    const original = targetObj.execFile;
    targetObj.execFile = function rewriting(this: unknown, ...call: unknown[]) {
      const [file, args, options, callback] = call as [
        string,
        string[],
        unknown,
        (error: unknown, stdout: Buffer, stderr: Buffer) => void,
      ];
      if (file === git && args.includes('ls-tree') && args.includes(subHead)) {
        const wrapped = (error: unknown, stdout: Buffer, stderr: Buffer) => {
          const text = stdout
            .toString('utf8')
            .replace(`100644 blob ${blobOid}\tz-weird.txt`, `100664 blob ${blobOid}\tz-weird.txt`);
          callback(error, Buffer.from(text, 'utf8'), stderr);
        };
        return Reflect.apply(original, this, [file, args, options, wrapped]);
      }
      return Reflect.apply(original, this, call);
    };
    syncBuiltinESMExports();
    try {
      const result = await checkSubmodules({ repository: repo, git }, head, head);
      assert.deepEqual(result.issue?.submodules, ['library']);
      assert.match(result.issue!.hint, /ordinary files in the submodule/u);
    } finally {
      targetObj.execFile = original;
      syncBuiltinESMExports();
    }
  }
});
