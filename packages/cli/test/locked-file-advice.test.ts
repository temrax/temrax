// Advice when another program on Windows holds a repository file open.
// Covers deterministic unit cases (cross-platform) and live Windows FileShare.None locks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gitCure } from '../src/git-version.ts';
import {
  findLockedFile,
  lockedFileCure,
  lockedFileMessage,
  sanitizeHolder,
} from '../src/locked-file.ts';
import { EXIT } from '../src/outcome.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath } from './support/world.ts';

const WINDOWS_ONLY = process.platform !== 'win32' && 'Windows file locks only exist on Windows';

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

test('lockedFileMessage names the file, optional holder, and never leaks host paths', () => {
  assert.equal(
    lockedFileMessage('temrax.config.json', 'Microsoft Excel'),
    '"temrax.config.json" is held by Microsoft Excel. Close it and run the same command again.',
  );
  assert.equal(
    lockedFileMessage('.git/index', null),
    '".git/index" is held by another program. Close it and run the same command again.',
  );
  assert.equal(sanitizeHolder('apps\\tools\\Code.exe'), 'Code.exe');
  assert.equal(sanitizeHolder('  /usr/bin/editor\r\n'), 'editor');
  assert.equal(sanitizeHolder('   \r\n\t  '), null);
  assert.equal(
    lockedFileMessage('src/app.ts', 'apps\\tools\\editor.exe\n'),
    '"src/app.ts" is held by editor.exe. Close it and run the same command again.',
  );
});

test('findLockedFile distinguishes EBUSY locks from ACL denials and respects worktree gitdir', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-locked-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitDir = join(root, 'real-git-dir');
  const worktree = join(root, 'worktree');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(join(worktree, 'temrax.config.json'), '{}\n');
  writeFileSync(join(gitDir, 'index'), 'idx');

  // EBUSY with known holder -> names file and holder.
  const configLocked = findLockedFile(worktree, {
    platform: 'win32',
    probe: (path) => (path === join(worktree, 'temrax.config.json') ? 'EBUSY' : null),
    findHolder: () => 'Code.exe',
  });
  assert.deepEqual(configLocked, { file: 'temrax.config.json', holder: 'Code.exe' });

  // EBUSY with unknown holder -> still names the file.
  const configUnknown = lockedFileCure(worktree, {
    platform: 'win32',
    probe: (path) => (path === join(worktree, 'temrax.config.json') ? 'EBUSY' : null),
    findHolder: () => null,
  });
  assert.equal(
    configUnknown,
    '"temrax.config.json" is held by another program. Close it and run the same command again.',
  );

  // EACCES without a known holder is not misdiagnosed as a held file.
  const aclOnly = findLockedFile(worktree, {
    platform: 'win32',
    probe: () => 'EACCES',
    findHolder: () => null,
  });
  assert.equal(aclOnly, null);

  // EACCES with a known holder IS reported.
  const pendingDelete = findLockedFile(worktree, {
    platform: 'win32',
    probe: (path) => (path === join(worktree, 'temrax.config.json') ? 'EACCES' : null),
    findHolder: () => 'Editor',
  });
  assert.deepEqual(pendingDelete, { file: 'temrax.config.json', holder: 'Editor' });

  // Worktree gitdir index lock displays `.git/index` and never leaks `gitDir`.
  const indexLocked = findLockedFile(worktree, {
    platform: 'win32',
    probe: (path) => (path === join(gitDir, 'index') ? 'EBUSY' : null),
    findHolder: () => 'git.exe',
  });
  assert.deepEqual(indexLocked, { file: '.git/index', holder: 'git.exe' });

  // Escaping and absolute candidates are ignored.
  const unsafe = findLockedFile(worktree, {
    platform: 'win32',
    candidates: ['../outside.txt', 'C:\\Windows\\win.ini'],
    probe: (path) => (path.includes('outside') || path.includes('win.ini') ? 'EBUSY' : null),
    findHolder: () => 'Other',
  });
  assert.equal(unsafe, null);

  // Non-Windows platforms return null.
  assert.equal(
    findLockedFile(worktree, {
      platform: 'linux',
      probe: () => 'EBUSY',
      findHolder: () => 'Other',
    }),
    null,
  );
});

test(
  'Windows FileShare.None on temrax.config.json names the file and holder in deliver and gitCure',
  { skip: WINDOWS_ONLY },
  async (t: TestContext) => {
    const { world, branch, invoke } = await gitHostSetup(t);
    const state = {
      defaultBranch: 'main',
      targetTip: world.base,
      branchName: branch,
      branchTip: null as string | null,
    };
    const deliver = () => invoke({ ...world.host, gitPush: () => makeFakeRemote(state).runner });
    const configPath = join(world.work, 'temrax.config.json');
    const original = readFileSync(configPath, 'utf8');

    const release = await holdExclusively(configPath);
    try {
      // Direct gitCure advice names temrax.config.json instead of git fsck.
      const cure = gitCure(gitPath(), world.work);
      assert.match(
        cure,
        /^"temrax\.config\.json" is held by .+\. Close it and run the same command again\.$/u,
      );
      assert.doesNotMatch(cure, /git fsck/u);
      assert.equal(cure.includes(world.work), false);

      // Real `temrax deliver` admission check names temrax.config.json instead of git status/fsck.
      const blocked = await deliver();
      assert.equal(blocked.exit, EXIT.domainBlocked, JSON.stringify(blocked.answer));
      assert.equal(blocked.answer.reason, 'dirty_tree');
      assert.match(
        blocked.answer.hint,
        /^"temrax\.config\.json" is held by .+\. Close it and run the same command again\.$/u,
      );
      assert.doesNotMatch(blocked.answer.hint, /git fsck|git status/u);
      assert.equal(blocked.answer.hint.includes(world.work), false);
    } finally {
      await release();
    }

    // Valid twin 1: after releasing the lock, gitCure falls back to git fsck and deliver moves past dirty_tree.
    assert.match(gitCure(gitPath(), world.work), /^Git ended with an error\. Run "git fsck"/u);
    const clean = await deliver();
    assert.equal(clean.answer.refusal, 'branch_unpushed');

    // Valid twin 2: a genuine uncommitted edit still advises git status (never locked-file advice).
    writeFileSync(configPath, `${original}\n`);
    const edited = await deliver();
    assert.equal(edited.exit, EXIT.domainBlocked, JSON.stringify(edited.answer));
    assert.equal(edited.answer.reason, 'dirty_tree');
    assert.match(edited.answer.hint, /Run "git status"/u);
    assert.doesNotMatch(edited.answer.hint, /is held by/u);
  },
);

test(
  'Windows FileShare.None on .git/index and tracked files names the file instead of git fsck',
  { skip: WINDOWS_ONLY },
  async (t: TestContext) => {
    const { world } = await gitHostSetup(t);

    for (const [display, fullPath] of [
      ['.git/index', join(world.work, '.git', 'index')],
      ['test/a.test.mjs', join(world.work, 'test', 'a.test.mjs')],
    ] as const) {
      const release = await holdExclusively(fullPath);
      try {
        const cure = gitCure(gitPath(), world.work);
        assert.equal(
          cure.startsWith(`${JSON.stringify(display)} is held by `),
          true,
          `${display}: ${cure}`,
        );
        assert.match(cure, /\. Close it and run the same command again\.$/u);
        assert.doesNotMatch(cure, /git fsck/u);
        assert.equal(cure.includes(world.work), false);
      } finally {
        await release();
      }
      assert.match(gitCure(gitPath(), world.work), /^Git ended with an error\. Run "git fsck"/u);
    }
  },
);
