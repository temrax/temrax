// The governance store on Git (the port of `@temrax/core/governance-store`): records added by
// compare-and-set at the kind's fixed ref, read exactly, and a record the store did not write refused
// with its digest and never skipped (claim 8).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { GovernanceStoreRefusal } from '@temrax/core/governance-store';
import {
  canonicalGovernanceText,
  governanceRecordDigest,
  governanceRefs,
  type Verdict,
} from '@temrax/schema/governance';
import {
  reviewHistory,
  gitGovernanceStore,
  readPublishedGovernanceStore,
  sha256,
  storeMessage,
} from '../src/index.ts';
import { addToStore } from '../src/digest-store.ts';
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

function world(context: TestContext) {
  const toy = toyRepository(context);
  const store = gitGovernanceStore({ repository: toy.repository, git: toy.git }, 'verdict');
  return { toy, store };
}

const tipOf = (toy: ToyRepository) => {
  try {
    return toy.run('rev-parse', '--verify', '--quiet', ref);
  } catch {
    return null;
  }
};

/** Writes bytes as a blob, as anyone with access to the repository could. */
function blobOf(toy: ToyRepository, bytes: Buffer): string {
  return execFileSync(toy.git, ['-C', toy.repository, 'hash-object', '-w', '--stdin'], {
    input: bytes,
  })
    .toString('utf8')
    .trim();
}

/** Puts one more tree entry onto the store's ref by hand, in a commit on top of its tip. */
function plant(toy: ToyRepository, entry: string): void {
  const tip = tipOf(toy);
  const listing = tip === null ? '' : toy.run('ls-tree', tip);
  const tree = toy.feed([listing, entry].filter((line) => line !== '').join('\n') + '\n', 'mktree');
  const parents = tip === null ? [] : ['-p', tip];
  const commit = toy.run('commit-tree', tree, ...parents, '-m', 'planted');
  toy.run('update-ref', ref, commit);
}
const plantText = (toy: ToyRepository, bytes: Buffer, name = sha256(bytes)) =>
  plant(toy, `100644 blob ${blobOf(toy, bytes)}\t${name}`);

const refusedWith =
  (reason: string, digest: string | null = null, refusal: string | null = null) =>
  (error: unknown) =>
    error instanceof GovernanceStoreRefusal &&
    error.reason === reason &&
    error.digest === digest &&
    error.refusal === refusal;

test('a record is added at the kind ref, read back exactly, and added again changes nothing', async (t) => {
  const { toy, store } = world(t);
  assert.equal(store.kind, 'verdict');
  assert.deepEqual(await store.list(), []);
  const first = await store.add(verdict);
  assert.deepEqual(first, { digest: governanceRecordDigest(verdict), repeated: false });
  const tip = tipOf(toy);
  assert.notEqual(tip, null);
  assert.deepEqual(await store.list(), [{ digest: first.digest, record: verdict }]);
  // The blob holds exactly the canonical text.
  assert.equal(
    toy.run('cat-file', 'blob', `${ref}:${first.digest}`),
    canonicalGovernanceText(verdict),
  );

  assert.deepEqual(await store.add(verdict), { digest: first.digest, repeated: true });
  assert.equal(tipOf(toy), tip);

  const later = inRound(3);
  const second = await store.add(later);
  assert.equal(second.repeated, false);
  assert.equal(toy.run('rev-parse', `${ref}^`), tip);
  const listed = await store.list();
  assert.deepEqual(
    listed.map((entry) => entry.digest),
    [first.digest, second.digest].sort(),
  );
  // Another kind lives at its own ref.
  const acceptances = gitGovernanceStore(
    { repository: toy.repository, git: toy.git },
    'acceptance',
  );
  assert.deepEqual(await acceptances.list(), []);
});

