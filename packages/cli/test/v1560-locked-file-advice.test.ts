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
import { lastBusyRead, noteWindowsBusy, resetBusyRead } from '@temrax/verify';
import { retryWindowsBusy } from '../../verify/src/checkout.ts';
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

/** Hold a real Windows exclusive lock (FileShare.None) in a second process until released. */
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
    const junctionMock = t.mock.method(
      fs,
      'readFileSync',
      new Proxy(origRead, {
        apply(fn, self, argv) {
          if (argv[0] === cfgPath)
            throw Object.assign(new Error('busy'), { code: 'EBUSY', path: viaJunction });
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
      assert.doesNotMatch(lines.at(-1)!, /Another program is using|secret\.txt/u);
    } finally {
      junctionMock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test('Recorder invariants: non-Windows, non-EBUSY, escaping paths, and recovered retries never record a busy file', async () => {
  const ebusy = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const eacces = Object.assign(new Error('denied'), { code: 'EACCES' });
  const eperm = Object.assign(new Error('perm'), { code: 'EPERM' });

  resetBusyRead();
  noteWindowsBusy('src/a.ts', ebusy, 'linux');
  noteWindowsBusy('src/a.ts', ebusy, 'darwin');
  assert.equal(lastBusyRead(), null);

  noteWindowsBusy('src/a.ts', eacces, 'win32');
  noteWindowsBusy('src/a.ts', eperm, 'win32');
  noteWindowsBusy('../outside.txt', ebusy, 'win32');
  noteWindowsBusy('C:\\outside.txt', ebusy, 'win32');
  noteWindowsBusy('/etc/passwd', ebusy, 'win32');
  assert.equal(lastBusyRead(), null);

  // A transient retry that succeeds leaves the recorder empty.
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
  assert.equal(lastBusyRead(), null);

  // A final Windows EBUSY records the first normalized relative path and keeps it until reset.
  noteWindowsBusy('src\\cart.ts', ebusy, 'win32');
  noteWindowsBusy('src\\second.ts', ebusy, 'win32');
  assert.equal(lastBusyRead(), 'src/cart.ts');
  resetBusyRead();
  assert.equal(lastBusyRead(), null);
});
