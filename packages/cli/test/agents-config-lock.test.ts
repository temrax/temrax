// Cross-process lock tests for `temrax.config.json` writes:
// verifies the shared locked compare-and-replace helper (`replaceOwnConfig`) used by
// `temrax agents set`, `apply`, `review`, and the live Save action. Proves two real processes
// racing on the same `temrax.config.json` in both orders never lose a write with exit 0, locks
// live strictly under `<home>/.temrax/state/config-locks/` (never in the checkout), dead-PID
// locks are retired immediately, and live lock contention refuses with `busy` ("Try again").
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { acquireLock } from '@temrax/observer';
import { fingerprintOf } from '../src/agents/read.ts';
import { replaceOwnConfig } from '../src/agents/replace-config.ts';
import { observationFolderName } from '../src/observe-root.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { placesOf, realHome } from '../src/places.ts';
import { handleAgentSaveAction } from '../src/ui/save-action.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { absentPid } from './support/helper-process.ts';
import { gitPath } from './support/world.ts';

const git = gitPath();
const cliEntry = new URL('../src/main.ts', import.meta.url).pathname.replace(
  /^\/([A-Za-z]:)/u,
  '$1',
);

function lockFolderForCheckout(home: string, checkout: string): string {
  const canonical = (() => {
    try {
      return realpathSync.native(checkout);
    } catch {
      return resolve(checkout);
    }
  })();
  return join(
    placesOf(realHome(home)).state,
    'config-locks',
    observationFolderName(process.platform, canonical),
  );
}

