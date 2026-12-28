import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ownCheckout } from '../src/checkout-owner.ts';
import { untrackedCure } from '../src/cures.ts';
import { checkLauncher, doctor, workFolderStep } from '../src/doctor.ts';
import { mergeRefused } from '../src/git-version.ts';
import { checkDestination, unwritten } from '../src/init.ts';
import { EXIT } from '../src/outcome.ts';
import { verificationReports } from '../src/verify-reports.ts';
import { gitPath, makeHost } from './support/world.ts';
import { git } from './support/gate-world.ts';

const linux = (environment: Record<string, string> = {}) => ({
  platform: 'linux' as const,
  environment,
});
const clients = [linux({ SANDBOX_RUNTIME: '1' }), linux({ CODEX_SANDBOX_NETWORK_DISABLED: '1' })];
const advice = /sandbox.*permission.*this command only/iu;
const possibleAdvice = /sandbox.*may|may.*sandbox/iu;

function denyMkdir(t: TestContext, match: (folder: string) => boolean, code: string) {
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (folder: string, options: fs.MakeDirectoryOptions) => {
    if (match(folder)) throw Object.assign(new Error(code), { code, path: folder });
    return mkdir(folder, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const code of ['EROFS', 'EACCES', 'EPERM']) {
  test('checkLauncher explains denied ~/.temrax writes on Linux: ' + code, async (t) => {
    const { host, home } = makeHost(t);
    const root = join(home, '.temrax');
    denyMkdir(t, (folder) => folder === root || folder.startsWith(root), code);
    for (const context of [...clients, linux()]) {
      await assert.rejects(checkLauncher({ ...host, ...context }), {
        code: 'launcher_failed',
        message:
          context.environment['SANDBOX_RUNTIME'] ||
          context.environment['CODEX_SANDBOX_NETWORK_DISABLED']
            ? advice
            : possibleAdvice,
      });
    }
  });

  test(
    'doctor explains denied ~/.temrax writes on Linux without blaming other accounts: ' + code,
    async (t) => {
      const { home: sampleHome } = makeHost(t);
      const sampleTmp = join(sampleHome, '.temrax', 'state', 'tmp');
      const error = Object.assign(new Error(code), { code });
      for (const context of [...clients, linux()]) {
        const step = workFolderStep(context, error, sampleTmp);
        assert.match(
          step,
          context.environment['SANDBOX_RUNTIME'] ||
            context.environment['CODEX_SANDBOX_NETWORK_DISABLED']
            ? advice
            : possibleAdvice,
        );
        assert.doesNotMatch(step, /other accounts/iu);
      }
      // Windows keeps its ownership advice untouched.
      assert.match(
        workFolderStep(
          { platform: 'win32', environment: { SANDBOX_RUNTIME: '1' } },
          error,
          sampleTmp,
        ),
        /other accounts/iu,
      );
      if (process.platform === 'linux') {
        for (const context of [...clients, linux()]) {
          const { host, home, lines } = makeHost(t);
          const tmp = join(home, '.temrax', 'state', 'tmp');
          denyMkdir(t, (folder) => folder === tmp || folder.startsWith(tmp), code);
          const exit = await doctor([], { ...host, ...context });
          assert.equal(exit, EXIT.domainBlocked);
          const payload = JSON.parse(lines.at(-1)!) as { operatorSteps?: readonly string[] };
          const joined = (payload.operatorSteps ?? []).join('\n');
          assert.match(
            joined,
            context.environment['SANDBOX_RUNTIME'] ||
              context.environment['CODEX_SANDBOX_NETWORK_DISABLED']
              ? advice
              : possibleAdvice,
          );
          assert.doesNotMatch(joined, /other accounts/iu);
        }
      }
    },
  );

  test(
    'ownCheckout keeps owners in place when ~/.temrax write is denied on Linux: ' + code,
    async (t) => {
      const { host, home, root } = makeHost(t);
      const jobs = join(home, '.temrax', 'state', 'verify', 'jobs');
      denyMkdir(t, (folder) => folder === jobs, code);
      for (const context of [...clients, linux()]) {
        await assert.rejects(
          ownCheckout({ ...host, ...context }, root, () => assert.fail('started')),
          (error: Error) => {
            assert.match(
              error.message,
              context.environment['SANDBOX_RUNTIME'] ||
                context.environment['CODEX_SANDBOX_NETWORK_DISABLED']
                ? advice
                : possibleAdvice,
            );
            assert.doesNotMatch(error.message, /move this folder|owners|other accounts/iu);
            return true;
          },
        );
      }
    },
  );
}

test('Linux sandbox markers never block ownCheckout and readable damaged owners keeps its remedy', async (t) => {
  const { host, home, root } = makeHost(t);
  for (const context of clients) {
    const marked = { ...host, ...context };
    assert.equal(await ownCheckout(marked, root, async () => 'ran'), 'ran');
  }

  const marked = { ...host, ...clients[0]! };
  const file = join(home, '.temrax', 'state', 'verify', 'jobs', 'owners', 'state.json');
  const good = fs.readFileSync(file);
  fs.writeFileSync(file, '{}');
  for (const context of [...clients, linux()]) {
    await assert.rejects(
      ownCheckout({ ...host, ...context }, root, async () => assert.fail('started')),
      {
        code: 'state_unreadable',
        message: /move this folder away: .*owners$/u,
      },
    );
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '{}');

  // Unreadable owners record is different from a readable damaged one.
  fs.writeFileSync(file, good);
  let remaining = 0;
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (path: string, options: BufferEncoding) => {
    if (path === file && --remaining === 0)
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    return read(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const deniedRead of [1, 2]) {
    for (const [context, message] of [
      [marked, advice],
      [{ ...host, ...clients[1]! }, advice],
      [{ ...host, ...linux() }, possibleAdvice],
    ] as const) {
      remaining = deniedRead;
      await assert.rejects(
        ownCheckout(context, root, async () => assert.fail('started')),
        {
          code: 'state_unreadable',
          message,
        },
      );
      assert.deepEqual(read(file), good);
    }
  }
});

test('mergeRefused gives sandbox advice only on marked Linux hosts for the merge refusal', () => {
  const message = 'Git could not merge base and head';
  const ordinary =
    'The merge of main and this branch could not be computed: Git could not merge base and head.';
  const gitBin = process.execPath;
  for (const host of clients)
    assert.match(mergeRefused(new Error(message), gitBin, host).message, advice);
  assert.equal(mergeRefused(new Error(message), gitBin, linux()).message, ordinary);
  assert.equal(
    mergeRefused(new Error(message), gitBin, linux({ CODEX_SANDBOX: 'seatbelt' })).message,
    ordinary,
  );
  assert.equal(
    mergeRefused(new Error(message), gitBin, {
      platform: 'win32',
      environment: { SANDBOX_RUNTIME: '1', CODEX_SANDBOX_NETWORK_DISABLED: '1' },
    }).message,
    ordinary,
  );
  assert.doesNotMatch(
    mergeRefused(new Error('another failure'), gitBin, clients[0]!).message,
    /sandbox/iu,
  );
});

test('verificationReports distinguishes Linux sandbox dummy .git mounts from real checkouts', (t) => {
  const { home } = makeHost(t);
  const temrax = join(home, '.temrax');
  const dummyGit = join(temrax, '.git');
  const verifyDir = join(temrax, 'state', 'verify');
  fs.mkdirSync(dummyGit, { recursive: true });
  fs.mkdirSync(verifyDir, { recursive: true });
  const own = join(verifyDir, 'run');

  // Mark dummy .git read-only (mode 0555, as mounted by Codex Linux bwrap tmpfs).
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stat = lstat(path, options as fs.StatSyncOptions);
    if (String(path) === dummyGit && stat) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        mode: (Number(stat.mode) & ~0o777) | 0o555,
      });
    }
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // 1. Marked Linux with an empty read-only .git mount reports exact sandbox advice.
  for (const context of clients) {
    assert.throws(() => verificationReports(context).open(own), {
      code: 'verify_refused',
      message: advice,
    });
  }

  // 2. Unmarked Linux with an empty read-only .git mount reports possible-sandbox advice.
  assert.throws(() => verificationReports(linux()).open(own), {
    code: 'verify_refused',
    message: possibleAdvice,
  });

  // 3. Valid twin: a real Git checkout containing .git/HEAD keeps the checkout refusal on BOTH marked and unmarked Linux.
  fs.writeFileSync(join(dummyGit, 'HEAD'), 'ref: refs/heads/main\n');
  for (const context of [...clients, linux()]) {
    assert.throws(() => verificationReports(context).open(own), {
      code: 'verify_refused',
      message: 'Verification reports need private state outside the checkout.',
    });
  }
});

