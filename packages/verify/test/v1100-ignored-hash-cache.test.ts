// V1.100 (1.2.0): per-run in-memory ignored-file hash cache (local POSIX only) and bounded
// concurrent full-byte hashing (Windows / unverified filesystems), preserving byte-identical
// `inputsDigest`, empty-folder / non-UTF-8 binding, `unread` reporting, and V1.73 handoffs.
import assert from 'node:assert/strict';
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs';
import { join, relative, sep } from 'node:path';
import test from 'node:test';
import { canonicalJson, sha256 } from '../src/canonical.ts';
import { createIgnoredHashCache, declaredOutputsOf, scanUntracked } from '../src/execution.ts';
import type { Obligation } from '../src/index.ts';
import { commitIndex, type GitRepository } from '../src/git.ts';
import { gitExecutable, temporaryFolder } from './support/world.ts';

function tmpRepo(t: test.TestContext): {
  readonly dir: string;
  readonly checkout: GitRepository;
  readonly head: string;
  readonly git: (...args: string[]) => string;
} {
  const dir = temporaryFolder(t, 'v1100');
  const git = (...args: string[]) =>
    execFileSync(gitExecutable, args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, '.gitignore'), 'ignored/\n');
  writeFileSync(join(dir, 'src.txt'), 'tracked\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const head = git('rev-parse', 'HEAD');
  return { dir, checkout: { repository: dir, git: gitExecutable }, head, git };
}

// Independent synchronous reference matching the pre-V1.100 `untrackedState` algorithm byte for byte.
function referenceUntracked(
  dir: string,
  own: readonly string[],
  entries: readonly string[],
): { readonly digest: string; readonly unbound: boolean; readonly unread: readonly string[] } {
  const items: [string, string][] = [];
  const unread: string[] = [];
  let unbound = false;
  const skipped = (p: string) => own.some((mine) => p === mine || p.startsWith(mine + '/'));
  const root = realpathSync.native(dir);
  const inside = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && rel !== '..' && !rel.includes(`..${sep}`));
  };
  const visit = (p: string) => {
    if (skipped(p)) return;
    const full = join(dir, ...p.split('/'));
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        items.push([p, 'link:' + readlinkSync(full)]);
        try {
          if (!inside(root, realpathSync.native(full))) unbound = true;
        } catch {
          unbound = true;
        }
      } else if (st.isFile()) {
        items.push([p, sha256(readFileSync(full))]);
      } else if (st.isDirectory()) {
        const names = readdirSync(full, { encoding: 'buffer' });
        if (names.length === 0 && !own.some((mine) => mine.startsWith(p + '/')))
          items.push([p, 'empty folder']);
        for (const name of names) {
          if (isUtf8(name)) visit(p + '/' + name.toString('utf8'));
          else {
            unbound = true;
            items.push([p, 'a name that is no UTF-8']);
          }
        }
      } else {
        items.push([p, 'special']);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') unbound = true;
      else {
        unread.push(p);
        items.push([p, 'unread']);
      }
    }
  };
  for (const e of entries) visit(e.replace(/\/$/u, ''));
  items.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  unread.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { digest: sha256(canonicalJson(items)), unbound: unbound || unread.length > 0, unread };
}

function fakeStat(
  overrides: Partial<{
    dev: bigint;
    ino: bigint;
    mode: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
  }> = {},
): BigIntStats {
  const isFile = overrides.isFile ?? true;
  const isDirectory = overrides.isDirectory ?? false;
  const isSymbolicLink = overrides.isSymbolicLink ?? false;
  return {
    dev: overrides.dev ?? 100n,
    ino: overrides.ino ?? 42n,
    mode: overrides.mode ?? 0o100644n,
    size: overrides.size ?? 10n,
    mtimeNs: overrides.mtimeNs ?? 10_000_000_123n,
    ctimeNs: overrides.ctimeNs ?? 10_000_000_456n,
    isFile: () => isFile,
    isDirectory: () => isDirectory,
    isSymbolicLink: () => isSymbolicLink,
  } as unknown as BigIntStats;
}

