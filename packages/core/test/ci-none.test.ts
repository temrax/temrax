import assert from 'node:assert/strict';
import test from 'node:test';
import { CiRefusal, noneCi, type CiDispatchRecord } from '@temrax/core/ci';
import { localCi } from '@temrax/core/vcs';

test('none refuses every CI operation without touching evidence', async () => {
  const head = 'a'.repeat(40);
  const record: CiDispatchRecord = {
    schemaVersion: 1,
    kind: 'ci-dispatch',
    provider: 'github-actions',
    repository: 'toy-owner/toy-repo',
    workflow: 'verify.yml',
    ref: 'main',
    head,
    nonce: 'b'.repeat(32),
    shards: [['c'.repeat(64)]],
  };
  const refused = (error: unknown) => error instanceof CiRefusal && error.code === 'ci_unavailable';
  assert.equal(noneCi.provider, 'none');
  await assert.rejects(noneCi.dispatch(head, record.shards[0]!), refused);
  await assert.rejects(
    noneCi.collect(record, {
      destination: 'local',
      put: async () => assert.fail('evidence written'),
      get: async () => assert.fail('evidence read'),
    }),
    refused,
  );
  await assert.rejects(noneCi.status(head), refused);
  assert.equal(await localCi(async () => 'passed').status(head), 'passed');
});
