// The recheck (REQ-VERIFY-009): a green record applies to a merge commit, decided without
// execution; a move of the base holds only without test impact. Claim 8 at the green record, its
// receipts and the green run's journal. Fixtures are invented.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { EvidenceStore, StackAdapter, StackResult } from '@temrax/core/evidence';
import type { GreenRecord } from '@temrax/schema/verify';
import { canonicalText, readGreenRecord, recheck, type RecheckInput } from '../src/index.ts';
import { journalLine } from '../src/journal.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';

/** The adapter the recheck asks: docs are documentation and affect nothing; beta is a test's. */
function recheckAdapter(answers: { layout?: 'refused'; affected?: 'refused' } = {}) {
  const calls: string[] = [];
  const unused = () => Promise.reject(new Error('the recheck asks only layout and affected'));
  const classOf = (path: string) =>
    path.startsWith('docs/') ? 'documentation' : path.startsWith('toy/src/') ? 'source' : null;
  const adapter: StackAdapter = {
    describe: unused,
    steps: unused,
    inventory: unused,
    evidence: unused,
    async layout(paths): Promise<StackResult<'layout'>> {
      calls.push('layout');
      if (answers.layout === 'refused') return { outcome: 'refused', reason: 'unavailable' };
      return {
        outcome: 'answered',
        output: { classes: paths.map((path) => ({ path, class: classOf(path) })) },
      };
    },
    async affected(changed): Promise<StackResult<'affected'>> {
      calls.push('affected');
      if (answers.affected === 'refused') return { outcome: 'refused', reason: 'unavailable' };
      const beta = changed.includes('toy/src/beta.ts');
      return {
        outcome: 'answered',
        output: {
          tests: beta ? [{ path: 'toy/test/beta.test.ts', testKind: 'unit' }] : [],
          groups: beta ? [{ group: 'toy-beta', members: ['toy/test/beta.test.ts'] }] : [],
          unknown: changed.filter((path) => classOf(path) === null),
        },
      };
    },
  };
  return { adapter, calls };
}

async function greenWorld(context: TestContext) {
  const world = await verificationWorld(context);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const verification = await world.verify(answer, approval.digest, passing());
  assert.equal(verification.result.verdict, 'passed');
  const green = verification.green!;
  const { toy, head, base } = world.world;
  rmSync(join(toy.repository, '.toy-reports'), { recursive: true, force: true });
  const started = world.witnessed.length;
  /** A commit on the base that changes `files`, and the merge of the head onto it. */
  const moveBase = (files: Readonly<Record<string, string>>) => {
    toy.run('checkout', '--quiet', '--detach', base);
    const moved = toy.commit(files, 'Main moves');
    toy.run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-edit', head);
    const merge = toy.run('rev-parse', 'HEAD');
    toy.run('checkout', '--quiet', '--detach', head);
    return { moved, merge };
  };
  const input = (overrides: Partial<RecheckInput> = {}): RecheckInput => ({
    repository: { repository: toy.repository, git: toy.git },
    store: world.world.store,
    evidence: world.store,
    journal: world.journalRoot,
    green,
    candidate: head,
    base,
    adapter: recheckAdapter().adapter,
    ...overrides,
  });
  return { world, green, input, moveBase, started };
}

/** Stores `record` as written (canonical) and returns its digest. */
const storeRecord = (store: EvidenceStore, record: GreenRecord) =>
  store.put(Buffer.from(canonicalText(record), 'utf8'));

test('a green record still holds with the key that Git LFS writes, and with no neighbour of it', async (t) => {
  const { world, input } = await greenWorld(t);
  const { toy } = world.world;
  toy.run('config', 'LFS.RepositoryFormatVersion', '0');
  assert.equal((await recheck(input())).outcome, 'holds');
  for (const [key, value] of [
    ['lfs.url', 'https://example.invalid/lfs'],
    ['filter.lfs.clean', 'example-program'],
  ] as const) {
    toy.run('config', key, value);
    assert.deepEqual(await recheck(input()), {
      outcome: 'stale',
      reason: 'unsafe_git_configuration',
      detail: [key],
    });
    toy.run('config', '--unset', key);
  }
  assert.equal((await recheck(input())).outcome, 'holds');
  // And in the configuration of the worktree alone.
  toy.run('config', '--unset', 'lfs.repositoryformatversion');
  toy.run('config', 'extensions.worktreeConfig', 'true');
  toy.run('config', '--worktree', 'lfs.repositoryformatversion', '0');
  assert.equal((await recheck(input())).outcome, 'holds');
});

