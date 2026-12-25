import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { removeEntry } from '../src/index.ts';

test(
  'removeEntry removes a file link with or without recursion and preserves the target bytes',
  { skip: process.platform === 'win32' && 'file links need a privilege on Windows' },
  (t) => {
    const root = mkdtempSync(join(tmpdir(), 'temrax-file-link-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const entry = join(root, 'entry');
    const target = join(root, 'file');
    writeFileSync(target, 'unchanged');
    for (const recursive of [false, true]) {
      symlinkSync(target, entry);
      assert.deepEqual(readdirSync(root).sort(), ['entry', 'file']);
      removeEntry(entry, { recursive });
      assert.deepEqual(readdirSync(root), ['file']);
      assert.equal(readFileSync(target, 'utf8'), 'unchanged');
    }
  },
);

test('removeEntry acts on the final link and recurses only into real directories when requested', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, 'entry');
  const target = join(root, 'target');
  mkdirSync(target);
  writeFileSync(join(target, 'keep'), 'unchanged');
  for (const options of [{}, { recursive: true }, { recursive: true, maxRetries: 2 }]) {
    removeEntry(entry, options);
    writeFileSync(entry, 'ordinary');
    removeEntry(entry, options);
    assert.deepEqual(readdirSync(root), ['target']);
    for (const destination of [join(root, 'absent'), target]) {
      symlinkSync(destination, entry, 'junction');
      removeEntry(entry, options);
      assert.deepEqual(readdirSync(root), ['target']);
      assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
    }
  }
  assert.throws(() => removeEntry(target), { code: 'ERR_FS_EISDIR' });
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
  mkdirSync(entry);
  symlinkSync(target, join(entry, 'nested'), 'junction');
  removeEntry(entry, { recursive: true });
  assert.deepEqual(readdirSync(root), ['target']);
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'unchanged');
  removeEntry(target, { recursive: true });
  assert.deepEqual(readdirSync(root), []);
});
