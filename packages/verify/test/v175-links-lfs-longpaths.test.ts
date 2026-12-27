// V1.75 protective tests: Windows `core.symlinks=false` text-file symlinks, in-process Git blob
// digests (SHA-1 and SHA-256), `lfs.repositoryformatversion` allowlist boundaries, Windows
// `core.longpaths=true` scratch checkouts, and bounded concurrent tree walks.
import assert from 'node:assert/strict';
import childProcess, { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import {
  admitPlan,
  gitBlobDigest,
  gitSettings,
  planBinding,
  planScaffold,
  runBounded,
  TREE_WALK_CONCURRENCY,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type Admission,
} from '../src/index.ts';
import { isTreeIntact, matchesWindowsSymlinkTarget, workingTreeDifference } from '../src/git.ts';
import { addCheckout, removeCheckout } from '../../vcs-github/src/git.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { linksToFiles } from './support/links.ts';
import { gitExecutable, temporaryFolder, toyProfile, volumeJunction } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;

async function admitNow(
  world: ToyWorld,
  base = world.base,
  candidate = { repository: world.toy.repository, git: world.toy.git },
): Promise<Admission> {
  const { plan, inventory } = await world.planNow({ base });
  const binding = planBinding({
    head: world.toy.run('rev-parse', 'HEAD'),
    tree: world.toy.run('rev-parse', 'HEAD^{tree}'),
    base,
    contract: world.contract,
    profile: toyProfile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.approve({}, scaffold, plan);
  return admitPlan(world.admission({ approval, base, basePlan: plan, inventory, candidate }));
}

/** Commits a `120000` symbolic link via Git plumbing so tests run on Windows without Dev Mode. */
function commitSymlink(world: ToyWorld, linkPath: string, target: string, writeStub = true) {
  const blob = world.toy.feed(target, 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--add', '--cacheinfo', `120000,${blob},${linkPath}`);
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Add link ${linkPath}`);
  if (writeStub) world.toy.write({ [linkPath]: target });
  return blob;
}

const sha256File = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

// --- Point 2: In-process Git blob digest (independent vectors + real Git proof + O(1) spawns) ---

const DIGEST_VECTORS: readonly {
  readonly label: string;
  readonly bytes: Buffer;
  readonly sha1: string;
  readonly sha256: string;
}[] = [
  {
    label: 'empty',
    bytes: Buffer.from('', 'utf8'),
    sha1: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
    sha256: '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813',
  },
  {
    label: 'plain target',
    bytes: Buffer.from('target.txt', 'utf8'),
    sha1: '4cbb553f3f4ac2ee7b01ff6c951d6bf583c39c15',
    sha256: '8edaa00b6a3bb3f93168959cad1a6e971a6a448c06e146992be90e1259517afd',
  },
  {
    label: 'trailing LF',
    bytes: Buffer.from('target.txt\n', 'utf8'),
    sha1: '55562a1421e87c4c628d98a410e262f1b31512ce',
    sha256: '44e2bfbff7005019bbeb4e837ef7056683c2b4fa697920d51a4ae381c0b08c5c',
  },
  {
    label: 'trailing CRLF',
    bytes: Buffer.from('target.txt\r\n', 'utf8'),
    sha1: 'c56d141f1282a6760e592d4221816095023a7d5d',
    sha256: '083d655e20f8dd38f6107deadfc8f9d77f7ec7916b72089c3bd02afd1c9f9693',
  },
  {
    label: 'relative parent',
    bytes: Buffer.from('../shared/README.md', 'utf8'),
    sha1: 'ed35a3fa542549cadd64b99e6eedc14bf9295c31',
    sha256: '428e958c546d879ef0e823ac751c66269fe8e9a47d89cfcb9d5b6fbdfc937b77',
  },
  {
    label: 'multi-byte UTF-8 NFC',
    bytes: Buffer.from('docs/über-café.md', 'utf8'),
    sha1: 'e56aee966748a35f2aacb4b672ebd7e9ac06a8f7',
    sha256: 'f3bf7398ce99ec8549bd8385bbec9988d3664e9c35bf81ea53444eb08b4cdb6a',
  },
  {
    label: 'multi-byte UTF-8 NFD',
    bytes: Buffer.from('docs/u\u0308ber-cafe\u0301.md', 'utf8'),
    sha1: 'df4c4bdeddd1dad2e232a6af27d5b0ed8b8a9bae',
    sha256: 'cdfe03446a5218805f13eadb2fa2d78263853370ad780f19fecd674f96022018',
  },
  {
    label: 'surrogate pair emoji',
    bytes: Buffer.from('a/😀.txt', 'utf8'),
    sha1: '075359f6b835b911ab82f7450c95fc579fdbf6c7',
    sha256: '40eb88d510af85005de937f9b3938af7d6a5d4b260ed7d11c3048c7dd7cae077',
  },
  {
    label: 'spaces in path',
    bytes: Buffer.from('./dir with spaces/file.txt', 'utf8'),
    sha1: '87e09adb6abb535ee8ac6f66b026dbae207dbcb1',
    sha256: '21ca60e622896cd079cf1a8deea6e1d9fd2721f995242ed491e67e7e596ae45d',
  },
  {
    label: 'non-UTF-8 raw bytes',
    bytes: Buffer.from([0x61, 0x2f, 0xff, 0x80]),
    sha1: '084503a7153e9d802281512daf49c7c12870c923',
    sha256: '74eca7ab618d6a2967352b3b1e9950348b9fc15b4fec36a96c4da48f53e660f9',
  },
  {
    label: 'NUL',
    bytes: Buffer.from('a\0b', 'utf8'),
    sha1: '20b5be91886d0b6f26dc98a225c0dac05fe2c86e',
    sha256: '156f8d6ce2159c6f8d083e1e0386671ea6672a4af651e5998b11d02697a40647',
  },
  {
    label: 'header injection probe',
    bytes: Buffer.from('blob 10\0target.txt', 'utf8'),
    sha1: 'f06425eee5e492ca4c38f20ea2df2dc7f7375e37',
    sha256: '3a9702ebf41e19c677e5b5b8d693309841445254ad88de1d353fc95df2cd3678',
  },
];

test('in-process Git blob digest matches real git hash-object for SHA-1 and SHA-256', (t) => {
  const git = gitExecutable;
  const sha1Repo = temporaryFolder(t, 'blob-sha1');
  const sha256Repo = temporaryFolder(t, 'blob-sha256');
  execFileSync(git, ['init', '--quiet', sha1Repo]);
  execFileSync(git, ['init', '--quiet', '--object-format=sha256', sha256Repo]);
  for (const vector of DIGEST_VECTORS) {
    const actualSha1 = gitBlobDigest(vector.bytes, 40);
    const gitSha1 = execFileSync(git, ['-C', sha1Repo, 'hash-object', '--no-filters', '--stdin'], {
      input: vector.bytes,
      encoding: 'utf8',
    }).trim();
    assert.equal(actualSha1, vector.sha1, `sha1 vector: ${vector.label}`);
    assert.equal(actualSha1, gitSha1, `sha1 vs git: ${vector.label}`);

    const actualSha256 = gitBlobDigest(vector.bytes, 64);
    const gitSha256 = execFileSync(
      git,
      ['-C', sha256Repo, 'hash-object', '--no-filters', '--stdin'],
      { input: vector.bytes, encoding: 'utf8' },
    ).trim();
    assert.equal(actualSha256, vector.sha256, `sha256 vector: ${vector.label}`);
    assert.equal(actualSha256, gitSha256, `sha256 vs git: ${vector.label}`);
  }
  // 4 KiB vector (D1) compared directly against real Git for SHA-1 and SHA-256.
  const fourKib = Buffer.alloc(4096, 0x61);
  assert.equal(
    gitBlobDigest(fourKib, 40),
    execFileSync(git, ['-C', sha1Repo, 'hash-object', '--no-filters', '--stdin'], {
      input: fourKib,
      encoding: 'utf8',
    }).trim(),
    'sha1 4 KiB',
  );
  assert.equal(
    gitBlobDigest(fourKib, 64),
    execFileSync(git, ['-C', sha256Repo, 'hash-object', '--no-filters', '--stdin'], {
      input: fourKib,
      encoding: 'utf8',
    }).trim(),
    'sha256 4 KiB',
  );
  // Header injection must never collide with plain target, and bad OID lengths fail closed.
  assert.notEqual(
    gitBlobDigest(Buffer.from('blob 10\0target.txt'), 40),
    gitBlobDigest(Buffer.from('target.txt'), 40),
  );
  for (const invalid of [0, 39, 41, 63, 65])
    assert.throws(
      () => gitBlobDigest(Buffer.from('target.txt'), invalid),
      (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
    );
});

test('in-process link hashing performs zero per-symlink git hash-object spawns', async (t) => {
  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  const blob = world.toy.feed('target.txt', 'hash-object', '-w', '--stdin');
  const countSpawns = async (linkCount: number) => {
    for (let i = 0; i < linkCount; i++) {
      const name = `links/link-${i}.txt`;
      world.toy.run('update-index', '--add', '--cacheinfo', `120000,${blob},${name}`);
      world.toy.write({ [name]: 'target.txt' });
    }
    world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', `Links ${linkCount}`);
    const head = world.toy.run('rev-parse', 'HEAD');
    const starts: (readonly string[])[] = [];
    const target = childProcess as unknown as Record<'execFile', (...args: unknown[]) => unknown>;
    const original = target.execFile;
    target.execFile = function counting(this: unknown, ...call: unknown[]) {
      const [file, args] = call as [string, string[]];
      if (file === world.toy.git) starts.push(args);
      return Reflect.apply(original, this, call);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(await workingTreeDifference(world.toy, head), null);
    } finally {
      target.execFile = original;
      syncBuiltinESMExports();
    }
    return {
      total: starts.length,
      stdinHashes: starts.filter(
        (args) =>
          args.includes('hash-object') &&
          args.includes('--stdin') &&
          !args.includes('--stdin-paths'),
      ).length,
    };
  };
  const one = await countSpawns(1);
  const fifty = await countSpawns(50);
  assert.equal(one.stdinHashes, 0);
  assert.equal(fifty.stdinHashes, 0);
  assert.equal(fifty.total, one.total);
});

// --- Point 1: core.symlinks=false text-file symlinks + adversarial refusals ---

test('core.symlinks=false accepts exact-blob text-file symlinks and refuses every nearest wrong case', async (t) => {
  // Own global and system Git config across the entire link fixture (L1-L4).
  const globalCfg = join(temporaryFolder(t, 'global-symlinks'), 'gitconfig');
  writeFileSync(globalCfg, '');
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevSystem = process.env.GIT_CONFIG_SYSTEM;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  delete process.env.GIT_CONFIG_SYSTEM;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevSystem === undefined) delete process.env.GIT_CONFIG_SYSTEM;
    else process.env.GIT_CONFIG_SYSTEM = prevSystem;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
  });

  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  // L1 (1-V1, 1-V2, 1-V3): plain, relative .., and multi-byte UTF-8 targets.
  commitSymlink(world, 'docs/link.txt', 'target.txt');
  world.toy.commit({ 'packages/b/README.md': '# Hello real README content\n' }, 'Target');
  commitSymlink(world, 'packages/a/rel.md', '../b/README.md');
  commitSymlink(world, 'docs/uni.md', 'docs/über-café.md');
  commitSymlink(world, 'docs/lf-link.txt', 'target.txt\n');
  // 1-V5: regular 100644 file containing literal `..` text.
  world.toy.commit({ 'src/rel.txt': '../../outside.txt' }, 'Regular file with dotdot');
  const head = world.toy.run('rev-parse', 'HEAD');
  assert.equal(await workingTreeDifference(world.toy, head), null);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // L2(a) (1-R5): changed link target (1 byte / prefix / case).
  for (const mutated of [
    'target.txu',
    'other.txt',
    './target.txt',
    'TARGET.TXT',
    '../../outside.txt',
  ]) {
    world.toy.write({ 'docs/link.txt': mutated });
    assert.equal(
      await workingTreeDifference(world.toy, head),
      'dirty_tree',
      `mutated target: ${mutated}`,
    );
    world.toy.write({ 'docs/link.txt': 'target.txt' });
    assert.equal(await workingTreeDifference(world.toy, head), null, `undone: ${mutated}`);
  }

  // L2(b) (1-R3): link turned into real file holding dereferenced content instead of target path.
  // The same target with the separators of Windows is another text.
  for (const text of ['# Hello real README content\n', '..\\b\\README.md']) {
    world.toy.write({ 'packages/a/rel.md': text });
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree', text);
    world.toy.write({ 'packages/a/rel.md': '../b/README.md' });
    assert.equal(await workingTreeDifference(world.toy, head), null, `undone: ${text}`);
  }

  // L2(c) (1-R6): under core.autocrlf=true, stub + LF, stub + CRLF, and committed LF target with CRLF stub.
  world.toy.run('config', 'core.autocrlf', 'true');
  for (const eol of ['target.txt\n', 'target.txt\r\n']) {
    world.toy.write({ 'docs/link.txt': eol });
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree', 'eol mutation');
    world.toy.write({ 'docs/link.txt': 'target.txt' });
    assert.equal(await workingTreeDifference(world.toy, head), null, 'eol undone');
  }
  world.toy.write({ 'docs/lf-link.txt': 'target.txt\r\n' });
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.write({ 'docs/lf-link.txt': 'target.txt\n' });
  assert.equal(await workingTreeDifference(world.toy, head), null);
  world.toy.run('config', '--unset', 'core.autocrlf');

  // L2(d) (2-R1): NFC vs NFD mismatch must refuse.
  world.toy.write({ 'docs/uni.md': 'docs/u\u0308ber-cafe\u0301.md' });
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.write({ 'docs/uni.md': 'docs/über-café.md' });
  assert.equal(await workingTreeDifference(world.toy, head), null);

  // L2(e): an execute bit, where the file system has one.
  if (process.platform !== 'win32') {
    const link = join(world.toy.repository, 'docs', 'link.txt');
    chmodSync(link, 0o744);
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree', 'execute bit');
    chmodSync(link, 0o644);
    assert.equal(await workingTreeDifference(world.toy, head), null, 'execute bit undone');
  }

  // L4(i): core.symlinks unset everywhere (empty global, nosystem, unset local) -> dirty_tree.
  world.toy.run('config', '--unset', 'core.symlinks');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');

  // L4(ii) (1-V6 / 1-R2): global false + local true -> dirty_tree; global false + local unset -> null.
  writeFileSync(globalCfg, '[core]\n\tsymlinks = false\n');
  world.toy.run('config', 'core.symlinks', 'true');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.run('config', '--unset', 'core.symlinks');
  assert.equal(await workingTreeDifference(world.toy, head), null);
  writeFileSync(globalCfg, '[core]\n\tsymlinks = true\n');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  // The setting of the repository comes first.
  world.toy.run('config', 'core.symlinks', 'false');
  assert.equal(await workingTreeDifference(world.toy, head), null);
  world.toy.run('config', '--unset', 'core.symlinks');

  // L5 (1-R11): invalid boolean in global config (local unset) refuses as dirty_tree;
  // invalid local `.git/config` fails closed via Git (`git_failed`); restoring `false` admits.
  writeFileSync(globalCfg, '[core]\n\tsymlinks = maybe\n');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  // The same for a file of the user that Git cannot parse, whatever stands in it.
  writeFileSync(globalCfg, '[core]\n\tsymlinks = false\n[core\n');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  writeFileSync(globalCfg, '');
  world.toy.run('config', 'core.symlinks', 'notabool');
  await assert.rejects(
    () => workingTreeDifference(world.toy, head),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
  );
  world.toy.run('config', 'core.symlinks', 'false');
  assert.equal(await workingTreeDifference(world.toy, head), null);

  // L3 (1-R9a): 120000 entry replaced by directory refuses.
  rmSync(join(world.toy.repository, 'docs', 'link.txt'));
  mkdirSync(join(world.toy.repository, 'docs', 'link.txt'));
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  rmSync(join(world.toy.repository, 'docs', 'link.txt'), { recursive: true });
  world.toy.write({ 'docs/link.txt': 'target.txt' });
  assert.equal(await workingTreeDifference(world.toy, head), null);

  // 1-R10: case-only rename of 120000 entry refuses.
  renameSync(
    join(world.toy.repository, 'docs', 'link.txt'),
    join(world.toy.repository, 'docs', 'Link.txt'),
  );
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  renameSync(
    join(world.toy.repository, 'docs', 'Link.txt'),
    join(world.toy.repository, 'docs', 'link.txt'),
  );
  assert.equal(await workingTreeDifference(world.toy, head), null);

  // 1-R4: staged mode change 120000 -> 100644 against HEAD refuses.
  const blob = world.toy.feed('target.txt', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--cacheinfo', `100644,${blob},docs/link.txt`);
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.run('update-index', '--cacheinfo', `120000,${blob},docs/link.txt`);
  assert.equal(await workingTreeDifference(world.toy, head), null);
});

/** The user's own Git settings in a file, and none of the system. */
function userSettings(t: test.TestContext, text: string): string {
  const file = join(temporaryFolder(t, 'user-settings'), 'gitconfig');
  writeFileSync(file, text);
  const own = { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: undefined };
  const previous = Object.keys(own).map((key) => [key, process.env[key]] as const);
  const set = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  t.after(() => previous.forEach(([key, value]) => set(key, value)));
  for (const [key, value] of Object.entries(own)) set(key, value);
  return file;
}

/**
 * A real clone of the world's repository, and a check of it: admission says the same as Git's status on a
 * fresh index, and leaves the clone's own index and configuration as they are.
 */
function realClone(t: test.TestContext, world: ToyWorld, ...options: string[]) {
  const root = temporaryFolder(t, 'real-clone');
  const repository = join(root, 'clone');
  const { git } = world.toy;
  const from = ['clone', '--quiet', '--no-local', ...options, world.toy.repository, repository];
  execFileSync(git, from, { stdio: 'pipe' });
  const index = { ...process.env, GIT_INDEX_FILE: join(root, 'fresh-index') };
  const ask = (...args: string[]) =>
    execFileSync(git, ['-C', repository, ...args], { encoding: 'utf8', env: index });
  const own = () => ['index', 'config'].map((name) => sha256File(join(repository, '.git', name)));
  const check = async (expected: string, what: string) => {
    ask('read-tree', 'HEAD');
    assert.equal(ask('status', '--porcelain') === '', expected === 'admitted', what);
    const before = own();
    const admission = await admitNow(world, world.base, { repository, git });
    assert.equal(reasonOf(admission), expected, what);
    const difference = await workingTreeDifference(
      { repository, git },
      ask('rev-parse', 'HEAD').trim(),
    );
    assert.equal(difference ?? 'admitted', expected, what);
    assert.deepEqual(own(), before, what);
  };
  return { path: (name: string) => join(repository, ...name.split('/')), check };
}

for (const [objectFormat, length] of [
  ['sha1', 40],
  ['sha256', 64],
] as const)
  test(`a real ${objectFormat} clone without links is admitted as Git wrote it, and its status agrees`, async (t) => {
    userSettings(t, '');
    const world = await toyWorld(t, { objectFormat });
    assert.equal(world.head.length, length);
    world.toy.run('config', 'core.symlinks', 'false');
    const links = {
      HomebrewFormula: 'pkg/brew',
      'docs/file-link': '../pkg/file.txt',
      'docs/uni.md': 'docs/über/café.md',
    };
    for (const [path, target] of Object.entries(links)) commitSymlink(world, path, target);
    const clone = realClone(t, world, '--config', 'core.symlinks=false');
    for (const [path, target] of Object.entries(links)) {
      assert.equal(lstatSync(clone.path(path)).isFile(), true, path);
      assert.equal(readFileSync(clone.path(path), 'utf8'), target);
    }
    await clone.check('admitted', 'as Git wrote it');
    for (const [path, target] of Object.entries(links)) {
      writeFileSync(clone.path(path), `${target}x`);
      await clone.check('dirty_tree', path);
      writeFileSync(clone.path(path), target);
    }
    await clone.check('admitted', 'restored');
  });

test('the setting for links comes from the system, then the user, then the repository', async (t) => {
  const user = userSettings(t, '');
  const system = join(temporaryFolder(t, 'system-settings'), 'gitconfig');
  // `userSettings` puts these back at the end.
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  const world = await toyWorld(t);
  commitSymlink(world, 'docs/link.txt', 'target.txt');
  const head = world.toy.run('rev-parse', 'HEAD');
  world.toy.run('config', 'extensions.worktreeConfig', 'true');
  // On Windows `git init` may have written one.
  world.toy.run('config', 'core.symlinks', 'false');
  world.toy.run('config', '--unset', 'core.symlinks');
  const own = join(world.toy.repository, '.git', 'config');
  const unset = readFileSync(own, 'utf8');
  // `key` stands for the key without a value, which Git reads as true.
  const text = (value: string) =>
    value === '' ? '' : `[core]\n\tsymlinks${value === 'key' ? '' : ` = ${value}`}\n`;
  for (const [inSystem, inUser, inRepository, expected] of [
    ['false', '', '', null],
    ['true', '', '', 'dirty_tree'],
    ['true', 'false', '', null],
    ['false', 'true', '', 'dirty_tree'],
    ['true', 'true', 'false', null],
    ['false', 'false', 'true', 'dirty_tree'],
    ['', '', '', 'dirty_tree'],
    ['', 'no', '', null],
    ['false', 'key', '', 'dirty_tree'],
    // Git answers nothing for what is no boolean. The value of the system does not count then.
    ['false', 'maybe', '', 'dirty_tree'],
    ['false', '', '', null],
  ] as const) {
    writeFileSync(system, text(inSystem));
    writeFileSync(user, text(inUser));
    writeFileSync(own, unset + text(inRepository));
    const what = [inSystem, inUser, inRepository].join();
    assert.equal(await workingTreeDifference(world.toy, head), expected, what);
    const ask = ['-C', world.toy.repository, 'config', '--type=bool', 'core.symlinks'];
    const answer = spawnSync(world.toy.git, ask, { encoding: 'utf8' });
    assert.equal(answer.stdout.trim() === 'false', expected === null, `Git: ${what}`);
  }
  // In the repository's own file it stops Git itself, whatever the user says.
  writeFileSync(user, text('false'));
  writeFileSync(own, unset + text('maybe'));
  await assert.rejects(
    () => workingTreeDifference(world.toy, head),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
  );
  writeFileSync(own, unset);
  assert.equal(await workingTreeDifference(world.toy, head), null);
  // The same two answers for a file that cannot be read. No system reads a folder as one.
  writeFileSync(system, '');
  const folder = temporaryFolder(t, 'settings-folder');
  process.env.GIT_CONFIG_GLOBAL = folder;
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  // The value of the system still counts then, and the other way round.
  writeFileSync(system, text('false'));
  assert.equal(await workingTreeDifference(world.toy, head), null);
  process.env.GIT_CONFIG_GLOBAL = user;
  writeFileSync(user, '');
  process.env.GIT_CONFIG_SYSTEM = folder;
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  writeFileSync(user, text('false'));
  assert.equal(await workingTreeDifference(world.toy, head), null);
  process.env.GIT_CONFIG_SYSTEM = system;
  writeFileSync(system, '');
  renameSync(own, `${own}.aside`);
  mkdirSync(own);
  await assert.rejects(
    () => workingTreeDifference(world.toy, head),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
  );
  rmdirSync(own);
  renameSync(`${own}.aside`, own);
  assert.equal(await workingTreeDifference(world.toy, head), null);
  // Nor one without the right for it. Windows has no such mode, and root reads every file.
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    chmodSync(user, 0o000);
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
    chmodSync(user, 0o600);
    assert.equal(await workingTreeDifference(world.toy, head), null);
    chmodSync(own, 0o000);
    await assert.rejects(
      () => workingTreeDifference(world.toy, head),
      (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
    );
    chmodSync(own, 0o600);
    assert.equal(await workingTreeDifference(world.toy, head), null);
  }
  // What a caller hands over in the environment is not read, in neither direction.
  const handOver = (value: string) => {
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'core.symlinks';
    process.env.GIT_CONFIG_VALUE_0 = value;
  };
  t.after(() => {
    for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`];
  });
  for (const [inUser, handed, expected] of [
    ['true', 'false', 'dirty_tree'],
    ['false', 'true', null],
  ] as const) {
    writeFileSync(user, text(inUser));
    handOver(handed);
    const ask = ['-C', world.toy.repository, 'config', '--type=bool', 'core.symlinks'];
    assert.equal(spawnSync(world.toy.git, ask, { encoding: 'utf8' }).stdout.trim(), handed);
    assert.equal(await workingTreeDifference(world.toy, head), expected, handed);
  }
  for (const name of ['COUNT', 'KEY_0', 'VALUE_0']) delete process.env[`GIT_CONFIG_${name}`];
  // The configuration of the worktree comes last.
  writeFileSync(own, unset + text('false'));
  world.toy.run('config', '--worktree', 'core.symlinks', 'true');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.run('config', '--worktree', '--unset', 'core.symlinks');
  assert.equal(await workingTreeDifference(world.toy, head), null);
});