test('byte-for-byte digest parity with synchronous reference including >4 MiB streaming, empty files, ENOENT, and own exclusions', async (t) => {
  const { dir, checkout, head } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'ignored', 'empty.txt'), '');
  writeFileSync(join(dir, 'ignored', 'small.txt'), 'hello-v1100');
  // > 4 MiB triggers streaming SHA-256 path.
  writeFileSync(join(dir, 'ignored', 'sub', 'large.bin'), Buffer.alloc(4 * 1024 * 1024 + 17, 0x5a));
  writeFileSync(join(dir, 'ignored', 'own-out.txt'), 'excluded-by-own');

  const idx = commitIndex(checkout, head);
  let entries: readonly string[];
  let nonIgnored: ReadonlySet<string>;
  try {
    entries = await idx.untrackedEntries();
    nonIgnored = new Set(await idx.untrackedFiles());
  } finally {
    await idx.close();
  }

  const ref = referenceUntracked(dir, ['ignored/own-out.txt'], entries);
  const cold = await scanUntracked(checkout, ['ignored/own-out.txt'], entries);
  assert.deepEqual(
    { digest: cold.digest, unbound: cold.unbound, unread: cold.unread },
    { digest: ref.digest, unbound: ref.unbound, unread: ref.unread },
  );

  // Simulated verified Linux cache: cold hashes once, warm reuses cached digests identically.
  let reads = 0;
  let wallNs = 50_000_000_000n;
  let monoNs = 1_000_000_000n;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => wallNs,
    monotonicNs: () => monoNs,
    checkDevice: async () => true,
    lstatFile: async (p) => {
      const real = lstatSync(p, { bigint: true });
      if (!real.isFile()) return real;
      return fakeStat({
        dev: 77n,
        ino: real.ino || 99n,
        mode: real.mode,
        size: real.size,
        // Whole-second tarball mtime paired with sub-second kernel ctime >= mtime.
        mtimeNs: 20_000_000_000n,
        ctimeNs: 20_000_000_789n,
      });
    },
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
  });

  const s1 = await scanUntracked(checkout, ['ignored/own-out.txt'], entries, {
    cache,
    nonIgnored,
  });
  assert.equal(s1.digest, ref.digest);
  assert.equal(reads, 3);

  wallNs += 500_000_000n;
  monoNs += 500_000_000n;
  const s2 = await scanUntracked(checkout, ['ignored/own-out.txt'], entries, {
    cache,
    nonIgnored,
  });
  assert.equal(s2.digest, ref.digest);
  assert.equal(reads, 3, 'warm scan must reuse all 3 settled ignored file hashes');

  // ENOENT on a listed entry sets unbound=true matching reference without throwing.
  const missingEntries = [...entries, 'ignored/gone.txt'];
  const refMissing = referenceUntracked(dir, [], missingEntries);
  const gotMissing = await scanUntracked(checkout, [], missingEntries);
  assert.equal(gotMissing.unbound, true);
  assert.equal(gotMissing.digest, refMissing.digest);
  assert.deepEqual(gotMissing.unread, []);
});

