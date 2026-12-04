// The local evidence store: content-addressed, no update, re-hashed on reading.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EvidenceRefusal, readEvidence, writeEvidence } from '@temrax/core/evidence';
import { localEvidenceStore, sha256 } from '../src/index.ts';
import { temporaryFolder } from './support/world.ts';

test('the local store keeps bytes by their SHA-256 and gives back exactly them', async (t) => {
  const root = temporaryFolder(t, 'evidence');
  const store = localEvidenceStore(root);
  assert.equal(store.destination, 'local');
  const bytes = new TextEncoder().encode('toy evidence\n');
  const digest = await writeEvidence(store, bytes);
  assert.equal(digest, sha256(bytes));
  // Writing the same bytes again names the same entry.
  assert.equal(await store.put(bytes), digest);
  assert.deepEqual(await readEvidence(store, digest), bytes);
  assert.equal(await store.get('0'.repeat(64)), null);
  assert.equal(await store.get('not a digest'), null);
  assert.throws(() => localEvidenceStore('relative/folder'), TypeError);
});

test('an entry changed on disk is never read as evidence and never written over', async (t) => {
  const root = temporaryFolder(t, 'evidence');
  const store = localEvidenceStore(root);
  const bytes = new TextEncoder().encode('toy report\n');
  const digest = await store.put(bytes);
  writeFileSync(join(root, digest.slice(0, 2), digest), 'forged report\n');
  await assert.rejects(readEvidence(store, digest), (error) => error instanceof EvidenceRefusal);
  await assert.rejects(store.put(bytes), /evidence-entry-damaged/u);
});
