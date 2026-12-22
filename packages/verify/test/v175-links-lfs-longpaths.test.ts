// V1.75 protective tests: Windows `core.symlinks=false` text-file symlinks, in-process Git blob
// digests (SHA-1 and SHA-256), `lfs.repositoryformatversion` allowlist boundaries, Windows
// `core.longpaths=true` scratch checkouts, and bounded concurrent tree walks.
import assert from 'node:assert/strict';
import childProcess, { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import {
  admitPlan,
  gitBlobDigest,
  gitSettings,
  isWorkingTreeClean,
  localEvidenceStore,
  planBinding,
  planScaffold,
  recheck,
  runBounded,
  TREE_WALK_CONCURRENCY,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type Admission,
} from '../src/index.ts';
import type { StackAdapter } from '@temrax/core/evidence';
import { addCheckout, removeCheckout } from '../../vcs-github/src/git.ts';
import { toyWorld, type ToyWorld } from './support/approved.ts';
import { gitExecutable, temporaryFolder, toyProfile } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;

async function admitNow(world: ToyWorld, base = world.base): Promise<Admission> {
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
  return admitPlan(world.admission({ approval, base, basePlan: plan, inventory }));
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
      const clean = await isWorkingTreeClean(world.toy, head);
      assert.equal(clean, true);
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
  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  // 1-V1, 1-V2, 1-V3: plain, relative .., and multi-byte UTF-8 targets.
  commitSymlink(world, 'docs/link.txt', 'target.txt');
  commitSymlink(world, 'packages/a/rel.md', '../b/README.md');
  commitSymlink(world, 'docs/uni.md', 'docs/über-café.md');
  // 1-V5: regular 100644 file containing literal `..` text.
  world.toy.commit({ 'src/rel.txt': '../../outside.txt' }, 'Regular file with dotdot');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // 1-R5: changed link target (1 byte / prefix / case).
  for (const mutated of ['other.txt', './target.txt', 'TARGET.TXT', '../../outside.txt']) {
    world.toy.write({ 'docs/link.txt': mutated });
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree', `mutated target: ${mutated}`);
  }
  world.toy.write({ 'docs/link.txt': 'target.txt' });
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // 1-R3: link turned into real file holding dereferenced content instead of target path.
  world.toy.write({ 'packages/a/rel.md': '# Hello real README content\n' });
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  world.toy.write({ 'packages/a/rel.md': '../b/README.md' });

  // 1-R6: trailing LF / CRLF under core.autocrlf=true must stay dirty_tree (no EOL conversion for 120000).
  world.toy.run('config', 'core.autocrlf', 'true');
  for (const eol of ['target.txt\n', 'target.txt\r\n']) {
    world.toy.write({ 'docs/link.txt': eol });
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree', `eol mutation`);
  }
  world.toy.write({ 'docs/link.txt': 'target.txt' });
  world.toy.run('config', '--unset', 'core.autocrlf');

  // 2-R1: NFC vs NFD mismatch must refuse.
  world.toy.write({ 'docs/uni.md': 'docs/u\u0308ber-cafe\u0301.md' });
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  world.toy.write({ 'docs/uni.md': 'docs/über-café.md' });

  // 1-R1: when core.symlinks=true, a regular file stub with exact target bytes MUST refuse.
  world.toy.run('config', 'core.symlinks', 'true');
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');

  // 1-V6 / 1-R2: global vs local precedence for core.symlinks.
  const globalCfg = join(temporaryFolder(t, 'global-symlinks'), 'gitconfig');
  writeFileSync(globalCfg, '[core]\n\tsymlinks = false\n');
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = globalCfg;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  try {
    // Global false + local true -> local wins -> regular file stub must refuse.
    world.toy.run('config', 'core.symlinks', 'true');
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
    // Global false + local unset -> global false applies -> exact stub admits.
    world.toy.run('config', '--unset', 'core.symlinks');
    assert.equal(reasonOf(await admitNow(world)), 'admitted');
    // Global true + local unset -> regular file stub must refuse.
    writeFileSync(globalCfg, '[core]\n\tsymlinks = true\n');
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  } finally {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
  }

  // 1-R11: invalid core.symlinks boolean fails closed.
  const headForBadBool = world.toy.run('rev-parse', 'HEAD');
  world.toy.run('config', 'core.symlinks', 'notabool');
  await assert.rejects(
    isWorkingTreeClean(world.toy, headForBadBool),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'git_failed',
  );
  world.toy.run('config', 'core.symlinks', 'false');

  // 1-R9a: 120000 entry replaced by directory refuses.
  rmSync(join(world.toy.repository, 'docs', 'link.txt'));
  mkdirSync(join(world.toy.repository, 'docs', 'link.txt'));
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  rmSync(join(world.toy.repository, 'docs', 'link.txt'), { recursive: true });
  world.toy.write({ 'docs/link.txt': 'target.txt' });

  // 1-R10: case-only rename of 120000 entry refuses.
  renameSync(
    join(world.toy.repository, 'docs', 'link.txt'),
    join(world.toy.repository, 'docs', 'Link.txt'),
  );
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  renameSync(
    join(world.toy.repository, 'docs', 'Link.txt'),
    join(world.toy.repository, 'docs', 'link.txt'),
  );

  // 1-R4: staged mode change 120000 -> 100644 against HEAD refuses.
  const blob = world.toy.feed('target.txt', 'hash-object', '-w', '--stdin');
  world.toy.run('update-index', '--cacheinfo', `100644,${blob},docs/link.txt`);
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
  world.toy.run('update-index', '--cacheinfo', `120000,${blob},docs/link.txt`);
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
});

