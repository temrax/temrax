import assert from 'node:assert/strict';
import test from 'node:test';
import { type RoundGrant } from '@temrax/schema/governance';
import { findRoundGrant, writeRoundGrant, roundGrantRef } from '../src/index.ts';
import { toyRepository } from './support/world.ts';

const grant: RoundGrant = {
  schemaVersion: 1,
  kind: 'review-round-grant',
  repository: 'org/example',
  role: 'code-review',
  operation: 'review',
  order: 'a'.repeat(64),
  links: ['b'.repeat(64), 'c'.repeat(64)],
  subject: 'd'.repeat(64),
  account: 'reader',
  provenance: 'interactive-text-rule',
  authorizedAt: '2026-12-21T12:34:56Z',
  claim: null,
};

test('only one claim wins even if two jobs read the same fresh permission', async (t) => {
  const toy = toyRepository(t);
  assert.equal(await findRoundGrant(toy, grant.links), null);
  const digest = await writeRoundGrant(toy, grant, 'authorize');
  assert.deepEqual(await findRoundGrant(toy, grant.links), grant);
  assert.deepEqual(await findRoundGrant(toy, grant.links), grant);
  await assert.rejects(writeRoundGrant(toy, { ...grant, role: 'second' }, 'claim'));
  // Two starters observe the unclaimed permission. A different starter wins
  // before the first writes. Admission must run even on identical stored bytes.
  const waiting = await findRoundGrant(toy, grant.links);
  assert.ok(waiting && waiting !== 'unavailable');
  await writeRoundGrant(toy, grant, 'claim');
  await assert.rejects(writeRoundGrant(toy, waiting, 'claim'), { code: 'store_conflict' });
  const files = toy.run('ls-tree', '--name-only', roundGrantRef).trim().split('\n');
  assert.equal(files.length, 2);
  const claim = JSON.parse(
    toy.run('show', roundGrantRef + ':' + files.find((name) => name !== digest)),
  );
  assert.equal(claim.claim, digest);
  assert.equal(await findRoundGrant(toy, grant.links), 'unavailable');
  await assert.rejects(
    writeRoundGrant(toy, { ...grant, role: 'second', links: grant.links.slice(1) }, 'authorize'),
  );
  await assert.rejects(writeRoundGrant(toy, { ...grant, subject: 'e'.repeat(64) }, 'authorize'));
  assert.equal(toy.run('rev-list', '--count', roundGrantRef).trim(), '2');
});
