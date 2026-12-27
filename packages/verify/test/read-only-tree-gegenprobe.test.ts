// Counter-test of `writeReadOnlyTree(target, commit, folder)` (verify contracts, "The server plan in
// the queue run"; queue gate, "Trust boundaries of G and V", P). The oracle is written from the
// design notes alone: the regular files of the commit's tree arrive in a new folder byte for byte,
// from Git's objects, with Git in verification's environment; no checkout runs, so no filter,
// smudge, attribute, line-end conversion, LFS, hook or replace object applies; a symbolic link, a
// gitlink or a path that could leave the folder (here also: one that would on Windows) refuses with
// `tree_entry_refused` before anything is written. Every repository is built with Git plumbing
// below the test's own temporary folder; tree objects are written whole, so a tree can hold entries
// that no checkout would produce.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { VerifyRefusal, writeReadOnlyTree } from '../src/index.ts';

// ---------------------------------------------------------------------------------------------
// Repositories built with plumbing.

type TreeNode =
  | { readonly kind: 'file'; readonly bytes: Uint8Array; readonly mode: '100644' | '100755' }
  | { readonly kind: 'raw'; readonly mode: string; readonly id: string }
  | { readonly kind: 'tree'; readonly entries: Readonly<Record<string, TreeNode>> };

const utf8 = (text: string) => new TextEncoder().encode(text);
const file = (content: string | Uint8Array, mode: '100644' | '100755' = '100644'): TreeNode => ({
  kind: 'file',
  bytes: typeof content === 'string' ? utf8(content) : content,
  mode,
});
const folder = (entries: Readonly<Record<string, TreeNode>>): TreeNode => ({
  kind: 'tree',
  entries,
});

interface Toy {
  /** The test's own temporary folder. */
  readonly root: string;
  readonly repository: string;
  readonly environment: NodeJS.ProcessEnv;
  git(args: readonly string[], input?: Uint8Array): string;
  blob(bytes: Uint8Array): string;
  tree(entries: Readonly<Record<string, TreeNode>>): string;
  commit(entries: Readonly<Record<string, TreeNode>>): string;
  /** A fresh output folder path below the root that does not exist yet. */
  output(): string;
}

function toy(context: TestContext): Toy {
  const root = mkdtempSync(join(tmpdir(), 'temrax-read-only-tree-gegenprobe-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'repository');
  mkdirSync(repository);
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'xdg'),
    GIT_CONFIG_NOSYSTEM: '1',
    // Git takes `NUL` on Windows, not the device path `devNull` names there.
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : devNull,
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy@example.invalid',
    GIT_AUTHOR_DATE: '2026-12-10T08:00:00Z',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy@example.invalid',
    GIT_COMMITTER_DATE: '2026-12-10T08:00:00Z',
  };
  const git = (args: readonly string[], input?: Uint8Array) =>
    execFileSync(testGit, ['-C', repository, ...args], {
      env: environment,
      ...(input === undefined ? {} : { input }),
    })
      .toString('utf8')
      .trim();
  git(['init', '--quiet', '--object-format=sha1']);
  const blob = (bytes: Uint8Array) => git(['hash-object', '-w', '--stdin'], bytes);
  const tree = (entries: Readonly<Record<string, TreeNode>>): string => {
    const rows = Object.entries(entries).map(([name, node]) => {
      const mode = node.kind === 'tree' ? '40000' : node.mode;
      const id =
        node.kind === 'tree'
          ? tree(node.entries)
          : node.kind === 'raw'
            ? node.id
            : blob(node.bytes);
      // Git's order: by name bytes, a tree compared as if its name ended in `/`.
      const key = Buffer.from(node.kind === 'tree' ? `${name}/` : name, 'utf8');
      return {
        key,
        bytes: Buffer.concat([Buffer.from(`${mode} ${name}\0`, 'utf8'), Buffer.from(id, 'hex')]),
      };
    });
    rows.sort((left, right) => Buffer.compare(left.key, right.key));
    // `--literally`: the object is stored as given, without the checks a well-formed tree passes.
    return git(
      ['hash-object', '-t', 'tree', '--literally', '-w', '--stdin'],
      Buffer.concat(rows.map((row) => row.bytes)),
    );
  };
  const commit = (entries: Readonly<Record<string, TreeNode>>) =>
    git(['commit-tree', tree(entries), '-m', 'toy']);
  let outputs = 0;
  const output = () => join(root, `out-${(outputs += 1)}`);
  return { root, repository, environment, git, blob, tree, commit, output };
}