function spawnCli(
  args: readonly string[],
  home: string,
  envExtra: Record<string, string | undefined> = {},
): Promise<{ readonly exit: number; readonly stdout: string; readonly stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        LOCALAPPDATA: join(home, 'AppData', 'Local'),
        ...envExtra,
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      done({
        exit: code ?? -1,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

function spawnLockHolder(
  folder: string,
  readyFile: string,
  stopFile: string,
): Promise<{ readonly release: () => Promise<number> }> {
  const lockModule = new URL('../../observer/src/lock.ts', import.meta.url).href;
  const script = `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as sleep } from 'node:timers/promises';
    import { acquireLock } from ${JSON.stringify(lockModule)};
    const res = acquireLock(${JSON.stringify(folder)}, { retired: ${JSON.stringify(folder)}, staleAfterMs: 30000 });
    if (res.status !== 'acquired') process.exit(2);
    writeFileSync(${JSON.stringify(readyFile)}, String(process.pid), 'utf8');
    const end = performance.now() + 20000;
    while (!existsSync(${JSON.stringify(stopFile)}) && performance.now() < end) await sleep(20);
    res.lease.release();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<number>((doneExit, reject) => {
    child.on('error', reject);
    child.on('close', (code) => doneExit(code ?? -1));
  });
  return new Promise((doneReady, reject) => {
    const start = performance.now();
    const poll = setInterval(() => {
      if (existsSync(readyFile)) {
        clearInterval(poll);
        doneReady({
          release: () => {
            writeFileSync(stopFile, 'stop', 'utf8');
            return done;
          },
        });
      } else if (performance.now() - start > 10_000) {
        clearInterval(poll);
        child.kill();
        reject(new Error('lock holder did not become ready'));
      }
    }, 15);
  });
}

test('two real CLI processes racing on the same fingerprint in both orders never lose a write with exit 0', async (t) => {
  // Order 1: `agents set` vs `agents set` racing simultaneously on the same checkout & fingerprint.
  const projectA = makeProject(t, verifyOnly);
  const cfgPathA = join(projectA.folder, 'temrax.config.json');
  const fpA = fingerprintOf(readFileSync(cfgPathA, 'utf8'));

  const [set1, set2] = await Promise.all([
    spawnCli(
      [
        'agents',
        'set',
        '--repository',
        projectA.folder,
        '--git',
        git,
        '--budget',
        '17',
        '--expect',
        fpA,
      ],
      projectA.host.home,
    ),
    spawnCli(
      [
        'agents',
        'set',
        '--repository',
        projectA.folder,
        '--git',
        git,
        '--budget',
        '29',
        '--expect',
        fpA,
      ],
      projectA.host.home,
    ),
  ]);

  const outcomesA = [
    { result: set1, budget: 17 },
    { result: set2, budget: 29 },
  ];
  const winnersA = outcomesA.filter(({ result }) => result.exit === EXIT.passed);
  const losersA = outcomesA.filter(({ result }) => result.exit !== EXIT.passed);
  assert.equal(
    winnersA.length,
    1,
    `expected exactly 1 winner, got set1=${set1.exit} set2=${set2.exit}`,
  );
  assert.equal(losersA.length, 1);
  assert.equal(losersA[0]!.result.exit, EXIT.refused);
  const refusalA = JSON.parse(losersA[0]!.result.stdout) as { refusal: string };
  assert.ok(
    refusalA.refusal === 'config_changed' || refusalA.refusal === 'busy',
    `unexpected refusal code: ${refusalA.refusal}`,
  );
  // Winner's exact budget stands on disk (never silently overwritten by loser).
  assert.equal(JSON.parse(readFileSync(cfgPathA, 'utf8')).router.maxBudgetUsd, winnersA[0]!.budget);
  // Lock lived strictly under `~/.temrax/state/config-locks`, never inside the checkout.
  assert.equal(existsSync(lockFolderForCheckout(projectA.host.home, projectA.folder)), true);
  assert.equal(
    execFileSync(git, ['-C', projectA.folder, 'status', '--short'], { encoding: 'utf8' }).trim(),
    'M temrax.config.json',
  );

  // Order 2: `replaceOwnConfig` holds the lock during its critical compare+rename section while
  // a second real child process (`agents set` AND in reverse `agents apply`) races against the
  // exact same fingerprint. Proves deterministic exclusion in both orders without flakiness.
  for (const secondKind of ['set', 'apply'] as const) {
    const project = makeProject(t, verifyOnly);
    const cfgPath = join(project.folder, 'temrax.config.json');
    const before = readFileSync(cfgPath, 'utf8');
    const fp = fingerprintOf(before);
    const parsed = JSON.parse(before);
    parsed.router = { ...(parsed.router ?? {}), maxBudgetUsd: 33 };
    const firstEdited = `${JSON.stringify(parsed, null, 2)}\n`;

    let childPromise!: Promise<{
      readonly exit: number;
      readonly stdout: string;
      readonly stderr: string;
    }>;
    await replaceOwnConfig(project.host, project.folder, before, firstEdited, {
      beforeRename: async () => {
        const args =
          secondKind === 'set'
            ? [
                'agents',
                'set',
                '--repository',
                project.folder,
                '--git',
                git,
                '--budget',
                '55',
                '--expect',
                fp,
              ]
            : [
                'agents',
                'apply',
                '--repository',
                project.folder,
                '--git',
                git,
                '--setup',
                'verify',
                '--image',
                'on',
                '--expect',
                fp,
              ];
        childPromise = spawnCli(args, project.host.home);
        // Give the racing child process time to read the pre-rename file and block on the shared lock.
        await new Promise((r) => setTimeout(r, 350));
      },
    });

    const second = await childPromise;
    assert.equal(
      second.exit,
      EXIT.refused,
      `racing ${secondKind} must refuse, got stdout=${second.stdout}`,
    );
    const parsedRefusal = JSON.parse(second.stdout) as { refusal: string };
    assert.equal(parsedRefusal.refusal, 'config_changed');
    // First writer's change is intact on disk.
    assert.equal(readFileSync(cfgPath, 'utf8'), firstEdited);
    // Zero leftover lock or temp files in the checkout.
    const checkoutFiles = readdirSync(project.folder);
    assert.equal(
      checkoutFiles.some((name) => name.includes('.tmp') || name.includes('lock')),
      false,
    );
  }
});

test('live lock contention refuses with busy ("Try again") without writing, and dead-PID locks are retired immediately', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const before = readFileSync(cfgPath, 'utf8');
  const fp = fingerprintOf(before);
  const lockFolder = lockFolderForCheckout(project.host.home, project.folder);
  mkdirSync(lockFolder, { recursive: true });

  // 1. Live child process holds the lock -> short wait refuses with `busy` ("Try again").
  const readyFile = join(project.root, 'holder.ready');
  const stopFile = join(project.root, 'holder.stop');
  const holder = await spawnLockHolder(lockFolder, readyFile, stopFile);
  try {
    await assert.rejects(
      () =>
        replaceOwnConfig(project.host, project.folder, before, `${before}\n`, {
          waitMs: 120,
        }),
      (error: unknown) =>
        error instanceof CliRefusal &&
        error.code === 'busy' &&
        /Try again/u.test(error.message) &&
        /Nothing was written/u.test(error.message),
    );
    assert.equal(readFileSync(cfgPath, 'utf8'), before);

    // Live save action maps `busy` to HTTP 409 without touching `temrax.config.json`.
    const busyRes = await handleAgentSaveAction(
      { kind: 'set', expect: fp, budget: 21 },
      { repository: project.folder, git, host: project.host },
    );
    assert.equal(busyRes.status, 409);
    assert.equal(busyRes.body.ok, false);
    if (!busyRes.body.ok) {
      assert.equal(busyRes.body.code, 'busy');
      assert.match(busyRes.body.message, /Try again/u);
    }
    assert.equal(readFileSync(cfgPath, 'utf8'), before);
  } finally {
    await holder.release();
  }

  // 2. Dead-PID lock (stale holder crashed) is retired immediately by `acquireLock`, allowing write.
  const deadLock = join(lockFolder, 'collector.lock');
  mkdirSync(deadLock, { recursive: true });
  writeFileSync(
    join(deadLock, 'owner.json'),
    `${JSON.stringify({ pid: absentPid(), startedAt: new Date().toISOString(), token: 'a'.repeat(32) })}\n`,
    'utf8',
  );
  const res = await handleAgentSaveAction(
    { kind: 'set', expect: fp, budget: 22 },
    { repository: project.folder, git, host: project.host },
  );
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).router.maxBudgetUsd, 22);

  // Confirm no live lock remains held (same-process acquireLock succeeds immediately).
  const check = acquireLock(lockFolder, { retired: lockFolder, staleAfterMs: 30_000 });
  assert.equal(check.status, 'acquired');
  if (check.status === 'acquired') check.lease.release();
});

test('when ~/.temrax cannot be created or protected, terminal agents set/apply/review succeed silently while live Save refuses', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  // Block `~/.temrax/state/config-locks` with a regular file so `createOwnFolder` cannot create or
  // protect the lock folder on Windows, POSIX, or root Linux containers without blocking `keys.env`.
  const stateDir = placesOf(realHome(project.host.home)).state;
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'config-locks'), 'blocked-locks\n', 'utf8');

  // 1. `temrax agents apply` succeeds silently with compare-and-replace and no lock note.
  const applyRes = await project.run(
    'agents',
    'apply',
    '--setup',
    'review',
    '--writers',
    'claude',
    '--repository',
    project.folder,
  );
  assert.equal(applyRes.exit, EXIT.passed, applyRes.text);
  assert.doesNotMatch(applyRes.text, /lock/iu);

  // 2. `temrax agents set` succeeds silently with compare-and-replace and no lock note.
  const fpAfterApply = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const setRes = await project.run(
    'agents',
    'set',
    '--timeout',
    '25',
    '--expect',
    fpAfterApply,
    '--repository',
    project.folder,
  );
  assert.equal(setRes.exit, EXIT.passed, setRes.text);
  assert.doesNotMatch(setRes.text, /lock/iu);
  assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).router.timeoutMs, 25 * 60_000);

  // 3. `temrax agents review` succeeds silently with compare-and-replace and no lock note.
  const fpAfterSet = fingerprintOf(readFileSync(cfgPath, 'utf8'));
  const reviewRes = await project.run(
    'agents',
    'review',
    '--written-by',
    'anthropic',
    '--by',
    'google',
    '--expect',
    fpAfterSet,
    '--repository',
    project.folder,
  );
  assert.equal(reviewRes.exit, EXIT.passed, reviewRes.text);
  assert.doesNotMatch(reviewRes.text, /lock/iu);

  // 4. Live Save on the page refuses with `config_unwritable` without touching `temrax.config.json`.
  const beforeLive = readFileSync(cfgPath, 'utf8');
  const fpLive = fingerprintOf(beforeLive);
  const liveRes = await handleAgentSaveAction(
    { kind: 'set', expect: fpLive, timeoutMinutes: 35 },
    { repository: project.folder, git, host: project.host },
  );
  assert.equal(liveRes.status, 400);
  assert.equal(liveRes.body.ok, false);
  if (!liveRes.body.ok) assert.equal(liveRes.body.code, 'config_unwritable');
  assert.equal(readFileSync(cfgPath, 'utf8'), beforeLive);
});

test('paused writer whose lock expires while another writer saves refuses with config_changed instead of overwriting', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const before = readFileSync(cfgPath, 'utf8');
  const makeEdited = (budget: number) => {
    const parsed = JSON.parse(before);
    parsed.router = { ...(parsed.router ?? {}), maxBudgetUsd: budget };
    return `${JSON.stringify(parsed, null, 2)}\n`;
  };
  const editedA = makeEdited(19);
  const editedB = makeEdited(44);
  const lockOwnerFile = join(
    lockFolderForCheckout(project.host.home, project.folder),
    'collector.lock',
    'owner.json',
  );

  // Writer A pauses before rename long enough for its 30 s lease to expire; writer B steals the
  // expired lock and saves budget 44 cleanly. When writer A resumes, it must re-check its lease
  // and bytes right before rename and refuse with `config_changed` without overwriting B's write.
  await assert.rejects(
    () =>
      replaceOwnConfig(project.host, project.folder, before, editedA, {
        beforeRename: async () => {
          const owner = JSON.parse(readFileSync(lockOwnerFile, 'utf8')) as {
            pid: number;
            startedAt: string;
            token: string;
          };
          owner.startedAt = new Date(Date.now() - 60_000).toISOString();
          writeFileSync(lockOwnerFile, `${JSON.stringify(owner)}\n`, 'utf8');
          await replaceOwnConfig(project.host, project.folder, before, editedB);
        },
      }),
    (error: unknown) => error instanceof CliRefusal && error.code === 'config_changed',
  );
  assert.equal(readFileSync(cfgPath, 'utf8'), editedB);

  // Counterpart: when the lease stays valid and no other writer intervened, replaceOwnConfig succeeds.
  const editedC = makeEdited(51);
  await replaceOwnConfig(project.host, project.folder, editedB, editedC, {
    beforeRename: async () => {
      await new Promise((r) => setTimeout(r, 20));
    },
  });
  assert.equal(readFileSync(cfgPath, 'utf8'), editedC);
});

test('P93: exclusive hold on temrax.config.json recovers when brief and refuses config_unwritable without residue when held', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const expectedSentence =
    /temrax\.config\.json is held by another program\. Close it and try again\. Nothing was written\./u;

  if (process.platform === 'win32') {
    const startExclusiveHold = async (readyFile: string, stopFile: string) => {
      const script = [
        '$fs = [System.IO.File]::Open($env:HOLD_FILE, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)',
        'try {',
        '  [System.IO.File]::WriteAllText($env:READY_FILE, "ready")',
        '  while (-not [System.IO.File]::Exists($env:STOP_FILE)) { [System.Threading.Thread]::Sleep(25) }',
        '} finally { $fs.Dispose() }',
      ].join('\n');
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        env: { ...process.env, HOLD_FILE: cfgPath, READY_FILE: readyFile, STOP_FILE: stopFile },
        stdio: 'ignore',
        windowsHide: true,
      });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      const deadline = Date.now() + 60_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(readyFile), true, 'Windows exclusive file holder did not start');
      return {
        async release() {
          writeFileSync(stopFile, 'stop', 'utf8');
          await exited;
        },
      };
    };

    // Fail the first config read only. A timed hold could end before the first read
    // or outlast every retry on a busy runner.
    const read = fs.readFileSync;
    let attempts = 0;
    const reads = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      if (args[0] === cfgPath && ++attempts === 1)
        throw Object.assign(new Error('File busy'), { code: 'EBUSY' });
      return read(...args);
    });
    syncBuiltinESMExports();
    try {
      const briefRes = await project.run(
        'agents',
        'set',
        '--budget',
        '17',
        '--repository',
        project.folder,
      );
      assert.equal(briefRes.exit, EXIT.passed, briefRes.text);
      assert.ok(attempts >= 2, 'agents set must retry the busy config read');
    } finally {
      reads.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).router.maxBudgetUsd, 17);

    // 2. Persistent exclusive hold refuses cleanly with config_unwritable on CLI set and live Save.
    const before = readFileSync(cfgPath, 'utf8');
    const fp = fingerprintOf(before);
    const held = await startExclusiveHold(
      join(project.root, 'held.ready'),
      join(project.root, 'held.stop'),
    );
    try {
      const cliRes = await project.run(
        'agents',
        'set',
        '--budget',
        '29',
        '--expect',
        fp,
        '--repository',
        project.folder,
      );
      assert.equal(cliRes.exit, EXIT.refused, cliRes.text);
      const parsedCli = JSON.parse(cliRes.text) as { refusal: string; message: string };
      assert.equal(parsedCli.refusal, 'config_unwritable');
      assert.match(parsedCli.message, expectedSentence);

      const liveRes = await handleAgentSaveAction(
        { kind: 'set', expect: fp, budget: 29 },
        { repository: project.folder, git, host: project.host },
      );
      assert.equal(liveRes.status, 400);
      assert.equal(liveRes.body.ok, false);
      if (!liveRes.body.ok) {
        assert.equal(liveRes.body.code, 'config_unwritable');
        assert.match(liveRes.body.message, expectedSentence);
      }

      const applyRes = await handleAgentSaveAction(
        { kind: 'apply', expect: fp, setup: 'verify' },
        { repository: project.folder, git, host: project.host },
      );
      assert.equal(applyRes.status, 400);
      assert.equal(applyRes.body.ok, false);
      if (!applyRes.body.ok) {
        assert.equal(applyRes.body.code, 'config_unwritable');
        assert.match(applyRes.body.message, expectedSentence);
      }
    } finally {
      await held.release();
    }
    assert.equal(readFileSync(cfgPath, 'utf8'), before);
    assert.equal(
      readdirSync(project.folder).some((name) => name.includes('.tmp')),
      false,
    );
    return;
  }

  // On POSIX (when non-root), an EACCES-locked config refuses cleanly with config_unwritable.
  if (typeof process.getuid === 'function' && process.getuid() === 0) return;
  const before = readFileSync(cfgPath, 'utf8');
  const fp = fingerprintOf(before);
  chmodSync(cfgPath, 0o000);
  try {
    const liveRes = await handleAgentSaveAction(
      { kind: 'set', expect: fp, budget: 29 },
      { repository: project.folder, git, host: project.host },
    );
    assert.equal(liveRes.status, 400);
    assert.equal(liveRes.body.ok, false);
    if (!liveRes.body.ok) {
      assert.equal(liveRes.body.code, 'config_unwritable');
      assert.match(liveRes.body.message, expectedSentence);
    }
  } finally {
    chmodSync(cfgPath, 0o600);
  }
});
