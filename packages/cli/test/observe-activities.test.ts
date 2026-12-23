import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { recordAdditions } from '@temrax/observer';
import { PublishedStoreRefusal, readPublishedContracts, storeContract } from '@temrax/verify';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { collectActivities } from '../src/observe-activities.ts';
import { readBatchedContracts } from '../src/observe-store-reader.ts';
import { git } from './support/observed.ts';

test('only the validated store supplies a contract clock, never the collection or account alone', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'activity-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const ref = 'refs/temrax/contracts';
  const config = resolveConfig({ project: '{"schemaVersion":5}' });
  const digest = await storeContract(
    { repository, git: testGit, ref },
    {
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'TOY.1',
      scope: ['toy/'],
      risks: [],
      criteria: [{ id: 'toy-case', tests: ['toy/test/alpha.test.ts'] }],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'toy-architect' },
    },
    [],
  );
  const written = Number(git(repository, null, 'show', '-s', '--format=%ct', ref)) * 1000;
  const collect = (account?: string) =>
    collectActivities(
      config,
      repository,
      () => testGit,
      { stream: 'operational', observedAt: '2026-01-01T00:00:00Z' },
      [],
      account,
    );
  const [item] = await collect();
  assert.equal(item?.kind, 'delivery_activity');
  assert.deepEqual(item.payload, { action: 'contract', record: digest });
  assert.deepEqual(item.context, { delivery: 'TOY.1' });
  assert.equal(item.occurredAt, new Date(written).toISOString());
  assert.deepEqual(await collect('toy-owner'), []);
  // A new commit with the same tree but without the store's fixed message invalidates the clock.
  const tip = git(repository, null, 'commit-tree', ref + '^{tree}', '-p', ref, '-m', 'toy');
  git(repository, null, 'update-ref', ref, tip);
  const [gap] = await collect();
  assert.equal(gap?.kind, 'gap');
  assert.equal(gap.payload.reason, 'invalid_record');
});

test('batched published store reader matches verify reader across multiple commits and refuses tampering', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'activity-batch-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const ref = 'refs/temrax/contracts';
  const target = { repository, git: testGit };
  const first = await storeContract(
    { ...target, ref },
    {
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'TOY.1',
      scope: ['a/'],
      risks: [],
      criteria: [{ id: 'c1', tests: ['a/t.test.ts'] }],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'toy-architect' },
    },
    [],
  );
  await storeContract(
    { ...target, ref },
    {
      schemaVersion: 2,
      kind: 'contract-head',
      package: 'TOY.2',
      scope: ['b/'],
      risks: [],
      criteria: [{ id: 'c2', tests: ['b/t.test.ts'] }],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'toy-architect' },
    },
    [],
  );
  const expected = await readPublishedContracts({ ...target, ref });
  const expectedTimes = await recordAdditions(repository, testGit, expected.tip!);
  const actual = await readBatchedContracts(target, ref);
  assert.equal(actual.tip, expected.tip);
  assert.deepEqual(actual.revisions, expected.revisions);
  assert.deepEqual([...actual.added.entries()].sort(), [...expectedTimes.entries()].sort());

  // Refusal: dropping an earlier record in a later commit breaks monotonic history.
  const emptyTree = execFileSync(testGit, ['hash-object', '-t', 'tree', '-w', '--stdin'], {
    cwd: repository,
    input: '',
    encoding: 'utf8',
  }).trim();
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Temrax verify',
    GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
    GIT_COMMITTER_NAME: 'Temrax verify',
    GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
  };
  const dropped = execFileSync(
    testGit,
    ['commit-tree', emptyTree, '-p', expected.tip!, '-m', 'temrax contract revision'],
    { cwd: repository, env, encoding: 'utf8' },
  ).trim();
  git(repository, null, 'update-ref', ref, dropped);
  await assert.rejects(
    () => readBatchedContracts(target, ref),
    (error: unknown) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
  );

  // Refusal: forged blob bytes under a digest name.
  git(repository, null, 'update-ref', ref, expected.tip!);
  const badBlob = execFileSync(testGit, ['hash-object', '-w', '--stdin'], {
    cwd: repository,
    input: '{"forged":true}\n',
    encoding: 'utf8',
  }).trim();
  const forgedTree = execFileSync(testGit, ['mktree'], {
    cwd: repository,
    input: `100644 blob ${badBlob}\t${first}\n`,
    encoding: 'utf8',
  }).trim();
  const forgedCommit = execFileSync(
    testGit,
    ['commit-tree', forgedTree, '-m', 'temrax contract revision'],
    { cwd: repository, env, encoding: 'utf8' },
  ).trim();
  git(repository, null, 'update-ref', ref, forgedCommit);
  await assert.rejects(
    () => readBatchedContracts(target, ref),
    (error: unknown) =>
      error instanceof PublishedStoreRefusal &&
      error.reason === 'record_unreadable' &&
      error.digest === first,
  );
});
