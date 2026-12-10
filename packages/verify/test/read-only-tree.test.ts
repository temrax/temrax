// The read-only work tree P plans from (stage 1b, row M7.6a): Q's regular files written byte for
// byte from Git's objects; a symbolic link, a gitlink and a path that could leave the folder refuse
// before anything is written; a filter driver that Q's attributes name never runs. Each beside its
// twin. Every name and value is invented.
import assert from 'node:assert/strict';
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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { VerifyRefusal, writeReadOnlyTree } from '../src/index.ts';
import { toyFiles, toyRepository } from './support/world.ts';

function folderOf(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'read-only-tree-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'q');
}

/** A commit of the toy base's tree plus `entries` (mktree lines), on the toy repository. */
function commitWith(toy: ReturnType<typeof toyRepository>, entries: readonly string[]): string {
  const base = toy.run('ls-tree', 'HEAD');
  const tree = toy.feed(`${base}\n${entries.join('\n')}\n`, 'mktree');
  return toy.run(
    '-c',
    'user.name=Toy',
    '-c',
    'user.email=toy@example.invalid',
    'commit-tree',
    tree,
    '-m',
    'Toy entries',
  );
}

const refused = (error: unknown) =>
  error instanceof VerifyRefusal && error.code === 'tree_entry_refused';

test('the regular files of Q are written byte for byte; executables keep their bit', async (t) => {
  const toy = toyRepository(t, toyFiles());
  const blob = toy.feed('#!/bin/sh\nexit 0\n', 'hash-object', '-w', '--stdin');
  const commit = commitWith(toy, [`100755 blob ${blob}\trun.sh`]);
  const folder = folderOf(t);
  const written = await writeReadOnlyTree(toy, commit, folder);
  const files = Object.entries(toyFiles());
  assert.equal(written, files.length + 1);
  for (const [path, content] of files)
    assert.equal(readFileSync(join(folder, ...path.split('/')), 'utf8'), content, path);
  assert.equal(readFileSync(join(folder, 'run.sh'), 'utf8'), '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32')
    assert.ok((statSync(join(folder, 'run.sh')).mode & 0o111) !== 0);
});

test('a symbolic link, a gitlink and a path that could leave the folder refuse before any write', async (t) => {
  const toy = toyRepository(t, toyFiles());
  const target = toy.feed('../../outside', 'hash-object', '-w', '--stdin');
  const head = toy.run('rev-parse', 'HEAD');
  const cases: [string, string][] = [
    ['a symbolic link out of the tree', `120000 blob ${target}\tlink`],
    ['a gitlink', `160000 commit ${head}\tsub`],
    ['a name ending in a dot', `100644 blob ${target}\tname.`],
    ['a name with a colon', `100644 blob ${target}\ta:b`],
  ];
  for (const [label, entry] of cases) {
    const folder = folderOf(t);
    await assert.rejects(writeReadOnlyTree(toy, commitWith(toy, [entry]), folder), refused, label);
    assert.equal(existsSync(folder), false, label);
  }
  // The twin: the same blob as a regular file is written.
  const folder = folderOf(t);
  await writeReadOnlyTree(toy, commitWith(toy, [`100644 blob ${target}\tlink`]), folder);
  assert.equal(readFileSync(join(folder, 'link'), 'utf8'), '../../outside');
});

test('a filter driver Q names in its attributes never runs, and no line end is converted', async (t) => {
  const toy = toyRepository(t, toyFiles());
  const marker = join(toy.repository, '..', 'smudge-ran');
  // The repository's own configuration names the driver; Q's attributes select it for every file.
  toy.run(
    'config',
    'filter.toyfilter.smudge',
    `node -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}', 'ran')"`,
  );
  toy.run('config', 'filter.toyfilter.required', 'true');
  const attributes = toy.feed(
    '* filter=toyfilter\n*.txt text eol=crlf\n',
    'hash-object',
    '-w',
    '--stdin',
  );
  const text = toy.feed('one\ntwo\n', 'hash-object', '-w', '--stdin');
  const commit = commitWith(toy, [
    `100644 blob ${attributes}\t.gitattributes`,
    `100644 blob ${text}\tnotes.txt`,
  ]);
  const folder = folderOf(t);
  await writeReadOnlyTree(toy, commit, folder);
  assert.equal(readFileSync(join(folder, 'notes.txt'), 'utf8'), 'one\ntwo\n');
  assert.equal(existsSync(marker), false);
  assert.ok(readdirSync(folder).includes('.gitattributes'));
});

test('the folder is new or empty: one with anything in it refuses before any write', async (t) => {
  const toy = toyRepository(t, toyFiles());
  const commit = toy.run('rev-parse', 'HEAD');
  // An existing empty folder takes Q's files.
  const empty = folderOf(t);
  mkdirSync(empty);
  assert.equal(await writeReadOnlyTree(toy, commit, empty), Object.keys(toyFiles()).length);
  // Its twin: a folder with a file in it refuses, and holds only that file afterwards.
  const used = folderOf(t);
  mkdirSync(used);
  writeFileSync(join(used, 'present.txt'), 'present\n');
  await assert.rejects(
    writeReadOnlyTree(toy, commit, used),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'folder_not_empty',
  );
  assert.deepEqual(readdirSync(used), ['present.txt']);
  // A file where the folder should be refuses too.
  const file = folderOf(t);
  writeFileSync(file, 'a file\n');
  await assert.rejects(
    writeReadOnlyTree(toy, commit, file),
    (error: unknown) => error instanceof VerifyRefusal && error.code === 'folder_not_empty',
  );
});
