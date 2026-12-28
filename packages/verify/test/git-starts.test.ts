// The Git processes verification starts, counted: the binding check before and after a dispatch
// and the read of a stored record. The counter is in support/git-starts.ts. On Windows a Git start costs tens of milliseconds, so
// these counts are product cost; the same checks still run at the same moments (execution tests
// and the claim 3 and 18 oracles).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  canonicalText,
  executePlan,
  gitMarkerStore,
  indexJournals,
  readApproval,
  readStoredRecord,
  recordDigest,
} from '../src/index.ts';
import { workingTreeDifference } from '../src/git.ts';
import { approvalOf, toyWorld } from './support/approved.ts';
import { earlierRuns } from './support/earlier-runs.ts';
import { executionWorld } from './support/execution.ts';
import { allGreen, executed } from './support/execution-cases.ts';
import { countGitStarts, subcommands, type GitStart } from './support/git-starts.ts';

const marker = canonicalText({
  schemaVersion: 1,
  kind: 'marker',
  revision: 1,
  lastGreen: null,
  running: null,
  updatedAt: '2026-12-04T10:00:00Z',
});

// Each moment of the check starts by resolving `HEAD`.
const resolvesHead = (start: GitStart) =>
  start.args[0] === 'rev-parse' && start.args.includes('HEAD^{commit}');

test('a dispatch starts 17 Git processes and reads two temporary indexes (was 24 and 8)', async (t) => {
  const world = await executionWorld(t);
  const { result, starts } = await countGitStarts(
    world.world.toy.git,
    () => executePlan(world.input(allGreen)),
    () => world.witnessed.length,
  );
  assert.equal(executed(result).verdict, 'passed');
  assert.equal(world.witnessed.length, 3);
  // The run's start, then for each dispatch the check before and the check after its command.
  const moments: GitStart[][] = [];
  for (const start of starts) {
    if (resolvesHead(start) || moments.length === 0) moments.push([]);
    moments.at(-1)!.push(start);
  }
  assert.equal(moments.length, 1 + 2 * 3, subcommands(starts).join(' '));
  const before = [
    'rev-parse',
    // The checkout index identifies submodules before comparing the staged tree.
    'ls-tree',
    'diff-index',
    'hash-object',
    'read-tree',
    'ls-files',
    'ls-files',
    'ls-files',
    // Listed again after the stale outputs are removed, for the inputs right before the command.
    'ls-files',
  ];
  const after = before.slice(0, -1);
  const indexes = new Set<string>();
  for (let dispatch = 1; dispatch <= 3; dispatch += 1) {
    const checks = [moments[2 * dispatch - 1]!, moments[2 * dispatch]!];
    assert.deepEqual(checks.map(subcommands), [before, after]);
    assert.equal(checks.flat().length, 17);
    assert.ok(checks[0]!.every((start) => start.commands === dispatch - 1));
    assert.ok(checks[1]!.every((start) => start.commands === dispatch));
    // One temporary index per moment: read once from the bound commit, then every listing uses it.
    const own = checks.map((check) => {
      const named = check.filter((start) => start.index !== null);
      assert.deepEqual(subcommands(named), [
        'read-tree',
        ...Array(named.length - 1).fill('ls-files'),
      ]);
      assert.equal(new Set(named.map((start) => start.index)).size, 1);
      return named[0]!.index!;
    });
    assert.notEqual(own[0], own[1]);
    for (const index of own) indexes.add(index);
  }
  assert.equal(indexes.size, 6);
  // Every temporary index is gone once its moment is over.
  for (const index of indexes) assert.equal(existsSync(dirname(index)), false);
});

