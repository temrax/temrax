import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { CoreRefusal, decodeExternalFormat, type ExternalFormat } from '@temrax/core';
import {
  bindResources,
  executionDefaults,
  executionSettings,
  slotStateLocation,
  type EndOutcome,
  type LeaseHolder,
  type ResourceAdapter,
  type ResourceConfig,
  type ResourceProvider,
  type SlotBackend,
} from '@temrax/core/execution';
import { observationDefaults, observationSettings } from '@temrax/core/observation';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionOne = read('../../schema/test/fixtures/config-v1/router.json');
const versionTwo = read('../../schema/test/fixtures/config-v2/observation.json');
const versionThree = read('../../schema/test/fixtures/config-v3/execution.json');
const json = JSON.stringify;
function isRefusal(code: string, layer?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal &&
    error.code === code &&
    (layer === undefined || error.layer === layer);
}

test("T3: this repository's own configuration keeps the review slots of version 3 under version 5 or later", () => {
  const text = read('../../../temrax.config.json');
  // Version 5 or later: the file moves on (version 6 with the data release), the sections stay.
  const version = parseConfig(text).schemaVersion;
  assert.ok(version >= 5, `version ${version}`);
  const effective = resolveConfig({ project: text });
  assert.equal(effective.schemaVersion, version);
  assert.deepEqual(effective.router, JSON.parse(text).router);
  // One load slot for pinned reviews in a state folder of their own; everything else the defaults.
  assert.deepEqual(executionSettings(effective), {
    slots: {
      ...executionDefaults.slots,
      load: 1,
      acquisitionDeadlineMs: 3600000,
      stateDir: 'pinned-review',
    },
    resources: [],
  });
});

test('T2: version-1 and version-2 projects resolve exactly as before, without execution', () => {
  const one = resolveConfig({ project: versionOne });
  assert.deepEqual(Object.keys(one).sort(), [
    'credentials',
    'models',
    'router',
    'schemaVersion',
    'security',
  ]);
  const two = resolveConfig({ project: versionTwo });
  assert.deepEqual(Object.keys(two).sort(), [
    'credentials',
    'models',
    'observation',
    'router',
    'schemaVersion',
    'security',
  ]);
  assert.deepEqual(observationSettings(two), JSON.parse(versionTwo).observation);
  // A version-3 override changes router fields of older projects and nothing else.
  for (const project of [versionOne, versionTwo]) {
    const overridden = resolveConfig({
      project,
      override: json({ schemaVersion: 3, router: { maxBudgetUsd: 1 } }),
    });
    assert.equal(overridden.schemaVersion, JSON.parse(project).schemaVersion);
    assert.equal(overridden.router.maxBudgetUsd, 1);
    assert.equal(Object.hasOwn(overridden, 'execution'), false);
  }
});

test('a version-3 project fills observation and execution defaults below its own values', () => {
  const full = resolveConfig({ project: versionThree });
  assert.equal(full.schemaVersion, 3);
  assert.deepEqual(executionSettings(full), JSON.parse(versionThree).execution);
  assert.deepEqual(observationSettings(full), JSON.parse(versionThree).observation);
  const partial = resolveConfig({
    project: json({ schemaVersion: 3, execution: { slots: { load: 4, lanes: 3 } } }),
  });
  assert.deepEqual(executionSettings(partial), {
    slots: { ...executionDefaults.slots, load: 4, lanes: 3 },
    resources: [],
  });
  const empty = resolveConfig({ project: '{"schemaVersion":3}' });
  assert.deepEqual(executionSettings(empty), executionDefaults);
  assert.deepEqual(observationSettings(empty), observationDefaults);
  // The defaults object is never handed out as part of a resolved configuration.
  assert.notEqual(executionSettings(empty), executionDefaults);
  assert.notEqual(executionSettings(empty).slots, executionDefaults.slots);
});

test("the CLI's version-1 run override keeps working beside a version-3 project", () => {
  const effective = resolveConfig({
    project: versionThree,
    override: json({ schemaVersion: 1, router: { route: 'subscription-only' } }),
  });
  assert.equal(effective.schemaVersion, 3);
  assert.equal(effective.router.route, 'subscription-only');
  assert.equal(executionSettings(effective).slots.stateDir, 'toy-pool');
});

