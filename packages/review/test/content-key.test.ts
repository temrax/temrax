import assert from 'node:assert/strict';
import test from 'node:test';
import { buildView } from '@temrax/router';
import { memoryObjects, type FileSpec } from '../../router/test/support/objects.ts';
import { contentKey, correctedUnits, reviewedFiles } from '../src/index.ts';
import { profiles } from './support/world.ts';

// Expected relations are independent of the serialized key. Vary one Git fact at a time.
const main = 'src/main.ts';
const file = "import { value } from './lib.ts';\nexport const answer=value;\n";
const before = {
  [main]: 'export const answer=0;',
  'src/lib.ts': 'export const value=1;',
  'hidden.txt': 'original',
};
const after = { ...before, [main]: file, 'hidden.txt': 'new' };
type Files = Record<string, FileSpec>;
async function key(files: Files, base: Files = before, rules = ['hidden.txt']) {
  const objects = memoryObjects();
  const view = await buildView({
    objects,
    base: objects.commit(base),
    candidate: objects.commit(files),
    security: { exclude: rules, secretPatterns: [] },
  });
  const paths = view.changes.map((c) => c.path);
  return reviewedFiles(view, paths, paths, '1'.repeat(64));
}
test('name, mode, both blobs, withheld bytes, direct imports, release rules and profile affect identity', async () => {
  const current = await key(after);
  const { [main]: moved, ...rest } = after;
  for (const [label, other] of [
    ['rename', await key({ ...rest, 'src/renamed.ts': moved })],
    ['mode', await key({ ...after, [main]: { executable: file } })],
    ['candidate', await key({ ...after, [main]: file + ' ' })],
    ['base', await key(after, { ...before, [main]: 'other' })],
    ['withheld', await key({ ...after, 'hidden.txt': 'changed' })],
    [
      'import',
      await key({ ...after, 'src/lib.ts': 'other' }, { ...before, 'src/lib.ts': 'other' }),
    ],
    ['rules', await key(after, before, ['hidden.txt', 'other.txt'])],
  ] as const)
    assert.notDeepEqual(other, current, label);
  assert.notDeepEqual(
    contentKey(current, profiles.sol),
    contentKey(current, { ...profiles.sol, effort: 'low' }),
  );
});
test('corrected files are the own files of either head whose entry moved between the heads', async () => {
  const objects = memoryObjects();
  const view = (base: Files, files: Files) =>
    buildView({
      objects,
      base: objects.commit(base),
      candidate: objects.commit(files),
      security: { exclude: ['hidden.txt', 'vault'], secretPatterns: [] },
    });
  const start = { 'a.md': 'a', 'gone.md': 'x', 'hidden.txt': '1', 'main.md': 'm', 'mode.md': 'm' };
  const first = { ...start, 'a.md': 'b', 'hidden.txt': '2', 'new.md': 'n', 'still.md': 's' };
  const { 'gone.md': _gone, ...withoutGone } = first;
  const before = await view(start, withoutGone);
  const paths = async (base: Files, files: Files) =>
    correctedUnits(before, await view(base, files)).map((unit) => unit.path);
  // Only the base moved: its new content reaches the head, and it drops a file the head dropped too.
  const { 'gone.md': _dropped, ...moved } = { ...start, 'main.md': 'other' };
  assert.deepEqual(await paths(moved, { ...withoutGone, 'main.md': 'other' }), []);
  const { 'new.md': _new, ...fixed } = withoutGone;
  const corrected: Files = {
    ...fixed,
    'a.md': 'a',
    'gone.md': 'x',
    'hidden.txt': '3',
    'mode.md': { executable: 'm' },
    'vault/key.txt': 'k',
  };
  assert.deepEqual(await paths(start, corrected), [
    'a.md',
    'gone.md',
    'hidden.txt',
    'mode.md',
    'new.md',
    'vault/',
  ]);
});
test('an unimported neighbour is not a dependency', async () => {
  assert.deepEqual(
    await key({ ...after, 'src/other.ts': 'other' }, { ...before, 'src/other.ts': 'other' }),
    await key(after),
  );
});

for (const [path, statement, dependency] of [
  ['src/main.py', 'from . import helper', 'src/helper.py'],
  ['src/main.py', 'import app.helper as lib', 'src/app/helper.py'],
  ['src/main.py', 'from app.helper import f', 'app/helper.py'],
  ['src/main.ts', "import /* direct */ {f} from './helper.js'", 'src/helper.ts'],
  ['src/main.ts', "export {f} from './helper.js'", 'src/helper.ts'],
  ['src/main.ts', "const f=require('./helper.cjs')", 'src/helper.cts'],
] as const) {
  test('direct file identity for ' + statement, async () => {
    const projection = (body: string) => {
      const base = { [path]: 'before', [dependency]: body };
      return key({ ...base, [path]: statement }, base, []);
    };
    assert.notDeepEqual(await projection('one'), await projection('two'));
  });
}

test('a root edit cannot change resolution of a test import from a workspace export', async () => {
  const path = 'packages/a/test/check.ts';
  const entry = 'packages/b/src/index.ts';
  const project = {
    [path]: 'before',
    [entry]: 'entry',
    'packages/b/src/unused.ts': 'other',
    'packages/b/package.json': JSON.stringify({ exports: './src/index.ts' }),
  };
  const projectKey = async (extra: Record<string, string>, body = 'entry', neighbour = 'other') => {
    const objects = memoryObjects();
    const base = { ...project, [entry]: body, 'packages/b/src/unused.ts': neighbour };
    const candidate = { ...base, [path]: "import '@temrax/b'", ...extra };
    const view = await buildView({
      objects,
      base: objects.commit(base),
      candidate: objects.commit(candidate),
      security: { exclude: [], secretPatterns: [] },
    });
    return reviewedFiles(
      view,
      [path],
      view.changes.map((c) => c.path),
      'a'.repeat(64),
    );
  };
  const key = await projectKey({});
  assert.deepEqual(await projectKey({ 'package.json': '{}' }), key);
  assert.deepEqual(await projectKey({}, 'entry', 'changed'), key);
  assert.notDeepEqual(await projectKey({}, 'changed'), key);
});

test('distinct commit objects with the same pair of trees have equal content', async () => {
  const objects = memoryObjects();
  const base = objects.commit(before),
    candidate = objects.commit(after);
  const rewritten = (id: string) =>
    objects.put(
      'commit',
      Buffer.concat([objects.store.get(id)!.bytes, Buffer.from('changed message')]),
    );
  const view = await buildView({
    objects,
    base: rewritten(base),
    candidate: rewritten(candidate),
    security: { exclude: ['hidden.txt'], secretPatterns: [] },
  });
  assert.notEqual(view.base, base);
  assert.notEqual(view.candidate, candidate);
  const paths = view.changes.map((c) => c.path);
  assert.deepEqual(reviewedFiles(view, paths, paths, '1'.repeat(64)), await key(after));
});
