import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { ConfigRefusal, ownerMerges, resolveConfig } from '@temrax/core/config';
import {
  collectsAfterDelivery,
  observationDefaults,
  observationNamespace,
  observationSettings,
  sharesResults,
} from '@temrax/core/observation';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionTwo = read('../../schema/test/fixtures/config-v2/observation.json');
const json = JSON.stringify;
function isRefusal(code: string, layer?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal &&
    error.code === code &&
    (layer === undefined || error.layer === layer);
}

test("T4: this repository's own configuration is version 5 or later and keeps its router part under the route override", () => {
  const text = read('../../../temrax.config.json');
  // Version 5 or later: the file moves on (version 6 with the data release), the sections stay.
  const version = parseConfig(text).schemaVersion;
  assert.ok(version >= 5, `version ${version}`);
  const effective = resolveConfig({ project: text });
  assert.equal(effective.schemaVersion, version);
  // The pinned router reads the base's file with the CLI's version-1 route override; the router
  // part it gets is the file's own.
  const routed = resolveConfig({
    project: text,
    override: json({ schemaVersion: 1, router: { route: 'api-first' } }),
  });
  assert.equal(routed.schemaVersion, version);
  assert.deepEqual(routed.router, JSON.parse(text).router);
  assert.deepEqual(routed.models, JSON.parse(text).models);
  // Own use: free text off, the interim predicate.
  assert.deepEqual(observationSettings(effective), {
    destination: 'file',
    namespace: 'observation',
    freeText: false,
    paths: 'shorten',
    predicate: 'merged-router-approval',
    ...(version >= 7
      ? { measurementLine: JSON.parse(text).observation.measurementLine ?? false }
      : {}),
  });
});

test('T3: a version-1 project resolves exactly as before, without an observation section', () => {
  const effective = resolveConfig({ project: versionOne });
  assert.deepEqual(Object.keys(effective).sort(), [
    'credentials',
    'models',
    'router',
    'schemaVersion',
    'security',
  ]);
  assert.equal(effective.schemaVersion, 1);
  assert.equal(effective.router.maxBudgetUsd, 2.5);
  const defaults = resolveConfig();
  assert.equal(defaults.schemaVersion, 1);
  assert.equal(Object.hasOwn(defaults, 'observation'), false);
  // A version-2 override changes router fields of a version-1 project and nothing else.
  const overridden = resolveConfig({
    project: versionOne,
    override: json({ schemaVersion: 2, router: { maxBudgetUsd: 1 } }),
  });
  assert.equal(overridden.schemaVersion, 1);
  assert.equal(overridden.router.maxBudgetUsd, 1);
  assert.equal(Object.hasOwn(overridden, 'observation'), false);
});

test('a delivery starts a collection unless a version-10 project says no', () => {
  const asked = (document: object) =>
    collectsAfterDelivery(resolveConfig({ project: json(document) }));
  assert.deepEqual(
    [
      asked({ schemaVersion: 7 }),
      asked({ schemaVersion: 10 }),
      asked({ schemaVersion: 10, observation: { collectAfterDelivery: true } }),
      asked({ schemaVersion: 10, observation: { collectAfterDelivery: false } }),
    ],
    [true, true, true, false],
  );
});

test('a version-2 project fills observation defaults below its own values', () => {
  const full = resolveConfig({ project: versionTwo });
  assert.equal(full.schemaVersion, 2);
  assert.deepEqual(observationSettings(full), JSON.parse(versionTwo).observation);
  const partial = resolveConfig({
    project: json({ schemaVersion: 2, observation: { freeText: true } }),
  });
  assert.deepEqual(observationSettings(partial), { ...observationDefaults, freeText: true });
  const empty = resolveConfig({ project: '{"schemaVersion":2}' });
  assert.deepEqual(observationSettings(empty), observationDefaults);
  assert.deepEqual(observationDefaults, {
    destination: 'file',
    namespace: 'observation',
    freeText: false,
    paths: 'pseudonymize',
    predicate: 'default',
  });
  assert.ok(Object.isFrozen(observationDefaults));
});

