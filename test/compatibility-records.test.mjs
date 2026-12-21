import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../', import.meta.url);

// The stable record list is a compatibility promise, so it names exactly the shipped schema files.
test('the compatibility list names each published record version', () => {
  const guide = readFileSync(new URL('docs/delivery/compatibility.md', root), 'utf8');
  const section = guide.split('## Published records')[1].split('\n## ')[0];
  const listed = [...section.matchAll(/^\| (v\d[^|]*)\|([^|]*)\|/gmu)].flatMap(
    ([, versions, names]) =>
      [...names.matchAll(/`([^`]+)`/gu)].flatMap(([, name]) =>
        versions.match(/\d+/gu).map((version) => `${name}-v${version}`),
      ),
  );
  const shipped = ['packages/schema/', 'packages/pricing/', 'packages/suite-format/'].flatMap(
    (folder) =>
      readdirSync(new URL(folder, root))
        .filter((file) => file.endsWith('.schema.json'))
        .map((file) => file.slice(0, -'.schema.json'.length)),
  );
  assert.deepEqual(listed.toSorted(), shipped.toSorted());
});