test('the recheck holds without execution: no move, or a move without test impact', async (t) => {
  const { world, green, input, moveBase, started } = await greenWorld(t);
  const still = recheckAdapter();
  const unchanged = await recheck(input({ adapter: still.adapter }));
  assert.equal(unchanged.outcome, 'holds');
  assert.deepEqual(unchanged.outcome === 'holds' && unchanged.moved, []);
  assert.deepEqual(still.calls, [], 'without a move the adapter is not asked');

  const docs = moveBase({ 'docs/other.md': '# Other\n\nMore documentation.\n' });
  const asked = recheckAdapter();
  const moved = await recheck(
    input({ candidate: docs.merge, base: docs.moved, adapter: asked.adapter }),
  );
  assert.equal(moved.outcome, 'holds');
  assert.deepEqual(moved.outcome === 'holds' && moved.moved, ['docs/other.md']);
  assert.deepEqual(asked.calls, ['layout', 'affected']);
  // Zero steps started: nothing was dispatched or journalled.
  assert.equal(world.witnessed.length, started);
  assert.equal((await readGreenRecord(world.store, green))?.run.length, 32);
});

test('a move with test impact, or one the adapter cannot judge, is stale', async (t) => {
  const { input, moveBase } = await greenWorld(t);
  const cases: [string, Readonly<Record<string, string>>, string, readonly string[]][] = [
    [
      'a source a test reads',
      { 'toy/src/beta.ts': 'export const beta = 9;\n' },
      'test_impact',
      ['toy-beta', 'toy/test/beta.test.ts'],
    ],
    ['an unmapped path', { 'assets/logo.svg': '<svg/>\n' }, 'test_impact', ['assets/logo.svg']],
    [
      'a rule path',
      { '.github/workflows/toy.yml': 'name: toy\n' },
      'rule_path_moved',
      ['.github/workflows/toy.yml'],
    ],
    [
      'the configuration',
      { 'temrax.config.json': '{"schemaVersion":4,"evidence":{"verify":{"growthApproval":5}}}' },
      'rule_path_moved',
      ['temrax.config.json'],
    ],
  ];
  for (const [name, files, reason, detail] of cases) {
    const move = moveBase(files);
    const answer = await recheck(input({ candidate: move.merge, base: move.moved }));
    assert.equal(answer.outcome, 'stale', name);
    assert.equal(answer.outcome === 'stale' && answer.reason, reason, name);
    assert.deepEqual(answer.outcome === 'stale' && answer.detail, detail, name);
  }
  const docs = moveBase({ 'docs/more.md': '# More\n' });
  for (const refused of [{ layout: 'refused' }, { affected: 'refused' }] as const) {
    const answer = await recheck(
      input({ candidate: docs.merge, base: docs.moved, adapter: recheckAdapter(refused).adapter }),
    );
    assert.equal(answer.outcome === 'stale' && answer.reason, 'adapter_refused');
  }
});

