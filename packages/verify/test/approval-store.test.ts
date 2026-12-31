// Plan approvals as Git objects under the approval ref (REQ-VERIFY-006): they survive garbage
// collection, a forged or non-canonical blob is refused (claim 8), and the ref moves only by
// compare-and-set.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  approvalStoreOrigin,
  canonicalText,
  readApproval,
  readStoredRecord,
  recordDigest,
  sha256,
  storeApproval,
  VerifyRefusal,
} from '../src/index.ts';
import { readRecordSet } from '../src/approval-store.ts';
import { approvalOf, toyWorld, type ToyWorld } from './support/approved.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';

const refusedWith = (code: string) => (error: unknown) =>
  error instanceof VerifyRefusal && error.code === code;

/** Puts one more entry onto the approval ref by hand, as a forger with repository access could. */
function plant(world: ToyWorld, entry: string): void {
  const { toy, store } = world;
  const tip = toy.run('rev-parse', '--verify', store.ref);
  const listing = toy.run('ls-tree', tip);
  const tree = toy.feed(listing + '\n' + entry + '\n', 'mktree');
  const commit = toy.run('commit-tree', tree, '-p', tip, '-m', 'planted');
  toy.run('update-ref', store.ref, commit);
}
const blob = (world: ToyWorld, bytes: string) =>
  world.toy.feed(bytes, 'hash-object', '-w', '--no-filters', '--stdin');

test('an approval reads back from the ref with every record it names', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold);
  const digest = recordDigest(approval);
  assert.deepEqual(await readApproval(world.store, digest), approval);
  assert.deepEqual(
    await readStoredRecord(world.store, recordDigest(world.plan), 'base-plan'),
    world.plan,
  );
  assert.deepEqual(
    await readStoredRecord(world.store, recordDigest(world.scaffold), 'plan-scaffold'),
    world.scaffold,
  );
  assert.deepEqual(
    await readStoredRecord(world.store, recordDigest(world.contract), 'contract-head'),
    world.contract,
  );
  // Storing the same approval again moves nothing.
  const tip = world.toy.run('rev-parse', world.store.ref);
  assert.equal(await world.approve(), digest);
  assert.equal(world.toy.run('rev-parse', world.store.ref), tip);
  // A second approval adds a commit on top; the first stays readable.
  const second = await world.approve({ approvedAt: '2026-12-04T10:00:00Z' });
  assert.notEqual(second, digest);
  assert.equal(world.toy.run('rev-parse', world.store.ref + '^'), tip);
  assert.deepEqual(await readApproval(world.store, digest), approval);
  // Nothing under another digest, nothing before the first approval.
  assert.equal(await readApproval(world.store, '0'.repeat(64)), null);
  assert.equal(await readApproval({ ...world.store, ref: 'refs/temrax/none' }, digest), null);
});

test('records of several kinds come from one tip by one reading, each held to its own kind', async (t) => {
  const world = await toyWorld(t);
  const scaffold = { digest: recordDigest(world.scaffold), kind: 'plan-scaffold' } as const;
  const { result, starts } = await countGitStarts(world.toy.git, () =>
    readRecordSet(world.store, {
      scaffold,
      plan: { digest: recordDigest(world.plan), kind: 'base-plan' },
      contract: { digest: recordDigest(world.contract), kind: 'contract-head' },
      approval: null,
      unknown: { digest: '0'.repeat(64), kind: 'base-plan' },
    }),
  );
  assert.deepEqual(result, {
    scaffold: world.scaffold,
    plan: world.plan,
    contract: world.contract,
    approval: null,
    unknown: null,
  });
  assert.deepEqual(subcommands(starts), ['for-each-ref', 'ls-tree', 'cat-file', 'cat-file']);
  // One record under another kind refuses the whole reading.
  await assert.rejects(
    readRecordSet(world.store, { scaffold, plan: { ...scaffold, kind: 'base-plan' } }),
    refusedWith('forged_record'),
  );
});

