// Claim 8 at the inventory of the public synthetic suite (`inventory.json` through
// `readSyntheticSuite`, the entry the command layer and the bench take the suite through): a
// version other than 1 is refused as `invalid_inventory` before anything is copied, beside the
// suite as shipped, which reads. The other inventory refusals are in `synthetic-suite.test.ts`.
// Every name and value is invented; the refused copies live in the test's own folder.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { copySyntheticSuite, readSyntheticSuite, SyntheticRefusal } from '@temrax/bench/synthetic';

const suite = fileURLToPath(new URL('../synthetic/', import.meta.url));

/** A copy of the shipped suite in the test's own folder, its inventory text changed by `change`. */
function copyWith(t: TestContext, change: (text: string) => string) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-synthetic-version-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const copy = join(root, 'suite');
  copySyntheticSuite(readSyntheticSuite(suite), copy);
  const path = join(copy, 'inventory.json');
  writeFileSync(path, change(readFileSync(path, 'utf8')));
  return { root, copy };
}

const refusal = (error: unknown) =>
  error instanceof SyntheticRefusal && error.code === 'invalid_inventory';

test('claim 8 at the inventory: a version other than 1 is refused, nothing is copied; the shipped version reads', (t) => {
  // The text of the shipped inventory holds exactly one version token.
  const shipped = readFileSync(join(suite, 'inventory.json'), 'utf8');
  assert.equal(shipped.match(/"schemaVersion": 1,/gu)?.length, 1);
  const versioned = (token: string) => (text: string) =>
    text.replace('"schemaVersion": 1,', token === '' ? '' : `"schemaVersion": ${token},`);

  const unknown: [string, string][] = [
    ['version 2', '2'],
    ['version 1000', '1000'],
    ['version 0', '0'],
    ['a negative version', '-1'],
    ['a fractional version', '1.5'],
    ['a version token 1e400', '1e400'],
    ['a string version', '"1"'],
    ['a null version', 'null'],
    ['a version list', '[1]'],
    ['a missing version', ''],
  ];
  for (const [name, token] of unknown) {
    const { root, copy } = copyWith(t, versioned(token));
    assert.throws(() => readSyntheticSuite(copy), refusal, name);
    // Read as a source, the suite is refused before the destination is made.
    const destination = join(root, 'copied');
    assert.throws(() => copySyntheticSuite(readSyntheticSuite(copy), destination), refusal, name);
    assert.equal(existsSync(destination), false, `${name}: nothing is copied`);
  }

  // The valid twin: the suite as shipped, and a copy of it with the inventory unchanged.
  assert.equal(readSyntheticSuite(suite).tasks.length, 3);
  const { root, copy } = copyWith(t, (text) => text);
  assert.equal(readSyntheticSuite(copy).tasks.length, 3);
  copySyntheticSuite(readSyntheticSuite(copy), join(root, 'copied'));
  assert.equal(existsSync(join(root, 'copied', 'inventory.json')), true);
});
