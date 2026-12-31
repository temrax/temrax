// The clean check asks Git once for the index and the untracked files together, and hashes the files
// itself. Over many small repositories it has to say what the old way says (support/old-clean-check.ts).
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isPlainIndex, stagedTree, untrackedBeside } from '../src/checkout-index.ts';
import { fileBlobDigest, gitBlobDigest } from '../src/checkout.ts';
import { commitIndex, workingTreeDifference, type GitRepository } from '../src/git.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { oldCleanCheck } from './support/old-clean-check.ts';
import { temporaryFolder, toyRepository, type ToyRepository } from './support/world.ts';

const files = {
  '.gitignore': '*.log\nout/\n',
  'a.txt': 'a\n',
  'd/b.txt': 'b\n',
  empty: '',
};
const isWindows = process.platform === 'win32';
/** Which question settles it; with `disk alone` the files already differ and the index is not asked. */
type Way = 'one start' | 'fresh index' | 'disk alone';

interface Case {
  readonly name: string;
  /** What is done to a clean checkout; it may name another folder to check. */
  readonly change: (toy: ToyRepository, t: TestContext) => string | void;
  readonly clean: boolean;
  /** Whether the checkout's own index answers, or Git compares it and lists beside a fresh one. */
  readonly way: Way;
  readonly files?: Readonly<Record<string, string>>;
  readonly skip?: boolean;
}

/** A linked worktree of the repository, its files not yet written. */
function linkedWorktree(toy: ToyRepository, t: TestContext): string {
  const folder = join(temporaryFolder(t, 'linked'), 'tree');
  toy.run('worktree', 'add', '--quiet', '--detach', '--no-checkout', folder);
  return folder;
}

