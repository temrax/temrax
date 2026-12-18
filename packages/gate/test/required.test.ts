// The required set (REQ-GATE-016): only the contract head, the base configuration and the diff
// decide it. Each case beside its twin.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveRequired } from '../src/index.ts';
import type { RequiredSet } from '../src/index.ts';
import {
  charts,
  configOf,
  contractHead,
  screens,
  standard,
  versionOneHead,
} from './support/world.ts';

const roles = (set: RequiredSet) => set.assignments.map((entry) => entry.role);

test('a folder prefix covers the paths below it; another prefix only its exact path', () => {
  const config = configOf({
    required: [
      { role: 'docs', paths: ['docs/guide.md'] },
      { role: 'qa', paths: ['tests/'] },
    ],
  });
  const derive = (changed: readonly string[]) =>
    roles(deriveRequired({ contract: null, config, changed }));
  assert.deepEqual(derive(['tests/unit/a.ts']), ['qa']);
  assert.deepEqual(derive(['tests.ts', 'testsuite/a.ts']), []);
  assert.deepEqual(derive(['docs/guide.md']), ['docs']);
  assert.deepEqual(derive(['docs/guide.md.bak', 'docs/guide.md/x']), []);
  assert.deepEqual(derive(['docs/guide.md', 'tests/a.ts']), ['docs', 'qa']);
});

test('the repository class covers every path, and an empty diff needs no path class', () => {
  const config = configOf();
  assert.deepEqual(
    deriveRequired({ contract: null, config, changed: ['anything/at/all.txt'] }).assignments,
    [{ role: 'review', paths: true, tags: [] }],
  );
  assert.deepEqual(deriveRequired({ contract: null, config, changed: [] }).assignments, []);
});

test('a risk tag requires the second role only while the configuration lists it', () => {
  const contract = contractHead({ risks: ['performance', 'security', 'storage'] });
  const config = configOf({ second: { role: 'second-review', tags: ['storage', 'security'] } });
  assert.deepEqual(deriveRequired({ contract, config, changed: [] }).assignments, [
    { role: 'second-review', paths: false, tags: ['security', 'storage'] },
  ]);
  const twin = configOf({ second: { role: 'second-review', tags: ['privacy'] } });
  assert.deepEqual(deriveRequired({ contract, config: twin, changed: [] }).assignments, []);
});

test('a role needed by a path class and a tag is one entry with both', () => {
  const config = configOf({ second: { role: 'review', tags: ['security'] } });
  assert.deepEqual(
    deriveRequired({ contract: contractHead(), config, changed: ['src/a.ts'] }).assignments,
    [{ role: 'review', paths: true, tags: ['security'] }],
  );
});

test('assignments are sorted by role', () => {
  const config = configOf({
    required: [
      { role: 'zeta', paths: 'repository' },
      { role: 'alpha', paths: 'repository' },
    ],
    second: { role: 'middle', tags: ['security'] },
  });
  assert.deepEqual(roles(deriveRequired({ contract: contractHead(), config, changed: ['a.ts'] })), [
    'alpha',
    'middle',
    'zeta',
  ]);
});

test('an owner surface needs an acceptance for its paths or baseline; regression for its baseline', () => {
  const config = configOf();
  const contract = contractHead({ surfaces: [charts, screens] });
  const acceptances = (changed: readonly string[]) =>
    deriveRequired({ contract, config, changed }).acceptances;
  assert.deepEqual(acceptances(['ui/screen.ts']), ['screens']);
  assert.deepEqual(acceptances(['baselines/ui/home.png']), ['screens']);
  assert.deepEqual(acceptances(['baselines/charts/line.png']), ['charts']);
  assert.deepEqual(acceptances(['charts/line.ts', 'src/chart.ts']), []);
  assert.deepEqual(acceptances(['baselines/charts/a.png', 'ui/a.ts']), ['charts', 'screens']);
  assert.deepEqual(acceptances(['src/a.ts']), []);
});

test('without an authorized version-2 head no tag and no surface applies', () => {
  const config = configOf();
  const changed = ['src/a.ts', 'ui/screen.ts'];
  for (const contract of [null, versionOneHead]) {
    const set = deriveRequired({ contract, config, changed });
    assert.deepEqual(set, {
      assignments: [{ role: 'review', paths: true, tags: [] }],
      acceptances: [],
    });
  }
  const twin = deriveRequired({ contract: contractHead(), config, changed });
  assert.deepEqual(twin.acceptances, ['screens']);
  assert.deepEqual(roles(twin), ['review', 'second-review']);
});

test('a configuration before version 5 requires no assignment', () => {
  const config = configOf({ version: 4 });
  assert.deepEqual(
    deriveRequired({ contract: contractHead(), config, changed: ['src/a.ts', 'tests/a.ts'] })
      .assignments,
    [],
  );
  assert.equal(standard.required.length, 2);
});

test('QA requirements come only from covered paths at a version 8 base', () => {
  function required(version: 7 | 8, path: string, paths?: string[] | 'repository') {
    const config = configOf({
      version,
      required: [],
      extra: paths ? { qa: { required: [{ role: 'qa', paths }] } } : {},
    });
    return roles(deriveRequired({ contract: null, config, changed: [path] }));
  }
  assert.deepEqual(required(8, 'src/a.ts', ['src/']), ['qa']);
  assert.deepEqual(required(8, 'docs/note.md', ['src/']), []);
  assert.deepEqual(required(8, 'docs/note.md', 'repository'), ['qa']);
  for (const version of [7, 8] as const) assert.deepEqual(required(version, 'src/a.ts'), []);
});