test('untrackedCure detects Linux bwrap character-device ghost mounts without affecting regular files', async (t) => {
  const { root } = makeHost(t);
  const repoDir = join(root, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const repo = { repository: repoDir, git: gitPath() };
  git(repoDir, ['init', '--initial-branch=main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(join(repoDir, 'README.md'), 'hello\n');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  const head = git(repoDir, ['rev-parse', 'HEAD']);

  // Regular untracked file keeps ordinary message even when SANDBOX_RUNTIME=1.
  const regular = join(repoDir, 'notes.txt');
  fs.writeFileSync(regular, 'note\n');
  const ordinary = await untrackedCure(repo, head, clients[0]!);
  assert.ok(ordinary !== null);
  assert.match(ordinary, /neither committed nor ignored/u);
  assert.doesNotMatch(ordinary, /sandbox/iu);

  // Character-device placeholder (.bashrc mounted to /dev/null by srt bwrap) gives sandbox advice.
  const ghost = join(repoDir, '.bashrc');
  fs.writeFileSync(ghost, '');
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stat = lstat(path, options as fs.StatSyncOptions);
    if (String(path) === ghost && stat) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        isCharacterDevice: () => true,
      });
    }
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const markedHint = await untrackedCure(repo, head, clients[0]!);
  assert.ok(markedHint !== null);
  assert.match(markedHint, advice);
  const unmarkedHint = await untrackedCure(repo, head, linux());
  assert.ok(unmarkedHint !== null);
  assert.match(unmarkedHint, possibleAdvice);
});

