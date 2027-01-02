// Advice when another program on Windows holds a repository file open.
// Covers deterministic unit cases (cross-platform) and live Windows FileShare.None locks,
// including a clean 205-file repository where the locked file is beyond index 200.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { commitAll } from './support/test-command.ts';
import { gitCure } from '../src/git-version.ts';
import { lockedFileCure, lockedFileMessage } from '../src/locked-file.ts';
import { EXIT } from '../src/outcome.ts';
import { safeDirtyTreeStatus } from '../src/verify.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath } from './support/world.ts';

const WINDOWS_ONLY = process.platform !== 'win32' && 'Windows file locks only exist on Windows';
const RETRY =
  'Close the editor, the virus scan or the running program, then run the same command again.';

/** Holds `filePath` open with `FileShare.None` in a child Windows PowerShell process until released. */
async function holdExclusively(filePath: string): Promise<() => Promise<void>> {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script =
    "$s=[System.IO.File]::Open($env:TEMRAX_HOLD_FILE,'Open','ReadWrite','None'); [Console]::Out.WriteLine('READY'); [Console]::Out.Flush(); Start-Sleep -Seconds 30; $s.Close()";
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TEMRAX_HOLD_FILE: filePath },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`lock holder did not become ready: ${stderr}`));
    }, 10_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('READY')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      if (!stdout.includes('READY')) {
        clearTimeout(timer);
        reject(new Error(`lock holder exited early (${code}): ${stderr}`));
      }
    });
  });
  return async () => {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.kill();
      setTimeout(resolve, 2_000);
    });
  };
}

test('lockedFileMessage names the file when known and gives the generic retry advice otherwise', () => {
  assert.equal(
    lockedFileMessage('temrax.config.json'),
    `"temrax.config.json" is held by another program. ${RETRY}`,
  );
  assert.equal(lockedFileMessage(null), `Another program holds a file in this folder. ${RETRY}`);
});

test('lockedFileCure checks EBUSY inside the checkout, ignores ACL-only errors, and skips an external gitdir', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-locked-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitDir = join(root, 'real-git-dir');
  const worktree = join(root, 'worktree');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(join(worktree, 'temrax.config.json'), '{}\n');
  writeFileSync(join(gitDir, 'index'), 'idx');

  assert.equal(
    lockedFileCure(worktree, {
      platform: 'win32',
      probe: (path) => (path === join(worktree, 'temrax.config.json') ? 'EBUSY' : null),
    }),
    `"temrax.config.json" is held by another program. ${RETRY}`,
  );

  // ACL-only EACCES is not misdiagnosed as a held file.
  assert.equal(lockedFileCure(worktree, { platform: 'win32', probe: () => 'EACCES' }), null);

  // A gitdir file must not send the lock probe into another folder.
  assert.equal(
    lockedFileCure(worktree, {
      platform: 'win32',
      probe: (path) => (path === join(gitDir, 'index') ? 'EBUSY' : null),
    }),
    null,
  );

  // A linked .git folder must not permit a probe of the external index either.
  const linked = join(root, 'linked');
  mkdirSync(linked);
  symlinkSync(gitDir, join(linked, '.git'), 'junction');
  assert.equal(lockedFileCure(linked, { platform: 'win32', probe: () => 'EBUSY' }), null);

  // Escaping and absolute candidates are ignored.
  assert.equal(
    lockedFileCure(worktree, {
      platform: 'win32',
      candidates: ['../outside.txt', 'C:\\Windows\\win.ini'],
      probe: (path) => (path.includes('outside') || path.includes('win.ini') ? 'EBUSY' : null),
    }),
    null,
  );

  // Non-Windows platforms return null.
  assert.equal(lockedFileCure(worktree, { platform: 'linux', probe: () => 'EBUSY' }), null);
});

