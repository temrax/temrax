import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkManifests, readWorkspace, releaseSet } from '../release.ts';

test('all shipped versions and internal references agree, including development pins', () => {
  const root = new URL('../../', import.meta.url);
  const engine = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).engines.node;
  const workspace = readWorkspace(fileURLToPath(root));
  const set = releaseSet(workspace);
  assert.deepEqual(checkManifests(set, engine), []);
  const names = new Set(set.map(({ manifest }) => manifest.name));
  const version = set[0]!.manifest.version;
  for (const { manifest } of workspace) {
    for (const deps of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
    ])
      for (const [name, spec] of Object.entries(deps ?? {}))
        if (names.has(name))
          assert.equal(spec, 'workspace:' + version, manifest.name + ' -> ' + name);
  }
});