test('an approval survives git gc --prune=now; a blob outside the ref does not', async (t) => {
  const world = await toyWorld(t);
  const digest = recordDigest(approvalOf(world.scaffold));
  const loose = blob(world, 'a toy blob no ref holds\n');
  world.toy.run('gc', '--quiet', '--prune=now');
  assert.throws(() => world.toy.run('cat-file', '-e', loose));
  assert.deepEqual(await readApproval(world.store, digest), approvalOf(world.scaffold));
});

test('a store keeps its first commit as its name, also behind the boundary of a shallow clone', async (t) => {
  const { toy, store, approve } = await toyWorld(t);
  assert.equal(await approvalStoreOrigin({ ...store, ref: 'refs/temrax/none' }), null);
  const first = toy.run('rev-parse', store.ref);
  assert.equal(await approvalStoreOrigin(store), first);
  for (const day of ['05', '06']) await approve({ approvedAt: `2026-12-${day}T09:30:00Z` });
  const [tip, middle, ...older] = toy.run('rev-list', store.ref).split('\n');
  assert.deepEqual(older, [first]);
  assert.equal(await approvalStoreOrigin(store), first);
  // The boundary comes and goes. A walk of Git ends at it, the name of the store does not change.
  const folder = join(toy.repository, toy.run('rev-parse', '--git-common-dir'));
  for (const boundary of [tip!, middle!]) {
    writeFileSync(join(folder, 'shallow'), `${boundary}\n`);
    assert.equal(toy.run('rev-list', '--max-parents=0', store.ref), boundary);
    assert.equal(await approvalStoreOrigin(store), first);
  }
  // A store whose first commits are missing here has no name, with the boundary and without it.
  rmSync(join(folder, 'objects', first.slice(0, 2), first.slice(2)), { force: true });
  await assert.rejects(approvalStoreOrigin(store), refusedWith('approval_store_broken'));
  rmSync(join(folder, 'shallow'));
  await assert.rejects(approvalStoreOrigin(store), refusedWith('approval_store_broken'));
});

test('a blob whose bytes do not hash to its name is forged and refused', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold);
  const real = recordDigest(approval);
  // Replace the approval's entry with other bytes under the same name.
  const forged = canonicalText({ ...approval, approvedAt: '2026-12-04T11:00:00Z' });
  const tip = world.toy.run('rev-parse', world.store.ref);
  const entries = world.toy
    .run('ls-tree', tip)
    .split('\n')
    .filter((line) => !line.endsWith('\t' + real));
  const tree = world.toy.feed(
    [...entries, `100644 blob ${blob(world, forged)}\t${real}`].join('\n') + '\n',
    'mktree',
  );
  world.toy.run(
    'update-ref',
    world.store.ref,
    world.toy.run('commit-tree', tree, '-p', tip, '-m', 'forged'),
  );
  await assert.rejects(readApproval(world.store, real), refusedWith('forged_record'));
});

test('claim 8 at the store: a non-canonical or unknown-version record is refused, the twin reads', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold, { approvedAt: '2026-12-04T12:00:00Z' });
  const spaced = JSON.stringify(approval, null, 2);
  plant(world, `100644 blob ${blob(world, spaced)}\t${sha256(spaced)}`);
  await assert.rejects(readApproval(world.store, sha256(spaced)), refusedWith('forged_record'));
  const future = canonicalText({ ...approval, schemaVersion: 2 } as never);
  plant(world, `100644 blob ${blob(world, future)}\t${sha256(future)}`);
  await assert.rejects(readApproval(world.store, sha256(future)), refusedWith('forged_record'));
  // A record of another kind under the approval's name is no approval.
  const plan = canonicalText(world.plan);
  await assert.rejects(readApproval(world.store, sha256(plan)), refusedWith('forged_record'));
  // The canonical twin reads.
  const twin = canonicalText(approval);
  plant(world, `100644 blob ${blob(world, twin)}\t${sha256(twin)}`);
  assert.deepEqual(await readApproval(world.store, sha256(twin)), approval);
});

