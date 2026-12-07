// Every published schema file of this package is exported for the workspace and for the packed
// package, and every schema file the sources import is one of them. The packed tests stage the
// package from this export map, so a schema file the sources import is never missing there.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const folder = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', folder), 'utf8'));
const schemaEntries = (map: Record<string, unknown>) =>
  Object.keys(map)
    .filter((entry) => entry.endsWith('.schema.json'))
    .map((entry) => entry.slice(2))
    .sort();

test('every schema file is exported for the workspace and the packed package', () => {
  const files = readdirSync(folder)
    .filter((name) => name.endsWith('.schema.json'))
    .sort();
  assert.deepEqual(schemaEntries(manifest.exports), files);
  assert.deepEqual(schemaEntries(manifest.publishConfig.exports), files);
  for (const file of files) {
    assert.equal(manifest.exports['./' + file], './' + file);
    assert.equal(manifest.publishConfig.exports['./' + file], './dist/' + file);
  }
});

test('every schema file the sources import is an exported schema file', () => {
  const exported = new Set(schemaEntries(manifest.exports));
  const imported = new Set<string>();
  for (const name of readdirSync(new URL('src/', folder)).filter((file) => file.endsWith('.ts'))) {
    const text = readFileSync(new URL('src/' + name, folder), 'utf8');
    for (const match of text.matchAll(/from '\.\.\/([^']+\.schema\.json)'/gu))
      imported.add(match[1]!);
  }
  assert.ok(imported.has('config-v5.schema.json'));
  assert.ok(imported.has('verify-contract-head-v2.schema.json'));
  for (const file of imported) assert.ok(exported.has(file), file);
});