test('claim 8: layers refuse an unknown version and invalid execution beside valid twins', () => {
  for (const [layers, code, layer] of [
    [{ project: '{"schemaVersion":10}' }, 'unsupported_version', 'project'],
    [
      { project: versionThree, override: '{"schemaVersion":10}' },
      'unsupported_version',
      'override',
    ],
    [
      { project: '{"schemaVersion":3,"execution":{"slots":{"load":0}}}' },
      'invalid_document',
      'project',
    ],
    [{ project: '{"schemaVersion":2,"execution":{}}' }, 'invalid_document', 'project'],
    [
      { project: '{"schemaVersion":3,"execution":{"slots":{"lanes":3}}}' },
      'invalid_document',
      'effective',
    ],
    [
      { project: versionThree, override: '{"schemaVersion":3,"execution":{"slots":{"load":1}}}' },
      'protected_override',
      'override',
    ],
    [
      { project: versionThree, override: '{"schemaVersion":3,"execution":{}}' },
      'protected_override',
      'override',
    ],
  ] as const)
    assert.throws(() => resolveConfig(layers), isRefusal(code, layer), json(layers));
  assert.doesNotThrow(() =>
    resolveConfig({ project: '{"schemaVersion":3,"execution":{"slots":{"lanes":2}}}' }),
  );
});

test('version 1 and 2 projects get the execution defaults from the seam', () => {
  for (const project of [versionOne, versionTwo, undefined]) {
    const effective = resolveConfig(project === undefined ? {} : { project });
    assert.equal(executionSettings(effective), executionDefaults);
  }
});