test('all six stat-field perturbations, 2-second racy boundary, and monotonic clock jumps invalidate cache', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored'), { recursive: true });
  const target = join(dir, 'ignored', 'a.txt');
  writeFileSync(target, 'v1-payload');
  const entries = ['ignored/'];
  const nonIgnored = new Set<string>();

  let wallNs = 100_000_000_000n;
  let monoNs = 5_000_000_000n;
  let currentStat = fakeStat({
    dev: 11n,
    ino: 22n,
    mode: 0o100644n,
    size: 10n,
    mtimeNs: 50_000_000_111n,
    ctimeNs: 50_000_000_222n,
  });
  let reads = 0;

  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => wallNs,
    monotonicNs: () => monoNs,
    checkDevice: async () => true,
    lstatFile: async (p) =>
      p === target ? currentStat : (lstatSync(p, { bigint: true }) as BigIntStats),
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
  });

  // Cold read caches settled file.
  const first = await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  assert.equal(reads, 1);

  // Normal 100 ms tick hits cache.
  wallNs += 100_000_000n;
  monoNs += 100_000_000n;
  assert.equal(
    (await scanUntracked(checkout, [], entries, { cache, nonIgnored })).digest,
    first.digest,
  );
  assert.equal(reads, 1);

  // Perturb each of the 6 stat fields one at a time -> every single one MUST miss and re-read.
  const perturbations: readonly [string, Partial<Parameters<typeof fakeStat>[0]>][] = [
    ['dev', { dev: 12n }],
    ['ino', { ino: 23n }],
    ['mode', { mode: 0o100755n }],
    ['size', { size: 11n }],
    ['mtimeNs', { mtimeNs: 50_000_000_112n }],
    ['ctimeNs', { ctimeNs: 50_000_000_223n }],
  ];
  for (const [field, patch] of perturbations) {
    const beforeReads: number = reads;
    currentStat = fakeStat({
      dev: 11n,
      ino: 22n,
      mode: 0o100644n,
      size: 10n,
      mtimeNs: 50_000_000_111n,
      ctimeNs: 50_000_000_222n,
      ...patch,
    });
    writeFileSync(target, `mut-${field}`);
    await scanUntracked(checkout, [], entries, { cache, nonIgnored });
    assert.equal(reads, beforeReads + 1, `perturbing ${field} must miss cache`);
  }

  // Exact 2_000_000_000n boundary (not strictly older): must NOT cache.
  const boundaryStat = fakeStat({
    dev: 11n,
    ino: 22n,
    mode: 0o100644n,
    size: 10n,
    mtimeNs: wallNs - 2_000_000_000n,
    ctimeNs: wallNs - 2_000_000_000n + 1n,
  });
  currentStat = boundaryStat;
  const beforeBoundary = reads;
  await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  assert.equal(reads, beforeBoundary + 2, 'file at/inside 2-second racy window must never cache');

  // Restore settled stat and prime cache.
  currentStat = fakeStat({
    dev: 11n,
    ino: 22n,
    mode: 0o100644n,
    size: 10n,
    mtimeNs: 50_000_000_111n,
    ctimeNs: 50_000_000_222n,
  });
  const beforePrime = reads;
  await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  assert.equal(reads, beforePrime + 1, 'primed settled file hits cache once');

  // Forward wall-clock jump (+5 s while monotonic only ticks +10 ms) -> clears cache!
  wallNs += 5_000_000_000n;
  monoNs += 10_000_000n;
  writeFileSync(target, 'after-fwd!');
  const beforeFwd = reads;
  const afterFwd = await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  assert.equal(reads, beforeFwd + 1, 'forward wall-clock jump must clear cache and re-hash');
  assert.equal(afterFwd.digest, referenceUntracked(dir, [], entries).digest);

  // Backward wall-clock jump (-5 s while monotonic ticks +10 ms) -> clears cache!
  wallNs -= 5_000_000_000n;
  monoNs += 10_000_000n;
  writeFileSync(target, 'after-bwd!');
  const beforeBwd = reads;
  const afterBwd = await scanUntracked(checkout, [], entries, { cache, nonIgnored });
  assert.equal(reads, beforeBwd + 1, 'backward wall-clock jump must clear cache and re-hash');
  assert.equal(afterBwd.digest, referenceUntracked(dir, [], entries).digest);
});

