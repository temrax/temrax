// V1.100 Option B: per-run in-memory stat cache for settled ignored regular files on POSIX,
// concurrent full hashing on Windows, filesystem/ctime/nanosecond guards, and merged
// `holdsIgnoreFile` walk in `packages/verify/src/execution.ts`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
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
import { dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import {
  canonicalJson,
  countCases,
  deliveryGreen,
  executePlan,
  isWorkingTreeClean,
  loadJournal,
  planScaffold,
  readExecutionRecord,
  runVerification,
  sha256,
  storeFullSelection,
} from '../src/index.ts';
import { createIgnoredHashCache, removeNewEmptyFolders, scanUntracked } from '../src/execution.ts';
import { ends, executionWorld, toyAdapter, toyReport } from './support/execution.ts';
import { allGreen, bytes, executed, result } from './support/execution-cases.ts';
import { inventoryAnswer, newRun, passing } from './support/verification.ts';
import { temporaryFolder, testStep } from './support/world.ts';

function isInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}

/** Independent synchronous reference oracle matching the pre-V1.100 `untrackedState` specification. */
function referenceUntrackedDigest(
  checkout: string,
  own: readonly string[],
  entries: readonly string[],
): { readonly digest: string; readonly unbound: boolean } {
  const items: [string, string][] = [];
  let unbound = false;
  const skipped = (path: string) =>
    own.some((mine) => path === mine || path.startsWith(mine + '/'));
  const root = realpathSync.native(checkout);
  const visit = (path: string) => {
    if (skipped(path)) return;
    const file = join(checkout, ...path.split('/'));
    const status = lstatSync(file);
    if (status.isSymbolicLink()) {
      items.push([path, 'link:' + readlinkSync(file)]);
      try {
        if (!isInside(root, realpathSync.native(file))) unbound = true;
      } catch {
        unbound = true;
      }
    } else if (status.isFile()) {
      items.push([path, sha256(readFileSync(file))]);
    } else if (status.isDirectory()) {
      for (const name of readdirSync(file).sort()) visit(path + '/' + name);
    } else {
      items.push([path, 'special']);
    }
  };
  for (const entry of entries) visit(entry.replace(/\/$/u, ''));
  items.sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0));
  return { digest: sha256(canonicalJson(items)), unbound };
}

function fakeFileStat(overrides: Partial<BigIntStats> = {}): BigIntStats {
  const base = {
    dev: 2049n,
    ino: 123456n,
    mode: 0o100644n,
    nlink: 1n,
    uid: 1000n,
    gid: 1000n,
    rdev: 0n,
    size: 4n,
    blksize: 4096n,
    blocks: 8n,
    atimeMs: 1_700_000_000_000n,
    mtimeMs: 1_700_000_000_000n,
    ctimeMs: 1_700_000_000_000n,
    birthtimeMs: 1_700_000_000_000n,
    atimeNs: 1_700_000_000_123_456_789n,
    mtimeNs: 1_700_000_000_123_456_789n,
    ctimeNs: 1_700_000_000_123_456_789n,
    birthtimeNs: 1_700_000_000_123_456_789n,
    atime: new Date(1_700_000_000_000),
    mtime: new Date(1_700_000_000_000),
    ctime: new Date(1_700_000_000_000),
    birthtime: new Date(1_700_000_000_000),
    isFile: () => true,
    isDirectory: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  };
  return { ...base, ...overrides } as unknown as BigIntStats;
}

test('scanUntracked matches the synchronous reference digest byte for byte (including >4 MiB files and links)', async (t) => {
  const root = temporaryFolder(t, 'v1100-ref');
  const outside = temporaryFolder(t, 'v1100-outside');
  mkdirSync(join(root, 'target', 'debug', 'deps'), { recursive: true });
  mkdirSync(join(root, 'own-out'), { recursive: true });
  writeFileSync(join(root, 'target', 'empty.bin'), Buffer.alloc(0));
  writeFileSync(join(root, 'target', 'debug', 'small.txt'), 'hello world\n');
  // > 4 MiB exercises the streaming SHA-256 path.
  const large = Buffer.alloc(4 * 1024 * 1024 + 137, 0x5a);
  large.write('temrax-v1100-tail', large.length - 32);
  writeFileSync(join(root, 'target', 'debug', 'deps', 'big.rlib'), large);
  writeFileSync(join(root, 'own-out', 'result.txt'), 'ignored-as-own\n');
  writeFileSync(join(outside, 'ext.txt'), 'outside\n');
  if (process.platform !== 'win32') {
    symlinkSync('small.txt', join(root, 'target', 'debug', 'inside-link'));
  }
  const checkout = { repository: root, git: '/unused' };
  const entries = ['target/', 'own-out/'];
  const expected = referenceUntrackedDigest(root, ['own-out'], entries);
  const nowNs = BigInt(Date.now()) * 1_000_000n + 30_000_000_000n;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => nowNs,
    checkDevice: async () => true,
  });
  const first = await scanUntracked(checkout, ['own-out'], entries, {
    cache,
    nonIgnored: new Set(),
  });
  const second = await scanUntracked(checkout, ['own-out'], entries, {
    cache,
    nonIgnored: new Set(),
  });
  assert.deepEqual(
    { digest: first.digest, unbound: first.unbound },
    { digest: expected.digest, unbound: expected.unbound },
  );
  assert.deepEqual(
    { digest: second.digest, unbound: second.unbound },
    { digest: expected.digest, unbound: expected.unbound },
  );
  // Adding an escaping link flips unbound to true and matches the reference oracle.
  symlinkSync(outside, join(root, 'target', 'escape'), 'junction');
  const expectedEscaped = referenceUntrackedDigest(root, ['own-out'], entries);
  const escaped = await scanUntracked(checkout, ['own-out'], entries, {
    cache,
    nonIgnored: new Set(),
  });
  assert.equal(expectedEscaped.unbound, true);
  assert.deepEqual(
    { digest: escaped.digest, unbound: escaped.unbound },
    { digest: expectedEscaped.digest, unbound: expectedEscaped.unbound },
  );
});