test("the CLI's version-1 run override keeps working beside a version-2 project", () => {
  const effective = resolveConfig({
    project: versionTwo,
    override: json({ schemaVersion: 1, router: { route: 'subscription-only' } }),
  });
  assert.equal(effective.schemaVersion, 2);
  assert.equal(effective.router.route, 'subscription-only');
  assert.equal(observationSettings(effective).namespace, 'toy-observation');
});

test('claim 8: layers refuse an unknown version and an invalid observation beside valid twins', () => {
  for (const [layers, code, layer] of [
    [{ project: '{"schemaVersion":13}' }, 'unsupported_version', 'project'],
    [{ project: versionOne, override: '{"schemaVersion":13}' }, 'unsupported_version', 'override'],
    [
      { project: '{"schemaVersion":2,"observation":{"destination":"http"}}' },
      'invalid_document',
      'project',
    ],
    [
      { project: '{"schemaVersion":1,"observation":{"destination":"file"}}' },
      'invalid_document',
      'project',
    ],
    [
      { project: versionTwo, override: '{"schemaVersion":2,"observation":{"freeText":false}}' },
      'protected_override',
      'override',
    ],
  ] as const)
    assert.throws(() => resolveConfig(layers), isRefusal(code, layer), json(layers));
  assert.doesNotThrow(() =>
    resolveConfig({ project: '{"schemaVersion":2,"observation":{"destination":"file"}}' }),
  );
});

test('version-1 credentials in the observation prefix block observation, not the router', () => {
  const layer = JSON.parse(versionOne);
  layer.credentials.names[0].name = 'TEMRAX_OBS_TOY';
  layer.models[0].credentialName = 'TEMRAX_OBS_TOY';
  const effective = resolveConfig({ project: json(layer) });
  assert.equal(effective.router.maxBudgetUsd, 2.5);
  assert.throws(() => observationSettings(effective), isRefusal('invalid_reference', 'effective'));
});

test('the namespace declaration covers refs, files, variables and both streams', () => {
  assert.deepEqual(observationNamespace(observationDefaults), {
    name: 'observation',
    refPrefix: 'refs/temrax/observation/',
    fileRoot: '.temrax/observation/',
    variablePrefix: 'TEMRAX_OBS_OBSERVATION_',
    streams: {
      operational: {
        refPrefix: 'refs/temrax/observation/operational/',
        fileRoot: '.temrax/observation/operational/',
      },
      evaluation: {
        refPrefix: 'refs/temrax/observation/evaluation/',
        fileRoot: '.temrax/observation/evaluation/',
      },
    },
  });
  const team = observationNamespace({ namespace: 'team-a1' });
  assert.equal(team.variablePrefix, 'TEMRAX_OBS_TEAM_A1_');
  assert.ok(Object.isFrozen(team) && Object.isFrozen(team.streams.evaluation));
  for (const namespace of ['', 'A', 'a/b', '../a', 'a_b', 'a-', 'x'.repeat(33), 7])
    assert.throws(
      () => observationNamespace({ namespace } as never),
      isRefusal('invalid_document', 'effective'),
    );
});

test('T6: the observation seams in core import only the schema package', () => {
  const source = read('../src/observation.ts');
  const specifiers = [...source.matchAll(/from '([^']+)'/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(specifiers)].sort(), [
    '@temrax/schema/config',
    '@temrax/schema/observer-event',
  ]);
});

test('sharing results is off until the owner switches it on, and version 12 keeps the reserved merge', () => {
  const resolved = (document: object) => resolveConfig({ project: JSON.stringify(document) });
  const single = { schemaVersion: 12, operation: { mode: 'single-user', merge: 'owner' } };
  for (const document of [
    { schemaVersion: 1 },
    { schemaVersion: 11 },
    { schemaVersion: 12 },
    { schemaVersion: 12, observation: { shareResults: false } },
    { schemaVersion: 12, observation: { collectAfterDelivery: true } },
  ])
    assert.equal(sharesResults(resolved(document)), false, JSON.stringify(document));
  const on = resolved({ ...single, observation: { shareResults: true } });
  assert.equal(sharesResults(on), true);
  // A check for exactly version 11 would merge what the owner reserved.
  assert.equal(ownerMerges(on), true);
  assert.equal(ownerMerges(resolved({ ...single, schemaVersion: 11 })), true);
  assert.equal(ownerMerges(resolved({ schemaVersion: 12 })), false);
});