test('never caches non-ignored files, .gitignore/.gitattributes, written outputs, reports, Windows, unknown OS, bad stat, or non-local macOS mounts', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored'), { recursive: true });
  writeFileSync(join(dir, 'ignored', 'a.txt'), 'a');
  writeFileSync(join(dir, 'ignored', '.GITIGNORE'), '*\n');
  writeFileSync(join(dir, 'ignored', '.gitattributes'), '* text=auto\n');
  writeFileSync(join(dir, 'ignored', 'out.txt'), 'out');
  writeFileSync(join(dir, 'ignored', 'rep.xml'), '<xml/>');
  const entries = ['ignored/'];

  let reads = 0;
  const settled = fakeStat({ mtimeNs: 10_000_000_111n, ctimeNs: 10_000_000_222n });
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => 100_000_000_000n,
    monotonicNs: () => 1_000_000_000n,
    checkDevice: async () => true,
    lstatFile: async (p) => {
      const real = lstatSync(p, { bigint: true });
      return real.isFile() ? settled : real;
    },
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
  });

  const nonIgnored = new Set(['ignored/a.txt']);
  const written = new Set(['ignored/out.txt']);
  const reports = ['ignored/rep.xml'];
  await scanUntracked(checkout, [], entries, { cache, nonIgnored, written, reports });
  assert.equal(reads, 5);
  assert.equal(cache.entries.size, 0, 'none of the 5 excluded files may enter the cache');
  await scanUntracked(checkout, [], entries, { cache, nonIgnored, written, reports });
  assert.equal(reads, 10);

  // Windows and unknown OS always read full bytes and never call checkDevice.
  for (const platform of ['win32', 'freebsd'] as const) {
    let deviceCalls = 0;
    let osReads = 0;
    const osCache = createIgnoredHashCache({
      platform,
      clockNs: () => 100_000_000_000n,
      monotonicNs: () => 1_000_000_000n,
      checkDevice: async () => {
        deviceCalls += 1;
        return true;
      },
      lstatFile: async (p) => {
        const real = lstatSync(p, { bigint: true });
        return real.isFile() ? settled : real;
      },
      readFileDigest: async (p) => {
        osReads += 1;
        return sha256(readFileSync(p));
      },
    });
    await scanUntracked(checkout, [], entries, { cache: osCache, nonIgnored: new Set() });
    await scanUntracked(checkout, [], entries, { cache: osCache, nonIgnored: new Set() });
    assert.equal(deviceCalls, 0, `${platform} must never probe device`);
    assert.equal(osReads, 10, `${platform} must hash every byte on every scan`);
  }

  // Bad stat metadata: ino === 0n, coarse whole-second ctime, ctime < mtime -> never cached.
  for (const [label, bad] of [
    ['ino=0', fakeStat({ ino: 0n, mtimeNs: 10_000_000_111n, ctimeNs: 10_000_000_222n })],
    ['whole-second ctime', fakeStat({ mtimeNs: 10_000_000_000n, ctimeNs: 10_000_000_000n })],
    ['ctime < mtime', fakeStat({ mtimeNs: 10_000_000_500n, ctimeNs: 10_000_000_100n })],
  ] as const) {
    let badReads = 0;
    const badCache = createIgnoredHashCache({
      platform: 'linux',
      clockNs: () => 100_000_000_000n,
      monotonicNs: () => 1_000_000_000n,
      checkDevice: async () => true,
      lstatFile: async (p) => {
        const real = lstatSync(p, { bigint: true });
        return real.isFile() ? bad : real;
      },
      readFileDigest: async (p) => {
        badReads += 1;
        return sha256(readFileSync(p));
      },
    });
    await scanUntracked(checkout, [], ['ignored/a.txt'], {
      cache: badCache,
      nonIgnored: new Set(),
    });
    assert.equal(badCache.entries.size, 0, `${label} must not cache`);
    await scanUntracked(checkout, [], ['ignored/a.txt'], {
      cache: badCache,
      nonIgnored: new Set(),
    });
    assert.equal(badReads, 2, `${label} must re-read every time`);
  }

  // macOS non-local mount outside `/Volumes/` fails closed via isLocalDarwinMount (`df -l`).
  let darwinMountChecked = 0;
  let darwinReads = 0;
  const darwinCache = createIgnoredHashCache({
    platform: 'darwin',
    clockNs: () => 100_000_000_000n,
    monotonicNs: () => 1_000_000_000n,
    isLocalDarwinMount: async () => {
      darwinMountChecked += 1;
      return false;
    },
    lstatFile: async (p) => {
      const real = lstatSync(p, { bigint: true });
      return real.isFile() ? settled : real;
    },
    readFileDigest: async (p) => {
      darwinReads += 1;
      return sha256(readFileSync(p));
    },
  });
  await scanUntracked(checkout, [], ['ignored/a.txt'], {
    cache: darwinCache,
    nonIgnored: new Set(),
  });
  await scanUntracked(checkout, [], ['ignored/a.txt'], {
    cache: darwinCache,
    nonIgnored: new Set(),
  });
  assert.equal(darwinMountChecked, 1, 'darwin local-mount check runs once per device');
  assert.equal(darwinReads, 2, 'non-local darwin mount must never cache');
});

test('disappearing ignored file is pruned so recycled inode never hits stale digest', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored'), { recursive: true });
  const file = join(dir, 'ignored', 'recycled.txt');
  writeFileSync(file, 'old-data');

  const constantStat = fakeStat({ dev: 5n, ino: 777n, size: 8n });
  let reads = 0;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => 100_000_000_000n,
    monotonicNs: () => 1_000_000_000n,
    checkDevice: async () => true,
    lstatFile: async (p) =>
      p === file ? constantStat : (lstatSync(p, { bigint: true }) as BigIntStats),
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
  });

  const d1 = (await scanUntracked(checkout, [], ['ignored/'], { cache, nonIgnored: new Set() }))
    .digest;
  assert.equal(reads, 1);
  assert.equal(cache.entries.has('ignored/recycled.txt'), true);

  // File disappears on scan 2 -> must be pruned from cache.
  rmSync(file);
  await scanUntracked(checkout, [], ['ignored/'], { cache, nonIgnored: new Set() });
  assert.equal(cache.entries.has('ignored/recycled.txt'), false);

  // Recreated with new content and identical recycled inode/stat -> MUST re-hash, not hit stale!
  writeFileSync(file, 'new-data');
  const d3 = (await scanUntracked(checkout, [], ['ignored/'], { cache, nonIgnored: new Set() }))
    .digest;
  assert.equal(reads, 2);
  assert.notEqual(d3, d1);
  assert.equal(d3, referenceUntracked(dir, [], ['ignored/']).digest);
});