test('POSIX cache hits on settled ignored files (including whole-second tarball mtime and hard links) and skips re-reading bytes', async (t) => {
  const root = temporaryFolder(t, 'v1100-hit');
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  const aPath = join(root, 'node_modules', 'pkg', 'a.js');
  const bPath = join(root, 'node_modules', 'pkg', 'b.js');
  writeFileSync(aPath, 'export const a = 1;\n');
  writeFileSync(bPath, 'export const b = 2;\n');

  const scanClock = 1_700_000_010_000_000_000n;
  let reads = 0;
  const statsByPath = new Map<string, BigIntStats>([
    // Whole-second tarball mtime (as pnpm/tar extracts) with kernel nanosecond ctime and nlink > 1.
    [
      aPath,
      fakeFileStat({
        ino: 101n,
        nlink: 5n,
        size: 20n,
        mtimeNs: 1_700_000_000_000_000_000n,
        ctimeNs: 1_700_000_001_555_000_000n,
      }),
    ],
    [
      bPath,
      fakeFileStat({
        ino: 102n,
        size: 20n,
        mtimeNs: 1_700_000_002_111_000_000n,
        ctimeNs: 1_700_000_002_111_000_000n,
      }),
    ],
  ]);

  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => scanClock,
    lstatFile: async (path) =>
      statsByPath.get(path) ?? fakeFileStat({ isFile: () => false, isDirectory: () => true }),
    readFileDigest: async (path) => {
      reads += 1;
      return sha256(readFileSync(path));
    },
    checkDevice: async () => true,
  });

  const checkout = { repository: root, git: '/unused' };
  const first = await scanUntracked(checkout, [], ['node_modules/'], {
    cache,
    nonIgnored: new Set(),
  });
  assert.equal(reads, 2);
  const second = await scanUntracked(checkout, [], ['node_modules/'], {
    cache,
    nonIgnored: new Set(),
  });
  assert.equal(reads, 2, 'second scan must reuse both cached digests without reading bytes');
  assert.equal(second.digest, first.digest);
});

test('two-second racy window notices same-size same-mtime writes and enforces the exact nanosecond boundary', async (t) => {
  const root = temporaryFolder(t, 'v1100-racy');
  mkdirSync(join(root, 'cache'), { recursive: true });
  const file = join(root, 'cache', 'blob.bin');
  writeFileSync(file, 'aaaa');

  const t0 = 1_700_000_000_123_456_789n;
  // Exactly on the 2-second boundary: cutoff = scanStart - 2s, requires strictly `<`.
  let clock = t0 + 2_000_000_000n;
  let reads = 0;
  const stat = fakeFileStat({ size: 4n, mtimeNs: t0, ctimeNs: t0 });
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => clock,
    lstatFile: async (p) =>
      p === file ? stat : fakeFileStat({ isFile: () => false, isDirectory: () => true }),
    readFileDigest: async (p) => {
      reads += 1;
      return sha256(readFileSync(p));
    },
    checkDevice: async () => true,
  });
  const checkout = { repository: root, git: '/unused' };

  const scan1 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 1);
  // Silently overwrite with same-length bytes keeping identical stat (simulating same-tick write).
  writeFileSync(file, 'bbbb');
  // Even 10 seconds later, scan 1 ran inside/at the 2s boundary so its reading was never trusted.
  clock = t0 + 10_000_000_000n;
  const scan2 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 2);
  assert.notEqual(scan2.digest, scan1.digest);

  // Scan 2 hashed at t0 + 10s (strictly > 2s after t0), so scan 3 at t0 + 10s hits the cache.
  const scan3 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 2);
  assert.equal(scan3.digest, scan2.digest);

  // If the wall clock jumps backward within 2s of mtime, the cache must refuse and re-read.
  clock = t0 + 1_500_000_000n;
  const scan4 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 3);
  assert.equal(scan4.digest, scan2.digest);

  // Exact boundary check: 2_000_000_001ns older IS cacheable.
  clock = t0 + 2_000_000_001n;
  await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 4);
  await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 4);
});

test('same size and rolled-back mtime via utimes, or replacement via rename, are always noticed on real disk', async (t) => {
  const root = temporaryFolder(t, 'v1100-utimes-rename');
  mkdirSync(join(root, 'cache'), { recursive: true });
  const target = join(root, 'cache', 'item.dat');
  writeFileSync(target, 'aaaa');
  // Set mtime 30 seconds in the past; advance virtual clock 10 seconds ahead of current time so
  // the real kernel ctime is also > 2s older than scanStartNs on Scan 1.
  const pastSeconds = Math.floor(Date.now() / 1000) - 30;
  utimesSync(target, pastSeconds, pastSeconds);
  const initialStat = lstatSync(target, { bigint: true });
  let clock = initialStat.ctimeNs + 10_000_000_000n;

  const cache = createIgnoredHashCache({
    // Run the POSIX path on Linux/macOS natively; on Windows we still verify the real disk hash changes.
    clockNs: () => clock,
    checkDevice: async () => process.platform !== 'win32',
  });
  const checkout = { repository: root, git: '/unused' };

  const first = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });

  // 1) Overwrite in place with same size (4 bytes) and roll mtime back to exact `pastSeconds`.
  // On Linux/macOS, wait 25 ms so even a coarse kernel tick guarantees ctime advances.
  await new Promise((resolve) => setTimeout(resolve, 25));
  writeFileSync(target, 'bbbb');
  utimesSync(target, pastSeconds, pastSeconds);
  const afterUtimesStat = lstatSync(target, { bigint: true });
  clock = afterUtimesStat.ctimeNs + 10_000_000_000n;
  const second = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.notEqual(
    second.digest,
    first.digest,
    'in-place overwrite + utimes rollback must be noticed',
  );
  assert.equal(second.digest, referenceUntrackedDigest(root, [], ['cache/']).digest);

  // 2) Replace via atomic rename with same size (4 bytes) and exact same backdated mtime.
  await new Promise((resolve) => setTimeout(resolve, 25));
  const staging = join(root, 'staging.dat');
  writeFileSync(staging, 'cccc');
  utimesSync(staging, pastSeconds, pastSeconds);
  renameSync(staging, target);
  const afterRenameStat = lstatSync(target, { bigint: true });
  clock = afterRenameStat.ctimeNs + 10_000_000_000n;
  const third = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.notEqual(
    third.digest,
    second.digest,
    'rename replacement with same size & mtime must be noticed',
  );
  assert.equal(third.digest, referenceUntrackedDigest(root, [], ['cache/']).digest);
});