// A stub provider: it knows only its own invented tool format, decoded through core's exact
// version dispatch. Nothing in it is known to slots or to core.
const toolFormat: ExternalFormat<{ state: string }> = {
  version: 'toy-tool-1',
  decode(text) {
    const value: unknown = JSON.parse(text);
    if (
      typeof value !== 'object' ||
      value === null ||
      Object.keys(value).join() !== 'state' ||
      typeof (value as { state: unknown }).state !== 'string'
    )
      throw new Error('toy-tool-1 refused');
    return value as { state: string };
  },
};
const allowedEnd = new Map<string, EndOutcome>([['removed', { outcome: 'ended' }]]);
function stubAdapter(
  provider: ResourceProvider,
  tool: () => { version: string; text: string },
): ResourceAdapter & { calls: string[] } {
  const calls: string[] = [];
  const end = (): EndOutcome => {
    try {
      const answer = tool();
      const decoded = decodeExternalFormat({ version: answer.version }, answer.text, [toolFormat]);
      return allowedEnd.get(decoded.state) ?? { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
    } catch {
      return { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
    }
  };
  return {
    provider,
    adapterVersion: 1,
    calls,
    async lease(request) {
      calls.push('lease ' + request.resource.name);
      return {
        outcome: 'leased',
        lease: 'toy.' + request.holder.acquisition.slice(0, 8),
        environment: {},
      };
    },
    async release(resource, _holder, lease) {
      calls.push('release ' + resource.name + ' ' + lease);
      return end();
    },
    async status() {
      return { available: null, leases: null, reason: 'unavailable' };
    },
    async cancel(resource) {
      calls.push('cancel ' + resource.name);
      return end();
    },
    async reap(resource, _holder, lease) {
      calls.push('reap ' + resource.name + ' ' + String(lease));
      return end();
    },
  };
}

test('REQ-SLOTS-002: a stub adapter replaces a provider without a change to slots', async () => {
  const settings = executionSettings(resolveConfig({ project: versionThree }));
  const stub = stubAdapter('postgres-docker', () => ({
    version: 'toy-tool-1',
    text: '{"state":"removed"}',
  }));
  const none = stubAdapter('none', () => ({ version: 'toy-tool-1', text: '{"state":"removed"}' }));
  const bound = bindResources(
    settings,
    new Map<ResourceProvider, ResourceAdapter>([
      ['postgres-docker', stub],
      ['none', none],
    ]),
  );
  assert.deepEqual([...bound.keys()], ['toy-db', 'toy-none']);
  assert.equal(bound.get('toy-db')!.adapter, stub);
  const holder: LeaseHolder = { acquisition: 'a'.repeat(32), entry: 'load' };
  const resource = bound.get('toy-db')!.resource;
  const leased = await stub.lease({ resource, holder, deadline: 0 });
  assert.deepEqual(leased, { outcome: 'leased', lease: 'toy.aaaaaaaa', environment: {} });
  assert.deepEqual(await stub.release(resource, holder, 'toy.aaaaaaaa'), { outcome: 'ended' });
  assert.deepEqual(await stub.reap(resource, holder, null), { outcome: 'ended' });
  assert.deepEqual(stub.calls, ['lease toy-db', 'release toy-db toy.aaaaaaaa', 'reap toy-db null']);
  // No adapter for a configured provider, or an adapter naming another provider, refuses.
  assert.throws(
    () => bindResources(settings, new Map([['postgres-docker', stub]])),
    isRefusal('invalid_reference', 'effective'),
  );
  assert.throws(
    () =>
      bindResources(
        settings,
        new Map<ResourceProvider, ResourceAdapter>([
          ['postgres-docker', none],
          ['none', none],
        ]),
      ),
    isRefusal('invalid_reference', 'effective'),
  );
  assert.equal(bindResources(executionDefaults, new Map()).size, 0);
});

test('claim 8: an adapter answer from text ends only on a known version and an allowed value', async () => {
  const resource: ResourceConfig = { name: 'toy-none', provider: 'none' };
  const holder: LeaseHolder = { acquisition: 'b'.repeat(32), entry: 'window' };
  const unconfirmed = { outcome: 'unconfirmed', reason: 'end_unconfirmed' };
  for (const [answer, expected] of [
    [{ version: 'toy-tool-1', text: '{"state":"removed"}' }, { outcome: 'ended' }],
    [{ version: 'toy-tool-2', text: '{"state":"removed"}' }, unconfirmed],
    [{ version: 'toy-tool-1.0', text: '{"state":"removed"}' }, unconfirmed],
    [{ version: 'toy-tool-1', text: '{"state":"running"}' }, unconfirmed],
    [{ version: 'toy-tool-1', text: '{"state":"removed","extra":1}' }, unconfirmed],
    [{ version: 'toy-tool-1', text: '{"state":' }, unconfirmed],
    [{ version: 'toy-tool-1', text: '' }, unconfirmed],
  ] as const) {
    const adapter = stubAdapter('none', () => answer);
    assert.deepEqual(await adapter.cancel(resource, holder), expected, json(answer));
  }
  assert.throws(
    () => decodeExternalFormat({ version: 'toy-tool-2' }, '{}', [toolFormat]),
    (error) => error instanceof CoreRefusal && error.code === 'unsupported_external_version',
  );
});

test('a slot backend stub satisfies the interface and compares before it writes', async () => {
  let stored: string | null = null;
  const backend: SlotBackend = {
    kind: 'toy-memory',
    async read() {
      return stored;
    },
    async compareAndSet(expected, next) {
      if (stored !== expected) return false;
      stored = next;
      return true;
    },
  };
  assert.equal(await backend.read(), null);
  assert.equal(await backend.compareAndSet(null, 'first'), true);
  assert.equal(await backend.compareAndSet(null, 'second'), false);
  assert.equal(await backend.compareAndSet('first', 'second'), true);
  assert.equal(await backend.read(), 'second');
});

test('T4: the slot state location is one name below the execution folder', () => {
  const root = join('toy-home', '.temrax', 'state');
  assert.equal(slotStateLocation(root, 'default'), join(root, 'execution', 'default'));
  assert.equal(slotStateLocation(root, 'toy-pool'), join(root, 'execution', 'toy-pool'));
  for (const name of [
    '',
    '.',
    '..',
    '../slots',
    'slots/git',
    'slots\\git',
    'C:',
    'Default',
    'con',
    'lpt1',
  ])
    assert.throws(
      () => slotStateLocation(root, name),
      isRefusal('invalid_document', 'effective'),
      name,
    );
});

test('T5: the execution seams in core import only the schema package and the path module', () => {
  const source = read('../src/execution.ts');
  const specifiers = [...source.matchAll(/from '([^']+)'/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(specifiers)].sort(), ['@temrax/schema/config', 'node:path']);
});