test('preserves empty-folder binding, own-ancestor exclusion, and openedName ignore-file exclusion across sync and async paths', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored', 'empty-sibling'), { recursive: true });
  mkdirSync(join(dir, 'ignored', 'own-parent', 'nested'), { recursive: true });
  writeFileSync(join(dir, 'ignored', 'keep.txt'), 'visible');

  const own = ['ignored/own-parent/nested/report.xml'];
  const ref = referenceUntracked(dir, own, ['ignored/']);

  // Default path (sync on POSIX, async on Windows)
  const direct = await scanUntracked(checkout, own, ['ignored/']);
  assert.equal(direct.digest, ref.digest);
  assert.equal(direct.unbound, false);

  // Explicit customFs forces the async path on POSIX too, verifying both paths agree byte-for-byte.
  const settled = fakeStat({ mtimeNs: 10_000_000_111n, ctimeNs: 10_000_000_222n });
  let reads = 0;
  const asyncCache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => 100_000_000_000n,
    monotonicNs: () => 1_000_000_000n,
    checkDevice: async () => true,
    lstatFile: async (p) => {
      const real = lstatSync(p, { bigint: true });
      return real.isFile() ? settled : real;
    },
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
  });
  const asyncRes = await scanUntracked(checkout, own, ['ignored/'], {
    cache: asyncCache,
    nonIgnored: new Set(),
  });
  assert.equal(asyncRes.digest, ref.digest);
  assert.equal(reads, 1);

  // Deleting the empty sibling MUST change the digest (empty folders are bound).
  rmSync(join(dir, 'ignored', 'empty-sibling'), { recursive: true, force: true });
  const afterRm = await scanUntracked(checkout, own, ['ignored/'], {
    cache: asyncCache,
    nonIgnored: new Set(),
  });
  assert.notEqual(afterRm.digest, ref.digest);
  assert.equal(afterRm.digest, referenceUntracked(dir, own, ['ignored/']).digest);

  // On POSIX, HFS+-ignorable `.gitignore` aliases (`openedName === '.gitignore'`, even with leading U+200C) are never cached.
  if (process.platform !== 'win32') {
    writeFileSync(join(dir, 'ignored', '.git\u200cignore'), '*.tmp\n');
    writeFileSync(join(dir, 'ignored', '\u200c.gitignore'), '*.bak\n');
    await scanUntracked(checkout, own, ['ignored/'], {
      cache: asyncCache,
      nonIgnored: new Set(),
    });
    assert.equal(asyncCache.entries.has('ignored/.git\u200cignore'), false);
    assert.equal(asyncCache.entries.has('ignored/\u200c.gitignore'), false);
  }

  // On Linux, a non-UTF-8 entry name leaves inputs unbound and matches #682's reference on both sync & async paths.
  if (process.platform === 'linux') {
    const nonUtf8Path = Buffer.concat([
      Buffer.from(join(dir, 'ignored') + '/'),
      Buffer.from([0x62, 0x61, 0x64, 0xff]),
    ]);
    writeFileSync(nonUtf8Path, 'bytes');
    const refBad = referenceUntracked(dir, own, ['ignored/']);
    const syncBad = await scanUntracked(checkout, own, ['ignored/']);
    const asyncBad = await scanUntracked(checkout, own, ['ignored/'], {
      cache: asyncCache,
      nonIgnored: new Set(),
    });
    assert.equal(syncBad.unbound, true);
    assert.equal(syncBad.digest, refBad.digest);
    assert.equal(asyncBad.unbound, true);
    assert.equal(asyncBad.digest, refBad.digest);
  }
});