test('changing any single one of the six stat fields invalidates the cache', async (t) => {
  const root = temporaryFolder(t, 'v1100-six-fields');
  mkdirSync(join(root, 'cache'), { recursive: true });
  const file = join(root, 'cache', 'x.txt');
  writeFileSync(file, 'v1');
  const clock = 1_700_000_020_000_000_000n;
  const baseStat = fakeFileStat({
    dev: 10n,
    ino: 20n,
    mode: 0o100644n,
    size: 2n,
    mtimeNs: 1_700_000_000_111_000_000n,
    ctimeNs: 1_700_000_000_111_000_000n,
  });
  const mutations: readonly [string, Partial<BigIntStats>][] = [
    ['dev', { dev: 11n }],
    ['ino', { ino: 21n }],
    ['mode', { mode: 0o100755n }],
    ['size', { size: 3n }],
    ['mtimeNs', { mtimeNs: 1_700_000_000_111_000_001n, ctimeNs: 1_700_000_000_111_000_001n }],
    ['ctimeNs', { ctimeNs: 1_700_000_000_111_000_002n }],
  ];
  for (const [label, patch] of mutations) {
    let currentStat = baseStat;
    let reads = 0;
    const cache = createIgnoredHashCache({
      platform: 'linux',
      clockNs: () => clock,
      lstatFile: async (p) =>
        p === file ? currentStat : fakeFileStat({ isFile: () => false, isDirectory: () => true }),
      readFileDigest: async (p) => {
        reads += 1;
        return sha256(readFileSync(p));
      },
      checkDevice: async () => true,
    });
    const checkout = { repository: root, git: '/unused' };
    await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.equal(reads, 1, label);
    currentStat = fakeFileStat({ ...baseStat, ...patch });
    await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.equal(reads, 2, `changing ${label} must force a full read`);
  }
});

