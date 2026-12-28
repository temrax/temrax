import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import {
  chmodSync,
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
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { checkSubmodules, commitIndex, type GitRepository } from '../src/git.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { gitExecutable } from './support/world.ts';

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