test('a denied read of .git/index keeps the Git error advice', { skip: WINDOWS_ONLY }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-index-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(root, { 'sum.txt': '3\n' });
  const index = join(root, '.git', 'index');
  const acl = (...args: string[]) =>
    execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [index, ...args], {
      windowsHide: true,
    });
  acl('/deny', '*S-1-1-0:(RD)');
  try {
    assert.throws(
      () => readFileSync(index),
      (error: NodeJS.ErrnoException) => error.code === 'EPERM' || error.code === 'EACCES',
    );
    const cure = gitCure(gitPath(), root);
    assert.match(cure, /git fsck/u);
    assert.doesNotMatch(cure, /held by|holds a file/u);
  } finally {
    acl('/remove:d', '*S-1-1-0');
  }
  assert.equal(git(root, ['status', '--porcelain']), '');
});

test('a linked parent stops the lock probe before it reaches the file', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-lock-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const outside = join(root, 'outside');
  mkdirSync(join(repo, 'src'), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, 'sum.txt'), 'outside');
  symlinkSync(outside, join(repo, 'src', 'shared'), 'junction');
  writeFileSync(join(repo, 'src', 'total.txt'), 'inside');
  const seen: string[] = [];
  const cure = lockedFileCure(repo, {
    platform: 'win32',
    candidates: ['src/shared/sum.txt', 'src/total.txt'],
    probe: (file) => {
      seen.push(file);
      return 'EBUSY';
    },
  });
  assert.deepEqual(seen, [join(repo, 'src', 'total.txt')]);
  assert.equal(cure, `"src/total.txt" is held by another program. ${RETRY}`);
});

for (const flag of ['assume-unchanged', 'skip-worktree'])
  test(
    'a hidden edit marked ' + flag + ' is not a Windows lock',
    { skip: WINDOWS_ONLY },
    async (t) => {
      const { world, branch, invoke } = await gitHostSetup(t);
      commitAll(world.work, { 'local.txt': 'original' });
      git(world.work, ['update-index', '--' + flag, '--', 'local.txt']);
      writeFileSync(join(world.work, 'local.txt'), 'changed');
      const args = [
        'verify',
        'run',
        '--repository',
        world.work,
        '--base',
        world.base,
        '--git',
        gitPath(),
      ];
      const exit = await run(args, world.host);
      const verification = JSON.parse(world.world.lines.at(-1)!);
      const remote = makeFakeRemote({
        defaultBranch: 'main',
        targetTip: world.base,
        branchName: branch,
        branchTip: null,
      });
      const delivery = await invoke({ ...world.host, gitPush: () => remote.runner });
      for (const result of [{ exit, answer: verification }, delivery]) {
        assert.equal(result.exit, EXIT.domainBlocked, JSON.stringify(result.answer));
        assert.equal(result.answer.reason, 'dirty_tree');
        assert.doesNotMatch(result.answer.hint, /held by|holds a file/u);
        assert.match(result.answer.hint, /git status/u);
      }
      assert.equal(readFileSync(join(world.work, 'local.txt'), 'utf8'), 'changed');
    },
  );