test('a broken store refuses: foreign entries, a symbolic ref, a ref to another object type', async (t) => {
  const world = await toyWorld(t);
  const digest = recordDigest(approvalOf(world.scaffold));
  plant(world, `100644 blob ${blob(world, 'x')}\tnot-a-digest`);
  await assert.rejects(readApproval(world.store, digest), refusedWith('approval_store_broken'));
  await assert.rejects(
    world.approve({ approvedAt: '2026-12-04T13:00:00Z' }),
    refusedWith('approval_store_broken'),
  );

  const symbolic = await toyWorld(t);
  const branch = symbolic.toy.run('symbolic-ref', 'HEAD');
  // A ref to an object that is missing: Git's listing of a symbolic ref to it fails.
  mkdirSync(join(symbolic.toy.repository, '.git', 'refs', 'toy'), { recursive: true });
  writeFileSync(
    join(symbolic.toy.repository, '.git', 'refs', 'toy', 'lost'),
    '1'.repeat(40) + '\n',
  );
  for (const target of ['refs/heads/elsewhere', branch, 'refs/toy/lost']) {
    symbolic.toy.run('symbolic-ref', symbolic.store.ref, target);
    await assert.rejects(
      readApproval(symbolic.store, digest),
      refusedWith('approval_store_broken'),
    );
    await assert.rejects(symbolic.approve(), refusedWith('approval_store_broken'));
  }

  const blobRef = await toyWorld(t);
  blobRef.toy.run('update-ref', blobRef.store.ref, blob(blobRef, 'x'));
  await assert.rejects(readApproval(blobRef.store, digest), refusedWith('approval_store_broken'));

  // An executable or a tree entry is no stored record either.
  const modes = await toyWorld(t);
  plant(modes, `100755 blob ${blob(modes, 'x')}\t${'1'.repeat(64)}`);
  await assert.rejects(readApproval(modes.store, digest), refusedWith('approval_store_broken'));

  // A ref name Git refuses is never used.
  await assert.rejects(
    readApproval({ ...world.store, ref: 'refs/temrax/bad..name' }, digest),
    refusedWith('approval_store_broken'),
  );
});

test('records that do not belong together are not stored', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold);
  const other = { ...world.contract, package: 'TOY-2' };
  await assert.rejects(
    storeApproval(world.store, {
      contract: other,
      basePlan: world.plan,
      scaffold: world.scaffold,
      approval,
    }),
    refusedWith('invalid_plan'),
  );
  await assert.rejects(
    storeApproval(world.store, {
      contract: world.contract,
      basePlan: world.plan,
      scaffold: world.scaffold,
      approval: { ...approval, scaffold: '0'.repeat(64) },
    }),
    refusedWith('invalid_plan'),
  );
  // An approval the record reader refuses is never written (an evidence list of 65 lines).
  const tooMuch = Array.from({ length: 65 }, (_, index) => ({
    path: 'docs/toy.md',
    line: index + 1,
  }));
  await assert.rejects(
    storeApproval(world.store, {
      contract: world.contract,
      basePlan: world.plan,
      scaffold: world.scaffold,
      approval: {
        ...approval,
        decisions: approval.decisions.map((decision) => ({ ...decision, evidence: tooMuch })),
      },
    }),
    refusedWith('invalid_plan'),
  );
});

test('concurrent writers both land: the ref moves by compare-and-set and a loser retries', async (t) => {
  const world = await toyWorld(t);
  const stamps = [
    '2026-12-04T14:00:00Z',
    '2026-12-04T14:00:01Z',
    '2026-12-04T14:00:02Z',
    '2026-12-04T14:00:03Z',
  ];
  const digests = await Promise.all(stamps.map((approvedAt) => world.approve({ approvedAt })));
  for (const digest of digests) assert.notEqual(await readApproval(world.store, digest), null);
  assert.notEqual(await readApproval(world.store, recordDigest(approvalOf(world.scaffold))), null);
});

test('a byte-order mark before canonical bytes is another byte form and refused', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold, { approvedAt: '2026-12-04T15:00:00Z' });
  const marked = String.fromCharCode(0xfeff) + canonicalText(approval);
  plant(world, `100644 blob ${blob(world, marked)}\t${sha256(Buffer.from(marked, 'utf8'))}`);
  await assert.rejects(
    readApproval(world.store, sha256(Buffer.from(marked, 'utf8'))),
    refusedWith('forged_record'),
  );
});