test(
  'POSIX real filesystem: utimes rollback, atomic rename, symlink retarget, and live ctime probe work without writing in checkout',
  { skip: process.platform === 'win32' ? 'POSIX-only live filesystem test' : false },
  async (t) => {
    const { dir, checkout } = tmpRepo(t);
    mkdirSync(join(dir, 'ignored'), { recursive: true });
    const f1 = join(dir, 'ignored', 'rolled.txt');
    const f2 = join(dir, 'ignored', 'renamed.txt');
    const link = join(dir, 'ignored', 'ptr');
    writeFileSync(f1, 'aaaa');
    writeFileSync(f2, 'bbbb');
    symlinkSync('rolled.txt', link);
    // Backdate files by 60 seconds so they sit outside the 2 s racy window.
    const oldSec = Math.floor(Date.now() / 1000) - 60;
    utimesSync(f1, oldSec, oldSec);
    utimesSync(f2, oldSec, oldSec);

    const cache = createIgnoredHashCache();
    // Wait briefly so kernel ctime from the backdate also ages past 2 s only if we shift clockNs;
    // here we test with real statfs + real probeCtimeMovement via defaultCheckDevice, while
    // shifting scan clock forward by 10 s via a thin wrapper to avoid sleeping 2 s in tests.
    const baseWall = BigInt(Date.now()) * 1_000_000n;
    const baseMono = process.hrtime.bigint();
    const fastCache = createIgnoredHashCache({
      clockNs: () => baseWall + 10_000_000_000n + (process.hrtime.bigint() - baseMono),
      monotonicNs: () => process.hrtime.bigint(),
    });
    const beforeRootEntries = readdirSync(dir).sort();
    const d1 = (
      await scanUntracked(checkout, [], ['ignored/'], {
        cache: fastCache,
        nonIgnored: new Set(),
      })
    ).digest;
    assert.equal(d1, referenceUntracked(dir, [], ['ignored/']).digest);
    // Live probe never creates anything inside the checkout.
    assert.deepEqual(readdirSync(dir).sort(), beforeRootEntries);
    // On an allowlisted local POSIX filesystem sharing the work-home device, verify the cache
    // actually populated (so the rollback checks below test real cache invalidation, not misses).
    const dev = lstatSync(f1, { bigint: true }).dev;
    assert.equal(
      fastCache.resolvedDevices.get(dev),
      true,
      'live local POSIX probe must verify this device',
    );
    assert.equal(
      fastCache.entries.has('ignored/rolled.txt'),
      true,
      'settled ignored file must enter cache on verified local POSIX device',
    );
    assert.equal(fastCache.entries.has('ignored/renamed.txt'), true);

    // Wait past coarse kernel timestamp granularity before mutating files in place.
    await new Promise((resolve) => setTimeout(resolve, 25));

    // 1. Same-size in-place overwrite with mtime rolled back -> kernel advances ctime -> MUST notice!
    writeFileSync(f1, 'XXXX');
    utimesSync(f1, oldSec, oldSec);
    const d2 = (
      await scanUntracked(checkout, [], ['ignored/'], {
        cache: fastCache,
        nonIgnored: new Set(),
      })
    ).digest;
    assert.notEqual(d2, d1);
    assert.equal(d2, referenceUntracked(dir, [], ['ignored/']).digest);

    // 2. Atomic rename replacement with same size & rolled-back mtime -> MUST notice!
    const tmp = join(dir, 'ignored', '.swap');
    writeFileSync(tmp, 'YYYY');
    utimesSync(tmp, oldSec, oldSec);
    renameSync(tmp, f2);
    const d3 = (
      await scanUntracked(checkout, [], ['ignored/'], {
        cache: fastCache,
        nonIgnored: new Set(),
      })
    ).digest;
    assert.notEqual(d3, d2);
    assert.equal(d3, referenceUntracked(dir, [], ['ignored/']).digest);

    // 3. Symlink retarget -> MUST notice!
    rmSync(link);
    symlinkSync('renamed.txt', link);
    const d4 = (
      await scanUntracked(checkout, [], ['ignored/'], {
        cache: fastCache,
        nonIgnored: new Set(),
      })
    ).digest;
    assert.notEqual(d4, d3);
    assert.equal(d4, referenceUntracked(dir, [], ['ignored/']).digest);

    // 4. Repository inside $HOME (normal developer layout) passes live probe; HOME inside repo refuses.
    const savedHome = process.env.HOME;
    const nestedHomeParent = temporaryFolder(t, 'v1100-home-parent');
    const repoInHome = join(nestedHomeParent, 'my-repo');
    mkdirSync(join(repoInHome, 'ignored'), { recursive: true });
    const homeFile = join(repoInHome, 'ignored', 'dep.txt');
    writeFileSync(homeFile, 'dep');
    utimesSync(homeFile, oldSec, oldSec);
    try {
      process.env.HOME = nestedHomeParent;
      const underHomeCache = createIgnoredHashCache({
        clockNs: () => baseWall + 10_000_000_000n + (process.hrtime.bigint() - baseMono),
        monotonicNs: () => process.hrtime.bigint(),
      });
      await scanUntracked({ repository: repoInHome, git: gitExecutable }, [], ['ignored/'], {
        cache: underHomeCache,
        nonIgnored: new Set(),
      });
      assert.equal(
        underHomeCache.entries.has('ignored/dep.txt'),
        true,
        'normal checkout under $HOME must still use live probe outside checkout',
      );
      assert.deepEqual(readdirSync(repoInHome).sort(), ['ignored']);

      // HOME pointing directly at checkout itself must refuse probing (never create `.temrax` inside checkout).
      process.env.HOME = repoInHome;
      const homeIsRepoCache = createIgnoredHashCache({
        clockNs: () => baseWall + 10_000_000_000n + (process.hrtime.bigint() - baseMono),
        monotonicNs: () => process.hrtime.bigint(),
      });
      await scanUntracked({ repository: repoInHome, git: gitExecutable }, [], ['ignored/'], {
        cache: homeIsRepoCache,
        nonIgnored: new Set(),
      });
      assert.equal(homeIsRepoCache.entries.size, 0, 'checkout === HOME must fail closed');
      assert.deepEqual(readdirSync(repoInHome).sort(), ['ignored']);
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }

    // 5. Unreadable file populates `unread` and `unbound: true` matching reference (non-root only).
    if (process.getuid?.() !== 0) {
      const secret = join(dir, 'ignored', 'unreadable.txt');
      writeFileSync(secret, 'no-read');
      chmodSync(secret, 0o000);
      try {
        const res = await scanUntracked(checkout, [], ['ignored/'], {
          cache,
          nonIgnored: new Set(),
        });
        const ref = referenceUntracked(dir, [], ['ignored/']);
        assert.equal(res.unbound, true);
        assert.deepEqual(res.unread, ref.unread);
        assert.equal(res.digest, ref.digest);
      } finally {
        chmodSync(secret, 0o600);
      }
    }
  },
);