test('the check of a clean working tree starts these Git commands and no other', async (t) => {
  const { toy } = await toyWorld(t);
  const head = toy.run('rev-parse', 'HEAD');
  // Then with a folder that a rule of the commit ignores whole.
  for (const isIgnoredFolder of [false, true]) {
    if (isIgnoredFolder) toy.write({ 'toy-build-output/deep/notes.txt': 'x\n' });
    const { result, starts } = await countGitStarts(toy.git, () =>
      workingTreeDifference(toy, head),
    );
    assert.equal(result, null);
    assert.deepEqual(
      subcommands(starts).sort(),
      ['diff-index', 'ls-tree', 'hash-object', 'read-tree', 'ls-files'].sort(),
    );
  }
  // What is clean only since folders without a file and with ignored ones alone pass costs up to three more.
  for (const [path, most] of [
    ['toy/static', 6],
    ['toy/cache/a.pyc', 8],
  ] as const) {
    const { toy, head } = await toyWorld(t, {
      baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
    });
    if (path.endsWith('.pyc')) toy.write({ [path]: 'x' });
    else mkdirSync(join(toy.repository, path));
    const { result, starts } = await countGitStarts(toy.git, () =>
      workingTreeDifference(toy, head),
    );
    assert.equal(result, null, path);
    assert.equal(starts.length, most, subcommands(starts).join());
  }
});

test('a record read starts 4 Git processes; the ref name is checked once per store (was 7)', async (t) => {
  const world = await toyWorld(t);
  const digest = recordDigest(approvalOf(world.scaffold));
  const store = { ...world.store };
  const first = await countGitStarts(world.toy.git, () => readApproval(store, digest));
  const again = await countGitStarts(world.toy.git, () =>
    readStoredRecord(store, recordDigest(world.plan), 'base-plan'),
  );
  assert.deepEqual(first.result, approvalOf(world.scaffold));
  assert.deepEqual(again.result, world.plan);
  const read = ['for-each-ref', 'ls-tree', 'cat-file', 'cat-file'];
  assert.deepEqual(subcommands(first.starts), ['check-ref-format', ...read]);
  assert.deepEqual(subcommands(again.starts), read);
  // The entries' types in one batch, then the record's type and bytes together.
  assert.match(again.starts[2]!.args[1]!, /^--batch-check=/u);
  assert.deepEqual(again.starts[3]!.args, ['cat-file', '--batch']);
  // A ref the listing does not name is asked for as a symbolic ref before it counts as absent.
  const absent = { ...world.store, ref: 'refs/temrax/none' };
  const none = await countGitStarts(world.toy.git, () => readApproval(absent, digest));
  assert.equal(none.result, null);
  assert.deepEqual(subcommands(none.starts), ['check-ref-format', 'for-each-ref', 'symbolic-ref']);
});

test('the plans of 5 earlier runs start as many Git processes as the plan of 1 (was 4 for each)', async (t) => {
  const readings: unknown[] = [];
  for (const versions of [[1], [1, 2, 3, 4, 5]]) {
    const world = await toyWorld(t);
    const { evidence, journal } = await earlierRuns(t, world, versions.length);
    // A store object of its own: the name of the ref is checked once for each.
    const { result, starts } = await countGitStarts(world.toy.git, () =>
      indexJournals(journal, '', evidence, { ...world.store }),
    );
    assert.deepEqual(
      result?.map((entry) => entry.adapter.version),
      versions,
    );
    assert.equal(starts.length, 5);
    readings.push(subcommands(starts));
  }
  assert.deepEqual(readings[1], readings[0]);
});

test('a marker read starts 3 Git processes after the first (was 7)', async (t) => {
  const world = await toyWorld(t);
  const markers = gitMarkerStore({ ...world.store, ref: 'refs/temrax/marker' });
  assert.equal(await markers.compareAndSet(null, marker), true);
  const read = await countGitStarts(world.toy.git, () => markers.read());
  assert.equal(read.result, marker);
  assert.deepEqual(subcommands(read.starts), ['for-each-ref', 'ls-tree', 'cat-file']);
  const fresh = gitMarkerStore({ ...world.store, ref: 'refs/temrax/marker' });
  const first = await countGitStarts(world.toy.git, () => fresh.read());
  assert.deepEqual(subcommands(first.starts), [
    'check-ref-format',
    'for-each-ref',
    'ls-tree',
    'cat-file',
  ]);
});