test('init explains Linux sandbox read-only empty .agents mount and /dev/null placeholders', (t) => {
  const { root } = makeHost(t);
  const repoDir = join(root, 'repo');
  const agentsDir = join(repoDir, '.agents');
  const claudeDir = join(repoDir, '.claude');
  const ghostFolder = join(claudeDir, 'agents');
  const ghostFile = join(claudeDir, 'settings.json');
  const normalFile = join(repoDir, 'normal.txt');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(ghostFolder, '');
  fs.writeFileSync(ghostFile, '');
  fs.writeFileSync(normalFile, 'hello\n');

  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stat = lstat(path, options as fs.StatSyncOptions);
    if (String(path) === agentsDir && stat) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        mode: (Number(stat.mode) & ~0o777) | 0o555,
      });
    }
    if ((String(path) === ghostFolder || String(path) === ghostFile) && stat) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
        isDirectory: () => false,
        isFile: () => false,
        isCharacterDevice: () => true,
      });
    }
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  // 1. Codex Linux bwrap mounts an empty read-only tmpfs at .agents; write fails with ENOENT or EROFS.
  // Earlier writes may already have landed, so keep the partial-write warning and never claim nothing changed.
  const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const erofs = Object.assign(new Error('EROFS'), { code: 'EROFS' });
  const unmarkedEnoent = unwritten('.agents/skills/temrax-spec/SKILL.md', enoent, linux(), repoDir);
  assert.ok(unmarkedEnoent instanceof Error);
  assert.match(unmarkedEnoent.message, /What setup wrote before it stays\./u);
  assert.match(unmarkedEnoent.message, possibleAdvice);
  assert.doesNotMatch(unmarkedEnoent.message, /Nothing was changed/iu);

  const markedEnoent = unwritten(
    '.agents/skills/temrax-spec/SKILL.md',
    enoent,
    clients[1]!,
    repoDir,
  );
  assert.ok(markedEnoent instanceof Error);
  assert.match(markedEnoent.message, /What setup wrote before it stays\./u);
  assert.match(markedEnoent.message, advice);
  assert.doesNotMatch(markedEnoent.message, /Nothing was changed/iu);

  const markedErofs = unwritten('.temrax/config.json', erofs, clients[0]!, repoDir);
  assert.ok(markedErofs instanceof Error);
  assert.match(markedErofs.message, /What setup wrote before it stays\./u);
  assert.match(markedErofs.message, advice);
  assert.doesNotMatch(markedErofs.message, /Nothing was changed/iu);

  // Valid twin: ordinary EACCES on a read-only file on unmarked Linux keeps the standard init_unwritten message.
  const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' });
  const ordinaryEacces = unwritten('AGENTS.md', eacces, linux(), repoDir);
  assert.ok(ordinaryEacces instanceof Error);
  assert.match(
    ordinaryEacces.message,
    /^Temrax could not write AGENTS\.md \(EACCES\)\. .* run temrax init again\.$/u,
  );
  assert.doesNotMatch(ordinaryEacces.message, /sandbox/iu);

  // Valid twin: ordinary ENOENT outside a read-only empty sandbox folder keeps standard message.
  const ordinaryEnoent = unwritten('missing/file.txt', enoent, linux(), repoDir);
  assert.ok(ordinaryEnoent instanceof Error);
  assert.match(ordinaryEnoent.message, /Temrax could not write missing\/file\.txt \(ENOENT\)/u);
  assert.doesNotMatch(ordinaryEnoent.message, /sandbox/iu);

  // 2. Claude Code srt bwrap mounts /dev/null character devices over .claude/agents and .claude/settings.json.
  assert.throws(() => checkDestination(repoDir, '.claude/agents/a.md', clients[0]!), {
    code: 'init_conflict',
    message: advice,
  });
  assert.throws(() => checkDestination(repoDir, '.claude/settings.json', clients[0]!), {
    code: 'init_conflict',
    message: advice,
  });
  assert.throws(() => checkDestination(repoDir, '.claude/settings.json', linux()), {
    code: 'init_conflict',
    message: possibleAdvice,
  });

  // Valid twin: a regular file in place of a folder keeps the standard init_conflict message.
  assert.throws(() => checkDestination(repoDir, 'normal.txt/child.md', linux()), {
    code: 'init_conflict',
    message: /remove or rename that file or link/u,
  });
});