test('a path of 298 characters is admitted when only the user has set long paths and line endings', async (t) => {
  userSettings(t, '[core]\n\tlongpaths = true\n\tautocrlf = true\n\tsymlinks = false\n');
  const world = await toyWorld(t);
  const long = `${'segment_of_forty_two_characters_1234567890/'.repeat(6)}${'x'.repeat(36)}.txt`;
  assert.equal(long.length, 298);
  const blob = world.toy.feed('one\ntwo\n', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--add', '--cacheinfo', `100644,${blob},${long}`);
  // The source needs no long path itself, so the link is added to the index alone, too.
  commitSymlink(world, 'docs/link.txt', 'target.txt', false);
  const longLink = `${long.slice(0, -4)}.lnk`;
  assert.equal(longLink.length, 298);
  commitSymlink(world, longLink, 'target.txt', false);
  const clone = realClone(t, world);
  // Git for Windows writes what it found about links into a clone. Only the user's file shall say it.
  const own = (...args: string[]) =>
    spawnSync(world.toy.git, ['-C', clone.path(''), 'config', '--local', ...args], {
      encoding: 'utf8',
    });
  own('--unset-all', 'core.symlinks');
  const three = own('--get-regexp', '^core\\.(longpaths|autocrlf|symlinks)$');
  assert.deepEqual([three.status, three.stdout], [1, '']);
  assert.equal(readFileSync(clone.path(long), 'utf8'), 'one\r\ntwo\r\n');
  await clone.check('admitted', 'as Git wrote it');
  for (const [path, text] of [
    [long, 'one\r\nthree\r\n'],
    ['docs/link.txt', 'other.txt'],
    [longLink, 'other.txt'],
  ] as const) {
    const before = readFileSync(clone.path(path));
    writeFileSync(clone.path(path), text);
    await clone.check('dirty_tree', path);
    writeFileSync(clone.path(path), before);
    await clone.check('admitted', `${path} restored`);
  }
});

test('POSIX real symlinks work, and regular file stub without core.symlinks=false refuses', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows has these cases in the test of nested links and in the one of the setting');
    return;
  }
  const world = await toyWorld(t);
  const linkPath = join(world.toy.repository, 'docs', 'real-link.txt');
  mkdirSync(join(world.toy.repository, 'docs'), { recursive: true });
  symlinkSync('dangling-target.txt', linkPath);
  world.toy.run('add', 'docs/real-link.txt');
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add real symlink');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // Replace real symlink with regular file holding exact target string -> dirty_tree.
  unlinkSync(linkPath);
  writeFileSync(linkPath, 'dangling-target.txt');
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');

  // With core.symlinks=false, plain 0644 file matches, but executable bit 0755 refuses.
  world.toy.run('config', 'core.symlinks', 'false');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
  chmodSync(linkPath, 0o744);
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  chmodSync(linkPath, 0o644);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
  // What nobody can read is not known to be the target. An administrator reads everything.
  if (process.getuid?.() === 0) return;
  chmodSync(linkPath, 0o000);
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  chmodSync(linkPath, 0o644);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
});

