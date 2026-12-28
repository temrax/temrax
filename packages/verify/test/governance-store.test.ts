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
  GovernanceRecordRefusal,
  VerdictLists,
  type Verdict,
} from '@temrax/schema/governance';
import {
  canonicalJson,
  reviewHistory,
  gitGovernanceStore,
  readPublishedGovernanceStore,
  publishedReviewActivity,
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

// Compute all three canonical Git blobs independently of the verdict writer.
function sharedVerdict(round: number, change?: 'rules' | 'order' | 'profile') {
  const original = JSON.parse(
    readFileSync(new URL('../../telemetry/test/fixtures/verdict-v4.json', import.meta.url), 'utf8'),
  );
  original.binding.assignment.round = round;
  const paths = ['src/a.ts', 'src/b.ts'];
  const list = JSON.stringify({ kind: 'review-paths', paths, schemaVersion: 1 });
  const pathsDigest = sha256(list);
  const view = { sha256: original.binding.view.sha256, pathsDigest };
  const { contentKey, ...rest } = original;
  if (change) contentKey[change] = sha256('different ' + change);
  const content = canonicalJson({ kind: 'review-content', contentKey, schemaVersion: 1 });
  const compact = {
    ...rest,
    schemaVersion: 5,
    contentDigest: sha256(content),
    binding: { ...original.binding, view },
  };
  const text = canonicalJson(compact);
  const record: Verdict = {
    ...original,
    schemaVersion: 5,
    binding: { ...original.binding, view: { sha256: view.sha256, paths } },
  };
  return {
    original: original as Verdict,
    record,
    text,
    paths,
    list,
    content,
    digest: sha256(text),
  };
}

test('two reviews share one path list without changing digest or append order', async (t) => {
  const { toy, store } = world(t);
  const old = await store.add(verdict);
  const first = sharedVerdict(2);
  const second = sharedVerdict(3);
  for (const texts of [[first.text, first.list, first.content], [second.text]]) {
    await addToStore(
      { ...toy, ref },
      { texts, message: storeMessage('verdict'), broken: 'governance_store_broken' },
    );
  }
  const rows = await store.list();
  assert.deepEqual(
    rows.map((row) => row.digest),
    [old.digest, first.digest, second.digest].sort(),
  );
  const a = rows.find((row) => row.digest === first.digest)!;
  const b = rows.find((row) => row.digest === second.digest)!;
  assert.deepEqual(a.record.binding.view.paths, first.paths);
  assert.equal(a.record.binding.view.paths, b.record.binding.view.paths);
  assert.ok('contentKey' in a.record && 'contentKey' in b.record);
  assert.equal(a.record.contentKey, b.record.contentKey);
  assert.equal(governanceRecordDigest(a.record), first.digest);
  assert.deepEqual((await readPublishedGovernanceStore(toy, 'verdict')).records, rows);
  const activity = await publishedReviewActivity(toy, 'verdict');
  assert.deepEqual(activity.records, rows);
  assert.deepEqual(
    [...activity.added.keys()].sort(),
    rows.map((row) => row.digest),
  );
  assert.deepEqual(
    (await reviewHistory(toy, 'verdict')).map((row) => row.digest),
    [old.digest, first.digest, second.digest],
  );
});

async function plantCompact(toy: ToyRepository, row: ReturnType<typeof sharedVerdict>) {
  await addToStore(
    { ...toy, ref },
    {
      texts: [row.text, row.list, row.content],
      message: storeMessage('verdict'),
      broken: 'governance_store_broken',
    },
  );
}

test('a confirmed history boundary never replaces reading both verdict references', async (t) => {
  const { toy, store } = world(t);
  const first = sharedVerdict(1);
  await plantCompact(toy, first);
  const prior = tipOf(toy);
  const read = (confirmedTip: string | null) =>
    readPublishedGovernanceStore(toy, 'verdict', { confirmedTip });
  assert.deepEqual((await read(prior)).records, await store.list());
  const next = sharedVerdict(2, 'order');
  await addToStore(
    { ...toy, ref },
    {
      texts: [next.text],
      message: storeMessage('verdict'),
      broken: 'governance_store_broken',
    },
  );
  for (const tip of [prior, tipOf(toy)]) {
    await assert.rejects(read(tip), { reason: 'record_unreadable', digest: next.digest });
  }
});

test('the reader deployment refuses compact writes alongside v1 through v4', async (t) => {
  const { toy, store } = world(t);
  const first = sharedVerdict(5);
  const versions: Verdict[] = [
    inRound(1),
    { ...inRound(2), schemaVersion: 2, team: { account: 'Builder' } },
    { ...inRound(3), schemaVersion: 3, team: { account: 'builder[bot]' } },
    sharedVerdict(4).original,
  ];
  for (const old of versions) await store.add(old);
  const before = tipOf(toy);
  await assert.rejects(
    store.add(first.record),
    refusedWith('record_unreadable', first.digest, 'unsupported_version'),
  );
  assert.equal(tipOf(toy), before);
  await plantCompact(toy, first);
  assert.equal(toy.run('rev-parse', ref + '^'), before);
  assert.equal(toy.run('cat-file', 'blob', ref + ':' + first.digest), first.text);
  assert.equal(toy.run('cat-file', 'blob', ref + ':' + sha256(first.list)), first.list);
  assert.equal(toy.run('cat-file', 'blob', ref + ':' + sha256(first.content)), first.content);
  const after = tipOf(toy);
  await assert.rejects(
    store.add(first.record),
    refusedWith('record_unreadable', first.digest, 'unsupported_version'),
  );
  await plantCompact(toy, first);
  assert.equal(tipOf(toy), after);
  const next = sharedVerdict(6);
  await plantCompact(toy, next);
  assert.equal(toy.run('ls-tree', '--name-only', ref).split('\n').length, 8);
  const expected = [...versions.map(expectedEntry), first, next];
  const rows = await reviewHistory(toy, 'verdict');
  assert.deepEqual(
    rows,
    expected.map(({ digest, record }) => ({ digest, record })),
  );
});

test('identical paths and units cannot combine different rules, orders or profiles', async (t) => {
  const { toy, store } = world(t);
  const rows = [
    sharedVerdict(1),
    sharedVerdict(2, 'rules'),
    sharedVerdict(3, 'order'),
    sharedVerdict(4, 'profile'),
  ];
  assert.equal(new Set(rows.map((row) => row.content)).size, 4);
  for (const row of rows) {
    await plantCompact(toy, row);
    assert.equal(governanceRecordDigest(row.record), row.digest);
  }
  const read = await store.list();
  assert.equal(read.length, 4);
  for (const row of rows)
    assert.deepEqual(read.find((entry) => entry.digest === row.digest)?.record, row.record);
});

test('a version 4 retry sees the complete compact verdict that won the first attempt', async (t) => {
  const { toy, store } = world(t);
  const old = await store.add(verdict);
  const competing = sharedVerdict(2);
  const next = sharedVerdict(3).original;
  const seen: string[][] = [];
  const added = await store.add(next, (rows) => {
    seen.push(rows.map((row) => row.digest));
    if (seen.length === 1) {
      const entries = [competing.list, competing.content, competing.text].map(
        (text) => `100644 blob ${blobOf(toy, Buffer.from(text))}\t${sha256(text)}`,
      );
      plant(toy, entries.join('\n'));
    } else {
      assert.deepEqual(
        rows.find((row) => row.digest === competing.digest)?.record,
        competing.record,
      );
    }
  });
  assert.deepEqual(seen, [[old.digest], [old.digest, competing.digest].sort()]);
  assert.equal(added.digest, expectedEntry(next).digest);
  assert.equal((await store.list()).length, 3);
});

for (const missing of ['list', 'content'] as const)
  test(`a competing write with missing ${missing} refuses the retry before admission`, async (t) => {
    const { toy, store } = world(t);
    await store.add(verdict);
    const first = sharedVerdict(2);
    let admissions = 0;
    let competing: string | null = null;
    await assert.rejects(
      store.add(sharedVerdict(3).original, () => {
        admissions++;
        if (admissions === 1) {
          plantText(toy, Buffer.from(first[missing === 'list' ? 'content' : 'list']));
          plantText(toy, Buffer.from(first.text));
          competing = tipOf(toy);
        }
      }),
      { reason: 'record_unreadable', digest: first.digest },
    );
    assert.equal(admissions, 1);
    assert.equal(tipOf(toy), competing);
  });

test('a list without a verdict is not an empty store', async (t) => {
  const { toy, store } = world(t);
  const { list } = sharedVerdict(1);
  plantText(toy, Buffer.from(list));
  await assert.rejects(store.list(), { reason: 'record_unreadable', digest: sha256(list) });
});

test('the complete verdict keeps the original byte limit even across three small blobs', () => {
  const { text, content } = sharedVerdict(1);
  function resolve(count: number) {
    const paths = Array.from(
      { length: count },
      (_, index) => 'a'.repeat(955) + String(index).padStart(5, '0'),
    );
    const contentKey = {
      ...JSON.parse(content).contentKey,
      imports: [],
      judged: paths.map((path) => ({ path, base: null, candidate: 'd'.repeat(64) })),
    };
    const list = canonicalJson({ kind: 'review-paths', paths, schemaVersion: 1 });
    const key = canonicalJson({ kind: 'review-content', contentKey, schemaVersion: 1 });
    const compact = JSON.parse(text);
    compact.binding.view.pathsDigest = sha256(list);
    compact.contentDigest = sha256(key);
    const lists = new VerdictLists();
    lists.read(list);
    lists.read(key);
    return lists.read(canonicalJson(compact))!();
  }
  assert.equal(resolve(4000).binding.view.paths.length, 4000);
  assert.throws(() => resolve(4300), { code: 'invalid_document' });
});

test('all shared blobs must be canonical and obey the complete review schema', () => {
  const { list, text, content } = sharedVerdict(1);
  const reversed = list.replace('"src/a.ts","src/b.ts"', '"src/b.ts","src/a.ts"');
  for (const invalid of [
    reversed,
    content.replace('"profile":', '"extra":'),
    content + '\n',
    list.replace('src/b.ts', 'src/a.ts'),
    list.replace('src/b.ts', '../file'),
    list.replace('src/a.ts', 'sk-' + 'a'.repeat(20)),
    list.replace('src/a.ts', '\\ud800'),
    list.replace('{"kind"', '{"__proto__":null,"kind"'),
    list.replace('{"kind"', '{"kind":"review-paths","kind"'),
    list.replace('{"kind"', '{"\\u006bind"'),
    list + '\n',
    text.replace('"schemaVersion":5', '"schemaVersion":5.00000000000000001'),
    text.replace('"schemaVersion":5', '"schemaVersion":5,"schemaVersion":5'),
    text.replace('"pathsDigest"', '"paths":[],"pathsDigest"'),
    text.replace('"pathsDigest"', '"constructor":true,"pathsDigest"'),
    text.replace('"round":1', '"round":0'),
  ]) {
    assert.notEqual(invalid, content);
    assert.notEqual(invalid, text);
    assert.notEqual(invalid, list);
    assert.throws(() => new VerdictLists().read(invalid), GovernanceRecordRefusal);
  }
});

for (const part of ['list', 'content'] as const)
  for (const fault of ['missing', 'changed'] as const) {
    test(`a ${fault} shared ${part} refuses the entire verdict store before another write`, async (t) => {
      const { toy, store } = world(t);
      await store.add(verdict);
      const first = sharedVerdict(2);
      plantText(toy, Buffer.from(first.text));
      plantText(toy, Buffer.from(first[part === 'list' ? 'content' : 'list']));
      if (fault === 'changed') {
        const changed =
          part === 'list'
            ? first.list.replace('src/b.ts', 'src/c.ts')
            : sharedVerdict(2, 'order').content;
        plantText(toy, Buffer.from(changed), sha256(first[part]));
      }
      const before = tipOf(toy);
      await assert.rejects(store.list(), { reason: 'record_unreadable' });
      await assert.rejects(store.add(inRound(3)), { reason: 'record_unreadable' });
      assert.equal(tipOf(toy), before);
    });
  }