test('Windows always hashes every byte even when all six stat fields are identical and older than 2s, and runs concurrently', async (t) => {
  const root = temporaryFolder(t, 'v1100-win32');
  mkdirSync(join(root, 'target'), { recursive: true });
  const files: string[] = [];
  for (let i = 0; i < 16; i += 1) {
    const file = join(root, 'target', `f${i}.bin`);
    writeFileSync(file, `v1-${i}`);
    files.push(file);
  }
  const frozenStat = fakeFileStat({
    size: 4n,
    mtimeNs: 1_700_000_000_123_456_789n,
    ctimeNs: 1_700_000_000_123_456_789n,
  });
  let reads = 0;
  let active = 0;
  let maxActive = 0;
  let version = 'one';
  const cache = createIgnoredHashCache({
    platform: 'win32',
    clockNs: () => 1_700_000_020_000_000_000n,
    lstatFile: async (p) =>
      files.includes(p)
        ? frozenStat
        : fakeFileStat({ isFile: () => false, isDirectory: () => true }),
    readFileDigest: async (p) => {
      reads += 1;
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return sha256(version + ':' + p);
    },
    checkDevice: async () => {
      throw new Error('win32 must never probe device stat cache');
    },
  });
  const checkout = { repository: root, git: '/unused' };
  const first = await scanUntracked(checkout, [], ['target/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 16);
  assert.ok(maxActive > 1, `expected concurrent hashing on win32, saw maxActive=${maxActive}`);

  // Same frozen stat (simulating unprivileged NTFS ChangeTime rollback) with changed bytes.
  version = 'two';
  const second = await scanUntracked(checkout, [], ['target/'], { cache, nonIgnored: new Set() });
  assert.equal(reads, 32, 'win32 must re-read every file on every scan');
  assert.notEqual(second.digest, first.digest);
});

test('filesystems without nanoseconds, with frozen ctime, ino=0, or network/unverified devices always read in full', async (t) => {
  const root = temporaryFolder(t, 'v1100-fs-guards');
  mkdirSync(join(root, 'cache'), { recursive: true });
  const file = join(root, 'cache', 'x.bin');
  writeFileSync(file, 'abcd');
  const clock = 1_700_000_020_000_000_000n;
  const cases: readonly {
    readonly name: string;
    readonly stat: BigIntStats;
    readonly deviceOk: boolean;
  }[] = [
    {
      name: 'zero sub-second ctime (ext2/ext3/HFS+/FAT)',
      stat: fakeFileStat({
        mtimeNs: 1_700_000_000_000_000_000n,
        ctimeNs: 1_700_000_000_000_000_000n,
      }),
      deviceOk: true,
    },
    {
      name: 'ctime lagging behind mtime (non-moving ctime)',
      stat: fakeFileStat({
        mtimeNs: 1_700_000_005_123_000_000n,
        ctimeNs: 1_700_000_001_123_000_000n,
      }),
      deviceOk: true,
    },
    {
      name: 'zero inode',
      stat: fakeFileStat({ ino: 0n }),
      deviceOk: true,
    },
    {
      name: 'network or unverified device (NFS/SMB/9p/FUSE/Volumes)',
      stat: fakeFileStat(),
      deviceOk: false,
    },
  ];

  for (const entry of cases) {
    let reads = 0;
    let payload = 'abcd';
    const cache = createIgnoredHashCache({
      platform: 'linux',
      clockNs: () => clock,
      lstatFile: async (p) =>
        p === file ? entry.stat : fakeFileStat({ isFile: () => false, isDirectory: () => true }),
      readFileDigest: async () => {
        reads += 1;
        return sha256(payload);
      },
      checkDevice: async () => entry.deviceOk,
    });
    const checkout = { repository: root, git: '/unused' };
    const one = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    payload = 'wxyz';
    const two = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.equal(reads, 2, entry.name);
    assert.notEqual(two.digest, one.digest, entry.name);
  }
});

test('non-ignored files, .gitignore, .gitattributes, outputs and reports are never stat-cached', async (t) => {
  const root = temporaryFolder(t, 'v1100-never-cached');
  mkdirSync(join(root, 'dir'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  const paths = [
    'dir/unignored.txt',
    'dir/.gitignore',
    'dir/.GITATTRIBUTES',
    'out/artifact.js',
    'dir/report.json',
    'dir/ignored.cache',
  ];
  for (const rel of paths) writeFileSync(join(root, ...rel.split('/')), 'data');
  const readCounts = new Map<string, number>();
  const clock = 1_700_000_020_000_000_000n;
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => clock,
    lstatFile: async (p) => {
      const st = lstatSync(p, { bigint: true });
      return st.isDirectory() ? st : fakeFileStat({ ino: st.ino, size: st.size });
    },
    readFileDigest: async (p) => {
      const rel = relative(root, p).split('\\').join('/');
      readCounts.set(rel, (readCounts.get(rel) ?? 0) + 1);
      return sha256(readFileSync(p));
    },
    checkDevice: async () => true,
  });
  const opts = {
    cache,
    nonIgnored: new Set(['dir/unignored.txt']),
    written: new Set(['out']),
    reports: ['dir/report.json'],
  };
  const checkout = { repository: root, git: '/unused' };
  await scanUntracked(checkout, [], ['dir/', 'out/'], opts);
  await scanUntracked(checkout, [], ['dir/', 'out/'], opts);
  assert.equal(readCounts.get('dir/unignored.txt'), 2);
  assert.equal(readCounts.get('dir/.gitignore'), 2);
  assert.equal(readCounts.get('dir/.GITATTRIBUTES'), 2);
  assert.equal(readCounts.get('out/artifact.js'), 2);
  assert.equal(readCounts.get('dir/report.json'), 2);
  assert.equal(readCounts.get('dir/ignored.cache'), 1, 'only the settled ignored file hits cache');
});

test(
  'a symlink change or file-to-symlink swap is always noticed without hitting the cache',
  { skip: process.platform === 'win32' && 'file symlinks need privilege on Windows' },
  async (t) => {
    const root = temporaryFolder(t, 'v1100-symlink');
    mkdirSync(join(root, 'cache'), { recursive: true });
    writeFileSync(join(root, 'cache', 'one.txt'), '1');
    writeFileSync(join(root, 'cache', 'two.txt'), '2');
    const link = join(root, 'cache', 'current');
    symlinkSync('one.txt', link);
    const cache = createIgnoredHashCache({
      clockNs: () => BigInt(Date.now()) * 1_000_000n + 30_000_000_000n,
      checkDevice: async () => true,
    });
    const checkout = { repository: root, git: '/unused' };
    const s1 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    // Retarget symlink to another target of the exact same byte length.
    rmSync(link);
    symlinkSync('two.txt', link);
    const s2 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.notEqual(s2.digest, s1.digest);
    // Replace symlink with regular file, cache it, then replace regular file with a symlink again.
    rmSync(link);
    writeFileSync(link, 'file-bytes');
    const s3 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.ok(cache.entries.has('cache/current'));
    rmSync(link);
    symlinkSync('one.txt', link);
    const s4 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
    assert.equal(cache.entries.has('cache/current'), false);
    assert.equal(s4.digest, s1.digest);
    assert.notEqual(s4.digest, s3.digest);
  },
);

test('an ignored file that disappears or becomes tracked is pruned and noticed in execution', async (t) => {
  const world = await executionWorld(t, {
    externalReports: true,
    baseFiles: { '.gitignore': 'cache/\n' },
  });
  const root = world.world.toy.repository;
  mkdirSync(join(root, 'cache'), { recursive: true });
  const ignoredFile = join(root, 'cache', 'data.txt');
  writeFileSync(ignoredFile, 'ignored-v1');

  // Direct prune check: removing the entry from untrackedEntries drops it from the cache.
  const cache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => BigInt(Date.now()) * 1_000_000n + 30_000_000_000n,
    checkDevice: async () => true,
  });
  await scanUntracked(world.world.toy, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(cache.entries.has('cache/data.txt'), true);
  await scanUntracked(world.world.toy, [], [], { cache, nonIgnored: new Set() });
  assert.equal(cache.entries.has('cache/data.txt'), false);

  // End-to-end: a step that tracks the previously ignored file invalidates the bound tree.
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, () => {
          world.world.toy.run('add', '-f', 'cache/data.txt');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  assert.equal(run.reason, 'stale_plan');
});

test('merged holdsIgnoreFile walk catches new .gitignore/.GITIGNORE in unignored folders (including own outputs) while allowing already-ignored folders', async (t) => {
  const root = temporaryFolder(t, 'v1100-ignore-walk');
  mkdirSync(join(root, 'newdir', 'sub'), { recursive: true });
  writeFileSync(join(root, 'newdir', 'sub', 'ok.txt'), 'ok');
  const checkout = { repository: root, git: '/unused' };

  const clean = await scanUntracked(checkout, ['newdir/sub'], ['newdir/'], {
    ignoreCheckFolders: new Set(['newdir/']),
  });
  assert.equal(clean.ignoreFileFound, false);

  // Even inside `own` (`newdir/sub`), a `.GITIGNORE` must be flagged by the merged walk.
  writeFileSync(join(root, 'newdir', 'sub', '.GITIGNORE'), '*\n');
  const caught = await scanUntracked(checkout, ['newdir/sub'], ['newdir/'], {
    ignoreCheckFolders: new Set(['newdir/']),
  });
  assert.equal(caught.ignoreFileFound, true);

  // End-to-end with externalReports (`writable.length === 0`):
  // 1) A `.gitignore` inside an already-ignored folder (`target/.gitignore`, like Cargo creates) is allowed.
  const wAllowed = await executionWorld(t, {
    externalReports: true,
    baseFiles: { '.gitignore': 'target/\n' },
  });
  const allowedRun = executed(
    await executePlan(
      wAllowed.input({
        ...allGreen,
        build: ends(0, undefined, () => {
          const repo = wAllowed.world.toy.repository;
          mkdirSync(join(repo, 'target'), { recursive: true });
          writeFileSync(join(repo, 'target', '.gitignore'), '*\n');
          writeFileSync(join(repo, 'target', 'artifact.o'), 'bin');
        }),
      }),
    ),
  );
  assert.equal(allowedRun.verdict, 'passed');

  // 2) A `.GITIGNORE` inside a new unignored output folder blocks with `tree_changed`.
  const wBlocked = await executionWorld(t, {
    externalReports: true,
    groups: [
      {
        group: 'toy-alpha',
        steps: [testStep('toy/test/alpha.test.ts', { runner: 'command', inputs: 'repository' })],
      },
    ],
  });
  const blockedRun = executed(
    await executePlan(
      wBlocked.input({
        ...allGreen,
        alpha: ends(0, toyReport({ passed: 1, failed: 0, skipped: 0 }), () => {
          const repo = wBlocked.world.toy.repository;
          mkdirSync(join(repo, 'sneaky', 'nested'), { recursive: true });
          writeFileSync(join(repo, 'sneaky', 'nested', '.GITIGNORE'), '*\n');
        }),
      }),
    ),
  );
  const alpha = result(blockedRun, wBlocked, 'alpha');
  assert.ok(alpha.outcome === 'blocked' && alpha.reason === 'tree_changed');
});

test('V1.73 multi-step handoff notices an undone mutation with rolled-back mtime between commands', async (t) => {
  const groups = ['alpha', 'beta'].map((name) => ({
    group: 'toy-' + name,
    steps: [testStep('toy/test/' + name + '.test.ts', { runner: 'command', inputs: 'repository' })],
  }));
  const w = await executionWorld(t, {
    verify: { effectLevel: 'required' },
    externalReports: true,
    baseFiles: { '.gitignore': '.cache\n' },
    groups,
  });
  const { plan, contract, toy, store } = w.world;
  const inventory = inventoryAnswer(plan);
  const count = countCases(plan, inventory);
  assert.equal(count.outcome, 'counted');
  const scaffold = planScaffold({
    binding: w.admission.binding,
    basePlan: plan,
    inventory: count.inventory,
  });
  const approval = await storeFullSelection(store, { contract, basePlan: plan, scaffold });
  const admission = w.world.admission({ approval: null, fullSelection: true });
  const cacheFile = join(toy.repository, '.cache');
  writeFileSync(cacheFile, 'aaaa');
  const oldSeconds = Math.floor(Date.now() / 1000) - 60;
  utimesSync(cacheFile, oldSeconds, oldSeconds);

  let tampered = false;
  const scripts = Object.fromEntries(
    Object.entries(passing()).map(([member, script]) => [
      member,
      (call: Parameters<typeof script>[0], folder: string) => {
        if (call.index === 1) {
          // Step 2 restores original bytes AND old mtime, trying to hide the between-step mutation.
          writeFileSync(cacheFile, 'aaaa');
          utimesSync(cacheFile, oldSeconds, oldSeconds);
        }
        return script(call, folder);
      },
    ]),
  );
  const adapter = toyAdapter(w.reports, () => {
    if (!tampered) {
      tampered = true;
      // Same-size mutation with rolled-back mtime between step 1 and step 2.
      writeFileSync(cacheFile, 'bbbb');
      utimesSync(cacheFile, oldSeconds, oldSeconds);
    }
    return null;
  });

  const runId = newRun();
  const run = await runVerification({
    inventory,
    admission: { ...admission, approval },
    execution: w.input(scripts, { run: runId, adapter }),
  });
  assert.equal(run.result.verdict, 'passed');
  const journal = loadJournal(w.journalRoot, runId);
  const exec1 = readExecutionRecord(await bytes(w, journal.dispatches[0]!.terminal!.execution));
  const exec2 = readExecutionRecord(await bytes(w, journal.dispatches[1]!.terminal!.execution));
  assert.ok(exec1.schemaVersion === 2 && exec1.inputs !== null);
  assert.ok(exec2.schemaVersion === 2 && exec2.inputs !== null);
  assert.notEqual(
    exec1.inputs.after,
    exec2.inputs.before,
    'same-size utimes-rolled-back mutation between steps must break handoff equality',
  );
  assert.equal(
    await deliveryGreen({
      admission,
      execution: w.input(passing(), { run: newRun() }),
    }),
    null,
  );
});

test('unknown OSes fail closed and nested sub-mount devices are evaluated independently', async (t) => {
  const root = temporaryFolder(t, 'v1100-os-dev');
  mkdirSync(join(root, 'cache', 'local'), { recursive: true });
  mkdirSync(join(root, 'cache', 'remote'), { recursive: true });
  const localFile = join(root, 'cache', 'local', 'a.bin');
  const remoteFile = join(root, 'cache', 'remote', 'b.bin');
  writeFileSync(localFile, 'local');
  writeFileSync(remoteFile, 'remote');
  const clock = 1_700_000_020_000_000_000n;
  const checkout = { repository: root, git: '/unused' };

  // Unknown OS (e.g. freebsd): cache disabled, never even probes checkDevice.
  let freebsdReads = 0;
  const freebsdCache = createIgnoredHashCache({
    platform: 'freebsd',
    clockNs: () => clock,
    lstatFile: async (p) =>
      p === localFile || p === remoteFile
        ? fakeFileStat({ ino: p === localFile ? 1n : 2n })
        : fakeFileStat({ isFile: () => false, isDirectory: () => true }),
    readFileDigest: async (p) => {
      freebsdReads += 1;
      return sha256(readFileSync(p));
    },
    checkDevice: async () => {
      throw new Error('unknown platform must not probe stat cache');
    },
  });
  await scanUntracked(checkout, [], ['cache/'], { cache: freebsdCache, nonIgnored: new Set() });
  await scanUntracked(checkout, [], ['cache/'], { cache: freebsdCache, nonIgnored: new Set() });
  assert.equal(freebsdReads, 4);

  // Nested sub-mount: dev 100n trusted, dev 200n rejected (e.g. NFS mounted under cache/remote).
  const readsByFile = new Map<string, number>();
  const mixedDevCache = createIgnoredHashCache({
    platform: 'linux',
    clockNs: () => clock,
    lstatFile: async (p) => {
      if (p === localFile) return fakeFileStat({ dev: 100n, ino: 10n });
      if (p === remoteFile) return fakeFileStat({ dev: 200n, ino: 20n });
      return fakeFileStat({ isFile: () => false, isDirectory: () => true });
    },
    readFileDigest: async (p) => {
      readsByFile.set(p, (readsByFile.get(p) ?? 0) + 1);
      return sha256(readFileSync(p));
    },
    checkDevice: async (dev) => dev === 100n,
  });
  await scanUntracked(checkout, [], ['cache/'], { cache: mixedDevCache, nonIgnored: new Set() });
  await scanUntracked(checkout, [], ['cache/'], { cache: mixedDevCache, nonIgnored: new Set() });
  assert.equal(readsByFile.get(localFile), 1, 'local trusted device hits cache');
  assert.equal(readsByFile.get(remoteFile), 2, 'nested untrusted device always reads in full');
});

test('hardlink peer in-place mutation is noticed on both paths and UTF-16 order matches reference', async (t) => {
  const root = temporaryFolder(t, 'v1100-hardlink-sort');
  mkdirSync(join(root, 'cache', 'a-b'), { recursive: true });
  mkdirSync(join(root, 'cache', 'a'), { recursive: true });
  const peerA = join(root, 'cache', 'a', 'peer.txt');
  const peerB = join(root, 'cache', 'a-b', 'peer.txt');
  writeFileSync(peerA, 'aaaa');
  linkSync(peerA, peerB);
  writeFileSync(join(root, 'cache', 'A.txt'), 'upper');
  writeFileSync(join(root, 'cache', '_u.txt'), 'under');
  const pastSeconds = Math.floor(Date.now() / 1000) - 30;
  utimesSync(peerA, pastSeconds, pastSeconds);
  const st0 = lstatSync(peerA, { bigint: true });
  let clock = st0.ctimeNs + 10_000_000_000n;
  const cache = createIgnoredHashCache({
    clockNs: () => clock,
    checkDevice: async () => process.platform !== 'win32',
  });
  const checkout = { repository: root, git: '/unused' };
  const s1 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.equal(s1.digest, referenceUntrackedDigest(root, [], ['cache/']).digest);

  await new Promise((resolve) => setTimeout(resolve, 25));
  writeFileSync(peerB, 'bbbb');
  utimesSync(peerB, pastSeconds, pastSeconds);
  clock = lstatSync(peerA, { bigint: true }).ctimeNs + 10_000_000_000n;
  const s2 = await scanUntracked(checkout, [], ['cache/'], { cache, nonIgnored: new Set() });
  assert.notEqual(s2.digest, s1.digest);
  assert.equal(s2.digest, referenceUntrackedDigest(root, [], ['cache/']).digest);
});

test('merged ignore-file walk enforces exact entry budget on new unignored folders without truncating already-ignored folders', async (t) => {
  const root = temporaryFolder(t, 'v1100-budget');
  mkdirSync(join(root, 'out'), { recursive: true });
  mkdirSync(join(root, 'ignored'), { recursive: true });
  for (let i = 0; i < 5; i += 1) {
    writeFileSync(join(root, 'out', `f${i}.txt`), `out-${i}`);
    writeFileSync(join(root, 'ignored', `g${i}.txt`), `ign-${i}`);
  }
  const checkout = { repository: root, git: '/unused' };
  // Exactly at budget (5 entries, budget 5): allowed.
  const atLimit = await scanUntracked(checkout, [], ['out/', 'ignored/'], {
    ignoreCheckFolders: new Set(['out/']),
    ignoreWalkBudget: 5,
  });
  assert.equal(atLimit.ignoreFileFound, false);
  assert.equal(atLimit.digest, referenceUntrackedDigest(root, [], ['out/', 'ignored/']).digest);

  // One entry over budget (6 entries, budget 5): fails closed on `out/`.
  writeFileSync(join(root, 'out', 'f5.txt'), 'out-5');
  const overLimit = await scanUntracked(checkout, [], ['out/', 'ignored/'], {
    ignoreCheckFolders: new Set(['out/']),
    ignoreWalkBudget: 5,
  });
  assert.equal(overLimit.ignoreFileFound, true);

  // Already-ignored folder with > budget entries (6 entries, budget 5) is NOT checked for ignore
  // budget and hashes every single file without truncation.
  writeFileSync(join(root, 'ignored', 'g5.txt'), 'ign-5');
  const ignoredOnly = await scanUntracked(checkout, [], ['ignored/'], {
    ignoreCheckFolders: new Set(),
    ignoreWalkBudget: 5,
  });
  assert.equal(ignoredOnly.ignoreFileFound, false);
  assert.equal(ignoredOnly.digest, referenceUntrackedDigest(root, [], ['ignored/']).digest);
});

test('mocked future input.now cannot bypass the real wall-clock 2-second racy window', async (t) => {
  const world = await executionWorld(t, {
    externalReports: true,
    baseFiles: { '.gitignore': '.cache\n' },
  });
  const cacheFile = join(world.world.toy.repository, '.cache');
  writeFileSync(cacheFile, 'aaaa');
  // Mock input.now +1 hour in the future while `.cache` was just written on real OS wall clock.
  const futureClock = () => new Date(Date.now() + 3_600_000);
  const run = executed(
    await executePlan(
      world.input(
        {
          ...allGreen,
          build: ends(0, undefined, () => {
            writeFileSync(cacheFile, 'bbbb');
          }),
        },
        { now: futureClock },
      ),
    ),
  );
  assert.equal(run.verdict, 'passed');
  const journal = loadJournal(world.journalRoot, run.run);
  const exec0 = readExecutionRecord(await bytes(world, journal.dispatches[0]!.terminal!.execution));
  assert.ok(exec0.schemaVersion === 2 && exec0.inputs !== null);
  assert.notEqual(exec0.inputs.before, exec0.inputs.after);
});

test(
  'POSIX live device check verifies real ctime movement, skips probe when HOME is inside checkout, and records FIFO as special without hanging',
  { skip: process.platform === 'win32' && 'POSIX live probe and mkfifo check' },
  async (t) => {
    const root = temporaryFolder(t, 'v1100-posix-live');
    mkdirSync(join(root, 'cache'), { recursive: true });
    const file = join(root, 'cache', 'item.txt');
    writeFileSync(file, 'hello');
    const fifo = join(root, 'cache', 'pipe.fifo');
    execFileSync('mkfifo', [fifo]);
    const st = lstatSync(file, { bigint: true });
    const checkout = { repository: root, git: '/unused' };

    // Live device check on real Linux/macOS filesystem must succeed and allow warm cache hits.
    const liveCache = createIgnoredHashCache({
      clockNs: () => st.ctimeNs + 10_000_000_000n,
    });
    const deviceSupported = await liveCache.deviceSupportsStatCache(
      st.dev,
      file,
      realpathSync.native(root),
    );
    assert.equal(deviceSupported, true, 'local POSIX filesystem must pass live statfs/ctime check');

    const first = await scanUntracked(checkout, [], ['cache/'], {
      cache: liveCache,
      nonIgnored: new Set(),
    });
    assert.equal(first.digest, referenceUntrackedDigest(root, [], ['cache/']).digest);
    assert.equal(liveCache.entries.has('cache/item.txt'), true);
    assert.equal(liveCache.entries.has('cache/pipe.fifo'), false);

    // Redirect HOME inside the checkout: probe must never create `.temrax` inside the checkout.
    const savedHome = process.env.HOME;
    const innerHome = join(root, 'inner-home');
    mkdirSync(innerHome, { recursive: true });
    process.env.HOME = innerHome;
    try {
      const innerCache = createIgnoredHashCache({
        clockNs: () => st.ctimeNs + 10_000_000_000n,
      });
      await innerCache.deviceSupportsStatCache(st.dev, file, realpathSync.native(root));
      assert.deepEqual(
        readdirSync(innerHome),
        [],
        'probe must never create files when HOME points inside the checkout',
      );
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  },
);

test('end-of-run cleanup removes newly appeared empty untracked folders deepest-first, logs them, preserves baseline and non-empty folders, and keeps V1.73 green reuse working', async (t) => {
  const groups = [
    {
      group: 'toy-alpha',
      steps: [testStep('toy/test/alpha.test.ts', { runner: 'command', inputs: 'repository' })],
    },
  ];
  const w = await executionWorld(t, {
    verify: { effectLevel: 'required' },
    externalReports: true,
    baseFiles: { '.gitignore': 'target/\n' },
    groups,
  });
  const { plan, contract, toy, store } = w.world;
  const repo = toy.repository;
  const inventory = inventoryAnswer(plan);
  const count = countCases(plan, inventory);
  assert.equal(count.outcome, 'counted');
  const scaffold = planScaffold({
    binding: w.admission.binding,
    basePlan: plan,
    inventory: count.inventory,
  });
  const approval = await storeFullSelection(store, { contract, basePlan: plan, scaffold });
  const admission = w.world.admission({ approval: null, fullSelection: true });

  // Pre-existing ignored folders before the run starts: must NEVER be touched, even if empty
  // at start or emptied during the run.
  mkdirSync(join(repo, 'target', 'preexisting-empty'), { recursive: true });
  mkdirSync(join(repo, 'target', 'will-empty'), { recursive: true });
  writeFileSync(join(repo, 'target', 'will-empty', 'old.bin'), 'old');

  const runId = newRun();
  const verification = await runVerification({
    inventory,
    admission: { ...admission, approval },
    execution: w.input(
      {
        ...allGreen,
        alpha: ends(0, toyReport({ passed: 2, failed: 0, skipped: 0 }), () => {
          // Redux-Toolkit style: test creates a nested empty unignored folder inside a tracked dir.
          mkdirSync(join(repo, 'toy', 'test', 'tmp', 'nested', 'deep'), { recursive: true });
          // New empty folder inside baseline ignored target/.
          mkdirSync(join(repo, 'target', 'new-empty'), { recursive: true });
          // New mixed folder holding a file alongside an empty subfolder.
          mkdirSync(join(repo, 'target', 'mixed', 'empty-child'), { recursive: true });
          writeFileSync(join(repo, 'target', 'mixed', 'keep.txt'), 'keep');
          // Empty out a pre-existing baseline folder.
          rmSync(join(repo, 'target', 'will-empty', 'old.bin'));
        }),
      },
      { run: runId },
    ),
  });
  assert.equal(verification.result.verdict, 'passed');
  assert.ok(verification.execution?.outcome === 'executed');
  const removed = verification.execution.removedEmptyFolders ?? [];
  assert.deepEqual(
    removed,
    [
      'toy/test/tmp/nested/deep',
      'toy/test/tmp/nested',
      'target/mixed/empty-child',
      'toy/test/tmp',
      'target/new-empty',
    ],
    'newly created empty folders must be removed deepest-first',
  );
  // Newly created empty folders are gone.
  assert.equal(existsSync(join(repo, 'toy', 'test', 'tmp')), false);
  assert.equal(existsSync(join(repo, 'target', 'new-empty')), false);
  assert.equal(existsSync(join(repo, 'target', 'mixed', 'empty-child')), false);
  // Baseline folders (whether empty at start or emptied during run) and non-empty folders stay.
  assert.equal(existsSync(join(repo, 'target', 'preexisting-empty')), true);
  assert.equal(existsSync(join(repo, 'target', 'will-empty')), true);
  assert.equal(existsSync(join(repo, 'target', 'mixed', 'keep.txt')), true);
  // Cleanup log beside the journal names the removed folders.
  const logFile = join(dirname(verification.execution.journal), 'removed-empty-folders');
  assert.equal(readFileSync(logFile, 'utf8'), removed.join('\n') + '\n');
  // Working tree is clean immediately after Run 1, so V1.73 deliveryGreen holds and Run 2 passes.
  assert.equal(
    await isWorkingTreeClean(
      { repository: toy.repository, git: toy.git },
      w.admission.binding.head,
    ),
    true,
  );
  const reusedGreen = await deliveryGreen({
    admission,
    execution: w.input(passing(), { run: newRun() }),
  });
  assert.equal(reusedGreen, verification.green);
  const run2 = executed(await executePlan(w.input(allGreen, { run: newRun() })));
  assert.equal(run2.verdict, 'passed');
  assert.equal(run2.removedEmptyFolders, undefined);

  // Refusal twin: an empty untracked folder present BEFORE the run still fails as dirty/tree_changed
  // and is never removed by the run.
  const preexisting = join(repo, 'toy', 'preexisting-unignored-empty');
  mkdirSync(preexisting, { recursive: true });
  const refused = await executePlan(w.input(allGreen, { run: newRun() }));
  assert.deepEqual(refused, { outcome: 'refused', reason: 'tree_changed' });
  assert.equal(existsSync(preexisting), true);
});

test('empty-folder cleanup never follows symbolic links or junctions and refuses tracked, baseline, or escaping paths', async (t) => {
  const root = temporaryFolder(t, 'v1100-empty-link-safety');
  const outside = temporaryFolder(t, 'v1100-empty-outside');
  const outsideEmpty = join(outside, 'target-empty');
  mkdirSync(outsideEmpty, { recursive: true });
  const insideEmpty = join(root, 'real-empty');
  mkdirSync(insideEmpty, { recursive: true });
  const insideLink = join(root, 'link-inside');
  const outsideLink = join(root, 'link-outside');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(insideEmpty, insideLink, linkType);
  symlinkSync(outsideEmpty, outsideLink, linkType);
  mkdirSync(join(root, 'tracked-dir'), { recursive: true });

  // scanUntracked with trackDirs never walks through directory links/junctions.
  const scanned = await scanUntracked(
    { repository: root, git: '/unused' },
    [],
    ['link-inside', 'link-outside', 'real-empty/'],
    { trackDirs: true },
  );
  assert.equal(scanned.dirNodes?.has('link-inside'), false);
  assert.equal(scanned.dirNodes?.has('link-outside'), false);
  assert.equal(scanned.dirNodes?.has('real-empty'), true);

  // Even under a forged/TOCTOU directory map, removeNewEmptyFolders refuses symlinks, paths
  // crossing a symlink, tracked dirs, baseline dirs, `.git`, and traversal segments.
  const forgedNodes = new Map([
    ['link-inside', { childDirs: [], hasOther: false }],
    ['link-outside', { childDirs: [], hasOther: false }],
    ['link-outside/sub', { childDirs: [], hasOther: false }],
    ['tracked-dir', { childDirs: [], hasOther: false }],
    ['real-empty', { childDirs: [], hasOther: false }],
    ['.git', { childDirs: [], hasOther: false }],
    ['../escape', { childDirs: [], hasOther: false }],
  ]);
  const removed = removeNewEmptyFolders(
    root,
    forgedNodes,
    new Set(['real-empty']),
    new Set(['tracked-dir']),
  );
  assert.deepEqual(removed, []);
  assert.equal(lstatSync(insideLink).isSymbolicLink(), true);
  assert.equal(lstatSync(outsideLink).isSymbolicLink(), true);
  assert.equal(existsSync(insideEmpty), true);
  assert.equal(existsSync(outsideEmpty), true);
  assert.equal(existsSync(join(root, 'tracked-dir')), true);
});
