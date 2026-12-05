// Claim 8 at the shard result manifest during collection (`manifest.json` of a shard artifact read
// by `collect`): a manifest of an unknown or malformed version is refused as `result_invalid`, and
// nothing of the run is stored, beside its valid twin that collects green. The other manifest
// refusals are in `collect.test.ts` and `archive.test.ts`. The repository, run and evidence are
// invented; the GitHub is an in-memory stub.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { actionsApi, githubActionsCi } from '@temrax/ci-github-actions';
import {
  binding,
  GitHubStub,
  head,
  memoryStore,
  repository,
  step,
  toyReport,
} from './support/github-stub.ts';
import { writeZip } from './support/zip.ts';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const encode = (text: string) => new TextEncoder().encode(text);
const steps = ['1', '2', '3'].map(step);

test('claim 8 at the shard manifest: a version other than 1 is refused at collection, the version 1 twin collects green', async () => {
  const stub = new GitHubStub();
  const adapter = githubActionsCi(binding, actionsApi(repository, stub), {
    nonce: () => 'c0ffee'.padEnd(32, '0'),
  });
  const record = await adapter.dispatch(head, steps);
  const run = stub.runs.at(-1)!;
  stub.complete(run, 'success');
  const reports = record.shards[0]!.map((id) => toyReport(id, 'passed'));
  const manifest = {
    schemaVersion: 1,
    kind: 'ci-shard-result',
    repository,
    head,
    nonce: record.nonce,
    run: String(run.id),
    shard: 1,
    shards: 2,
    obligations: record.shards[0]!.map((id) => ({
      step: id,
      outcome: 'passed',
      evidence: [sha256(toyReport(id, 'passed'))],
    })),
  };
  // The manifest as the artifact holds it: the exact text, with the evidence files named by digest.
  const archive = (text: string) =>
    writeZip([
      { name: 'manifest.json', bytes: encode(text) },
      ...reports.map((bytes) => ({ name: `evidence/${sha256(bytes)}`, bytes })),
    ]);
  const text = JSON.stringify(manifest);
  const token = '"schemaVersion":1';
  assert.ok(text.includes(token));
  const withVersion = (value: string) => text.replace(token, `"schemaVersion":${value}`);
  const without = JSON.stringify(
    Object.fromEntries(Object.entries(manifest).filter(([key]) => key !== 'schemaVersion')),
  );
  const refused: [string, string][] = [
    ['version 2', withVersion('2')],
    ['version 1000', withVersion('1000')],
    ['version 0', withVersion('0')],
    ['a negative version', withVersion('-1')],
    ['a fractional version', withVersion('1.5')],
    ['a version token 1e400', withVersion('1e400')],
    ['a string version', withVersion('"1"')],
    ['a null version', withVersion('null')],
    ['a missing version', without],
  ];
  const store = memoryStore();
  for (const [name, content] of refused) {
    run.artifacts[0]!.bytes = archive(content);
    await assert.rejects(
      adapter.collect(record, store),
      (error) => error instanceof CiRefusal && error.code === 'result_invalid',
      name,
    );
    assert.equal(store.entries.size, 0, `${name}: nothing is stored`);
  }
  // The valid twins collect green: the exact text, white space around it, and the integer 1 as the
  // reader takes it written 1.0 (raw text through the collection, never an object).
  for (const valid of [text, JSON.stringify(manifest, null, 2) + '\n', withVersion('1.0')]) {
    run.artifacts[0]!.bytes = archive(valid);
    const collection = await adapter.collect(record, memoryStore());
    assert.ok(collection.state === 'completed' && collection.green);
  }
});
