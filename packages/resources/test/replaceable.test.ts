// REQ-SLOTS-002: providers are replaceable. The shipped adapters and an invented stub bind through
// core's `bindResources`, the seam slots use, so adding the stub changes nothing in slots; the
// resource package imports neither slots nor the supervisor (dependency row 3).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  bindResources,
  executionSettings,
  type ResourceAdapter,
  type ResourceProvider,
} from '@temrax/core/execution';
import { noneAdapter } from '@temrax/resources/none';
import { postgresDockerAdapter } from '@temrax/resources/postgres-docker';
import { FakeDocker } from './support/fake-docker.ts';

const project = JSON.stringify({
  schemaVersion: 3,
  execution: {
    resources: [
      { name: 'toy-none', provider: 'none' },
      {
        name: 'toy-db',
        provider: 'postgres-docker',
        container: 'toy-postgres',
        port: 25432,
        image: 'postgres:18.4',
      },
    ],
  },
});

function stub(): ResourceAdapter & { calls: string[] } {
  const calls: string[] = [];
  return {
    provider: 'postgres-docker',
    adapterVersion: 7,
    calls,
    async lease(request) {
      calls.push('lease ' + request.resource.name);
      return { outcome: 'leased', lease: 'toy-stub', environment: { TOY: '1' } };
    },
    async release(resource) {
      calls.push('release ' + resource.name);
      return { outcome: 'ended' };
    },
    async status() {
      return { available: true, leases: ['toy-stub'], reason: null };
    },
    async cancel() {
      return { outcome: 'ended' };
    },
    async reap() {
      return { outcome: 'ended' };
    },
  };
}

test('REQ-SLOTS-002: none, postgres-docker and a stub resource bind without a change to slots', async () => {
  const settings = executionSettings(resolveConfig({ project }));
  const shipped = new Map<ResourceProvider, ResourceAdapter>([
    ['none', noneAdapter()],
    [
      'postgres-docker',
      postgresDockerAdapter({
        docker: '/toy/bin/docker',
        cwd: '/toy',
        environment: {},
        execution: new FakeDocker().execution,
      }),
    ],
  ]);
  const bound = bindResources(settings, shipped);
  assert.deepEqual([...bound.keys()], ['toy-none', 'toy-db']);
  assert.equal(bound.get('toy-db')!.adapter.provider, 'postgres-docker');
  // The stub replaces the Docker provider; the binding and the holder's view are unchanged.
  const replacement = stub();
  const replaced = bindResources(settings, new Map([...shipped, ['postgres-docker', replacement]]));
  const entry = replaced.get('toy-db')!;
  assert.equal(entry.adapter, replacement);
  const holder = { acquisition: 'e'.repeat(32), entry: 'load' } as const;
  assert.deepEqual(
    await entry.adapter.lease({ resource: entry.resource, holder, deadline: Infinity }),
    {
      outcome: 'leased',
      lease: 'toy-stub',
      environment: { TOY: '1' },
    },
  );
  assert.deepEqual(await entry.adapter.release(entry.resource, holder, 'toy-stub'), {
    outcome: 'ended',
  });
  assert.deepEqual(replacement.calls, ['lease toy-db', 'release toy-db']);
});

test('dependency row 3: the resource sources import only schema, core and Node built-ins', () => {
  const folder = new URL('../src/', import.meta.url);
  const specifiers = new Set<string>();
  for (const file of readdirSync(folder)) {
    const source = readFileSync(new URL(file, folder), 'utf8');
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/gu))
      specifiers.add(match[1]!);
  }
  for (const specifier of specifiers)
    assert.match(
      specifier,
      /^(?:@temrax\/(?:core|schema)(?:\/[a-z-]+)?|node:[a-z_]+|\.\/[a-z-]+\.ts)$/u,
      specifier,
    );
  assert.ok(![...specifiers].some((s) => /slots|supervisor|child_process/u.test(s)));
});