test('refreshes stat at leaf cache decision after traversal and device-probe await', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  writeFileSync(join(dir, '.gitignore'), 'top-ignored.txt\nignored/\n');
  mkdirSync(join(dir, 'ignored'), { recursive: true });
  const topFile = join(dir, 'top-ignored.txt');
  const subFile = join(dir, 'ignored', 'sub.txt');
  writeFileSync(topFile, 'v1');
  writeFileSync(subFile, 'sub');

  const now = 100_000_000_123n;
  const oldTime = now - 10_000_000_000n;
  const oldStat = fakeStat({ ino: 1n, size: 2n, mtimeNs: oldTime, ctimeNs: oldTime });
  const newStat = fakeStat({
    ino: 1n,
    size: 2n,
    mtimeNs: now - 5_000_000_000n,
    ctimeNs: now - 5_000_000_000n,
  });
  const subStat = fakeStat({ ino: 2n, size: 3n, mtimeNs: oldTime, ctimeNs: oldTime });

  // 1. Top-level entry modified between initial entry lstat and leaf cache decision.
  let inSecondScan = false;
  let scan2TopStatCalls = 0;
  let diskContent = 'v1';
  let hashes = 0;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => now,
    monotonicNs: () => 0n,
    checkDevice: async () => true,
    lstatFile: async (path) => {
      if (path === topFile) {
        if (inSecondScan) {
          scan2TopStatCalls += 1;
          // Call 1 in scan 2 is initial entry discovery (still oldStat); call 2 is leaf cache decision (newStat).
          if (scan2TopStatCalls >= 2) {
            diskContent = 'v2';
            return newStat;
          }
        }
        return oldStat;
      }
      if (path === subFile) return subStat;
      return lstatSync(path, { bigint: true });
    },
    readFileDigest: async (path) => {
      hashes += 1;
      return sha256(path === topFile ? diskContent : 'sub');
    },
  });

  const scan1 = await scanUntracked(checkout, [], ['top-ignored.txt', 'ignored/'], {
    cache,
    nonIgnored: new Set(),
  });
  assert.equal(hashes, 2);
  inSecondScan = true;
  const scan2 = await scanUntracked(checkout, [], ['top-ignored.txt', 'ignored/'], {
    cache,
    nonIgnored: new Set(),
  });
  assert.notEqual(
    scan2.digest,
    scan1.digest,
    'leaf mutation after traversal must invalidate cache',
  );
  assert.equal(hashes, 3, 'modified top-level leaf must rehash while unchanged subfile hits cache');

  // 2. Mutation during deviceSupportsStatCache await must not reuse pre-await stat or cache stale digest.
  let probeFired = false;
  let content2 = 'before';
  const cache2 = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => now,
    monotonicNs: () => 0n,
    checkDevice: async () => {
      probeFired = true;
      content2 = 'after!';
      return true;
    },
    lstatFile: async (path) => {
      if (path === topFile) {
        return probeFired
          ? fakeStat({ ino: 10n, size: 6n, mtimeNs: now - 100n, ctimeNs: now - 100n })
          : fakeStat({ ino: 10n, size: 6n, mtimeNs: oldTime, ctimeNs: oldTime });
      }
      return lstatSync(path, { bigint: true });
    },
    readFileDigest: async () => sha256(content2),
  });
  const scan3 = await scanUntracked(checkout, [], ['top-ignored.txt'], {
    cache: cache2,
    nonIgnored: new Set(),
  });
  assert.equal(probeFired, true);
  assert.equal(
    cache2.entries.has('top-ignored.txt'),
    false,
    'racy stat after device await must not cache',
  );
  assert.equal(
    scan3.digest,
    sha256(canonicalJson([['top-ignored.txt', sha256('after!')]])),
    'must hash fresh post-await bytes',
  );
});