test('SHA-256 repository verifies 120000 symlink stubs cleanly in-process', async (t) => {
  const git = gitExecutable;
  const repo = temporaryFolder(t, 'sha256-links');
  execFileSync(git, ['init', '--quiet', '--object-format=sha256', repo]);
  execFileSync(git, ['-C', repo, 'config', 'core.symlinks', 'false']);
  const blob = execFileSync(git, ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: Buffer.from('../shared/café.txt', 'utf8'),
    encoding: 'utf8',
  }).trim();
  assert.equal(blob.length, 64);
  const plain = execFileSync(git, ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: 'target.txt',
    encoding: 'utf8',
  }).trim();
  const unicode = execFileSync(git, ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: 'docs/über/café.md',
    encoding: 'utf8',
  }).trim();
  execFileSync(git, [
    '-C',
    repo,
    'update-index',
    '--add',
    '--cacheinfo',
    `120000,${blob},link.txt`,
    '--cacheinfo',
    `120000,${plain},plain.txt`,
    '--cacheinfo',
    `120000,${unicode},unicode`,
  ]);
  execFileSync(git, [
    '-C',
    repo,
    '-c',
    'user.name=T',
    '-c',
    'user.email=t@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'sha256 link',
  ]);
  const head = execFileSync(git, ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'link.txt'), '../shared/café.txt');
  writeFileSync(join(repo, 'plain.txt'), 'target.txt');
  writeFileSync(join(repo, 'unicode'), 'docs/über/café.md');
  assert.equal(await workingTreeDifference({ repository: repo, git }, head), null);
  // One byte each.
  for (const [name, changed, target] of [
    ['plain.txt', 'target.txT', 'target.txt'],
    ['unicode', 'docs/über/café.mD', 'docs/über/café.md'],
    ['link.txt', '../shared/café.txT', '../shared/café.txt'],
  ] as const) {
    writeFileSync(join(repo, name), changed);
    assert.equal(await workingTreeDifference({ repository: repo, git }, head), 'dirty_tree', name);
    writeFileSync(join(repo, name), target);
    assert.equal(await workingTreeDifference({ repository: repo, git }, head), null, name);
  }
  if (process.platform === 'win32') return;
  execFileSync(git, ['-C', repo, 'config', 'core.symlinks', 'true']);
  unlinkSync(join(repo, 'plain.txt'));
  symlinkSync('target.txt', join(repo, 'plain.txt'));
  unlinkSync(join(repo, 'unicode'));
  symlinkSync('docs/über/café.md', join(repo, 'unicode'));
  for (const [target, expected] of [
    ['../shared/café.txt', null],
    ['../shared/other.txt', 'dirty_tree'],
  ] as const) {
    unlinkSync(join(repo, 'link.txt'));
    symlinkSync(target, join(repo, 'link.txt'));
    assert.equal(await workingTreeDifference({ repository: repo, git }, head), expected, target);
  }
});