const target = (repository: Toy) => ({ repository: repository.repository, git: testGit });

/** Every regular file below `folder`, by its path relative to it with `/`. */
function filesBelow(folderPath: string): Map<string, Buffer> {
  const found = new Map<string, Buffer>();
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      const stat = statSync(path, { throwIfNoEntry: true });
      if (stat.isDirectory()) walk(path);
      else found.set(relative(folderPath, path).split(sep).join('/'), readFileSync(path));
    }
  };
  walk(folderPath);
  return found;
}

/** The regular files a tree specification holds, by path. */
function expectedFiles(
  entries: Readonly<Record<string, TreeNode>>,
  prefix = '',
): Map<string, Buffer> {
  const expected = new Map<string, Buffer>();
  for (const [name, node] of Object.entries(entries)) {
    if (node.kind === 'file') expected.set(`${prefix}${name}`, Buffer.from(node.bytes));
    if (node.kind === 'tree')
      for (const [path, bytes] of expectedFiles(node.entries, `${prefix}${name}/`))
        expected.set(path, bytes);
  }
  return expected;
}

function assertSameFiles(actual: Map<string, Buffer>, expected: Map<string, Buffer>): void {
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
  for (const [path, bytes] of expected)
    assert.ok(actual.get(path)!.equals(bytes), `${path} arrives byte for byte`);
}

const isTreeEntryRefusal = (error: unknown) =>
  error instanceof VerifyRefusal && error.code === 'tree_entry_refused';

function nothingWritten(folderPath: string): boolean {
  return !existsSync(folderPath) || readdirSync(folderPath).length === 0;
}

// ---------------------------------------------------------------------------------------------
// The files of a tree arrive byte for byte.

const everyByte = Uint8Array.from({ length: 512 }, (_, index) => (index * 7 + 3) % 256);
const lfsPointer =
  'version https://git-lfs.github.com/spec/v1\n' + `oid sha256:${'4'.repeat(64)}\nsize 12\n`;

/** A tree whose files a checkout would change: attributes, line ends, filters and LFS. */
function richTree(): Record<string, TreeNode> {
  return {
    '.gitattributes': file(
      [
        '* text eol=crlf',
        '*.bin binary',
        'ident.txt ident',
        'filtered.txt filter=marker',
        'lfs.dat filter=lfs diff=lfs merge=lfs -text',
        '',
      ].join('\n'),
    ),
    'README.md': file('# Toy\n\nLine feeds only.\n'),
    'crlf.txt': file('line one\r\nline two\r\n'),
    'mixed.txt': file('a\r\nb\nc\rd'),
    'ident.txt': file('$Id$\n'),
    'filtered.txt': file('clean content\n'),
    'lfs.dat': file(lfsPointer),
    'tool.sh': file('#!/bin/sh\necho toy\n', '100755'),
    'data.bin': file(everyByte),
    'invalid-utf8.txt': file(Uint8Array.from([0xc3, 0x28, 0x00, 0xff, 0xfe, 0x0a])),
    empty: file(new Uint8Array()),
    'name with space é.txt': file('spaced\n'),
    deep: folder({
      'sibling.txt': file('sibling\n'),
      er: folder({ still: folder({ 'file.txt': file('deep\r\n') }) }),
    }),
  };
}

