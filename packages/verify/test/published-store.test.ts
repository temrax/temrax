// The stores as they may be published (`docs/design/published-records.md`): every commit of the
// chain in the store form, a history that only grew, and every record read exactly. Each refusal
// has a twin that reads: a commit of another identity, message, header or parent count; a store
// that dropped an entry; a record its reader refuses.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { governanceRefs, type Verdict } from '@temrax/schema/governance';
import {
  contractStoreMessage,
  gitGovernanceStore,
  readPublishedContracts,
  readPublishedGovernanceStore,
  storeContract,
  storeMessage,
  PublishedStoreRefusal,
} from '../src/index.ts';
import { toyRepository, type ToyRepository } from './support/world.ts';

const verdict: Verdict = JSON.parse(
  readFileSync(
    new URL('../../schema/test/fixtures/governance-v1/verdict.json', import.meta.url),
    'utf8',
  ),
);
const inRound = (round: number): Verdict => ({
  ...verdict,
  binding: { ...verdict.binding, assignment: { ...verdict.binding.assignment, round } },
});
const ref = governanceRefs.verdict;
const contractRef = 'refs/temrax/contracts';
const storeIdentity = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};

function world(context: TestContext) {
  const toy = toyRepository(context);
  const repository = { repository: toy.repository, git: toy.git };
  return { toy, repository, store: gitGovernanceStore(repository, 'verdict') };
}

/** A commit made by hand with `commit-tree`, under the given identity. */
function commitTree(
  toy: ToyRepository,
  tree: string,
  parents: readonly string[],
  message: string,
  identity: Readonly<Record<string, string>> = storeIdentity,
): string {
  return execFileSync(
    toy.git,
    [
      '-C',
      toy.repository,
      'commit-tree',
      tree,
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      message,
    ],
    {
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...identity,
      },
    },
  ).trim();
}

/** A raw commit object written as given, as anyone with access to the repository could. */
function rawCommit(toy: ToyRepository, text: string): string {
  return toy.feed(text, 'hash-object', '-t', 'commit', '-w', '--stdin');
}

const refused = (reason: string) => (error: unknown) =>
  error instanceof PublishedStoreRefusal && error.reason === reason;

test('an empty store has no tip; written records read back with their tip', async (t) => {
  const { toy, repository, store } = world(t);
  assert.deepEqual(await readPublishedGovernanceStore(repository, 'verdict'), {
    tip: null,
    records: [],
  });
  await store.add(verdict);
  await store.add(inRound(3));
  const read = await readPublishedGovernanceStore(repository, 'verdict');
  assert.equal(read.tip, toy.run('rev-parse', ref));
  assert.deepEqual(
    read.records.map((entry) => entry.record.binding.assignment.round).sort(),
    [2, 3],
  );
  assert.deepEqual(read.records, await store.list());
  assert.equal(storeMessage('verdict'), 'temrax verdict');
  assert.equal(storeMessage('contract-choice'), 'temrax contract-choice');
});

test('a commit of another identity breaks the published store; its twin in the store identity reads', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const tip = toy.run('rev-parse', ref);
  const tree = toy.run('rev-parse', `${tip}^{tree}`);
  // The same tree and message on top, by another identity.
  const foreign = commitTree(toy, tree, [tip], 'temrax verdict', {
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy@example.invalid',
  });
  toy.run('update-ref', ref, foreign);
  // The local reader reads the tip alone; the published form refuses the whole store.
  assert.equal((await store.list()).length, 1);
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
  // Twin: the same commit by the store's identity.
  toy.run('update-ref', ref, commitTree(toy, tree, [tip], 'temrax verdict'));
  assert.equal((await readPublishedGovernanceStore(repository, 'verdict')).records.length, 1);
});

test('a commit with another message, an extra header or text breaks the published store', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const tip = toy.run('rev-parse', ref);
  const tree = toy.run('rev-parse', `${tip}^{tree}`);
  const signature = 'Temrax verify <verify@temrax.invalid> 1765000000 +0100';
  const raw = (headers: string, message: string) =>
    rawCommit(
      toy,
      `tree ${tree}\nparent ${tip}\nauthor ${signature}\ncommitter ${signature}\n${headers}\n${message}`,
    );
  const cases: readonly [string, string][] = [
    ['another message', commitTree(toy, tree, [tip], 'temrax verdicts')],
    ['the message of another kind', commitTree(toy, tree, [tip], storeMessage('role-result'))],
    ['a message with a body', commitTree(toy, tree, [tip], 'temrax verdict\n\nmore text')],
    ['an encoding header', raw('encoding ISO-8859-1\n', 'temrax verdict\n')],
    ['a message without its line end', raw('', 'temrax verdict')],
  ];
  for (const [label, commit] of cases) {
    toy.run('update-ref', ref, commit);
    await assert.rejects(
      readPublishedGovernanceStore(repository, 'verdict'),
      refused('store_broken'),
      label,
    );
  }
  // Twin: the raw form Git itself writes reads.
  toy.run('update-ref', ref, raw('', 'temrax verdict\n'));
  assert.equal((await readPublishedGovernanceStore(repository, 'verdict')).records.length, 1);
  // A store identity with another address is another identity.
  toy.run(
    'update-ref',
    ref,
    rawCommit(
      toy,
      `tree ${tree}\nparent ${tip}\nauthor Temrax verify <verify@temrax.example> 1765000000 +0100\ncommitter ${signature}\n\ntemrax verdict\n`,
    ),
  );
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
});