test('declaredOutputsOf collects later obligations outputs so earlier scans never cache them', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'ignored'), { recursive: true });
  const laterOutput = join(dir, 'ignored', 'later-out.txt');
  const ordinary = join(dir, 'ignored', 'dep.txt');
  writeFileSync(laterOutput, 'old-output');
  writeFileSync(ordinary, 'dep-bytes');

  const obligations = [
    { step: { outputs: ['ignored/first-out.txt'] } },
    { step: { outputs: ['ignored/later-out.txt/'] } },
  ] as unknown as readonly Obligation[];
  const declared = declaredOutputsOf(obligations);
  assert.deepEqual(declared, ['ignored/first-out.txt', 'ignored/later-out.txt']);

  const now = 100_000_000_123n;
  const oldTime = now - 10_000_000_000n;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => now,
    monotonicNs: () => 0n,
    checkDevice: async () => true,
    lstatFile: async (path) => {
      if (path === laterOutput)
        return fakeStat({ ino: 1n, size: 10n, mtimeNs: oldTime, ctimeNs: oldTime });
      if (path === ordinary)
        return fakeStat({ ino: 2n, size: 9n, mtimeNs: oldTime, ctimeNs: oldTime });
      return lstatSync(path, { bigint: true });
    },
    readFileDigest: async (path) => sha256(readFileSync(path)),
  });

  // Scan during obligation 1 (whose own output is first-out.txt, not later-out.txt).
  await scanUntracked(checkout, ['ignored/first-out.txt'], ['ignored/'], {
    cache,
    nonIgnored: new Set(),
    written: declared,
  });
  assert.equal(cache.entries.has('ignored/dep.txt'), true);
  assert.equal(
    cache.entries.has('ignored/later-out.txt'),
    false,
    'settled ignored output declared by a later obligation must never enter cache',
  );
});

test('async Windows path records unread on EACCES and unbound on ENOENT without caching', async (t) => {
  const { dir, checkout } = tmpRepo(t);
  mkdirSync(join(dir, 'target', 'cache'), { recursive: true });
  const entry = join(dir, 'target', 'cache', 'entry.txt');
  writeFileSync(entry, 'of a daemon');

  const runWith = async (code: 'EACCES' | 'ENOENT') => {
    const cache = createIgnoredHashCache({
      platform: 'win32',
      lstatFile: async (path) => {
        if (path === entry) throw Object.assign(new Error(code), { code });
        return lstatSync(path, { bigint: true });
      },
    });
    return scanUntracked(checkout, ['target/a.xml'], ['target/'], {
      cache,
      nonIgnored: new Set(),
    });
  };

  const eacces = await runWith('EACCES');
  assert.deepEqual(eacces.unread, ['target/cache/entry.txt']);
  assert.equal(eacces.unbound, true);

  const enoent = await runWith('ENOENT');
  assert.deepEqual(enoent.unread, []);
  assert.equal(enoent.unbound, true);
});