const cases: readonly Case[] = [
  { name: 'nothing changed', change() {}, clean: true, way: 'one start' },
  {
    name: 'an untracked file',
    change: (toy) => toy.write({ new: 'x' }),
    clean: false,
    way: 'one start',
  },
  {
    name: 'an untracked folder',
    change: (toy) => toy.write({ 'new/deep/file': 'x' }),
    clean: false,
    way: 'one start',
  },
  {
    name: 'an empty folder',
    change: (toy) => void mkdirSync(join(toy.repository, 'nothing')),
    clean: true,
    way: 'one start',
  },
  {
    name: 'ignored files and folders',
    change: (toy) => toy.write({ 'x.log': 'x', 'out/x': 'x', 'd/deep/y.log': 'x' }),
    clean: true,
    way: 'one start',
  },
  {
    name: 'an ignore file that hides itself and more',
    change: (toy) => toy.write({ 'd/.gitignore': '*\n', 'd/hidden': 'x' }),
    clean: true,
    way: 'one start',
  },
  {
    name: 'a rule in the exclude file of the repository',
    change(toy) {
      appendFileSync(join(toy.repository, '.git', 'info', 'exclude'), '\nhidden\n');
      toy.write({ hidden: 'x' });
    },
    clean: false,
    way: 'one start',
  },
  {
    name: 'changed bytes of the same length',
    change: (toy) => toy.write({ 'a.txt': 'z\n' }),
    clean: false,
    way: 'one start',
  },
  {
    name: 'a removed file',
    change: (toy) => unlinkSync(join(toy.repository, 'a.txt')),
    clean: false,
    way: 'one start',
  },
  {
    name: 'other line ends without a setting for them',
    change: (toy) => toy.write({ 'a.txt': 'a\r\n' }),
    clean: false,
    way: 'one start',
  },
  {
    name: 'other line ends as core.autocrlf writes them',
    change(toy) {
      toy.run('config', 'core.autocrlf', 'true');
      toy.write({ 'a.txt': 'a\r\n' });
    },
    clean: true,
    way: 'one start',
  },
  {
    name: 'a staged change with the old bytes on the disk',
    change(toy) {
      toy.write({ 'a.txt': 'z\n' });
      toy.run('add', 'a.txt');
      toy.write({ 'a.txt': 'a\n' });
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a staged file whose name comes first of all',
    change(toy) {
      toy.write({ '!first': 'x' });
      toy.run('add', '!first');
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a staged file whose name comes last of all',
    change(toy) {
      toy.write({ zz: 'x' });
      toy.run('add', 'zz');
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a staged file that is gone from the disk',
    change(toy) {
      toy.write({ '!first': 'x' });
      toy.run('add', '!first');
      unlinkSync(join(toy.repository, '!first'));
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a file taken out of the index alone',
    change: (toy) => void toy.run('rm', '--quiet', '--cached', 'a.txt'),
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a staged executable bit',
    change: (toy) => void toy.run('update-index', '--chmod=+x', 'a.txt'),
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'an executable bit on the disk',
    change: (toy) => chmodSync(join(toy.repository, 'a.txt'), 0o755),
    clean: false,
    way: 'one start',
    skip: isWindows,
  },
  {
    name: 'a file marked as unchanged',
    change: (toy) => void toy.run('update-index', '--assume-unchanged', 'a.txt'),
    clean: true,
    way: 'one start',
  },
  {
    name: 'a file marked as unchanged that did change',
    change(toy) {
      toy.run('update-index', '--assume-unchanged', 'a.txt');
      toy.write({ 'a.txt': 'z\n' });
    },
    clean: false,
    way: 'one start',
  },
  {
    name: 'a file left out of the work tree that lies there',
    change: (toy) => void toy.run('update-index', '--skip-worktree', 'a.txt'),
    clean: true,
    way: 'fresh index',
  },
  {
    name: 'a file left out of the work tree that did change',
    change(toy) {
      toy.run('update-index', '--skip-worktree', 'a.txt');
      toy.write({ 'a.txt': 'z\n' });
    },
    clean: false,
    way: 'disk alone',
  },
  {
    name: 'a new file that is only announced',
    change(toy) {
      toy.write({ new: 'x' });
      toy.run('add', '--intent-to-add', 'new');
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'an empty file of the commit that is only announced',
    change(toy) {
      toy.run('rm', '--quiet', '--cached', 'empty');
      toy.run('add', '--intent-to-add', 'empty');
    },
    clean: true,
    way: 'fresh index',
  },
  {
    name: 'a sparse checkout',
    change: (toy) => void toy.run('sparse-checkout', 'set', '--no-cone', '/a.txt'),
    clean: false,
    way: 'disk alone',
  },
  {
    name: 'a sparse index',
    change: (toy) => void toy.run('sparse-checkout', 'set', '--cone', '--sparse-index', 'other'),
    clean: false,
    way: 'disk alone',
  },
  {
    name: 'a split index',
    change: (toy) => void toy.run('update-index', '--split-index'),
    clean: true,
    way: 'fresh index',
  },
  {
    name: 'a split index beside an untracked file',
    change(toy) {
      toy.run('update-index', '--split-index');
      toy.write({ new: 'x' });
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'an untracked cache older than an untracked file',
    change(toy) {
      toy.run('update-index', '--force-untracked-cache');
      toy.run('status', '--porcelain');
      toy.write({ new: 'x' });
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'an index of version 4',
    change: (toy) => void toy.run('update-index', '--index-version', '4'),
    clean: true,
    way: 'fresh index',
  },
  {
    name: 'a merge that stopped',
    change(toy) {
      const branch = toy.run('rev-parse', '--abbrev-ref', 'HEAD');
      toy.run('checkout', '--quiet', '-b', 'side');
      toy.commit({ 'a.txt': 'side\n' });
      toy.run('checkout', '--quiet', branch);
      toy.commit({ 'a.txt': 'main\n' });
      assert.throws(() => toy.run('merge', 'side'));
      toy.write({ 'a.txt': 'main\n' });
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'no index',
    change: (toy) => rmSync(join(toy.repository, '.git', 'index')),
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a worktree whose files were never written',
    change: linkedWorktree,
    clean: false,
    way: 'disk alone',
  },
  {
    name: 'a linked worktree',
    change(toy, t) {
      const folder = linkedWorktree(toy, t);
      toy.run('-C', folder, 'reset', '--quiet', '--hard');
      return folder;
    },
    clean: true,
    way: 'one start',
  },
  {
    name: 'a linked worktree with a staged file, beside a clean main one',
    change(toy, t) {
      const folder = linkedWorktree(toy, t);
      toy.run('-C', folder, 'reset', '--quiet', '--hard');
      writeFileSync(join(folder, '!first'), 'x');
      toy.run('-C', folder, 'add', '!first');
      return folder;
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'a commit without any file',
    change: (toy) => {
      toy.run('rm', '--quiet', '-r', '.');
      toy.commit({});
    },
    clean: true,
    way: 'one start',
  },
  {
    name: 'a commit without any file and a staged one',
    change: (toy) => {
      toy.run('rm', '--quiet', '-r', '.');
      toy.commit({});
      toy.write({ staged: 'x' });
      toy.run('add', 'staged');
    },
    clean: false,
    way: 'fresh index',
  },
  {
    name: 'names compared without case, and one that differs by case alone',
    change(toy) {
      toy.run('config', 'core.ignorecase', 'true');
      toy.write({ 'A.txt': 'a\n' });
    },
    clean: false,
    way: 'one start',
    skip: process.platform !== 'linux',
  },
  {
    name: 'one name in both forms of Unicode',
    files: { 'u\u0308.txt': 'x' },
    change(toy) {
      toy.run('config', 'core.precomposeunicode', 'true');
      toy.write({ '\u00fc.txt': 'x' });
    },
    clean: false,
    way: 'one start',
    skip: process.platform === 'darwin',
  },
  {
    name: 'names with quotes, spaces and signs outside ASCII',
    files: { "it's é 日本 😀.txt": 'x', 'd e/ f': 'y', ...(isWindows ? {} : { '"q"\t\\': 'z' }) },
    change() {},
    clean: true,
    way: 'one start',
  },
];

for (const { name, change, clean, way, files: other = files, skip = false } of cases)
  test('old and new way agree: ' + name, { skip }, async (t) => {
    const toy = toyRepository(t, other);
    const repository = change(toy, t) ?? toy.repository;
    const target: GitRepository = { repository, git: toy.git };
    const commit = toy.run('rev-parse', 'HEAD');
    const old = oldCleanCheck(target, commit);

    const { result, starts } = await countGitStarts(toy.git, () =>
      workingTreeDifference(target, commit),
    );
    assert.equal(result === null, clean);
    if (old.staged !== true) assert.equal(result, 'dirty_tree');
    if (result === null) assert.equal(old.staged, true);
    const names = subcommands(starts);
    assert.equal(names.includes('diff-index'), way === 'fresh index', names.join(' '));
    if (way === 'one start') assert.ok(starts.every(({ index }) => index === null));
    // Only a file whose bytes are not those of the commit is given to Git, for its line ends.
    if (old.staged && old.files.length === 0 && !old.sameBytes)
      assert.ok(
        result !== null || starts.some(({ args }) => args.includes('update-index')),
        names.join(' '),
      );

    const index = commitIndex(target, commit);
    try {
      const difference = await index.difference();
      if (old.staged !== true) assert.equal(difference, 'dirty_tree');
      else if (old.sameBytes && clean) assert.equal(difference, null);
      assert.deepEqual(await index.untrackedFiles(), old.files);
      assert.deepEqual(await index.untrackedEntries(), old.entries);
    } finally {
      await index.close();
    }
    // The listings alone, without a comparison before them.
    const listing = commitIndex(target, commit);
    try {
      assert.deepEqual(await listing.untrackedEntries(), old.entries);
      assert.deepEqual(await listing.untrackedFiles(), old.files);
    } finally {
      await listing.close();
    }
  });

test('a program set as file system monitor is never started, and the answer is right', async (t) => {
  const toy = toyRepository(t, files);
  const ran = join(dirname(toy.repository), 'ran');
  const monitor = join(toy.repository, '.git', 'monitor.sh');
  const line = `#!/bin/sh\necho ran >> "${ran.replaceAll('\\', '/')}"\nprintf 'token\\0'\n`;
  writeFileSync(monitor, line, { mode: 0o755 });
  toy.run('config', 'core.fsmonitor', '.git/monitor.sh');
  toy.run('config', 'core.fsmonitorHookVersion', '2');
  toy.run('update-index', '--fsmonitor');
  toy.run('status', '--porcelain');
  // Positive control: Git itself starts it.
  assert.equal(existsSync(ran), true);
  rmSync(ran);
  const head = toy.run('rev-parse', 'HEAD');
  rmSync(ran, { force: true });
  assert.equal(await workingTreeDifference(toy, head), null);
  toy.write({ new: 'x' });
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
  assert.equal(existsSync(ran), false);
});

test('an index that Git cannot read refuses, and the whole one passes', async (t) => {
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  const place = join(toy.repository, '.git', 'index');
  const whole = readFileSync(place);
  const signature = Buffer.concat([Buffer.from('DIRX'), whole.subarray(4)]);
  for (const broken of [Buffer.from('no index'), signature]) {
    writeFileSync(place, broken);
    assert.equal(oldCleanCheck(toy, head).staged, null);
    await assert.rejects(workingTreeDifference(toy, head), { code: 'git_failed' });
  }
  writeFileSync(place, whole);
  assert.equal(await workingTreeDifference(toy, head), null);
});

test('an answer that Git ended with an error proves nothing', async (t) => {
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  const { execFile } = childProcess;
  const target = childProcess as unknown as Record<'execFile', (...args: unknown[]) => unknown>;
  target.execFile = (file: unknown, args: unknown, options: unknown, done: unknown) => {
    const failing = (args as string[]).includes('--stage');
    const answer = (error: unknown, ...rest: unknown[]) =>
      (done as (...all: unknown[]) => void)(failing ? { code: 1 } : error, ...rest);
    return Reflect.apply(execFile, childProcess, [file, args, options, answer]);
  };
  syncBuiltinESMExports();
  t.after(() => {
    target.execFile = execFile as never;
    syncBuiltinESMExports();
  });
  const { result, starts } = await countGitStarts(toy.git, () => workingTreeDifference(toy, head));
  assert.equal(result, null);
  assert.deepEqual(subcommands(starts), [
    'ls-tree',
    'ls-files',
    'diff-index',
    // Asked once more for the untracked files, then given up.
    'ls-files',
    'read-tree',
    'ls-files',
  ]);
});

test('each listing looks at the disk and the index anew', async (t) => {
  const toy = toyRepository(t, files);
  const index = commitIndex(toy, toy.run('rev-parse', 'HEAD'));
  try {
    assert.equal(await index.difference(), null);
    // The names of the answer above serve once.
    assert.deepEqual(await index.untrackedFiles(true), []);
    toy.write({ new: 'x' });
    assert.deepEqual(await index.untrackedFiles(true), ['new']);
    // Staged in between, it is still a file that the commit does not have.
    toy.run('add', 'new');
    assert.deepEqual(await index.untrackedFiles(true), ['new']);
    assert.deepEqual(await index.untrackedEntries(), ['new']);
    assert.equal(await index.difference(), 'dirty_tree');
  } finally {
    await index.close();
  }
  await assert.rejects(index.untrackedFiles());
});

test('an untracked name that is not UTF-8 refuses the listing, not the comparison before it', async (t) => {
  if (process.platform !== 'linux') return t.skip('other systems keep no such name');
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  const place = Buffer.concat([Buffer.from(toy.repository + '/bad'), Buffer.from([0xff])]);
  writeFileSync(place, 'x');
  const index = commitIndex(toy, head);
  try {
    assert.equal(await index.difference(), null);
    await assert.rejects(index.untrackedFiles(true), { code: 'git_failed' });
  } finally {
    await index.close();
  }
  unlinkSync(place);
  assert.equal(await workingTreeDifference(toy, head), null);
});

test('only an index with nothing special is plain', (t) => {
  for (const [format, objectBytes] of [
    ['sha1', 20],
    ['sha256', 32],
  ] as const) {
    // Names of eight lengths in a row end at each place of the eight bytes that an entry is filled to.
    const names = Array.from({ length: 8 }, (_, index) => ['n'.repeat(index + 1), 'x'] as const);
    const toy = toyRepository(t, Object.fromEntries(names), format);
    const read = () => readFileSync(join(toy.repository, '.git', 'index'));
    const plain = read();
    assert.equal(isPlainIndex(plain, objectBytes), true, format);
    for (const size of [0, 11, 40, plain.length - 1])
      assert.equal(isPlainIndex(plain.subarray(0, size), objectBytes), false, String(size));
    assert.equal(isPlainIndex(Buffer.concat([plain, Buffer.alloc(4)]), objectBytes), false);
    const altered = (at: number, value: number) => {
      const copy = Buffer.from(plain);
      copy[at] = value;
      return copy;
    };
    assert.equal(isPlainIndex(altered(0, 0x58), objectBytes), false, 'signature');
    assert.equal(isPlainIndex(altered(7, 3), objectBytes), false, 'version');
    // The bit that says that more flags follow, in the first entry.
    assert.equal(isPlainIndex(altered(12 + 40 + objectBytes, 0x40), objectBytes), false, 'flags');
    for (const option of ['--split-index', '--force-untracked-cache']) {
      toy.run('update-index', option);
      assert.equal(isPlainIndex(read(), objectBytes), false, option);
      toy.run('update-index', option.replace(/^--(?:force-)?/u, '--no-'));
    }
    // A name longer than its field can say.
    const blob = toy.feed('x', 'hash-object', '-w', '--stdin');
    const long = Array.from({ length: 50 }, () => 'l'.repeat(100)).join('/');
    toy.run(
      '-c',
      'core.longpaths=true',
      'update-index',
      '--add',
      '--cacheinfo',
      `100644,${blob},${long}`,
    );
    assert.ok(read().includes(long));
    assert.equal(isPlainIndex(read(), objectBytes), true, 'long name');
  }
});

test('an answer proves the index only when every part of it is right', () => {
  const object = 'a'.repeat(40);
  const staged = stagedTree([
    { mode: '040000', object, path: 'd' },
    { mode: '100644', object, path: 'd/b' },
    { mode: '160000', object, path: 'm' },
  ]);
  assert.equal(staged.toString(), `H 100644 ${object} 0\td/b\0H 160000 ${object} 0\tm\0`);
  const beside = (text: string) => untrackedBeside(Buffer.from(text), staged)?.toString() ?? null;
  assert.equal(beside(`${staged}`), '');
  assert.equal(beside(`? new\0? x y/\0${staged}`), 'new\0x y/\0');
  for (const wrong of [
    '',
    `${staged}? late\0`,
    `H 100644 ${object} 0\ta\0${staged}`,
    `? new\0H 100644 ${object} 0\ta\0${staged}`,
    // The first staged entry is a part of a longer row.
    `? new${staged}`,
    `${staged}`.replace('H 100644', 'S 100644'),
    `${staged}`.replace('H 100644', 'H 100755'),
    `${staged}`.replace(' 0\td/b', ' 2\td/b'),
    `${staged}`.replace('d/b', 'd/c'),
    `${staged}`.replace(object, 'b'.repeat(40)),
  ])
    assert.equal(beside(wrong), null, JSON.stringify(wrong));
});

test('the digest of a file is the one of Git, through one small buffer', async (t) => {
  for (const format of ['sha1', 'sha256'] as const) {
    const toy = toyRepository(t, files, format);
    const length = format === 'sha1' ? 40 : 64;
    for (const size of [0, 1, 65535, 65536, 65537, 3_000_000]) {
      const place = join(toy.repository, 'sized');
      writeFileSync(place, Buffer.alloc(size, 'text\r\n'));
      const expected = toy.run('hash-object', '--no-filters', 'sized');
      assert.equal(await fileBlobDigest(place, length), expected, String(size));
    }
  }
  const place = join(temporaryFolder(t, 'digest'), 'large');
  writeFileSync(place, Buffer.alloc(3_000_000));
  const handle = await open(place);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const reads = t.mock.method(prototype, 'read');
  await fileBlobDigest(place, 40);
  assert.ok(reads.mock.callCount() > 1);
  for (const { arguments: asked } of reads.mock.calls)
    assert.ok((asked[0] as Buffer).length <= 64 * 1024);
});

test('a file that is gone, no file, or of another size at its end has no digest', async (t) => {
  const folder = temporaryFolder(t, 'digest');
  const place = join(folder, 'file');
  writeFileSync(place, 'text');
  assert.equal(await fileBlobDigest(place, 40), gitBlobDigest(Buffer.from('text'), 40));
  assert.equal(await fileBlobDigest(join(folder, 'gone'), 40), null);
  assert.equal(await fileBlobDigest(folder, 40), null);
  const handle = await open(place);
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  const other = t.mock.method(prototype, 'stat', async () => ({ isFile: () => false, size: 4 }));
  assert.equal(await fileBlobDigest(place, 40), null, 'no file');
  other.mock.restore();
  // It had this size when it was opened: it grew, or it was cut off.
  for (const size of [0, 3, 5]) {
    const status = t.mock.method(prototype, 'stat', async () => ({ isFile: () => true, size }));
    assert.equal(await fileBlobDigest(place, 40), null, String(size));
    status.mock.restore();
  }
  assert.equal(await fileBlobDigest(place, 40), gitBlobDigest(Buffer.from('text'), 40));
});

test('a tracked file that nobody can read counts as changed', async (t) => {
  if (isWindows || process.getuid?.() === 0) return t.skip('every file can be read here');
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  chmodSync(join(toy.repository, 'a.txt'), 0o200);
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
  chmodSync(join(toy.repository, 'a.txt'), 0o644);
  assert.equal(await workingTreeDifference(toy, head), null);
});

test('a file that comes or goes while the tracked files are read is seen as it is then', async (t) => {
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  const file = join(toy.repository, 'new.txt');
  await using handle = await open(join(toy.repository, 'a.txt'), 'r');
  const prototype = Object.getPrototypeOf(handle) as { read: (...args: unknown[]) => unknown };
  const during = async (change: () => void) => {
    let isDone = false;
    const { read } = prototype;
    const reads = t.mock.method(prototype, 'read', function (this: unknown, ...args: unknown[]) {
      if (!isDone) change();
      isDone = true;
      return read.apply(this, args);
    });
    try {
      return await workingTreeDifference(toy, head);
    } finally {
      reads.mock.restore();
      assert.equal(isDone, true);
    }
  };
  assert.equal(await during(() => writeFileSync(file, 'made meanwhile\n')), 'dirty_tree');
  assert.equal(await during(() => unlinkSync(file)), null);
});

test('a link in place of a tracked file is a change', async (t) => {
  const toy = toyRepository(t, files);
  const head = toy.run('rev-parse', 'HEAD');
  const twin = join(dirname(toy.repository), 'twin');
  writeFileSync(twin, 'a\n');
  unlinkSync(join(toy.repository, 'a.txt'));
  try {
    symlinkSync(twin, join(toy.repository, 'a.txt'), 'file');
  } catch {
    assert.ok(!process.env.CI, 'the runner of CI can make links');
    return t.skip('this host refuses to make a link');
  }
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
  unlinkSync(join(toy.repository, 'a.txt'));
  toy.write({ 'a.txt': 'a\n' });
  assert.equal(await workingTreeDifference(toy, head), null);
});