test('the regular files of a commit arrive byte for byte in a new folder', async (t) => {
  const repository = toy(t);
  const entries = richTree();
  const commit = repository.commit(entries);
  const out = repository.output();
  const written = await writeReadOnlyTree(target(repository), commit, out);
  const expected = expectedFiles(entries);
  assert.equal(written, expected.size);
  assertSameFiles(filesBelow(out), expected);
  // A file of mode 100755 is a regular file with its bytes, like every other.
  assert.ok(statSync(join(out, 'tool.sh')).isFile());
  // No Git data comes along.
  assert.equal(existsSync(join(out, '.git')), false);
});

test('no configured filter, hook, attribute file or line-end setting runs or applies', async (t) => {
  const repository = toy(t);
  const markers = join(repository.root, 'markers');
  mkdirSync(markers);
  const marker = (name: string) => join(markers, name);
  const touch = (name: string) => `touch '${marker(name)}'`;
  // Drivers of the repository's own configuration, each leaving a marker when it runs.
  const settings: readonly [string, string][] = [
    ['filter.marker.smudge', `${touch('smudge')}; LC_ALL=C sed s/clean/SMUDGED/`],
    ['filter.marker.clean', `${touch('clean')}; cat`],
    ['filter.marker.required', 'true'],
    ['filter.lfs.smudge', `${touch('lfs-smudge')}; cat`],
    ['diff.marker.textconv', `${touch('textconv')}; cat`],
    ['core.autocrlf', 'true'],
    ['core.eol', 'crlf'],
    ['core.hooksPath', join(repository.root, 'hooks')],
    ['core.fsmonitor', join(repository.root, 'hooks', 'fsmonitor')],
    ['core.attributesFile', join(repository.root, 'attributes')],
  ];
  for (const [key, value] of settings) repository.git(['config', key, value]);
  writeFileSync(join(repository.root, 'attributes'), '* filter=marker\n');
  mkdirSync(join(repository.repository, '.git', 'info'), { recursive: true });
  writeFileSync(join(repository.repository, '.git', 'info', 'attributes'), '* eol=crlf\n');
  const hooks = [
    'post-checkout',
    'post-index-change',
    'reference-transaction',
    'pre-auto-gc',
    'post-rewrite',
  ];
  for (const folderPath of [
    join(repository.root, 'hooks'),
    join(repository.repository, '.git', 'hooks'),
  ]) {
    mkdirSync(folderPath, { recursive: true });
    for (const hook of [...hooks, 'fsmonitor'])
      writeFileSync(join(folderPath, hook), `#!/bin/sh\n${touch(`hook-${hook}`)}\n`, {
        mode: 0o755,
      });
  }
  const entries = richTree();
  const commit = repository.commit(entries);

  const out = repository.output();
  await writeReadOnlyTree(target(repository), commit, out);
  assert.deepEqual(readdirSync(markers), [], 'no driver or hook ran');
  assertSameFiles(filesBelow(out), expectedFiles(entries));

  // The control: a checkout of the same commit runs the smudge driver and converts line ends, so
  // the markers above would have shown it.
  const control = join(repository.root, 'control');
  mkdirSync(control);
  repository.git(['config', '--unset', 'core.fsmonitor']);
  repository.git(['--work-tree', control, 'checkout', commit, '--', '.']);
  assert.ok(existsSync(marker('smudge')), 'a checkout runs the smudge driver');
  assert.notDeepEqual(
    readFileSync(join(control, 'filtered.txt')),
    readFileSync(join(out, 'filtered.txt')),
  );
  // The line-end control holds where the smudge driver keeps carriage returns. On Windows, Git
  // runs it through the MSYS sed of Git for Windows, which drops the carriage returns that the
  // checkout's conversion wrote before it, so a checkout's bytes equal the blob's there too.
  if (process.platform !== 'win32')
    assert.notDeepEqual(
      readFileSync(join(control, 'README.md')),
      readFileSync(join(out, 'README.md')),
    );
});

