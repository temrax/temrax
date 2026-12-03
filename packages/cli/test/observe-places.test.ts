// How `temrax observe` compares a folder a record names with a worktree, and how it judges a folder
// it reads from: by the platform's own path rules, as text, never by touching the file system for a
// recorded folder; a source root is absent, a real folder, or refused, never followed.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import test from 'node:test';
import { folderKey, rootState } from '../src/observe.ts';

test('on POSIX a backslash is part of a name: two distinct folders never share a key', () => {
  for (const platform of ['linux', 'freebsd'] as const) {
    const key = (folder: string) => folderKey(platform, folder);
    assert.equal(key('/tmp/project'), '/tmp/project');
    assert.notEqual(key('/tmp/project\\'), key('/tmp/project'));
    assert.notEqual(key('/tmp/Project'), key('/tmp/project'));
    assert.equal(key('/tmp/project/'), '/tmp/project');
    assert.equal(key('/tmp//project/./'), '/tmp/project');
    assert.equal(key('/'), '/');
    for (const folder of ['tmp/project', 'C:\\tmp\\project', '', '/tmp/\0project'])
      assert.equal(key(folder), null, JSON.stringify(folder));
  }
});

test('on Windows both separators and case are the same folder; the drive root stays a root', () => {
  const key = (folder: string) => folderKey('win32', folder);
  assert.equal(key('C:\\Work\\Repo\\'), 'c:\\work\\repo');
  assert.equal(key('c:/work/repo'), key('C:\\Work\\Repo'));
  assert.equal(key('C:\\'), 'c:\\');
  assert.notEqual(key('C:\\work\\repo2'), key('C:\\work\\repo'));
  // A share is only text here: it gets a key and is compared, never resolved.
  assert.equal(key('\\\\example.invalid\\share\\repo'), '\\\\example.invalid\\share\\repo');
  for (const folder of ['work\\repo', 'C:work', '', 'C:\\work\0'])
    assert.equal(key(folder), null, JSON.stringify(folder));
});

test('on macOS case is folded and only the forward slash separates', () => {
  assert.equal(folderKey('darwin', '/Users/Example/Repo/'), '/users/example/repo');
  assert.notEqual(folderKey('darwin', '/users/example/repo\\'), '/users/example/repo');
});

test('a source root is absent, a real folder, or refused: a link or a file is never followed', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-roots-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'folder');
  mkdirSync(folder);
  writeFileSync(join(root, 'file'), 'x');
  symlinkSync(folder, join(root, 'link'), 'junction');
  const state = (path: string) => rootState(process.platform, path);
  assert.equal(state(join(root, 'missing')), 'absent');
  assert.equal(state(folder), 'folder');
  assert.equal(state(`${folder}/`), 'folder');
  assert.equal(state(join(root, 'file')), 'refused');
  // A link is refused in every spelling: plain, with a trailing separator, with `.`.
  const link = join(root, 'link');
  for (const spelling of [link, `${link}/`, `${link}/.`, `${link}${sep}`, join(link, 'sub', '..')])
    assert.equal(state(spelling), 'refused', spelling);
  // A real folder below a linked parent is reached through the link: refused as well.
  mkdirSync(join(folder, 'below'));
  assert.equal(state(join(folder, 'below')), 'folder');
  assert.equal(state(join(link, 'below')), 'refused');
});
