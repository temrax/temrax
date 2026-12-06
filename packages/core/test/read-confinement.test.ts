// The read confinement and the qualification age of the router (configuration version 4): absent
// in every version, so no existing configuration changes meaning; stated by the project; the
// confinement, and only it, also as a per-run override, which only a version-4 project accepts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigRefusal, resolveConfig, routerReadDefaults } from '@temrax/core/config';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionThree = read('../../schema/test/fixtures/config-v3/execution.json');
const versionFour = read('../../schema/test/fixtures/config-v4/evidence.json');
const json = JSON.stringify;
const isRefusal = (code: string) => (error: unknown) =>
  error instanceof ConfigRefusal && error.code === code;

test('absent, no version fills the fields; their meaning is the strict confinement for 7 days', () => {
  for (const project of [undefined, versionOne, versionThree, versionFour]) {
    const router = resolveConfig({ project }).router;
    assert.equal(router.readConfinement, undefined);
    assert.equal(router.qualificationMaxAgeDays, undefined);
  }
  assert.deepEqual(routerReadDefaults, { readConfinement: 'strict', qualificationMaxAgeDays: 7 });
});

test('a version-4 project states both fields; a version-4 override may set the confinement only', () => {
  const project = json({
    schemaVersion: 4,
    router: { readConfinement: 'strict', qualificationMaxAgeDays: 3 },
  });
  assert.deepEqual(
    [
      resolveConfig({ project }).router.readConfinement,
      resolveConfig({ project }).router.qualificationMaxAgeDays,
    ],
    ['strict', 3],
  );
  const override = json({ schemaVersion: 4, router: { readConfinement: 'non-strict' } });
  const effective = resolveConfig({ project, override }).router;
  assert.deepEqual(
    [effective.readConfinement, effective.qualificationMaxAgeDays],
    ['non-strict', 3],
  );
  assert.throws(
    () =>
      resolveConfig({
        project,
        override: json({ schemaVersion: 4, router: { qualificationMaxAgeDays: 365 } }),
      }),
    isRefusal('protected_override'),
  );
});

test('a project of version 1 to 3 refuses a confinement override: the field means nothing there', () => {
  const override = json({ schemaVersion: 4, router: { readConfinement: 'non-strict' } });
  for (const project of [undefined, versionOne, versionThree])
    assert.throws(() => resolveConfig({ project, override }), isRefusal('invalid_document'));
});
