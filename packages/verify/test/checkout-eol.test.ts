// The line endings of every kind of committed path in one real clone with autocrlf. Settings and
// attributes are in checkout-eol-settings.test.ts, the modes of autocrlf in
// checkout-eol-modes.test.ts, the clones and the oracle in support/checkout-eol.ts.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { lf, crlf, files, fixture } from './support/checkout-eol.ts';

test('a real autocrlf clone keeps the exact checkout of each committed path', async (t) => {
  const f = await fixture(t);
  writeFileSync(f.system, '[core]\n autocrlf = true\n');
  f.clone();
  assert.match(f.run('ls-files', '--eol', '--', 'unmarked'), /^i\/lf\s+w\/crlf/u);
  for (const [name, blob] of Object.entries(files)) {
    assert.equal(f.run('cat-file', 'blob', ':' + name), blob, name);
    const converted = [
      '.gitattributes',
      'folder/.gitattributes',
      'two n\u00e4mes.win',
      'short',
      'longer',
      'file.plain',
      'unmarked',
      'alpha.auto',
      'filtered.trip',
    ].includes(name);
    assert.equal(f.read(name), converted ? blob.replaceAll('\n', '\r\n') : blob, name);
  }
  await f.check();
  await f.twin('unmarked', lf, 'admitted');
  await f.twin('mixed', 'one\r\ntwo\r\n');
  await f.twin('unmarked', crlf + 'third\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\nsecond\r\n', 'admitted');
  for (const name of ['same.unix', 'folder/nested.win']) await f.twin(name, crlf, 'admitted');
  for (const name of ['bytes.bin', 'bytes.raw']) await f.twin(name, crlf);
  await f.twin('zero.auto', 'x\0\r\n');
  await f.twin('unmarked', 'first\r\nSECOND\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first \r\nsecond\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\rsecond\r\n', 'dirty_tree');
  await f.twin('unmarked', 'first\r\nsecond', 'dirty_tree');
  f.write('bytes.bin', crlf);
  f.write('unmarked', crlf + 'edit');
  await f.check('dirty_tree');
  f.write('unmarked', crlf);
  await f.check('dirty_tree_line_endings');
  f.write('bytes.bin', lf);
  await f.check();
  await f.twin('zero.auto', 'y\0\n', 'dirty_tree');
  f.write('extra', 'stray');
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', crlf);
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', lf);
  rmSync(f.path('extra'));
  await f.check();
  f.write('unmarked', 'staged\r\n');
  f.run('add', '--', 'unmarked');
  f.write('unmarked', crlf);
  assert.equal(f.run('cat-file', 'blob', ':unmarked'), 'staged\n');
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', crlf);
  await f.check('dirty_tree', 'fixed');
  f.write('bytes.bin', lf);
  f.run('restore', '--staged', '--', 'unmarked');
  await f.check();
});
