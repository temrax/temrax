import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { recordAdditions } from '@temrax/observer';
import {
  canonicalText,
  PublishedStoreRefusal,
  readPublishedContracts,
  readPublishedGovernanceStore,
  storeContract,
} from '@temrax/verify';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { collectActivities } from '../src/observe-activities.ts';
import { readBatchedContracts, readBatchedGovernanceStore } from '../src/observe-store-reader.ts';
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

test('batched published store reader chunks historical trees across 75 commits and verifies tree hashes (finding 8)', async (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'activity-chunk-'));
  t.after(() => rmSync(repository, { recursive: true, force: true }));
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const target = { repository, git: testGit };
  const ref = 'refs/temrax/contracts';
  const sha256Hex = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
  const runWrite = (args: readonly string[], input: string) =>
    execFileSync(testGit, args, { cwd: repository, input, encoding: 'utf8' }).trim();
  const makeCommit = (tree: string, parent: string | null, epoch: number, msg: string) =>
    runWrite(
      ['hash-object', '-w', '-t', 'commit', '--stdin'],
      `tree ${tree}\n${parent ? `parent ${parent}\n` : ''}author Temrax verify <verify@temrax.invalid> ${epoch} +0000\ncommitter Temrax verify <verify@temrax.invalid> ${epoch} +0000\n\n${msg}\n`,
    );

  // 8a: build a 75-commit chain (crossing the 64-tree chunk boundary) and compare against verify.
  const entries: { readonly digest: string; readonly blob: string }[] = [];
  let parent: string | null = null;
  for (let i = 1; i <= 75; i += 1) {
    const text = canonicalText({
      schemaVersion: 2,
      kind: 'contract-head',
      package: `TOY.${i}`,
      scope: [`p${i}/`],
      risks: [],
      criteria: [{ id: `c${i}`, tests: [`p${i}/t.test.ts`] }],
      protective: false,
      surfaces: [],
      revision: 1,
      previous: null,
      authorizer: { role: 'architect', profile: 'toy-architect' },
    });
    const digest = sha256Hex(text);
    const blob = runWrite(['hash-object', '-w', '--stdin'], text);
    entries.push({ digest, blob });
    entries.sort((a, b) => (a.digest < b.digest ? -1 : 1));
    const tree = runWrite(
      ['mktree'],
      entries.map((entry) => `100644 blob ${entry.blob}\t${entry.digest}\n`).join(''),
    );
    parent = makeCommit(tree, parent, 1_700_000_000 + i * 60, 'temrax contract revision');
  }
  git(repository, null, 'update-ref', ref, parent!);

  const expected = await readPublishedContracts({ ...target, ref });
  const expectedTimes = await recordAdditions(repository, testGit, expected.tip!);
  const actual = await readBatchedContracts(target, ref);
  assert.equal(actual.tip, expected.tip);
  assert.equal(actual.revisions.length, 75);
  assert.deepEqual(actual.revisions, expected.revisions);
  assert.deepEqual([...actual.added.entries()].sort(), [...expectedTimes.entries()].sort());

  // 8b: overwriting a historical loose tree object with another tree's bytes must be refused.
  const b1 = runWrite(['hash-object', '-w', '--stdin'], 'dropped');
  const b2 = runWrite(['hash-object', '-w', '--stdin'], 'kept');
  const t1Lines = [
    `100644 blob ${b1}\t${sha256Hex('dropped')}\n`,
    `100644 blob ${b2}\t${sha256Hex('kept')}\n`,
  ]
    .sort((a, b) => (a.split('\t')[1]! < b.split('\t')[1]! ? -1 : 1))
    .join('');
  const t1 = runWrite(['mktree'], t1Lines);
  const t2 = runWrite(['mktree'], `100644 blob ${b2}\t${sha256Hex('kept')}\n`);
  const c1 = makeCommit(t1, null, 1_700_100_001, 'temrax verdict');
  const c2 = makeCommit(t2, c1, 1_700_100_002, 'temrax verdict');
  git(repository, null, 'update-ref', 'refs/temrax/verdicts', c2);
  const loose = (oid: string) => {
    const file = join(repository, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    chmodSync(file, 0o666);
    return file;
  };
  copyFileSync(loose(t2), loose(t1));
  await assert.rejects(
    () => readPublishedGovernanceStore(target, 'verdict'),
    (error: unknown) => error instanceof PublishedStoreRefusal,
  );
  await assert.rejects(
    () => readBatchedGovernanceStore(target, 'verdict'),
    (error: unknown) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
  );
});