test('a merge in the chain breaks the published store: the history is one chain', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const first = toy.run('rev-parse', ref);
  await store.add(inRound(3));
  const second = toy.run('rev-parse', ref);
  const tree = toy.run('rev-parse', `${second}^{tree}`);
  toy.run('update-ref', ref, commitTree(toy, tree, [second, first], 'temrax verdict'));
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
  // Twin: one parent.
  toy.run('update-ref', ref, commitTree(toy, tree, [second], 'temrax verdict'));
  assert.equal((await readPublishedGovernanceStore(repository, 'verdict')).records.length, 2);
});

test('a store that shrank: a later commit without an earlier entry breaks it; the grown store reads', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const first = toy.run('rev-parse', ref);
  const firstTree = toy.run('rev-parse', `${first}^{tree}`);
  await store.add(inRound(3));
  const grown = toy.run('rev-parse', ref);
  // A commit in the store form whose tree holds only the second record.
  const listing = toy.run('ls-tree', grown).split('\n');
  const kept = listing.filter((line) => !toy.run('ls-tree', first).split('\n').includes(line));
  assert.equal(kept.length, 1);
  const shrunk = commitTree(
    toy,
    toy.feed(kept.join('\n') + '\n', 'mktree'),
    [first],
    'temrax verdict',
  );
  toy.run('update-ref', ref, shrunk);
  // The local reader reads the tip alone and sees one record; the published form refuses.
  assert.equal((await store.list()).length, 1);
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
  // Twin: the tip that holds both.
  toy.run('update-ref', ref, grown);
  assert.equal((await readPublishedGovernanceStore(repository, 'verdict')).records.length, 2);
  assert.notEqual(firstTree, toy.run('rev-parse', `${grown}^{tree}`));
});

test('a record its reader refuses refuses the published store with its digest', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const tip = toy.run('rev-parse', ref);
  const text = JSON.stringify({ ...verdict, extra: true });
  const bytes = Buffer.from(text, 'utf8');
  const name = createHash('sha256').update(bytes).digest('hex');
  const blob = toy.feed(text, 'hash-object', '-w', '--stdin');
  const listing = toy.run('ls-tree', tip);
  const tree = toy.feed(`${listing}\n100644 blob ${blob}\t${name}\n`, 'mktree');
  toy.run('update-ref', ref, commitTree(toy, tree, [tip], 'temrax verdict'));
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    (error) =>
      error instanceof PublishedStoreRefusal &&
      error.reason === 'record_unreadable' &&
      error.digest === name &&
      error.refusal === 'invalid_document',
  );
});

const head = (revision: number, previous: string | null) => ({
  schemaVersion: 2 as const,
  kind: 'contract-head' as const,
  package: 'toy',
  scope: ['src/'],
  risks: [] as string[],
  criteria: [],
  protective: false,
  surfaces: [],
  revision,
  previous,
  authorizer: { role: 'architect' as const, profile: null },
});