// Sort the fixture's object keys independently of the store's canonical writer.
function expectedEntry(record: Verdict) {
  const text = JSON.stringify(record, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return { record, digest: createHash('sha256').update(text).digest('hex') };
}

test('mixed review history preserves every digest and one damaged login blocks the store', async (t) => {
  const { toy, store } = world(t);
  const published = () => readPublishedGovernanceStore(toy, 'verdict');
  const bot = { ...inRound(3), schemaVersion: 3, team: { account: 'builder[bot]' } } as const;
  const versions: Verdict[] = [
    inRound(1),
    { ...inRound(2), schemaVersion: 2, team: { account: 'Builder' } },
    bot,
  ];
  const expected = versions.map(expectedEntry).sort((a, b) => a.digest.localeCompare(b.digest));
  for (const record of versions) await store.add(record);
  const entries = await store.list();
  assert.deepEqual(entries, expected);
  assert.deepEqual((await published()).records, expected);

  // Mutate the reader in memory, retaining only versions known to a v2 consumer.
  const oldReader = () => entries.filter(({ record }) => record.schemaVersion !== 3);
  assert.notDeepEqual(oldReader(), expected);

  const damaged = { ...inRound(4), schemaVersion: 3, team: { account: 'builder[Bot]' } } as const;
  const text = canonicalGovernanceText(damaged);
  const digest = sha256(text);
  await addToStore(
    { ...toy, ref },
    { texts: [text], message: storeMessage('verdict'), broken: 'governance_store_broken' },
  );
  await assert.rejects(store.list(), refusedWith('record_unreadable', digest, 'invalid_document'));
  await assert.rejects(published(), {
    reason: 'record_unreadable',
    digest,
    refusal: 'invalid_document',
  });
});

test('admit sees the stored records before each attempt; its throw ends the write unchanged', async (t) => {
  const { toy, store } = world(t);
  const seen: string[][] = [];
  await store.add(verdict, (stored) => seen.push(stored.map((entry) => entry.digest)));
  // A copy: the assertion would narrow the list's own type to its value.
  assert.deepEqual([...seen], [[]]);
  const tip = tipOf(toy);

  const stop = new Error('not admitted');
  const later = inRound(3);
  await assert.rejects(
    store.add(later, (stored) => {
      seen.push(stored.map((entry) => entry.digest));
      throw stop;
    }),
    (error) => error === stop,
  );
  assert.equal(tipOf(toy), tip);
  assert.deepEqual(seen[1], [governanceRecordDigest(verdict)]);
  // Also a record stored already is judged like a first one.
  await assert.rejects(
    store.add(verdict, () => {
      throw stop;
    }),
    (error) => error === stop,
  );
});

test('a record the reader refuses is not added; nothing moves', async (t) => {
  const { toy, store } = world(t);
  const zero = inRound(0);
  await assert.rejects(
    store.add(zero),
    refusedWith('record_unreadable', governanceRecordDigest(zero), 'invalid_document'),
  );
  const fraction = inRound(1.5);
  await assert.rejects(
    store.add(fraction),
    refusedWith('record_unreadable', null, 'invalid_document'),
  );
  assert.equal(tipOf(toy), null);
});

test('a record the store did not write refuses the list and every add, naming its digest', async (t) => {
  const cases: readonly (readonly [string, (toy: ToyRepository) => string, string | null])[] = [
    [
      'bytes that do not hash to their name',
      (toy) => {
        const name = sha256('other bytes');
        plantText(toy, Buffer.from(canonicalGovernanceText(inRound(4)), 'utf8'), name);
        return name;
      },
      null,
    ],
    [
      'a record that is not its canonical text',
      (toy) => {
        const bytes = Buffer.from(JSON.stringify(inRound(4), null, 2), 'utf8');
        plantText(toy, bytes);
        return sha256(bytes);
      },
      null,
    ],
    [
      'a byte order mark before the canonical text',
      (toy) => {
        const bytes = Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(canonicalGovernanceText(inRound(4)), 'utf8'),
        ]);
        plantText(toy, bytes);
        return sha256(bytes);
      },
      'invalid_json',
    ],
    [
      'bytes that are no UTF-8',
      (toy) => {
        const bytes = Buffer.from([0x7b, 0xff, 0x7d]);
        plantText(toy, bytes);
        return sha256(bytes);
      },
      null,
    ],
    [
      'a canonical text the reader refuses',
      (toy) => {
        const text = canonicalGovernanceText({ ...inRound(4), schemaVersion: 5 } as never);
        plantText(toy, Buffer.from(text, 'utf8'));
        return sha256(text);
      },
      'unsupported_version',
    ],
  ];
  for (const [label, put, refusal] of cases) {
    const { toy, store } = world(t);
    await store.add(verdict);
    const digest = put(toy);
    const tip = tipOf(toy);
    await assert.rejects(store.list(), refusedWith('record_unreadable', digest, refusal), label);
    await assert.rejects(
      store.add(inRound(5)),
      refusedWith('record_unreadable', digest, refusal),
      label,
    );
    assert.equal(tipOf(toy), tip, label);
  }
});

test('a ref or tree outside the store form is broken', async (t) => {
  const forms: readonly (readonly [string, (toy: ToyRepository) => void])[] = [
    ['a tree entry not named by a digest', (toy) => plantText(toy, Buffer.from('x'), 'notes')],
    [
      'a folder entry',
      (toy) => {
        const tree = toy.feed(`100644 blob ${blobOf(toy, Buffer.from('x'))}\tinner\n`, 'mktree');
        plant(toy, `040000 tree ${tree}\t${sha256('x')}`);
      },
    ],
    ['a ref that names a blob', (toy) => toy.run('update-ref', ref, blobOf(toy, Buffer.from('x')))],
    ['a symbolic ref', (toy) => toy.run('symbolic-ref', ref, 'refs/heads/main')],
  ];
  for (const [label, put] of forms) {
    const { toy, store } = world(t);
    put(toy);
    await assert.rejects(store.list(), refusedWith('store_broken'), label);
    await assert.rejects(store.add(verdict), refusedWith('store_broken'), label);
  }
});

test('interleaved reviews follow append order across pull requests', async (t) => {
  const { toy, store } = world(t);
  const expected = [];
  for (const [pullRequest, round] of [
    [7, 1],
    [8, 1],
    [7, 2],
    [9, 1],
  ] as const) {
    const item = inRound(round);
    const row = await store.add({ ...item, binding: { ...item.binding, pullRequest } });
    expected.push(row.digest);
  }
  assert.deepEqual(
    (await reviewHistory(toy, 'verdict')).map((row) => row.digest),
    expected,
  );
});