test(
  'Windows FileShare.None on temrax.config.json and on item 204.txt in a clean 205-file repo never says commit or discard or git fsck',
  { skip: WINDOWS_ONLY },
  async (t: TestContext) => {
    const { world, branch, invoke } = await gitHostSetup(t);
    for (let index = 0; index < 205; index += 1) {
      writeFileSync(
        join(world.work, `item ${String(index).padStart(3, '0')}.txt`),
        `value ${index}\n`,
      );
    }
    git(world.work, ['add', '--all']);
    git(world.work, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add 205 files']);

    const state = {
      defaultBranch: 'main',
      targetTip: world.base,
      branchName: branch,
      branchTip: null as string | null,
    };
    const deliver = () => invoke({ ...world.host, gitPush: () => makeFakeRemote(state).runner });
    const configPath = join(world.work, 'temrax.config.json');
    const latePath = join(world.work, 'item 204.txt');
    const originalConfig = readFileSync(configPath, 'utf8');

    // 1. temrax.config.json held -> known cheaply, named directly in deliver and gitCure.
    const releaseConfig = await holdExclusively(configPath);
    try {
      const cure = gitCure(gitPath(), world.work);
      assert.equal(cure, `"temrax.config.json" is held by another program. ${RETRY}`);
      const blocked = await deliver();
      assert.equal(blocked.exit, EXIT.domainBlocked, JSON.stringify(blocked.answer));
      assert.equal(blocked.answer.reason, 'dirty_tree');
      assert.equal(
        blocked.answer.hint,
        `"temrax.config.json" is held by another program. ${RETRY}`,
      );
      assert.doesNotMatch(blocked.answer.hint, /git fsck|git status|commit or discard/u);
    } finally {
      await releaseConfig();
    }

    // 2. Clean 205-file repo with item 204.txt held -> never says commit or discard!
    const releaseLate = await holdExclusively(latePath);
    try {
      const args = [
        'verify',
        'run',
        '--repository',
        world.work,
        '--base',
        world.base,
        '--git',
        gitPath(),
      ];
      assert.equal(await run(args, world.host), EXIT.domainBlocked);
      const verification = JSON.parse(world.world.lines.at(-1)!);
      assert.equal(verification.reason, 'dirty_tree');
      assert.equal(verification.hint, `"item 204.txt" is held by another program. ${RETRY}`);
      const blocked = await deliver();
      assert.equal(blocked.exit, EXIT.domainBlocked, JSON.stringify(blocked.answer));
      assert.equal(blocked.answer.reason, 'dirty_tree');
      assert.ok(
        blocked.answer.hint === `Another program holds a file in this folder. ${RETRY}` ||
          blocked.answer.hint === `"item 204.txt" is held by another program. ${RETRY}`,
        `unexpected hint: ${blocked.answer.hint}`,
      );
      assert.doesNotMatch(blocked.answer.hint, /git fsck|git status|commit or discard/u);
      assert.equal(blocked.answer.hint.includes(world.work), false);
    } finally {
      await releaseLate();
    }

    // Valid twin after releasing the lock: deliver moves past dirty_tree to branch_unpushed.
    const clean = await deliver();
    assert.equal(clean.answer.refusal, 'branch_unpushed');

    // 3. The normal dirty status names the edited file even beyond the first 200 paths.
    const originalLate = readFileSync(latePath, 'utf8');
    writeFileSync(latePath, 'edited 204\n');
    const releaseEditedLate = await holdExclusively(latePath);
    try {
      const dirty = await safeDirtyTreeStatus({ git: gitPath(), repository: world.work });
      const cure = lockedFileCure(world.work, { candidates: dirty?.trackedOrStaged });
      assert.equal(cure, `"item 204.txt" is held by another program. ${RETRY}`);
      assert.doesNotMatch(cure, /git fsck/u);
    } finally {
      await releaseEditedLate();
    }
    writeFileSync(latePath, originalLate);
    assert.match(gitCure(gitPath(), world.work), /^Git ended with an error\. Run "git fsck"/u);

    // 4. Genuine uncommitted edit (unlocked) still advises git status, commit or discard.
    writeFileSync(configPath, `${originalConfig}\n`);
    const edited = await deliver();
    assert.equal(edited.exit, EXIT.domainBlocked, JSON.stringify(edited.answer));
    assert.equal(edited.answer.reason, 'dirty_tree');
    assert.match(edited.answer.hint, /Run "git status"/u);
    assert.doesNotMatch(edited.answer.hint, /held by|holds a file/u);
  },
);

test(
  'Windows FileShare.None on .git/index names .git/index instead of git fsck',
  { skip: WINDOWS_ONLY },
  async (t: TestContext) => {
    const { world } = await gitHostSetup(t);
    const release = await holdExclusively(join(world.work, '.git', 'index'));
    try {
      const cure = gitCure(gitPath(), world.work);
      assert.equal(cure, `".git/index" is held by another program. ${RETRY}`);
      assert.doesNotMatch(cure, /git fsck/u);
      assert.equal(cure.includes(world.work), false);
    } finally {
      await release();
    }
    assert.match(gitCure(gitPath(), world.work), /^Git ended with an error\. Run "git fsck"/u);
  },
);