// --- Point 3: lfs.repositoryformatversion allowlist + strict refusal of all other lfs/filter keys ---

test('lfs.repositoryformatversion is inert while every other lfs.* and filter.* key refuses', async (t) => {
  const world = await toyWorld(t);
  world.toy.run('config', 'lfs.repositoryformatversion', '0');
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');

  // Case variant in .git/config also allowed.
  const cfgPath = join(world.toy.repository, '.git', 'config');
  const origCfg = readFileSync(cfgPath, 'utf8');
  world.toy.run('config', '--unset', 'lfs.repositoryformatversion');
  const without = readFileSync(cfgPath, 'utf8');
  writeFileSync(cfgPath, without + '\n[LFS]\n\tRepositoryFormatVersion = 0\n');
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  writeFileSync(cfgPath, origCfg);

  // K2: Twelve unsafe keys set together alongside lfs.repositoryformatversion=0 return exactly the twelve keys in order.
  // The seven other `lfs` variables stand in the manual of Git LFS, git-lfs-config(5).
  const combinedUnsafe: readonly (readonly [string, string])[] = [
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process'],
    ['filter.lfs.required', 'true'],
    ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
    ['lfs.concurrenttransfers', '8'],
    ['lfs.customtransfer.toy.path', '/bin/sh'],
    ['lfs.fetchexclude', '*'],
    ['lfs.https://example.invalid/toy.access', 'basic'],
    ['lfs.https://example.invalid/toy.repositoryformatversion', '0'],
    ['lfs.pushurl', 'https://example.invalid/lfs'],
    ['lfs.storage', './lfs'],
    ['lfs.url', 'https://example.invalid/lfs'],
  ];
  for (const [key, value] of combinedUnsafe) world.toy.run('config', key, value);
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), [
    'filter.lfs.clean',
    'filter.lfs.process',
    'filter.lfs.required',
    'filter.lfs.smudge',
    'lfs.concurrenttransfers',
    'lfs.customtransfer.toy.path',
    'lfs.fetchexclude',
    'lfs.https://example.invalid/toy.access',
    'lfs.https://example.invalid/toy.repositoryformatversion',
    'lfs.pushurl',
    'lfs.storage',
    'lfs.url',
  ]);
  for (const [key] of combinedUnsafe) world.toy.run('config', '--unset', key);
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);

  // Nearest wrong keys individually through admitPlan:
  const unsafe: readonly (readonly [string, string])[] = [
    ['lfs.url', 'https://example.invalid/lfs'],
    ['lfs.storage', './lfs'],
    ['lfs.fetchexclude', '*'],
    ['lfs.pushurl', 'https://example.invalid/lfs'],
    ['lfs.concurrenttransfers', '8'],
    ['lfs.repositoryformatversion2', '0'],
    ['lfs.repositoryformat', '0'],
    ['lfs.https://example.invalid.repositoryformatversion', '0'],
    // The one that Git LFS itself writes below an address, from the same manual.
    ['lfs.https://example.invalid/toy.access', 'basic'],
    ['lfs.customtransfer.evil.path', '/bin/sh'],
    ['filter.lfs.clean', 'git-lfs clean -- %f'],
    ['filter.lfs.smudge', 'git-lfs smudge -- %f'],
    ['filter.lfs.process', 'git-lfs filter-process'],
    ['filter.lfs.required', 'true'],
  ];
  for (const [key, value] of unsafe) {
    world.toy.run('config', key, value);
    const refused = await admitPlan(world.admission());
    assert.deepEqual(
      refused,
      { outcome: 'refused', reason: 'unsafe_git_configuration', keys: [key.toLowerCase()] },
      key,
    );
    world.toy.run('config', '--unset', key);
  }

  // 3-V3 / 3-R6: linked worktree config allows lfs.repositoryformatversion and refuses lfs.url.
  // There it stands in the configuration of the worktree alone.
  world.toy.run('config', '--unset', 'lfs.repositoryformatversion');
  world.toy.run('config', 'extensions.worktreeConfig', 'true');
  const linkedPath = join(temporaryFolder(t, 'wt-lfs'), 'linked');
  world.toy.run('worktree', 'add', '--detach', linkedPath, world.head);
  try {
    const linked = { repository: linkedPath, git: world.toy.git };
    execFileSync(world.toy.git, [
      '-C',
      linkedPath,
      'config',
      '--worktree',
      'LFS.RepositoryFormatVersion',
      '0',
    ]);
    assert.deepEqual(await untrustedConfigurationKeys(linked), []);
    assert.equal(
      reasonOf(await admitPlan(world.admission({ candidate: linked }))),
      'admitted',
      'the linked worktree',
    );
    execFileSync(world.toy.git, [
      '-C',
      linkedPath,
      'config',
      '--worktree',
      'lfs.url',
      'https://example.invalid/lfs',
    ]);
    assert.deepEqual(await untrustedConfigurationKeys(linked), ['lfs.url']);
  } finally {
    world.toy.run('worktree', 'remove', '--force', linkedPath);
  }
});