test('tree check with 1 and 50 tracked links starts identical Git sequences and zero hash-object --stdin', async (t) => {
  const hasStdinHash = (starts: readonly GitStart[]) =>
    starts.some(
      (start) =>
        start.args[0] === 'hash-object' &&
        start.args.includes('--stdin') &&
        !start.args.includes('--stdin-paths'),
    );
  /** No start names a link, its target or its object, neither as an argument nor on its input. */
  const carriesNoLink = (starts: readonly GitStart[], blob: string) =>
    starts.every(({ args, asked }) =>
      [...args, ...asked].every(
        (word) => !['link-', 'target.txt', blob].some((part) => word.includes(part)),
      ),
    );

  // Stubs under core.symlinks=false on every platform.
  {
    const world = await toyWorld(t);
    world.toy.run('config', 'core.symlinks', 'false');
    const blob = world.toy.feed('target.txt', 'hash-object', '-w', '--stdin');
    const measure = async (count: number) => {
      for (let i = 0; i < count; i++) {
        const name = `stubs/link-${i}.txt`;
        world.toy.run('update-index', '--add', '--cacheinfo', `120000,${blob},${name}`);
        world.toy.write({ [name]: 'target.txt' });
      }
      world.toy.run(
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        `Stubs ${count}`,
      );
      const head = world.toy.run('rev-parse', 'HEAD');
      const run = await countGitStarts(world.toy.git, () => workingTreeDifference(world.toy, head));
      assert.equal(run.result, null);
      assert.equal(hasStdinHash(run.starts), false);
      assert.ok(carriesNoLink(run.starts, blob));
      const settings = run.starts.filter(
        ({ args }) => args[0] === 'config' && args.includes('--get'),
      );
      asked.push(settings.map(({ args }) => args.at(-1)!));
      return subcommands(run.starts).sort();
    };
    const asked: string[][] = [];
    const none = await measure(0);
    const one = await measure(1);
    const fifty = await measure(50);
    assert.ok(one.includes('ls-tree'), one.join());
    assert.deepEqual(fifty, one);
    // One question more, whether links lie as plain files here.
    assert.deepEqual(one, [...none, 'config'].sort());
    assert.deepEqual(asked, [[], ['core.symlinks'], ['core.symlinks']]);
  }

  // Real symbolic links wherever the host can make them, as every runner of CI can.
  {
    const world = await toyWorld(t);
    try {
      symlinkSync('target.txt', join(dirname(world.toy.repository), 'probe'), 'file');
    } catch {
      assert.ok(!process.env.CI, 'the runner of CI can make links');
      t.diagnostic('without the half with real links: this host refuses to make one');
      return;
    }
    world.toy.run('config', 'core.symlinks', 'true');
    const blob = world.toy.feed('target.txt', 'hash-object', '--stdin');
    let created = 0;
    const measure = async (count: number) => {
      for (let i = created; i < count; i++) {
        const rel = `real-links/link-${i}.txt`;
        mkdirSync(join(world.toy.repository, 'real-links'), { recursive: true });
        symlinkSync('target.txt', join(world.toy.repository, rel), 'file');
        world.toy.run('add', rel);
      }
      created = count;
      world.toy.run(
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        `Real ${count}`,
      );
      const head = world.toy.run('rev-parse', 'HEAD');
      const run = await countGitStarts(world.toy.git, () => workingTreeDifference(world.toy, head));
      assert.equal(run.result, null);
      assert.equal(hasStdinHash(run.starts), false);
      assert.ok(carriesNoLink(run.starts, blob));
      return subcommands(run.starts).sort();
    };
    const none = await measure(0);
    const one = await measure(1);
    const fifty = await measure(50);
    assert.deepEqual(one, none);
    assert.deepEqual(fifty, one);
  }
});