test('replace objects do not apply: the commit and its blobs are read as stored', async (t) => {
  const repository = toy(t);
  const entries = { 'kept.txt': file('the stored bytes\n') };
  const commit = repository.commit(entries);
  const stored = repository.blob(utf8('the stored bytes\n'));
  const replacement = repository.blob(utf8('a replacement\n'));
  repository.git(['update-ref', `refs/replace/${stored}`, replacement]);
  // The commit itself replaced by one whose tree holds another file.
  const other = repository.commit({ 'other.txt': file('another tree\n') });
  repository.git(['update-ref', `refs/replace/${commit}`, other]);
  // The control: plain Git sees the replacements.
  assert.equal(repository.git(['cat-file', '-p', stored]), 'a replacement');
  assert.equal(repository.git(['ls-tree', '--name-only', commit]), 'other.txt');

  const out = repository.output();
  assert.equal(await writeReadOnlyTree(target(repository), commit, out), 1);
  assertSameFiles(filesBelow(out), expectedFiles(entries));
});

// ---------------------------------------------------------------------------------------------
// Entries that refuse before anything is written.

/** Good files sorted before and after the refused entry, so a streaming writer would have begun. */
const around = (name: string, node: TreeNode): Record<string, TreeNode> => ({
  '0-first.txt': file('first\n'),
  'a-folder': folder({ 'inner.txt': file('inner\n') }),
  [name]: node,
  'zz-last.txt': file('last\n'),
});

interface RefusalCase {
  readonly name: string;
  readonly entries: (repository: Toy) => Record<string, TreeNode>;
  /** A disagreement the oracle reports without failing the suite. */
  readonly todo?: string;
}

const link = (repository: Toy, to: string): TreeNode => ({
  kind: 'raw',
  mode: '120000',
  id: repository.blob(utf8(to)),
});
const gitlink = (seed: string): TreeNode => ({
  kind: 'raw',
  mode: '160000',
  id: Buffer.from(seed.repeat(40).slice(0, 40)).toString('hex').slice(0, 40),
});
const escapeFile = folder({ 'escape.txt': file('outside\n') });

const refusals: readonly RefusalCase[] = [
  // Symbolic links and gitlinks.
  {
    name: 'a symbolic link to a file inside',
    entries: (r) => around('m-link', link(r, '0-first.txt')),
  },
  {
    name: 'a symbolic link out of the folder',
    entries: (r) => around('m-link', link(r, '../../outside')),
  },
  {
    name: 'a symbolic link in a nested folder',
    entries: (r) => around('m-folder', folder({ 'n-link': link(r, '/etc/hostname') })),
  },
  { name: 'a gitlink', entries: () => around('m-module', gitlink('a')) },
  { name: 'a nested gitlink', entries: () => around('m-folder', folder({ sub: gitlink('b') })) },
  // Paths that leave the folder.
  { name: 'a folder named ..', entries: () => around('..', escapeFile) },
  { name: 'a file named ..', entries: () => around('..', file('dots\n')) },
  { name: 'a folder named .', entries: () => around('.', escapeFile) },
  {
    name: 'a nested folder named ..',
    entries: () => around('m-folder', folder({ '..': escapeFile })),
  },
  { name: 'a name with parent segments', entries: () => around('m/../../escape.txt', file('x\n')) },
  { name: 'an absolute name', entries: () => around('/m-absolute.txt', file('x\n')) },
  // Paths that leave the folder, or name another file, on Windows.
  {
    name: 'a name with a backslash parent',
    entries: () => around('m..\\..\\escape.txt', file('x\n')),
  },
  { name: 'a name that is a backslash path', entries: () => around('..\\escape.txt', file('x\n')) },
  { name: 'a drive-relative name', entries: () => around('C:escape.txt', file('x\n')) },
  {
    name: 'a name with an alternate data stream',
    entries: () => around('m.txt::$DATA', file('x\n')),
  },
  { name: 'a name ending in a dot', entries: () => around('m-dot.', file('x\n')) },
  { name: 'a name ending in a space', entries: () => around('m-space ', file('x\n')) },
  { name: 'dot dot space', entries: () => around('.. ', escapeFile) },
  ...['<', '>', '"', '|', '?', '*'].map((character): RefusalCase => ({
    name: `a name with ${character}`,
    entries: () => around(`m${character}name.txt`, file('x\n')),
  })),
  {
    // DISAGREEMENT (minor): written on Linux. Windows forbids control characters in file names as it
    // forbids <>:"|?*, which the implementation refuses; there the write would fail after other
    // files were written, with no `tree_entry_refused`. The queue run's P is a Linux job.
    name: 'a name with a control character',
    entries: () => around('m\u0001name.txt', file('x\n')),
    todo: 'the implementation writes it; see the comment',
  },
  // A Git folder in the work tree: Git started there would read its configuration.
  { name: 'a .git folder', entries: () => around('.git', folder({ config: file('[core]\n') })) },
  { name: 'a .GIT folder', entries: () => around('.GIT', folder({ config: file('[core]\n') })) },
  {
    name: 'a nested .git folder',
    entries: () => around('m-folder', folder({ '.git': folder({ HEAD: file('x\n') }) })),
  },
];