test('an approval with two decisions for one group is neither stored nor read', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold, { approvedAt: '2026-12-04T16:00:00Z' });
  const twice = { ...approval, decisions: [...approval.decisions, approval.decisions[0]!] };
  await assert.rejects(
    storeApproval(world.store, {
      contract: world.contract,
      basePlan: world.plan,
      scaffold: world.scaffold,
      approval: twice,
    }),
    refusedWith('invalid_plan'),
  );
  const text = canonicalText(twice);
  plant(world, `100644 blob ${blob(world, text)}\t${sha256(text)}`);
  await assert.rejects(readApproval(world.store, sha256(text)), refusedWith('forged_record'));
  // The twin with one decision per group is stored and read.
  const digest = await storeApproval(world.store, {
    contract: world.contract,
    basePlan: world.plan,
    scaffold: world.scaffold,
    approval,
  });
  assert.deepEqual(await readApproval(world.store, digest), approval);
});

test('a file entry that names a tag of the approval blob is a broken store', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold, { approvedAt: '2026-12-04T17:00:00Z' });
  const text = canonicalText(approval);
  const target = blob(world, text);
  const tag = world.toy.feed(
    `object ${target}\ntype blob\ntag toy-tag\ntagger Toy Author <toy@example.invalid> 0 +0000\n\ntoy\n`,
    'hash-object',
    '-t',
    'tag',
    '-w',
    '--stdin',
  );
  const commit = forgeTree(world, [{ name: sha256(text), object: tag }]);
  // Git's own listing calls the entry a blob; the store does not believe the mode.
  assert.match(world.toy.run('ls-tree', commit, '--', sha256(text)), / blob /);
  await assert.rejects(
    readApproval(world.store, sha256(text)),
    refusedWith('approval_store_broken'),
  );
  // The twin under its own name, as a blob, reads.
  forgeTree(world, [{ name: sha256(text), object: target }]);
  assert.deepEqual(await readApproval(world.store, sha256(text)), approval);
});

test('a raw tree that names one digest twice is a broken store', async (t) => {
  const world = await toyWorld(t);
  const approval = approvalOf(world.scaffold, { approvedAt: '2026-12-04T18:00:00Z' });
  const text = canonicalText(approval);
  const target = blob(world, text);
  const other = blob(world, 'other bytes\n');
  forgeTree(world, [
    { name: sha256(text), object: other },
    { name: sha256(text), object: target },
  ]);
  await assert.rejects(
    readApproval(world.store, sha256(text)),
    refusedWith('approval_store_broken'),
  );
});

/**
 * Writes a raw tree on top of the approval ref, as a forger with repository access could: every
 * entry of the tip plus the given ones, in the given order after the sort by name. `mktree` would
 * refuse a tag behind a file mode or a name twice.
 */
function forgeTree(world: ToyWorld, extra: readonly { name: string; object: string }[]): string {
  const { toy, store } = world;
  const tip = toy.run('rev-parse', '--verify', store.ref);
  const names = new Set(extra.map((entry) => entry.name));
  const entries = toy
    .run('ls-tree', tip)
    .split('\n')
    .map((line) => {
      const [meta, name] = line.split('\t') as [string, string];
      return { name, object: meta.split(' ')[2]! };
    })
    .filter((entry) => !names.has(entry.name));
  entries.push(...extra);
  entries.sort((one, other) => (one.name < other.name ? -1 : one.name > other.name ? 1 : 0));
  const raw = Buffer.concat(
    entries.map((entry) =>
      Buffer.concat([
        Buffer.from(`100644 ${entry.name}`, 'utf8'),
        Buffer.from([0]),
        Buffer.from(entry.object, 'hex'),
      ]),
    ),
  );
  const tree = execFileSync(
    toy.git,
    ['-C', toy.repository, 'hash-object', '-t', 'tree', '-w', '--literally', '--stdin'],
    { input: raw, encoding: 'utf8' },
  ).trim();
  const commit = toy.run('commit-tree', tree, '-p', tip, '-m', 'forged');
  toy.run('update-ref', store.ref, commit);
  return commit;
}
