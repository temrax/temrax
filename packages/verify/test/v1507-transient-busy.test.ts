// V1.507: a single transient Windows EBUSY while reading or stating a tracked file does not turn a
// clean checkout into a false `dirty_tree`; a persistent lock or a real edit still refuses.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import timers from 'node:timers/promises';
import { retryWindowsBusy } from '../src/checkout.ts';
import { workingTreeDifference } from '../src/git.ts';

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

test('retryWindowsBusy retries only EBUSY on Windows within the bounded schedule', async () => {
  const slept: number[] = [];
  const sleep = async (ms: number) => {
    slept.push(ms);
  };

  // Transient EBUSY succeeds on attempt 3 and returns the computed value.
  let calls = 0;
  const ok = await retryWindowsBusy(
    async () => {
      calls += 1;
      if (calls < 3) throw errno('EBUSY');
      return 'digest-ok';
    },
    { platform: 'win32', delaysMs: [10, 20, 30], sleep },
  );
  assert.equal(ok, 'digest-ok');
  assert.equal(calls, 3);
  assert.deepEqual(slept, [10, 20]);

  // Persistent EBUSY exhausts the schedule and rethrows EBUSY.
  slept.length = 0;
  let persistentCalls = 0;
  await assert.rejects(
    retryWindowsBusy(
      async () => {
        persistentCalls += 1;
        throw errno('EBUSY');
      },
      { platform: 'win32', delaysMs: [10, 20], sleep },
    ),
    { code: 'EBUSY' },
  );
  assert.equal(persistentCalls, 3);
  assert.deepEqual(slept, [10, 20]);

  // Non-EBUSY errors (ENOENT, EACCES, EPERM) never retry.
  for (const code of ['ENOENT', 'EACCES', 'EPERM']) {
    let attempts = 0;
    await assert.rejects(
      retryWindowsBusy(
        async () => {
          attempts += 1;
          throw errno(code);
        },
        { platform: 'win32', delaysMs: [10, 20], sleep },
      ),
      { code },
    );
    assert.equal(attempts, 1, code);
  }

  // Non-Windows platforms never retry EBUSY.
  for (const platform of ['linux', 'darwin'] as const) {
    let attempts = 0;
    await assert.rejects(
      retryWindowsBusy(
        async () => {
          attempts += 1;
          throw errno('EBUSY');
        },
        { platform, delaysMs: [10, 20], sleep },
      ),
      { code: 'EBUSY' },
    );
    assert.equal(attempts, 1, platform);
  }
});

/** Hold a real Windows lock until the test closes the child's input. */
async function holdExclusively(filePath: string): Promise<() => Promise<void>> {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `
    $ErrorActionPreference = 'Stop'
    $s = [System.IO.File]::Open($env:TEMRAX_HOLD_FILE, 'Open', 'ReadWrite', 'None')
    try {
      [Console]::Out.WriteLine('READY')
      [Console]::Out.Flush()
      [void][Console]::In.ReadLine()
    } finally { $s.Close() }
  `;
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, TEMRAX_HOLD_FILE: filePath },
    stdio: 'pipe',
    windowsHide: true,
  });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  await new Promise<void>((resolve, reject) => {
    let stdout = '';
    child.once('error', reject);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('READY')) resolve();
    });
    child.once('close', (code) => {
      if (!stdout.includes('READY'))
        reject(new Error(`lock holder exited early (${code}): ${stderr}`));
    });
  });
  return async () => {
    if (!child.stdin.writableEnded) child.stdin.end();
    assert.equal(await closed, 0, stderr);
  };
}

test(
  'workingTreeDifference survives a brief Windows FileShare.None hold and still refuses a persistent hold or edit',
  { skip: process.platform !== 'win32' && 'Windows file locks only exist on Windows' },
  async (t) => {
    const repo = mkdtempSync(join(tmpdir(), 'temrax-v1507-'));
    t.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = execFileSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true })
      .split(/\r?\n/u)
      .find((line) => line.trim().length > 0)!
      .trim();
    const runGit = (args: readonly string[]) =>
      execFileSync(git, ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    runGit(['init', '--quiet', '--initial-branch', 'main']);
    runGit(['config', 'user.name', 'Test']);
    runGit(['config', 'user.email', 'test@example.com']);
    const tracked = join(repo, 'app.txt');
    writeFileSync(tracked, 'clean bytes\n');
    runGit(['add', 'app.txt']);
    runGit(['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Initial']);
    const head = runGit(['rev-parse', 'HEAD']);
    const target = { repository: repo, git };

    // Only a retry wait may release the brief lock. Wait for the holder to exit
    // before allowing the next real file read, even on a slow machine.
    const lockedDifference = async (transient: boolean) => {
      const release = await holdExclusively(tracked);
      const waits: number[] = [];
      const sleep = t.mock.method(timers, 'setTimeout', async (ms: number) => {
        waits.push(ms);
        if (transient) await release();
      });
      syncBuiltinESMExports();
      try {
        return { difference: await workingTreeDifference(target, head), waits };
      } finally {
        sleep.mock.restore();
        syncBuiltinESMExports();
        await release();
      }
    };
    assert.deepEqual(await lockedDifference(true), { difference: null, waits: [50] });
    assert.deepEqual(await lockedDifference(false), {
      difference: 'dirty_tree',
      waits: [50, 100, 200, 300],
    });

    writeFileSync(tracked, 'edited bytes\n');
    assert.equal(await workingTreeDifference(target, head), 'dirty_tree');
  },
);