// --- Point 5: core.longpaths=true on Temrax-created Windows checkouts without config leak ---

test('Temrax scratch worktrees handle paths beyond 260 chars without touching repo config', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows MAX_PATH (260-char) core.longpaths check applies on win32 only');
    return;
  }
  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  world.toy.run('config', '--unset', 'core.autocrlf');
  assert.ok(gitSettings.includes('core.longpaths=true'));
  const seg = 'segment_with_forty_characters_1234567890';
  const deepFile = `${seg}/${seg}/${seg}/${seg}/${seg}/deep-target.txt`;
  const deepLink = `${seg}/${seg}/${seg}/${seg}/${seg}/deep-link.txt`;
  const cfgPath = join(world.toy.repository, '.git', 'config');
  // Create the long-path commit via Git plumbing so source repo never needs core.longpaths=true.
  const fileBlob = world.toy.feed('deep content\n', 'hash-object', '-w', '--stdin');
  const linkBlob = world.toy.feed('deep-target.txt', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--add', '--cacheinfo', `100644,${fileBlob},${deepFile}`);
  world.toy.run('update-index', '--add', '--cacheinfo', `120000,${linkBlob},${deepLink}`);
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add long paths');
  const commit = world.toy.run('rev-parse', 'HEAD');

  const cfgBefore = sha256File(cfgPath);
  const scratchParent = temporaryFolder(t, 'longpath-checkout');
  const scratchDir = join(scratchParent, 'wt');
  const fullDeepPath = join(scratchDir, ...deepFile.split('/'));
  assert.ok(fullDeepPath.length > 260, `expected >260 chars, got ${fullDeepPath.length}`);

  await addCheckout(world.toy, commit, scratchDir);
  try {
    // P2: file present with committed bytes, source repo .git/config byte-identical.
    assert.equal(readFileSync(fullDeepPath, 'utf8'), 'deep content\n');
    assert.equal(sha256File(cfgPath), cfgBefore);
    const scratchRepo = { repository: scratchDir, git: world.toy.git };
    assert.equal(await workingTreeDifference(scratchRepo, commit), null);
    // P1: under core.autocrlf=true, CRLF rewrite exercises scratch check-in on >260-char path.
    const globalCfg = join(temporaryFolder(t, 'longpath-autocrlf'), 'gitconfig');
    writeFileSync(globalCfg, '[core]\n\tautocrlf = true\n');
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    try {
      writeFileSync(fullDeepPath, 'deep content\r\n');
      assert.equal(await workingTreeDifference(scratchRepo, commit), null);
      writeFileSync(fullDeepPath, 'deep mutated\r\n');
      assert.equal(await workingTreeDifference(scratchRepo, commit), 'dirty_tree');
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
    }
    writeFileSync(fullDeepPath, 'deep content\n');
    writeFileSync(join(scratchDir, ...deepLink.split('/')), 'other-target.txt');
    assert.equal(await workingTreeDifference(scratchRepo, commit), 'dirty_tree');
  } finally {
    await removeCheckout(world.toy, scratchDir);
  }
  assert.equal(existsSync(scratchDir), false);
  const listed = world.toy
    .run('worktree', 'list', '--porcelain')
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('worktree '));
  assert.equal(listed.length, 1);
  assert.equal(sha256File(cfgPath), cfgBefore);
});

// --- Point 6: Bounded concurrency invariants + W2/W3 walk & pending call counts ---

