// V1.560: clear Windows advice when a second process keeps a project file locked (FileShare.None).
// No post-hoc search, no Git stderr guessing, no symlink following, and macOS/Linux unchanged.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { BusyProjectFileError, busyProjectFile } from '@temrax/verify';
import { checkoutDifference, gitBlobDigest, retryWindowsBusy } from '../../verify/src/checkout.ts';
import { scanUntracked } from '../../verify/src/execution.ts';
import { git } from './support/gate-world.ts';
import {
  command,
  commandWorld,
  commitAll,
  configuration,
  makeRepository,
  PASSED,
} from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const WIN_ONLY = {
  skip: process.platform !== 'win32' && 'Windows FileShare.None locks only exist on Windows',
};

/**
 * Hold a real Windows lock in a second process until released.
 * - `'exclusive'`: opens with `FileShare.None` (open itself fails with `EBUSY` + `error.path`).
 * - `'range'`: opens with `FileShare.ReadWrite` and calls `FileStream.Lock(0, len)` (Win32
 *   `LockFile`, so opening succeeds and reading fails with `EBUSY` and NO `error.path`).
 */
async function holdLock(
  filePath: string,
  mode: 'exclusive' | 'range' = 'exclusive',
): Promise<() => Promise<void>> {
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script =
    mode === 'range'
      ? `
    $ErrorActionPreference = 'Stop'
    $s = [System.IO.File]::Open($env:TEMRAX_HOLD_FILE, 'Open', 'ReadWrite', 'ReadWrite')
    $len = [Math]::Max([long]1, $s.Length)
    $s.Lock(0, $len)
    try {
      [Console]::Out.WriteLine('READY')
      [Console]::Out.Flush()
      [void][Console]::In.ReadLine()
    } finally {
      try { $s.Unlock(0, $len) } catch {}
      $s.Close()
    }
  `
      : `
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

const holdExclusively = (filePath: string) => holdLock(filePath, 'exclusive');
const holdByteRange = (filePath: string) => holdLock(filePath, 'range');

/** Wait for a file to appear using fs.watch with an AbortSignal and no fixed clock sleep. */
async function waitForFile(filePath: string, signal: AbortSignal): Promise<boolean> {
  if (existsSync(filePath)) return true;
  if (signal.aborted) return false;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  return new Promise<boolean>((resolve) => {
    const done = (found: boolean) => {
      watcher.close();
      signal.removeEventListener('abort', onAbort);
      resolve(found);
    };
    const onAbort = () => done(false);
    const watcher = watch(dir, () => {
      if (existsSync(filePath)) done(true);
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (existsSync(filePath)) done(true);
  });
}

// Row 1: tracked working-tree file held by a second process at admission (`dirty_tree`).
test(
  'Row 1: tracked file held by a second process names the file on dirty_tree and passes once released',
  WIN_ONLY,
  async (t) => {
    const world = commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { 'target/junit.xml': PASSED } }) },
      configuration([command()]),
    );
    const tracked = join(world.repository, 'src', 'value.txt');
    const release = await holdExclusively(tracked);
    try {
      const blocked = await world.verify();
      assert.equal(blocked.exit, EXIT.domainBlocked);
      assert.equal(blocked.line.reason, 'dirty_tree');
      assert.equal(
        blocked.line.hint,
        'Another program is using src/value.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
      assert.ok(!JSON.stringify(blocked.line).includes(world.root));
    } finally {
      await release();
    }
    const green = await world.verify();
    assert.equal(green.exit, EXIT.passed);
    assert.equal(green.line.outcome, 'passed');
    assert.doesNotMatch(JSON.stringify(green.line), /Another program is using/u);
  },
);

// Row 2: tracked symlink stored as plain text (core.symlinks=false) held by a second process.
test(
  'Row 2: tracked plain-text link held by a second process names the link on dirty_tree and passes once released',
  WIN_ONLY,
  async (t) => {
    const world = commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { 'target/junit.xml': PASSED } }) },
      configuration([command()]),
    );
    git(world.repository, ['config', 'core.symlinks', 'false']);
    const linkPath = join(world.repository, 'src', 'alias.txt');
    writeFileSync(linkPath, 'value.txt', 'utf8');
    const blob = git(world.repository, ['hash-object', '-w', '--stdin'], 'value.txt');
    git(world.repository, ['update-index', '--add', '--cacheinfo', `120000,${blob},src/alias.txt`]);
    git(world.repository, ['commit', '--quiet', '-m', 'Add tracked plain-text link']);

    const release = await holdExclusively(linkPath);
    try {
      const blocked = await world.verify();
      assert.equal(blocked.exit, EXIT.domainBlocked);
      assert.equal(blocked.line.reason, 'dirty_tree');
      assert.equal(
        blocked.line.hint,
        'Another program is using src/alias.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
    } finally {
      await release();
    }
    const green = await world.verify();
    assert.equal(green.exit, EXIT.passed);
    assert.equal(green.line.outcome, 'passed');
  },
);

// Row 3: submodule file held by a second process during planning (`unsupported_submodule`).
test(
  'Row 3: submodule file held by a second process names the submodule file during planning and passes once released',
  WIN_ONLY,
  async (t) => {
    const world = commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { 'target/junit.xml': PASSED } }) },
      configuration([command()]),
    );
    const subOrigin = join(world.root, 'sub-origin');
    mkdirSync(subOrigin);
    git(subOrigin, ['init', '--quiet', '--initial-branch', 'main']);
    commitAll(subOrigin, { 'lib.txt': 'v1\n' });
    git(world.repository, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      subOrigin,
      'libs/sub',
    ]);
    git(world.repository, ['commit', '--quiet', '-m', 'Add submodule to base']);
    const subBase = git(world.repository, ['rev-parse', 'HEAD']);
    commitAll(world.repository, { 'src/value.txt': 'changed-with-sub\n' });
    const verifyWithSub = async () => {
      const exit = await run(
        ['verify', 'run', '--repository', world.repository, '--base', subBase, '--git', gitPath()],
        world.host,
      );
      return { exit, line: JSON.parse(world.lines.at(-1)!) as Record<string, any> };
    };

    const subFile = join(world.repository, 'libs', 'sub', 'lib.txt');
    const release = await holdExclusively(subFile);
    try {
      const blocked = await verifyWithSub();
      assert.equal(blocked.exit, EXIT.domainBlocked);
      assert.equal(blocked.line.reason, 'unsupported_submodule');
      assert.equal(
        blocked.line.hint,
        'Another program is using libs/sub/lib.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
    } finally {
      await release();
    }
    const green = await verifyWithSub();
    assert.equal(green.exit, EXIT.passed);
    assert.equal(green.line.outcome, 'passed');
  },
);

// Row 4: tracked file becomes held DURING a verification run (`stale_plan`, after step dispatch).
test(
  'Row 4: tracked file held mid-run names the file on stale_plan instead of blaming tracked test edits',
  WIN_ONLY,
  async (t) => {
    const signalDir = join(makeHost(t).root, 'signals');
    mkdirSync(signalDir, { recursive: true });
    const startedFile = join(signalDir, 'started');
    const goFile = join(signalDir, 'go');
    const syncTool = `
import { existsSync, mkdirSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const started = process.env.SYNC_STARTED_FILE;
const go = process.env.SYNC_GO_FILE;
mkdirSync('target', { recursive: true });
writeFileSync('target/junit.xml', ${JSON.stringify(PASSED)});
writeFileSync(started, '1');
if (!existsSync(go)) {
  await new Promise((resolve) => {
    const w = watch(dirname(go), () => {
      if (existsSync(go)) { w.close(); resolve(); }
    });
    if (existsSync(go)) { w.close(); resolve(); }
  });
}
`;
    const world = commandWorld(
      t,
      { 'sync-tool.mjs': syncTool },
      configuration([command({ args: ['sync-tool.mjs'] })], ['SYNC_STARTED_FILE', 'SYNC_GO_FILE']),
    );
    const tracked = join(world.repository, 'src', 'value.txt');

    const stopWait = new AbortController();
    let release: (() => Promise<void>) | null = null;
    const lockMidRun = (async () => {
      const arrived = await waitForFile(startedFile, stopWait.signal);
      if (!arrived) return;
      release = await holdExclusively(tracked);
      writeFileSync(goFile, '1');
    })();

    let blocked;
    try {
      blocked = await world.verify({ SYNC_STARTED_FILE: startedFile, SYNC_GO_FILE: goFile });
      stopWait.abort();
      await lockMidRun;
    } finally {
      stopWait.abort();
      if (release) await (release as () => Promise<void>)();
    }
    assert.equal(blocked.exit, EXIT.domainBlocked, JSON.stringify(blocked.line));
    assert.equal(blocked.line.reason, 'stale_plan', JSON.stringify(blocked.line));
    assert.match(
      String(blocked.line.hint),
      /^Another program is using src\/value\.txt\. Close that program or try again later with "temrax verify run" and the same options\./u,
    );
    assert.doesNotMatch(String(blocked.line.hint), /Tests changed tracked files/u);
  },
);

// Row 5 & Row 6: temrax.config.json and another checkout file held by a second process -> exit 3.
test(
  'Row 5 & Row 6: held temrax.config.json or checkout manifest exits 3 with relative name, never exit 4 or host path',
  WIN_ONLY,
  async (t) => {
    const { host, root, lines } = makeHost(t);
    const repository = makeRepository(root, {
      'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      'cart.test.cjs': "require('node:test')('fee', () => {});\n",
    });
    const args = ['--repository', repository, '--git', gitPath()];
    assert.equal(await run(['init', '--repository', repository], host), EXIT.passed, lines.at(-1));

    // Row 5: temrax.config.json held in verify check and init
    const cfgPath = join(repository, 'temrax.config.json');
    const releaseCfg = await holdExclusively(cfgPath);
    try {
      for (const [cmd, expectedCommand] of [
        [['verify', 'check', ...args], 'temrax verify check'],
        [['init', '--repository', repository], 'temrax init'],
      ] as const) {
        assert.equal(await run([...cmd], host), EXIT.refused, lines.at(-1));
        const answer = JSON.parse(lines.at(-1)!);
        assert.equal(answer.refusal, 'configuration_refused');
        assert.equal(
          answer.message,
          `Another program is using temrax.config.json. Close that program or try again later with "${expectedCommand}" and the same options.`,
        );
        assert.ok(!lines.at(-1)!.includes(root));
      }
    } finally {
      await releaseCfg();
    }

    // Row 6: another file inside the checkout (AGENTS.md) throwing EBUSY to outermost cli.ts catch -> exit 3
    const other = join(repository, 'package.json');
    const releaseOther = await holdExclusively(other);
    try {
      assert.equal(
        await run(['init', '--repository', repository], host),
        EXIT.refused,
        lines.at(-1),
      );
      const answer = JSON.parse(lines.at(-1)!);
      assert.equal(answer.refusal, 'file_locked');
      assert.equal(
        answer.message,
        'Another program is using package.json. Close that program or try again later with "temrax init" and the same options.',
      );
      assert.ok(!lines.at(-1)!.includes(root));
    } finally {
      await releaseOther();
    }

    // Released healthy twin passes cleanly without any lock wording.
    assert.equal(await run(['verify', 'check', ...args], host), EXIT.passed, lines.at(-1));
    assert.doesNotMatch(lines.at(-1)!, /Another program is using/u);
  },
);

// Negative twins: real permission fault (EACCES), junction outside checkout, and non-Windows platform.
test('Negative twins: EACCES, linked outside file, and non-Windows never get locked-file advice', async (t) => {
  const { host, root, lines } = makeHost(t);
  const repository = makeRepository(root, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'cart.test.cjs': "require('node:test')('fee', () => {});\n",
  });
  assert.equal(await run(['init', '--repository', repository], host), EXIT.passed, lines.at(-1));
  const cfgPath = join(repository, 'temrax.config.json');
  const origRead = fs.readFileSync;

  // 1. Real permission fault (EACCES) must NOT become locked-file advice.
  const eaccesMock = t.mock.method(
    fs,
    'readFileSync',
    new Proxy(origRead, {
      apply(fn, self, argv) {
        if (argv[0] === cfgPath)
          throw Object.assign(new Error('denied'), { code: 'EACCES', path: cfgPath });
        return Reflect.apply(fn, self, argv);
      },
    }),
  );
  syncBuiltinESMExports();
  try {
    assert.equal(
      await run(['verify', 'check', '--repository', repository, '--git', gitPath()], host),
      EXIT.failed,
      lines.at(-1),
    );
    assert.doesNotMatch(lines.at(-1)!, /Another program is using/u);
  } finally {
    eaccesMock.mock.restore();
    syncBuiltinESMExports();
  }

  // 2. Non-Windows platform stays unchanged even on EBUSY (runs on Linux/macOS natively).
  if (process.platform !== 'win32') {
    const ebusyMock = t.mock.method(
      fs,
      'readFileSync',
      new Proxy(origRead, {
        apply(fn, self, argv) {
          if (argv[0] === cfgPath)
            throw Object.assign(new Error('busy'), { code: 'EBUSY', path: cfgPath });
          return Reflect.apply(fn, self, argv);
        },
      }),
    );
    syncBuiltinESMExports();
    try {
      assert.equal(
        await run(['verify', 'check', '--repository', repository, '--git', gitPath()], host),
        EXIT.failed,
        lines.at(-1),
      );
      assert.doesNotMatch(lines.at(-1)!, /Another program is using/u);
    } finally {
      ebusyMock.mock.restore();
      syncBuiltinESMExports();
    }
  }

  // 3. On Windows, a junction/linked folder pointing outside the checkout whose target is locked must NOT be named as an in-checkout file.
  if (process.platform === 'win32') {
    const outsideDir = join(root, 'outside');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside\n');
    const junctionDir = join(repository, 'linked-sub');
    symlinkSync(outsideDir, junctionDir, 'junction');
    const viaJunction = join(junctionDir, 'secret.txt');
    const claudeSettings = join(repository, '.claude', 'settings.json');
    const origLstat = fs.lstatSync;
    const junctionMock = t.mock.method(
      fs,
      'lstatSync',
      new Proxy(origLstat, {
        apply(fn, self, argv) {
          if (argv[0] === claudeSettings)
            throw Object.assign(new Error('busy'), { code: 'EBUSY', path: viaJunction });
          return Reflect.apply(fn, self, argv);
        },
      }),
    );
    syncBuiltinESMExports();
    try {
      assert.equal(
        await run(['init', '--repository', repository], host),
        EXIT.failed,
        lines.at(-1),
      );
      assert.doesNotMatch(lines.at(-1)!, /Another program is using|secret\.txt/u);
    } finally {
      junctionMock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('Error-carrier invariants: non-Windows/non-EBUSY/escaping paths never wrap, scanUntracked stays local, and checkoutDifference rethrows non-EBUSY', async (t) => {
  const ebusy = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
  const eperm = Object.assign(new Error('perm'), { code: 'EPERM' });

  assert.equal(busyProjectFile('src/a.ts', ebusy, 'linux'), null);
  assert.equal(busyProjectFile('src/a.ts', ebusy, 'darwin'), null);
  assert.equal(busyProjectFile('src/a.ts', eacces, 'win32'), null);
  assert.equal(busyProjectFile('src/a.ts', eperm, 'win32'), null);
  assert.equal(busyProjectFile('../outside.txt', ebusy, 'win32'), null);
  assert.equal(busyProjectFile('C:\\outside.txt', ebusy, 'win32'), null);
  assert.equal(busyProjectFile('/etc/passwd', ebusy, 'win32'), null);

  const wrapped = busyProjectFile('src\\first.ts', ebusy, 'win32');
  assert.ok(wrapped instanceof BusyProjectFileError);
  assert.equal(wrapped.file, 'src/first.ts');

  // A transient retry that succeeds returns cleanly without raising BusyProjectFileError.
  let attempts = 0;
  const recovered = await retryWindowsBusy(
    async () => {
      attempts += 1;
      if (attempts < 2) throw ebusy;
      return 'ok';
    },
    { platform: 'win32', delaysMs: [1], sleep: async () => {} },
  );
  assert.equal(recovered, 'ok');

  // checkoutDifference restores throwing on non-EBUSY errors (e.g., ENOENT) instead of returning dirty_tree.
  const { root } = makeHost(t);
  const repo = makeRepository(root, { 'app.txt': 'hello\n' });
  const commit = git(repo, ['rev-parse', 'HEAD']);
  const blob = Buffer.from('hello\n');
  const oid = gitBlobDigest(blob, 40);
  const missingEntry = { mode: '100644' as const, object: oid, path: 'missing.txt' };
  const fakeOid = '0'.repeat(40);
  await assert.rejects(
    checkoutDifference(
      { repository: repo, git: gitPath() },
      commit,
      join(repo, '.git', 'objects'),
      [missingEntry],
      new Map([[oid, blob]]),
      async (_scratch, args) =>
        args[0] === 'ls-files' ? `100644 ${fakeOid} 0\tmissing.txt\0` : '',
    ),
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  );

  // scanUntracked carries busyUnread / nonBusyUnread strictly on its own return object (no shared state).
  writeFileSync(join(repo, 'ignored-busy.txt'), 'a\n');
  writeFileSync(join(repo, 'ignored-denied.txt'), 'b\n');
  const [scanA, scanB] = await Promise.all([
    scanUntracked(
      { repository: repo, git: gitPath() },
      [],
      ['ignored-busy.txt', 'ignored-denied.txt'],
      {
        cache: {
          entries: new Map(),
          resolvedDevices: new Map(),
          platform: 'win32',
          customFs: true,
          clockNs: () => 0n,
          monotonicNs: () => 0n,
          checkClockDrift: () => false,
          deviceSupportsStatCache: async () => false,
          lstatFile: async (p) => fs.lstatSync(p, { bigint: true }),
          readFileDigest: async (p) => {
            if (p.endsWith('ignored-busy.txt')) throw ebusy;
            if (p.endsWith('ignored-denied.txt')) throw eacces;
            return 'ok';
          },
        },
      },
    ),
    scanUntracked({ repository: repo, git: gitPath() }, [], ['ignored-busy.txt'], {
      cache: {
        entries: new Map(),
        resolvedDevices: new Map(),
        platform: 'win32',
        customFs: true,
        clockNs: () => 0n,
        monotonicNs: () => 0n,
        checkClockDrift: () => false,
        deviceSupportsStatCache: async () => false,
        lstatFile: async (p) => fs.lstatSync(p, { bigint: true }),
        readFileDigest: async () => 'ok',
      },
    }),
  ]);
  assert.deepEqual(scanA.unread, ['ignored-busy.txt', 'ignored-denied.txt']);
  assert.equal(scanB.unread.length, 0);
  assert.equal(scanB.busyUnread, undefined);
  assert.equal(scanB.nonBusyUnread, false);
  if (process.platform === 'win32') {
    assert.equal(scanA.busyUnread, 'ignored-busy.txt');
    assert.equal(scanA.nonBusyUnread, true);
  } else {
    assert.equal(scanA.busyUnread, undefined);
    assert.equal(scanA.nonBusyUnread, false);
  }
});

// Range-lock (Win32 LockFile: open succeeds, read fails with EBUSY and NO error.path) across Rows 1-5.
test(
  'Rows 1-5 under real Windows byte-range lock (LockFile, EBUSY without error.path)',
  WIN_ONLY,
  async (t) => {
    // Verify that a real byte-range lock produces EBUSY without error.path.
    const world = commandWorld(
      t,
      { 'plan.json': JSON.stringify({ write: { 'target/junit.xml': PASSED } }) },
      configuration([command()]),
    );
    const tracked = join(world.repository, 'src', 'value.txt');
    const releaseR1 = await holdByteRange(tracked);
    try {
      assert.throws(
        () => fs.readFileSync(tracked),
        (err: NodeJS.ErrnoException) => err.code === 'EBUSY' && err.path === undefined,
      );
      // Row 1 (range lock)
      const r1 = await world.verify();
      assert.equal(r1.exit, EXIT.domainBlocked);
      assert.equal(r1.line.reason, 'dirty_tree');
      assert.equal(
        r1.line.hint,
        'Another program is using src/value.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
    } finally {
      await releaseR1();
    }

    // Row 2 (range lock on tracked plain-text link)
    git(world.repository, ['config', 'core.symlinks', 'false']);
    const linkPath = join(world.repository, 'src', 'alias.txt');
    writeFileSync(linkPath, 'value.txt', 'utf8');
    const blob = git(world.repository, ['hash-object', '-w', '--stdin'], 'value.txt');
    git(world.repository, ['update-index', '--add', '--cacheinfo', `120000,${blob},src/alias.txt`]);
    git(world.repository, ['commit', '--quiet', '-m', 'Add link for range lock']);
    const releaseR2 = await holdByteRange(linkPath);
    try {
      const r2 = await world.verify();
      assert.equal(r2.exit, EXIT.domainBlocked);
      assert.equal(r2.line.reason, 'dirty_tree');
      assert.equal(
        r2.line.hint,
        'Another program is using src/alias.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
    } finally {
      await releaseR2();
    }

    // Row 3 (range lock on submodule file)
    const subOrigin = join(world.root, 'sub-range-origin');
    mkdirSync(subOrigin);
    git(subOrigin, ['init', '--quiet', '--initial-branch', 'main']);
    commitAll(subOrigin, { 'lib.txt': 'v1\n' });
    git(world.repository, [
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--quiet',
      subOrigin,
      'libs/sub',
    ]);
    git(world.repository, ['commit', '--quiet', '-m', 'Add submodule for range lock']);
    const subBase = git(world.repository, ['rev-parse', 'HEAD']);
    commitAll(world.repository, { 'src/value.txt': 'changed-range-sub\n' });
    const subFile = join(world.repository, 'libs', 'sub', 'lib.txt');
    const releaseR3 = await holdByteRange(subFile);
    try {
      const exit = await run(
        ['verify', 'run', '--repository', world.repository, '--base', subBase, '--git', gitPath()],
        world.host,
      );
      const r3 = JSON.parse(world.lines.at(-1)!) as Record<string, any>;
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(r3.reason, 'unsupported_submodule');
      assert.equal(
        r3.hint,
        'Another program is using libs/sub/lib.txt. Close that program or try again later with "temrax verify run" and the same options.',
      );
    } finally {
      await releaseR3();
    }

    // Row 4 (range lock acquired mid-run -> stale_plan)
    const signalDir = join(makeHost(t).root, 'range-signals');
    mkdirSync(signalDir, { recursive: true });
    const startedFile = join(signalDir, 'started');
    const goFile = join(signalDir, 'go');
    const syncTool = `
import { existsSync, mkdirSync, watch, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const started = process.env.SYNC_STARTED_FILE;
const go = process.env.SYNC_GO_FILE;
mkdirSync('target', { recursive: true });
writeFileSync('target/junit.xml', ${JSON.stringify(PASSED)});
writeFileSync(started, '1');
if (!existsSync(go)) {
  await new Promise((resolve) => {
    const w = watch(dirname(go), () => {
      if (existsSync(go)) { w.close(); resolve(); }
    });
    if (existsSync(go)) { w.close(); resolve(); }
  });
}
`;
    const r4World = commandWorld(
      t,
      { 'sync-tool.mjs': syncTool },
      configuration([command({ args: ['sync-tool.mjs'] })], ['SYNC_STARTED_FILE', 'SYNC_GO_FILE']),
    );
    const r4Tracked = join(r4World.repository, 'src', 'value.txt');
    const stopWait = new AbortController();
    let releaseR4: (() => Promise<void>) | null = null;
    const lockMidRun = (async () => {
      if (!(await waitForFile(startedFile, stopWait.signal))) return;
      releaseR4 = await holdByteRange(r4Tracked);
      writeFileSync(goFile, '1');
    })();
    let r4;
    try {
      r4 = await r4World.verify({ SYNC_STARTED_FILE: startedFile, SYNC_GO_FILE: goFile });
      stopWait.abort();
      await lockMidRun;
    } finally {
      stopWait.abort();
      if (releaseR4) await (releaseR4 as () => Promise<void>)();
    }
    assert.equal(r4.exit, EXIT.domainBlocked);
    assert.equal(r4.line.reason, 'stale_plan');
    assert.match(
      String(r4.line.hint),
      /^Another program is using src\/value\.txt\. Close that program or try again later with "temrax verify run" and the same options\./u,
    );

    // Row 5 (range lock on temrax.config.json in verify check AND init — NO error.path!)
    const { host, root, lines } = makeHost(t);
    const repo5 = makeRepository(root, {
      'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
      'cart.test.cjs': "require('node:test')('fee', () => {});\n",
    });
    const args5 = ['--repository', repo5, '--git', gitPath()];
    assert.equal(await run(['init', '--repository', repo5], host), EXIT.passed, lines.at(-1));
    const cfgPath = join(repo5, 'temrax.config.json');
    const releaseR5 = await holdByteRange(cfgPath);
    try {
      for (const [cmd, expectedCommand] of [
        [['verify', 'check', ...args5], 'temrax verify check'],
        [['init', '--repository', repo5], 'temrax init'],
      ] as const) {
        assert.equal(await run([...cmd], host), EXIT.refused, lines.at(-1));
        const answer = JSON.parse(lines.at(-1)!);
        assert.equal(answer.refusal, 'configuration_refused');
        assert.equal(
          answer.message,
          `Another program is using temrax.config.json. Close that program or try again later with "${expectedCommand}" and the same options.`,
        );
      }
    } finally {
      await releaseR5();
    }

    // Row 6 / settings range lock: .claude/settings.json held with LockFile (NO error.path) during init.
    const claudeSettingsPath = join(repo5, '.claude', 'settings.json');
    const releaseR6 = await holdByteRange(claudeSettingsPath);
    try {
      assert.equal(await run(['init', '--repository', repo5], host), EXIT.refused, lines.at(-1));
      const answer = JSON.parse(lines.at(-1)!);
      assert.equal(answer.refusal, 'file_locked');
      assert.equal(
        answer.message,
        'Another program is using .claude/settings.json. Close that program or try again later with "temrax init" and the same options.',
      );
    } finally {
      await releaseR6();
    }
  },
);