test('POSIX real symlinks work, and regular file stub without core.symlinks=false refuses', async (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows without Developer Mode cannot create file symlinks');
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
  rmSync(linkPath);
  writeFileSync(linkPath, 'dangling-target.txt');
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');

  // With core.symlinks=false, plain 0644 file matches, but executable bit 0755 refuses.
  world.toy.run('config', 'core.symlinks', 'false');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');
  chmodSync(linkPath, 0o755);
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
  execFileSync(git, [
    '-C',
    repo,
    'update-index',
    '--add',
    '--cacheinfo',
    `120000,${blob},link.txt`,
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
  assert.equal(await isWorkingTreeClean({ repository: repo, git }, head), true);
  writeFileSync(join(repo, 'link.txt'), '../shared/other.txt');
  assert.equal(await isWorkingTreeClean({ repository: repo, git }, head), false);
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
  writeFileSync(cfgPath, origCfg + '\n[LFS]\n\tRepositoryFormatVersion = 0\n');
  assert.deepEqual(await untrustedConfigurationKeys(world.toy), []);
  writeFileSync(cfgPath, origCfg);

  // Nearest wrong keys: other lfs.*, prefix/suffix lookalikes, 3-part subsection trap, filter.lfs.*
  const unsafe: readonly (readonly [string, string])[] = [
    ['lfs.url', 'https://example.invalid/lfs'],
    ['lfs.storage', './lfs'],
    ['lfs.fetchexclude', '*'],
    ['lfs.repositoryformatversion2', '0'],
    ['lfs.repositoryformat', '0'],
    ['lfs.https://example.invalid.repositoryformatversion', '0'],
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

  // Recheck parity: safe with lfs.repositoryformatversion, refused with lfs.url.
  const recheckInput = {
    repository: world.toy,
    store: world.store,
    evidence: localEvidenceStore(temporaryFolder(t, 'recheck-ev')),
    journal: temporaryFolder(t, 'recheck-journal'),
    green: '0'.repeat(64),
    candidate: world.head,
    base: world.base,
    adapter: {} as StackAdapter,
  };
  const validRecheck = await recheck(recheckInput);
  assert.notEqual(
    validRecheck.outcome === 'stale' ? validRecheck.reason : null,
    'unsafe_git_configuration',
  );
  world.toy.run('config', 'lfs.url', 'https://example.invalid/lfs');
  const unsafeRecheck = await recheck(recheckInput);
  assert.deepEqual(unsafeRecheck, {
    outcome: 'stale',
    reason: 'unsafe_git_configuration',
    detail: ['lfs.url'],
  });
  world.toy.run('config', '--unset', 'lfs.url');

  // 3-V3 / 3-R6: linked worktree config allows lfs.repositoryformatversion and refuses lfs.url.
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
      'lfs.repositoryformatversion',
      '0',
    ]);
    assert.deepEqual(await untrustedConfigurationKeys(linked), []);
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
  const world = await toyWorld(t);
  world.toy.run('config', 'core.symlinks', 'false');
  if (process.platform === 'win32') {
    assert.ok(gitSettings.includes('core.longpaths=true'));
  }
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
    // Source repo .git/config must be byte-identical (no config leak).
    assert.equal(sha256File(cfgPath), cfgBefore);
    const scratchRepo = { repository: scratchDir, git: world.toy.git };
    assert.equal(await isWorkingTreeClean(scratchRepo, commit), true);
    // 5-R2: 1-byte mutation at >260-char file or link must be caught as dirty.
    writeFileSync(fullDeepPath, 'deep mutated\n');
    assert.equal(await isWorkingTreeClean(scratchRepo, commit), false);
    writeFileSync(fullDeepPath, 'deep content\n');
    writeFileSync(join(scratchDir, ...deepLink.split('/')), 'other-target.txt');
    assert.equal(await isWorkingTreeClean(scratchRepo, commit), false);
  } finally {
    await removeCheckout(world.toy, scratchDir);
  }
  assert.equal(existsSync(scratchDir), false);
  assert.equal(sha256File(cfgPath), cfgBefore);
});