test('runBounded enforces concurrency limit deterministically and drains cleanly on error', async () => {
  const sizes = [0, 1, 3, 4, 5, 9].map((n) => [n, 4] as const);
  for (const [n, limit] of [...sizes, [10, 3], [5, 2], [4, 1]] as const) {
    const items = Array.from({ length: n }, (_, i) => i);
    const pending: { index: number; resolve: () => void }[] = [];
    const output: (number | undefined)[] = new Array(n);
    const counts = new Array(n).fill(0);
    let active = 0;
    let peak = 0;
    const done = runBounded(items, limit, async (item, index) => {
      active += 1;
      peak = Math.max(peak, active);
      assert.ok(active <= limit, `n=${n}: active ${active} > ${limit}`);
      await new Promise<void>((resolve) => {
        pending.push({ index, resolve });
      });
      counts[index] += 1;
      output[index] = item * 10;
      active -= 1;
    });
    let remaining = n;
    while (remaining > 0) {
      await Promise.resolve();
      const expectedPending = Math.min(limit, remaining);
      assert.equal(pending.length, expectedPending, `n=${n}, remaining=${remaining}`);
      // Complete in reverse order to verify output position equals input position.
      const batch = pending.splice(0, pending.length).reverse();
      remaining -= batch.length;
      for (const entry of batch) entry.resolve();
      await Promise.resolve();
    }
    await done;
    assert.equal(active, 0);
    assert.equal(peak, Math.min(limit, n));
    assert.deepEqual(counts, new Array(n).fill(1));
    assert.deepEqual(
      output,
      items.map((item) => item * 10),
    );
  }
  // Rejecting tasks (including two simultaneous failures): no unhandled rejection, 0 pending at settlement.
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    let active = 0;
    const gates: { index: number; resolve: () => void; reject: (err: Error) => void }[] = [];
    const failing = runBounded([0, 1, 2, 3, 4, 5], 3, async (_item, index) => {
      active += 1;
      try {
        await new Promise<void>((resolve, reject) => {
          gates.push({ index, resolve, reject });
        });
      } finally {
        active -= 1;
      }
    });
    await Promise.resolve();
    assert.equal(gates.length, 3);
    const first = new Error('first-boom');
    let settled = false;
    failing.then(
      () => (settled = true),
      () => (settled = true),
    );
    // Not the first one in the list, so that the answer is the first in time.
    gates[1]!.reject(first);
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
    assert.equal(settled, false);
    assert.equal(active, 2);
    gates[0]!.reject(new Error('second-boom'));
    gates[2]!.resolve();
    await assert.rejects(failing, (error) => error === first);
    // What was still waiting did not start.
    assert.equal(gates.length, 3);
    assert.equal(active, 0);
    // Node reports what nobody handled before it takes the next answer of the file system.
    await fsPromises.stat(import.meta.filename);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('runBounded answers with the failure of a task that had waited, and starts nothing after it', async () => {
  const gates: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const begun: number[] = [];
  const failing = runBounded([0, 1, 2, 3, 4, 5, 6], 3, async (_item, index) => {
    begun.push(index);
    await new Promise<void>((resolve, reject) => gates.push({ resolve, reject }));
  });
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  };
  await settle();
  assert.deepEqual(begun, [0, 1, 2]);
  // The fourth had to wait for a place.
  gates[0]!.resolve();
  await settle();
  assert.deepEqual(begun, [0, 1, 2, 3]);
  const first = new Error('first');
  gates[3]!.reject(first);
  await settle();
  gates[1]!.resolve();
  gates[2]!.reject(new Error('second'));
  await assert.rejects(failing, (error) => error === first);
  assert.deepEqual(begun, [0, 1, 2, 3]);
});

test('runBounded takes a limit of 0 for 1, so that no task waits forever', async () => {
  const done: number[] = [];
  let active = 0;
  await runBounded([1, 2, 3], 0, async (item) => {
    active += 1;
    assert.equal(active, 1);
    await Promise.resolve();
    active -= 1;
    done.push(item);
  });
  assert.deepEqual(done, [1, 2, 3]);
});

for (const isReal of [false, true])
  test(`bounded concurrent tree walk checks >=70 files in >=35 folders (W4-W6) and preserves dirty_tree > line endings, links as ${isReal ? 'links' : 'text'}`, async (t) => {
    if (isReal && !linksToFiles(t)) return;
    const globalCfg = join(temporaryFolder(t, 'walk-global'), 'gitconfig');
    writeFileSync(globalCfg, '');
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = globalCfg;
    process.env.GIT_CONFIG_NOSYSTEM = '1';
    t.after(() => {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
    });

    const world = await toyWorld(t, {
      baseFiles: { '.gitignore': 'toy-build-output/\nFile-a.txt\n' },
    });
    world.toy.run('config', 'core.symlinks', String(isReal));
    world.toy.run('config', 'core.autocrlf', 'false');
    // 35 folders with three files and a link each.
    const setLink = (path: string, target: string) => {
      if (!isReal) return world.toy.write({ [path]: target });
      // Node 24.12 `rmSync(..., { force: true })` skips dangling symlinks; unlink the entry directly.
      try {
        unlinkSync(join(world.toy.repository, path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      symlinkSync(target, join(world.toy.repository, path));
    };
    const stubBlob = world.toy.feed('file-a.txt', 'hash-object', '-w', '--stdin');
    const folders = Array.from({ length: 35 }, (_, i) => `walk/d-${String(i).padStart(2, '0')}`);
    for (const [i, dir] of folders.entries())
      world.toy.write({
        [`${dir}/file-a.txt`]: `line-a-${i}\n`,
        [`${dir}/file-b.txt`]: `line-b-${i}\n`,
        [`${dir}/file-c.txt`]: `line-c-${i}\n`,
      });
    // By force, since the rule for `File-a.txt` matches here where case does not count.
    world.toy.run('add', '--force', '--', 'walk');
    const links = folders.map((dir) => `120000 ${stubBlob}\t${dir}/link.txt\n`).join('');
    world.toy.feed(links, 'update-index', '--index-info');
    for (const dir of folders) setLink(`${dir}/link.txt`, 'file-a.txt');
    world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add 35 walk folders');
    const head = world.toy.run('rev-parse', 'HEAD');
    assert.equal(world.toy.run('ls-tree', '-r', 'HEAD', 'walk').split('\n').length, 35 * 4);
    assert.equal(
      lstatSync(join(world.toy.repository, 'walk/d-34/link.txt')).isSymbolicLink(),
      isReal,
    );
    assert.ok(TREE_WALK_CONCURRENCY < 35, 'the folders need more than one turn of the pool');
    assert.equal(await workingTreeDifference(world.toy, head), null);
    assert.equal(await isTreeIntact(world.toy, head), true);

    // W4: Last tracked file in tree order changed, then deleted, each restored -> dirty_tree, then null.
    const lastFile = join(world.toy.repository, 'walk', 'd-34', 'file-c.txt');
    writeFileSync(lastFile, 'line-c-3x\n');
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
    writeFileSync(lastFile, 'line-c-34\n');
    assert.equal(await workingTreeDifference(world.toy, head), null);
    rmSync(lastFile);
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
    writeFileSync(lastFile, 'line-c-34\n');
    assert.equal(await workingTreeDifference(world.toy, head), null);

    // W5: Last tracked folder listing defect via isTreeIntact (FIFO on POSIX, case-only rename on Windows).
    const lastFileA = join(world.toy.repository, 'walk', 'd-34', 'file-a.txt');
    const lastRenamedA = join(world.toy.repository, 'walk', 'd-34', 'File-a.txt');
    if (process.platform !== 'win32') {
      const fifo = join(world.toy.repository, 'walk', 'd-34', 'pipe');
      execFileSync('mkfifo', [fifo]);
      assert.equal(await isTreeIntact(world.toy, head), false);
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
      rmSync(fifo);
      assert.equal(await isTreeIntact(world.toy, head), true);
      assert.equal(await workingTreeDifference(world.toy, head), null);
    } else {
      renameSync(lastFileA, lastRenamedA);
      assert.equal(await isTreeIntact(world.toy, head), false);
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
      renameSync(lastRenamedA, lastFileA);
      assert.equal(await isTreeIntact(world.toy, head), true);
      assert.equal(await workingTreeDifference(world.toy, head), null);
    }

    // Only the last tracked link changed.
    setLink('walk/d-34/link.txt', 'other.txt');
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
    setLink('walk/d-34/link.txt', 'file-a.txt');
    assert.equal(await workingTreeDifference(world.toy, head), null);

    // W6: CRLF-only -> dirty_tree_line_endings alone, then dirty_tree with stub change or W5 defect.
    world.toy.write({ 'walk/d-00/file-a.txt': 'line-a-0\r\n' });
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree_line_endings');
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree_line_endings');

    // The link beside that file, then the last one of all.
    for (const link of ['walk/d-00/link.txt', 'walk/d-34/link.txt']) {
      setLink(link, 'other.txt');
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree', link);
      assert.equal(reasonOf(await admitNow(world)), 'dirty_tree', link);
      setLink(link, 'file-a.txt');
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree_line_endings', link);
    }

    if (process.platform !== 'win32') {
      const fifo = join(world.toy.repository, 'walk', 'd-34', 'pipe');
      execFileSync('mkfifo', [fifo]);
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
      rmSync(fifo);
    } else {
      renameSync(lastFileA, lastRenamedA);
      assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
      renameSync(lastRenamedA, lastFileA);
    }
    world.toy.write({ 'walk/d-00/file-a.txt': 'line-a-0\n' });
    assert.equal(await workingTreeDifference(world.toy, head), null);
  });

test('concurrent walk validates parent directories before reading any child link stub', async (t) => {
  const globalCfg = join(temporaryFolder(t, 'parent-link-global'), 'gitconfig');
  writeFileSync(globalCfg, '');
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
  });

  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  commitSymlink(world, 'linked-dir/sub/stub.txt', 'target.txt');
  const head = world.toy.run('rev-parse', 'HEAD');
  assert.equal(await workingTreeDifference(world.toy, head), null);

  // Replace tracked parent directory with a symlink/junction to an external folder holding the stub.
  const external = temporaryFolder(t, 'external-target');
  mkdirSync(join(external, 'sub'), { recursive: true });
  writeFileSync(join(external, 'sub', 'stub.txt'), 'target.txt');
  const trackedDir = join(world.toy.repository, 'linked-dir');
  rmSync(trackedDir, { recursive: true, force: true });
  symlinkSync(external, trackedDir, process.platform === 'win32' ? 'junction' : 'dir');
  const opensCopy = () =>
    assert.equal(readFileSync(join(trackedDir, 'sub', 'stub.txt'), 'utf8'), 'target.txt');
  opensCopy();

  const reads: string[] = [];
  const targetFs = fsPromises as unknown as Record<
    'readFile',
    (...a: unknown[]) => Promise<unknown>
  >;
  const origReadFile = targetFs.readFile;
  targetFs.readFile = function recordingReadFile(this: unknown, ...args: unknown[]) {
    reads.push(String(args[0]));
    return Reflect.apply(origReadFile, this, args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  } finally {
    targetFs.readFile = origReadFile;
    syncBuiltinESMExports();
  }
  assert.deepEqual(
    reads.filter((p) => p.includes('stub.txt')),
    [],
  );

  if (process.platform === 'win32') {
    rmSync(trackedDir);
    world.toy.write({ 'linked-dir/sub/stub.txt': 'target.txt' });
    assert.equal(await workingTreeDifference(world.toy, head), null);
    // The same with a junction that Node takes for a folder.
    rmSync(trackedDir, { recursive: true });
    volumeJunction(external, trackedDir);
    opensCopy();
    assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  }

  // Twin: restoring the real directory and stub admits cleanly.
  rmSync(trackedDir, { recursive: true, force: true });
  world.toy.write({ 'linked-dir/sub/stub.txt': 'target.txt' });
  assert.equal(await workingTreeDifference(world.toy, head), null);
});

test('a tracked folder is not the one beside it whose name has the other Unicode form', async (t) => {
  if (process.platform === 'darwin') {
    t.skip('macOS opens one folder by both forms');
    return;
  }
  const composed = 'caf\u00e9';
  const decomposed = 'cafe\u0301';
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': `toy-build-output/\n/${decomposed}/\n*.pyc\n` },
  });
  // The neighbours that stay clean all the time: a name that a Mac has stored in the other form, alone
  // and beside its twin, and a folder of ignored files with such a name.
  world.toy.write({
    [`${composed}/a.txt`]: 'x\n',
    [`stored/nai\u0308ve/b.txt`]: 'x\n',
    [`both/${composed}/c.txt`]: 'x\n',
    [`both/${decomposed}/c.txt`]: 'x\n',
    [`both/${decomposed}-cache/d.pyc`]: 'x\n',
  });
  world.toy.run('add', composed, 'stored', 'both');
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Folder');
  const head = world.toy.run('rev-parse', 'HEAD');
  // An equal copy beside it, which a rule of the commit ignores.
  world.toy.write({ [`${decomposed}/a.txt`]: 'x\n' });
  assert.equal(await workingTreeDifference(world.toy, head), null);
  const tracked = join(world.toy.repository, composed);
  const copy = join(world.toy.repository, decomposed);
  rmSync(tracked, { recursive: true });
  if (process.platform === 'win32') volumeJunction(copy, tracked);
  else symlinkSync(copy, tracked, 'dir');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  // Node takes this junction for a folder.
  if (process.platform === 'win32') rmdirSync(tracked);
  else unlinkSync(tracked);
  world.toy.write({ [`${composed}/a.txt`]: 'x\n' });
  assert.equal(await workingTreeDifference(world.toy, head), null);
});

// --- V1.95: Windows real symlinks with nested targets, core.symlinks=false clones, and 298-char paths ---

test('matchesWindowsSymlinkTarget accepts plain relative backslash targets on win32 and refuses every unsafe spelling', () => {
  const validPairs: readonly (readonly [string, string])[] = [
    ['pkg\\brew', 'pkg/brew'],
    ['..\\pkg\\file.txt', '../pkg/file.txt'],
    ['pkg\\brew\\', 'pkg/brew/'],
    ['docs\\über\\café.md', 'docs/über/café.md'],
  ];
  for (const [disk, committed] of validPairs) {
    const raw = Buffer.from(disk, 'utf8');
    const sha1 = gitBlobDigest(Buffer.from(committed, 'utf8'), 40);
    const sha256 = gitBlobDigest(Buffer.from(committed, 'utf8'), 64);
    assert.equal(matchesWindowsSymlinkTarget(raw, sha1, 'win32'), true, `win32 sha1: ${disk}`);
    assert.equal(matchesWindowsSymlinkTarget(raw, sha256, 'win32'), true, `win32 sha256: ${disk}`);
    assert.equal(matchesWindowsSymlinkTarget(raw, sha1, 'linux'), false, `linux: ${disk}`);
    assert.equal(matchesWindowsSymlinkTarget(raw, sha1, 'darwin'), false, `darwin: ${disk}`);
  }

  // Changed targets (mismatch against committed pkg/brew and docs/über/café.md).
  const brewSha1 = gitBlobDigest(Buffer.from('pkg/brew', 'utf8'), 40);
  for (const changed of ['pkg\\other', 'pkg\\BREW', '.\\pkg\\brew', 'pkg\\brew\\sub', 'pkg/brew']) {
    assert.equal(
      matchesWindowsSymlinkTarget(Buffer.from(changed, 'utf8'), brewSha1, 'win32'),
      false,
      `changed: ${changed}`,
    );
  }
  const uniSha1 = gitBlobDigest(Buffer.from('docs/über/café.md', 'utf8'), 40);
  assert.equal(
    matchesWindowsSymlinkTarget(
      Buffer.from('docs\\u\u0308ber\\cafe\u0301.md', 'utf8'),
      uniSha1,
      'win32',
    ),
    false,
    'NFD must not match NFC',
  );

  // Unsupported spellings must refuse even when the committed blob matches the slash form.
  const unsupported: readonly (readonly [Buffer, Buffer])[] = [
    [Buffer.from('pkg/brew\\sub', 'utf8'), Buffer.from('pkg/brew/sub', 'utf8')],
    [Buffer.from('pkg\\brew/x', 'utf8'), Buffer.from('pkg/brew/x', 'utf8')],
    [Buffer.from('\\etc\\hosts', 'utf8'), Buffer.from('/etc/hosts', 'utf8')],
    [Buffer.from('\\\\server\\share\\x', 'utf8'), Buffer.from('//server/share/x', 'utf8')],
    [Buffer.from('\\\\?\\C:\\pkg\\brew', 'utf8'), Buffer.from('//?/C:/pkg/brew', 'utf8')],
    [Buffer.from('C:\\pkg\\brew', 'utf8'), Buffer.from('C:/pkg/brew', 'utf8')],
    [Buffer.from('c:\\pkg\\brew', 'utf8'), Buffer.from('c:/pkg/brew', 'utf8')],
    [Buffer.from('pkg\\brew\0', 'utf8'), Buffer.from('pkg/brew\0', 'utf8')],
    [Buffer.from([0x61, 0x5c, 0xff, 0x80]), Buffer.from([0x61, 0x2f, 0xff, 0x80])],
    [Buffer.from('', 'utf8'), Buffer.from('', 'utf8')],
  ];
  for (const [disk, committed] of unsupported) {
    const sha1 = gitBlobDigest(committed, 40);
    assert.equal(
      matchesWindowsSymlinkTarget(disk, sha1, 'win32'),
      false,
      `unsupported: ${disk.toString('hex')}`,
    );
  }
});

test('Windows nested real symlinks and core.symlinks=false clones verify cleanly and refuse changed or absolute targets', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows real-symlink clone check applies on win32 only');
    return;
  }
  const git = gitExecutable;
  const root = temporaryFolder(t, 'v195-win-links');
  const src = join(root, 'src');
  mkdirSync(join(src, 'pkg', 'brew'), { recursive: true });
  mkdirSync(join(src, 'docs', 'über'), { recursive: true });
  writeFileSync(join(src, 'pkg', 'brew', 'rg.rb'), 'class Rg; end\n');
  writeFileSync(join(src, 'pkg', 'file.txt'), 'hello\n');
  writeFileSync(join(src, 'pkg', 'other.txt'), 'other\n');
  mkdirSync(join(src, 'pkg', 'other'));
  writeFileSync(join(src, 'pkg', 'other', 'rg.rb'), 'class Rg; end\n');
  writeFileSync(join(src, 'docs', 'über', 'café.md'), 'hi\n');
  const runSrc = (...args: string[]) =>
    execFileSync(git, ['-C', src, ...args], { encoding: 'utf8' }).trim();
  runSrc('init', '--quiet', '-b', 'main');
  runSrc('add', '.');
  const addLink = (name: string, target: string) => {
    const blob = execFileSync(git, ['-C', src, 'hash-object', '-w', '--stdin'], {
      input: target,
      encoding: 'utf8',
    }).trim();
    runSrc('update-index', '--add', '--cacheinfo', `120000,${blob},${name}`);
  };
  addLink('HomebrewFormula', 'pkg/brew');
  addLink('sub/file-link', '../pkg/file.txt');
  addLink('dangling', 'a/b/c');
  addLink('dir-slash', 'pkg/brew/');
  addLink('uni', 'docs/über/café.md');
  const identity = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
  const commit = (message: string) =>
    runSrc(...identity, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message);
  commit('Add nested links');

  // 1. Real git clone -c core.symlinks=false writes plain text stubs that verify cleanly,
  // while backslash rewriting in a text stub is still refused.
  const stubClone = join(root, 'clone-false');
  execFileSync(git, ['clone', '--quiet', '-c', 'core.symlinks=false', src, stubClone]);
  const stubHead = execFileSync(git, ['-C', stubClone, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const stubRepo = { repository: stubClone, git };
  assert.equal(lstatSync(join(stubClone, 'HomebrewFormula')).isFile(), true);
  assert.equal(await workingTreeDifference(stubRepo, stubHead), null);
  assert.equal(await isTreeIntact(stubRepo, stubHead), true);
  writeFileSync(join(stubClone, 'HomebrewFormula'), 'pkg\\brew');
  assert.equal(await workingTreeDifference(stubRepo, stubHead), 'dirty_tree');
  writeFileSync(join(stubClone, 'HomebrewFormula'), 'pkg/brew');
  assert.equal(await workingTreeDifference(stubRepo, stubHead), null);

  // 2. Real git clone -c core.symlinks=true creates NTFS symlinks returning backslashes.
  const realClone = join(root, 'clone-true');
  execFileSync(git, ['clone', '--quiet', '-c', 'core.symlinks=true', src, realClone]);
  const brewLink = join(realClone, 'HomebrewFormula');
  if (!lstatSync(brewLink).isSymbolicLink()) {
    assert.ok(!process.env.CI, 'the runner of CI can make links');
    t.skip('Windows host cannot create real NTFS symlinks (Developer Mode disabled)');
    return;
  }
  const realHead = execFileSync(git, ['-C', realClone, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const realRepo = { repository: realClone, git };
  assert.equal(readlinkSync(brewLink, 'buffer').toString('utf8'), 'pkg\\brew');
  assert.equal(await workingTreeDifference(realRepo, realHead), null);
  assert.equal(await isTreeIntact(realRepo, realHead), true);

  // Changed directory symlink target refuses.
  rmSync(brewLink);
  symlinkSync('pkg\\other', brewLink, 'dir');
  assert.equal(await workingTreeDifference(realRepo, realHead), 'dirty_tree');
  rmSync(brewLink);
  symlinkSync('pkg\\brew', brewLink, 'dir');
  assert.equal(await workingTreeDifference(realRepo, realHead), null);

  // Changed file symlink target refuses.
  const fileLink = join(realClone, 'sub', 'file-link');
  rmSync(fileLink);
  symlinkSync('..\\pkg\\other.txt', fileLink, 'file');
  assert.equal(await workingTreeDifference(realRepo, realHead), 'dirty_tree');
  rmSync(fileLink);
  symlinkSync('..\\pkg\\file.txt', fileLink, 'file');
  assert.equal(await workingTreeDifference(realRepo, realHead), null);

  // Replacing relative directory symlink with an NTFS junction (absolute target) refuses.
  rmSync(brewLink);
  symlinkSync(join(realClone, 'pkg', 'brew'), brewLink, 'junction');
  assert.equal(await workingTreeDifference(realRepo, realHead), 'dirty_tree');
  rmSync(brewLink);
  symlinkSync('pkg\\brew', brewLink, 'dir');
  assert.equal(await workingTreeDifference(realRepo, realHead), null);

  // Replacing relative file symlink with a drive-qualified absolute symlink refuses.
  rmSync(fileLink);
  symlinkSync(join(realClone, 'pkg', 'file.txt'), fileLink, 'file');
  assert.equal(await workingTreeDifference(realRepo, realHead), 'dirty_tree');
  rmSync(fileLink);
  symlinkSync('..\\pkg\\file.txt', fileLink, 'file');
  assert.equal(await workingTreeDifference(realRepo, realHead), null);

  // The commit itself names a drive. Git writes that link with backslashes and calls the clone clean.
  addLink('drive-link', join(src, 'pkg', 'file.txt').replaceAll('\\', '/'));
  commit('Add a link with a drive');
  const driveClone = join(root, 'clone-drive');
  execFileSync(git, ['clone', '--quiet', '-c', 'core.symlinks=true', src, driveClone]);
  assert.equal(readFileSync(join(driveClone, 'drive-link'), 'utf8'), 'hello\n');
  const status = ['-C', driveClone, 'status', '--porcelain'];
  assert.equal(execFileSync(git, status, { encoding: 'utf8' }), '');
  assert.equal(
    await workingTreeDifference({ repository: driveClone, git }, runSrc('rev-parse', 'HEAD')),
    'dirty_tree',
  );
});

test('Windows admits a repository with a 298-character tracked path under core.autocrlf=true', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows 298-char tracked-path admission check applies on win32 only');
    return;
  }
  const world = await toyWorld(t);
  world.toy.run('config', 'core.autocrlf', 'true');
  world.toy.run('config', 'core.symlinks', 'false');
  const seg = 'cobra_segment_forty_characters_123456789';
  const rel298 = `${seg}/${seg}/${seg}/${seg}/${seg}/${seg}/${seg}/long-path-file.txt`;
  const fullPath = join(world.toy.repository, ...rel298.split('/'));
  assert.ok(rel298.length >= 298, `expected repo-relative >= 298 chars, got ${rel298.length}`);
  assert.ok(fullPath.length > 340, `expected full path > 340 chars, got ${fullPath.length}`);

  const blob = world.toy.feed('line1\nline2\n', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--add', '--cacheinfo', `100644,${blob},${rel298}`);
  const link = world.toy.feed('toy/src/alpha.ts', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--add', '--cacheinfo', `120000,${link},short-link`);
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Add 298-char path');
  const config = join(world.toy.repository, '.git', 'config');
  const before = sha256File(config);
  world.toy.run('-c', 'core.longpaths=true', 'checkout', '--quiet', '--', '.');
  const head = world.toy.run('rev-parse', 'HEAD');

  // Works without core.longpaths in the repository config (via gitSettings + scratch config).
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);
  assert.equal(await workingTreeDifference(world.toy, head), null);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
  world.toy.write({ 'short-link': 'toy/src/beta.ts' });
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
  world.toy.write({ 'short-link': 'toy/src/alpha.ts' });
  assert.equal(sha256File(config), before);

  // Also works when core.longpaths=true is set in the repository config and CRLF check-in runs.
  world.toy.run('config', 'core.longpaths', 'true');
  writeFileSync(fullPath, 'line1\r\nline2\r\n');
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);
  assert.equal(await workingTreeDifference(world.toy, head), null);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // Content mutation on the 298-char path still refuses as dirty_tree.
  writeFileSync(fullPath, 'mutated\r\n');
  assert.equal(await workingTreeDifference(world.toy, head), 'dirty_tree');
});