test('the merge must be the head with exactly the moved paths of the base', async (t) => {
  const { world, input, moveBase } = await greenWorld(t);
  const { toy, head, ancestor } = world.world;
  // The base moved by a path the change itself changed.
  toy.run('checkout', '--quiet', '--detach', world.world.base);
  const own = toy.commit({ 'toy/src/alpha.ts': 'export const alpha = 8;\n' }, 'Main moves');
  toy.run('checkout', '--quiet', '--detach', head);
  const overlap = await recheck(input({ candidate: head, base: own }));
  assert.equal(overlap.outcome === 'stale' && overlap.reason, 'moved_own_path');
  // A merge with one more change than the move brought: the right parents, another tree.
  const docs = moveBase({ 'docs/other.md': '# Other\n' });
  toy.run('checkout', '--quiet', '--detach', docs.moved);
  toy.run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-commit', head);
  const extra = toy.commit({ 'toy/src/beta.ts': 'export const beta = 7;\n' }, 'Merge with more');
  toy.run('checkout', '--quiet', '--detach', head);
  const mismatch = await recheck(input({ candidate: extra, base: docs.moved }));
  assert.equal(mismatch.outcome === 'stale' && mismatch.reason, 'tree_mismatch');
  assert.deepEqual(mismatch.outcome === 'stale' && mismatch.detail, ['toy/src/beta.ts']);
  // A commit on top of the true merge is no merge of the head.
  toy.run('checkout', '--quiet', '--detach', docs.merge);
  const onTop = toy.commit({ 'toy/src/beta.ts': 'export const beta = 7;\n' }, 'Extra');
  toy.run('checkout', '--quiet', '--detach', head);
  const above = await recheck(input({ candidate: onTop, base: docs.moved }));
  assert.equal(above.outcome === 'stale' && above.reason, 'head_not_merged');
  // The head itself against a moved base lacks the move.
  const lacking = await recheck(input({ candidate: head, base: docs.moved }));
  assert.equal(lacking.outcome === 'stale' && lacking.reason, 'tree_mismatch');
  // A base that is no descendant of the green run's base.
  const back = await recheck(input({ candidate: head, base: ancestor }));
  assert.equal(back.outcome === 'stale' && back.reason, 'base_not_ancestor');
  // A candidate that is no commit.
  const none = await recheck(input({ candidate: 'f'.repeat(40) }));
  assert.equal(none.outcome === 'stale' && none.reason, 'unbound_candidate');
  // The twin of each: the true merge holds.
  assert.equal(
    (await recheck(input({ candidate: docs.merge, base: docs.moved }))).outcome,
    'holds',
  );
});

test('the green record and its receipts are read exactly (claim 8)', async (t) => {
  const { world, green, input } = await greenWorld(t);
  const record = (await readGreenRecord(world.store, green))!;
  // A digest the store does not hold.
  const missing = await recheck(input({ green: 'e'.repeat(64) }));
  assert.equal(missing.outcome === 'stale' && missing.reason, 'green_missing');
  // Bytes under their own digest that are not the canonical text of a green record.
  const loose = await world.store.put(Buffer.from(JSON.stringify(record, null, 2), 'utf8'));
  await assert.rejects(recheck(input({ green: loose })), { code: 'forged_record' });
  // A green record that leaves out an obligation the approval runs.
  const fewer = await storeRecord(world.store, { ...record, steps: record.steps.slice(1) });
  const uncovered = await recheck(input({ green: fewer }));
  assert.equal(uncovered.outcome === 'stale' && uncovered.reason, 'uncovered_step');
  assert.deepEqual(uncovered.outcome === 'stale' && uncovered.detail, [record.steps[0]!.step]);
  // Naming the scaffold never excuses a missing receipt or rebinds an approved dispatch.
  const full = { ...record, approval: record.scaffold };
  const missingFull = await storeRecord(world.store, { ...full, steps: record.steps.slice(1) });
  const incomplete = await recheck(input({ green: missingFull }));
  assert.equal(incomplete.outcome === 'stale' && incomplete.reason, 'uncovered_step');
  const relabeled = await recheck(input({ green: await storeRecord(world.store, full) }));
  assert.equal(relabeled.outcome === 'stale' && relabeled.reason, 'receipt_broken');
  // A green record that names another run: its step records are no receipts of that run.
  const other = await storeRecord(world.store, { ...record, run: 'a'.repeat(32) });
  const foreign = await recheck(input({ green: other }));
  assert.equal(foreign.outcome === 'stale' && foreign.reason, 'receipt_broken');
  // A green record bound to another approval.
  const unbound = await storeRecord(world.store, { ...record, approval: 'd'.repeat(64) });
  assert.equal((await recheck(input({ green: unbound }))).outcome === 'stale', true);
  // The twin: the record as the run wrote it holds.
  assert.equal((await recheck(input())).outcome, 'holds');
  // A journal that is no longer read exactly: every receipt is broken.
  appendFileSync(join(world.journalRoot, record.run, 'journal'), '{"entry":"start"}\n');
  const torn = await recheck(input());
  assert.equal(torn.outcome === 'stale' && torn.reason, 'receipt_broken');
  assert.equal(torn.outcome === 'stale' && torn.detail.length, record.steps.length);
});