// --- Point 6: Bounded concurrency invariants + priority race + batch boundaries ---

test('runBounded enforces concurrency limit and drains cleanly on error', async () => {
  let active = 0;
  let peak = 0;
  const seen: number[] = [];
  const items = Array.from({ length: 120 }, (_, i) => i);
  await runBounded(items, 8, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, item % 3));
    seen.push(item);
    active -= 1;
  });
  assert.ok(peak > 1 && peak <= 8, `expected 1 < peak <= 8, got ${peak}`);
  assert.equal(active, 0);
  assert.deepEqual(
    seen.sort((a, b) => a - b),
    items,
  );
  assert.equal(TREE_WALK_CONCURRENCY, 32);

  // Error draining: active workers finish without unhandled rejection and error propagates.
  let unfinished = 0;
  await assert.rejects(
    runBounded(items, 4, async (item) => {
      unfinished += 1;
      await new Promise((resolve) => setTimeout(resolve, 2));
      unfinished -= 1;
      if (item === 5) throw new Error('boom');
    }),
    /boom/u,
  );
  assert.equal(unfinished, 0);
});

test('bounded concurrent tree walk catches tail-batch defects and preserves dirty_tree > line endings', async (t) => {
  const world = await toyWorld(t);
  const files: Record<string, string> = {};
  for (let i = 0; i < 80; i++) {
    const num = String(i).padStart(3, '0');
    files[`batch/dir-${i % 8}/f-${num}.txt`] = `line-${num}\n`;
  }
  world.toy.commit(files, 'Add 80 files across batches');
  assert.equal(reasonOf(await admitNow(world)), 'admitted');

  // Batch boundary indices: 0, 31, 32, 79.
  for (const idx of [0, 31, 32, 79]) {
    const num = String(idx).padStart(3, '0');
    const rel = `batch/dir-${idx % 8}/f-${num}.txt`;
    world.toy.write({ [rel]: `mutated-${num}\n` });
    assert.equal(reasonOf(await admitNow(world)), 'dirty_tree', `index ${idx}`);
    world.toy.write({ [rel]: `line-${num}\n` });
  }

  // Priority race: early file has CRLF-only change while tail file has real content change.
  world.toy.write({
    'batch/dir-0/f-000.txt': 'line-000\r\n',
    'batch/dir-7/f-079.txt': 'real-change\n',
  });
  assert.equal(reasonOf(await admitNow(world)), 'dirty_tree');
});
