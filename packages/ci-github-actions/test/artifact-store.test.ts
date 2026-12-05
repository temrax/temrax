import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { readEvidence, writeEvidence } from '@temrax/core/evidence';
import { artifactEvidenceStore, readArchive, writeShardResult } from '@temrax/ci-github-actions';
import { archiveFolder, head, repository, step } from './support/github-stub.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const folders: string[] = [];
const fresh = () => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-artifact-'));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const result = (evidence: string[]) => ({
  schemaVersion: 1,
  kind: 'ci-shard-result',
  repository,
  head,
  nonce: 'c'.repeat(32),
  run: '47000000001',
  shard: 1,
  shards: 1,
  obligations: [{ step: step('1'), outcome: 'passed', evidence }],
});

test('destination ci-artifact: content-addressed files, read back by digest, no update', async () => {
  const folder = fresh();
  const store = artifactEvidenceStore(folder);
  assert.equal(store.destination, 'ci-artifact');
  const report = encode('<testsuites/>\n');
  const digest = await writeEvidence(store, report);
  assert.equal(digest, sha256(report));
  assert.equal(await writeEvidence(store, report), digest);
  assert.deepEqual(await readEvidence(store, digest), report);
  assert.equal(await store.get('0'.repeat(64)), null);
  assert.equal(await store.get('../manifest.json'), null);
  assert.deepEqual(readdirSync(join(folder, 'evidence')), [digest]);
  // A damaged entry is never overwritten and never read as the digest's bytes.
  writeFileSync(join(folder, 'evidence', digest), 'damaged');
  await assert.rejects(store.put(report));
  await assert.rejects(readEvidence(store, digest), /digest_mismatch/);
  assert.throws(() => artifactEvidenceStore('relative/folder'), TypeError);
});

test('destination ci-artifact: the shard result is written once, after its evidence', async () => {
  const folder = fresh();
  const store = artifactEvidenceStore(folder);
  const report = encode('<testsuites/>\n');
  const digest = sha256(report);
  assert.throws(
    () => writeShardResult(folder, JSON.stringify(result([digest]))),
    /evidence-missing/,
  );
  await store.put(report);
  assert.throws(() => writeShardResult(folder, JSON.stringify({ ...result([digest]), shard: 2 })));
  writeShardResult(folder, JSON.stringify(result([digest])));
  assert.throws(
    () => writeShardResult(folder, JSON.stringify(result([digest]))),
    /manifest-written/,
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8')),
    result([digest]),
  );
  // The folder, archived as GitHub archives an upload, reads back through the archive reader.
  const files = readArchive(archiveFolder(folder));
  assert.deepEqual([...files.keys()], ['manifest.json', `evidence/${digest}`]);
  assert.deepEqual(files.get(`evidence/${digest}`), report);
});