test('checkers from the candidate and unsafe repository configuration refuse before Git reads', async (t) => {
  const { world, input } = await greenWorld(t);
  const inside = join(world.world.toy.repository, 'toy-adapter');
  mkdirSync(inside, { recursive: true });
  const source = await recheck(input({ checkers: [{ role: 'adapter', location: inside }] }));
  assert.equal(source.outcome === 'stale' && source.reason, 'candidate_source');
  rmSync(inside, { recursive: true });
  world.world.toy.run('config', 'filter.toy.clean', 'cat');
  const unsafe = await recheck(input());
  assert.equal(unsafe.outcome === 'stale' && unsafe.reason, 'unsafe_git_configuration');
  assert.deepEqual(unsafe.outcome === 'stale' && unsafe.detail, ['filter.toy.clean']);
  world.world.toy.run('config', '--unset', 'filter.toy.clean');
  assert.equal((await recheck(input())).outcome, 'holds');
});

test('a run folder without a journal leaves the journal folder unread and every receipt broken', async (t) => {
  const { world, input, green } = await greenWorld(t);
  const record = (await readGreenRecord(world.store, green))!;
  mkdirSync(join(world.journalRoot, 'a'.repeat(32)), { recursive: true });
  const unread = await recheck(input());
  assert.equal(unread.outcome === 'stale' && unread.reason, 'receipt_broken');
  assert.equal(unread.outcome === 'stale' && unread.detail.length, record.steps.length);
  rmSync(join(world.journalRoot, 'a'.repeat(32)), { recursive: true });
  assert.equal((await recheck(input())).outcome, 'holds');

  // Another checkout begins at this moment: its journal is there right after the first look.
  const run = 'f'.repeat(32);
  mkdirSync(join(world.journalRoot, run));
  // The runs are read in the order of their names, so this one follows the last record of the green.
  let left = record.steps.length;
  const evidence: EvidenceStore = {
    ...world.store,
    async get(digest) {
      const bytes = await world.store.get(digest);
      if (
        bytes !== null &&
        Buffer.from(bytes).includes('"kind":"verify-execution"') &&
        --left === 0
      ) {
        const header = journalLine({ entry: 'run', schemaVersion: 1, run });
        setTimeout(() => writeFileSync(join(world.journalRoot, run, 'journal'), header), 50);
      }
      return bytes;
    },
  };
  assert.equal((await recheck(input({ evidence }))).outcome, 'holds');
  assert.ok(left < 0, 'one look was enough');
});

test('an equivalent head and its merge onto a documentation-only advance both hold', async (t) => {
  const { world, input, moveBase } = await greenWorld(t);
  const { toy, head, base } = world.world;
  // An empty commit on the green head: the same verified tree.
  toy.run('checkout', '--quiet', '--detach', head);
  const empty = toy.commit({}, 'Empty on top');
  const onTop = await recheck(input({ candidate: empty, base }));
  assert.equal(onTop.outcome, 'holds');
  // The empty commit merged onto a base moved by documentation alone.
  toy.run('checkout', '--quiet', '--detach', base);
  const moved = toy.commit({ 'docs/other.md': '# Other\n' }, 'Main moves');
  toy.run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-edit', empty);
  const merged = toy.run('rev-parse', 'HEAD');
  toy.run('checkout', '--quiet', '--detach', head);
  const viaEmpty = await recheck(input({ candidate: merged, base: moved }));
  assert.equal(viaEmpty.outcome, 'holds');
  // The twin: the merge of the green head itself onto such a base holds.
  const docs = moveBase({ 'docs/other.md': '# Other\n' });
  assert.equal(
    (await recheck(input({ candidate: docs.merge, base: docs.moved }))).outcome,
    'holds',
  );
});
