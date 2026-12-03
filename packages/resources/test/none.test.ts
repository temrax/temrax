import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noneAdapter, noneLease } from '@temrax/resources/none';

const resource = { name: 'toy-none', provider: 'none' } as const;
const holder = { acquisition: 'd'.repeat(32), entry: 'window' } as const;

test('none: a lease before its deadline succeeds and records nothing external', async () => {
  const adapter = noneAdapter(() => 1000);
  assert.equal(adapter.provider, 'none');
  assert.equal(adapter.adapterVersion, 1);
  assert.deepEqual(await adapter.lease({ resource, holder, deadline: 1001 }), {
    outcome: 'leased',
    lease: noneLease,
    environment: {},
  });
  assert.match(noneLease, /^[A-Za-z0-9._-]{1,64}$/u);
  for (const end of [
    adapter.release(resource, holder, noneLease),
    adapter.cancel(resource, holder),
    adapter.reap(resource, holder, null),
    adapter.reap(resource, holder, noneLease),
  ])
    assert.deepEqual(await end, { outcome: 'ended' });
  assert.deepEqual(await adapter.status(resource), { available: true, leases: [], reason: null });
});

test('none: deadline, cancellation and a foreign provider refuse', async () => {
  const adapter = noneAdapter(() => 1000);
  assert.deepEqual(await adapter.lease({ resource, holder, deadline: 1000 }), {
    outcome: 'refused',
    reason: 'deadline_passed',
  });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await adapter.lease({ resource, holder, deadline: 2000, signal: controller.signal }),
    { outcome: 'refused', reason: 'cancelled' },
  );
  const other = {
    name: 'toy-db',
    provider: 'postgres-docker',
    container: 'toy-postgres',
    port: 25432,
    image: 'postgres:18.4',
  } as const;
  assert.deepEqual(await adapter.lease({ resource: other, holder, deadline: 2000 }), {
    outcome: 'refused',
    reason: 'invalid_settings',
  });
});