for (const refusal of refusals) {
  test(
    `refused before anything is written: ${refusal.name}`,
    refusal.todo === undefined ? {} : { todo: refusal.todo },
    async (t) => {
      const repository = toy(t);
      // The unchanged twin: the same surrounding files without the entry are written.
      const twin = around('m-plain.txt', file('plain\n'));
      const twinOut = repository.output();
      await writeReadOnlyTree(target(repository), repository.commit(twin), twinOut);
      assertSameFiles(filesBelow(twinOut), expectedFiles(twin));
      // The changed tree refuses, and its folder stays absent or empty.
      const commit = repository.commit(refusal.entries(repository));
      const out = repository.output();
      await assert.rejects(writeReadOnlyTree(target(repository), commit, out), isTreeEntryRefusal);
      assert.ok(nothingWritten(out), `${refusal.name}: nothing written`);
      assert.equal(existsSync(join(repository.root, 'escape.txt')), false);
      assert.equal(existsSync(join(repository.root, 'm-absolute.txt')), false);
    },
  );
}

// DISAGREEMENT (minor): device names are written. On Windows they name a device, not a file of the
// folder, unless the path is written in the namespaced form; the design note names only paths that
// could leave the folder, and the queue run's P is a Linux job.
test(
  'names Windows reserves for devices refuse',
  { todo: 'the implementation writes them' },
  async (t) => {
    const repository = toy(t);
    for (const name of ['CON', 'nul.txt', 'aux', 'COM1.log', 'lpt1']) {
      const commit = repository.commit(around(name, file('device\n')));
      const out = repository.output();
      await assert.rejects(
        writeReadOnlyTree(target(repository), commit, out),
        isTreeEntryRefusal,
        name,
      );
      assert.ok(nothingWritten(out), `${name}: nothing written`);
    }
  },
);

test('a folder that is not new is not written into', async (t) => {
  const repository = toy(t);
  const commit = repository.commit({ 'new.txt': file('new\n') });
  const out = repository.output();
  mkdirSync(out);
  writeFileSync(join(out, 'present.txt'), 'present\n');
  // Found by this counter-test as a DEFECT and fixed (`folder_not_empty`): the implementation
  // wrote Q's files beside the files already present and answered success. The design note writes
  // the tree "into a new folder", so that the stack adapter reads Q's files alone. P's command
  // passes a fresh folder, so no caller was exposed; any other caller would have planned from files
  // that are not Q's.
  let refused = false;
  try {
    await writeReadOnlyTree(target(repository), commit, out);
  } catch {
    refused = true;
  }
  assert.deepEqual(readdirSync(out).sort(), ['present.txt'], 'nothing written beside them');
  assert.ok(refused, 'a folder that is not new refuses');
  assert.equal(readFileSync(join(out, 'present.txt'), 'utf8'), 'present\n');
});