test('the contract store reads with its revisions; a foreign or shrunk chain refuses', async (t) => {
  const { toy, repository } = world(t);
  const store = { ...repository, ref: contractRef };
  assert.deepEqual(await readPublishedContracts(store), { tip: null, revisions: [] });
  const first = await storeContract(store, head(1, null), []);
  const firstTip = toy.run('rev-parse', contractRef);
  const second = await storeContract(store, { ...head(2, first), risks: ['toy-risk'] }, []);
  const read = await readPublishedContracts(store);
  assert.equal(read.tip, toy.run('rev-parse', contractRef));
  assert.deepEqual(
    read.revisions.map((revision) => revision.digest).sort(),
    [first, second].sort(),
  );
  assert.equal(contractStoreMessage, 'temrax contract revision');
  const tip = read.tip!;
  const tree = toy.run('rev-parse', `${tip}^{tree}`);
  const broken = (error: unknown) =>
    error instanceof PublishedStoreRefusal &&
    error.reason === 'store_broken' &&
    error.digest === null &&
    error.refusal === null;
  // Another identity on top.
  toy.run(
    'update-ref',
    contractRef,
    commitTree(toy, tree, [tip], contractStoreMessage, {
      GIT_AUTHOR_NAME: 'Toy Author',
      GIT_AUTHOR_EMAIL: 'toy@example.invalid',
      GIT_COMMITTER_NAME: 'Toy Author',
      GIT_COMMITTER_EMAIL: 'toy@example.invalid',
    }),
  );
  await assert.rejects(readPublishedContracts(store), broken);
  // A commit that drops the first revision.
  const onlySecond = toy
    .run('ls-tree', tip)
    .split('\n')
    .filter((line) => line.endsWith(second));
  const shrunk = commitTree(
    toy,
    toy.feed(onlySecond.join('\n') + '\n', 'mktree'),
    [tip],
    contractStoreMessage,
  );
  toy.run('update-ref', contractRef, shrunk);
  await assert.rejects(readPublishedContracts(store), broken);
  // Twins: the store's own tips read.
  toy.run('update-ref', contractRef, firstTip);
  assert.equal((await readPublishedContracts(store)).revisions.length, 1);
  toy.run('update-ref', contractRef, tip);
  assert.equal((await readPublishedContracts(store)).revisions.length, 2);
});

test('a shallow boundary does not hide a commit: the raw parent of each commit must be read', async (t) => {
  const { toy, repository, store } = world(t);
  await store.add(verdict);
  const first = toy.run('rev-parse', ref);
  const tree = toy.run('rev-parse', `${first}^{tree}`);
  // A parent by another identity below a commit in the store form.
  const foreign = commitTree(toy, tree, [], 'temrax verdict', {
    GIT_AUTHOR_NAME: 'Toy Author',
    GIT_AUTHOR_EMAIL: 'toy@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Author',
    GIT_COMMITTER_EMAIL: 'toy@example.invalid',
  });
  const tip = commitTree(toy, tree, [foreign], 'temrax verdict');
  toy.run('update-ref', ref, tip);
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
  // The tip named as a shallow boundary: the walk stops there, the raw parent still counts.
  const shallow = join(toy.run('rev-parse', '--absolute-git-dir'), 'shallow');
  writeFileSync(shallow, `${tip}\n`);
  assert.equal(toy.run('rev-list', ref), tip);
  await assert.rejects(
    readPublishedGovernanceStore(repository, 'verdict'),
    refused('store_broken'),
  );
  // Twin: the store's own chain, shallow file gone.
  rmSync(shallow);
  toy.run('update-ref', ref, first);
  assert.equal((await readPublishedGovernanceStore(repository, 'verdict')).records.length, 1);
});

test('a contract entry its reader refuses is record_unreadable with its digest and the reader code', async (t) => {
  const { toy, repository } = world(t);
  const store = { ...repository, ref: contractRef };
  await storeContract(store, head(1, null), []);
  const tip = toy.run('rev-parse', contractRef);
  const text = JSON.stringify({ ...head(2, null), extra: true });
  const name = createHash('sha256').update(text, 'utf8').digest('hex');
  const blob = toy.feed(text, 'hash-object', '-w', '--stdin');
  const tree = toy.feed(`${toy.run('ls-tree', tip)}\n100644 blob ${blob}\t${name}\n`, 'mktree');
  toy.run('update-ref', contractRef, commitTree(toy, tree, [tip], contractStoreMessage));
  await assert.rejects(
    readPublishedContracts(store),
    (error) =>
      error instanceof PublishedStoreRefusal &&
      error.reason === 'record_unreadable' &&
      error.digest === name &&
      error.refusal === 'invalid_document',
  );
  // A blob whose bytes do not hash to its name: unreadable, with no reader code.
  const misnamed = toy.feed(
    `${toy.run('ls-tree', tip)}\n100644 blob ${blob}\t${'f'.repeat(64)}\n`,
    'mktree',
  );
  toy.run('update-ref', contractRef, commitTree(toy, misnamed, [tip], contractStoreMessage));
  await assert.rejects(
    readPublishedContracts(store),
    (error) =>
      error instanceof PublishedStoreRefusal &&
      error.reason === 'record_unreadable' &&
      error.digest === 'f'.repeat(64) &&
      error.refusal === null,
  );
  // Twin: the store's own tip.
  toy.run('update-ref', contractRef, tip);
  assert.equal((await readPublishedContracts(store)).revisions.length, 1);
});
