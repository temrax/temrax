// The merge queue run's history (stage 1b, row M7.6b): the donor's artifact read exactly, the
// growth basis chosen by package (the architect's decision of 2026-12-11), the growth history the
// check reads, the next index, and the check that the published stores only grew. Each case beside
// its twin. Every value is invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkStoreTips,
  chooseBasis,
  growthHistory,
  HistoryRefusal,
  historyRetentionDays,
  nextHistory,
  readHistory,
  type History,
} from '../src/index.ts';
import { builtEntry, historyArtifact, REPOSITORY } from './support/history.ts';
import { toyRepository } from './support/world.ts';

const NOW = '2026-12-11T10:00:00Z';
const daysBefore = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();
const head = (digit: string) => digit.repeat(40);
const read = (artifact: ReturnType<typeof historyArtifact>): History =>
  readHistory(artifact.manifest, artifact.files);
const refused = (code: HistoryRefusal['code']) => (error: unknown) =>
  error instanceof HistoryRefusal && error.code === code;

test('chooseBasis: the package’s oldest and newest kept entries; another package is never chosen', () => {
  const oldest = builtEntry({ head: head('1'), finishedAt: daysBefore(30) });
  const middle = builtEntry({ head: head('2'), finishedAt: daysBefore(20) });
  const newest = builtEntry({ head: head('3'), finishedAt: daysBefore(10) });
  // Another package's entries, newer and older, never chosen.
  const others = [
    builtEntry({ pack: 'TOY-2', head: head('4'), finishedAt: daysBefore(40) }),
    builtEntry({ pack: 'TOY-2', head: head('5'), finishedAt: daysBefore(1) }),
  ];
  const history = read(historyArtifact([middle, newest, oldest, ...others]));
  assert.deepEqual(chooseBasis(history, 'TOY-1', NOW), {
    case: 'found',
    initial: oldest.entry.scaffold,
    previous: newest.entry.scaffold,
  });
  assert.deepEqual(chooseBasis(history, 'TOY-2', NOW), {
    case: 'found',
    initial: others[0]!.entry.scaffold,
    previous: others[1]!.entry.scaffold,
  });
  // One entry is both the oldest and the newest.
  const single = read(historyArtifact([middle]));
  assert.deepEqual(chooseBasis(single, 'TOY-1', NOW), {
    case: 'found',
    initial: middle.entry.scaffold,
    previous: middle.entry.scaffold,
  });
});

test('chooseBasis: first, missing, expired and foreign, each beside its twin', () => {
  const kept = builtEntry({ head: head('1'), finishedAt: daysBefore(5) });
  const other = builtEntry({ pack: 'TOY-2', head: head('2'), finishedAt: daysBefore(5) });
  // first: a donor whose history holds no entry of the package; its twin holds one.
  const history = read(historyArtifact([other]));
  assert.deepEqual(chooseBasis(history, 'TOY-1', NOW), {
    case: 'first',
    initial: null,
    previous: null,
  });
  assert.equal(chooseBasis(read(historyArtifact([other, kept])), 'TOY-1', NOW).case, 'found');
  // missing: no donor at all.
  assert.deepEqual(chooseBasis(null, 'TOY-1', NOW), {
    case: 'missing',
    initial: null,
    previous: null,
  });
  // expired: every entry of the package is older than the retention; its twin one day inside.
  const old = builtEntry({ head: head('3'), finishedAt: daysBefore(historyRetentionDays + 1) });
  assert.equal(chooseBasis(read(historyArtifact([old])), 'TOY-1', NOW).case, 'expired');
  const young = builtEntry({ head: head('4'), finishedAt: daysBefore(historyRetentionDays - 1) });
  assert.deepEqual(chooseBasis(read(historyArtifact([old, young])), 'TOY-1', NOW), {
    case: 'found',
    initial: young.entry.scaffold,
    previous: young.entry.scaffold,
  });
  // foreign: an entry filed under the package whose scaffold binds another; its twin is filed right.
  const misfiled = builtEntry({
    pack: 'TOY-2',
    filedAs: 'TOY-1',
    head: head('5'),
    finishedAt: daysBefore(2),
  });
  const foreign = chooseBasis(read(historyArtifact([misfiled])), 'TOY-1', NOW);
  assert.equal(foreign.case, 'foreign');
  assert.equal(foreign.initial, misfiled.entry.scaffold);
});

test('growthHistory: the basis and green runs the check reads for each case', () => {
  const oldest = builtEntry({ head: head('1'), finishedAt: daysBefore(9), cases: 2 });
  const newest = builtEntry({ head: head('2'), finishedAt: daysBefore(3), cases: 4 });
  const history = read(historyArtifact([oldest, newest]));
  const found = growthHistory(history, chooseBasis(history, 'TOY-1', NOW));
  assert.equal(found.basis.outcome, 'found');
  assert.deepEqual(
    found.basis.outcome === 'found' ? found.basis.scaffolds.map((entry) => entry.digest) : [],
    [oldest.entry.scaffold, newest.entry.scaffold],
  );
  // The green runs' cases come from the step records' receipts: 2 and 4 per test step.
  assert.equal(found.runs.length, 2);
  assert.ok(found.runs[0]!.cases.size > 0);
  assert.ok([...found.runs[0]!.cases.values()].every((cases) => cases === 2));
  assert.ok([...found.runs[1]!.cases.values()].every((cases) => cases === 4));
  // first: no basis; missing and expired: a missing basis; foreign: the foreign basis.
  assert.deepEqual(growthHistory(history, { case: 'first', initial: null, previous: null }), {
    basis: { outcome: 'found', scaffolds: [] },
    runs: [],
  });
  for (const absent of ['missing', 'expired'] as const)
    assert.deepEqual(growthHistory(null, { case: absent, initial: null, previous: null }), {
      basis: { outcome: 'missing', digests: [] },
      runs: [null],
    });
  assert.deepEqual(
    growthHistory(history, { case: 'foreign', initial: 'a'.repeat(64), previous: 'a'.repeat(64) }),
    { basis: { outcome: 'foreign', digests: ['a'.repeat(64)] }, runs: [] },
  );
});

test('readHistory: the artifact reads exactly; every file bound, every entry bound to its records', () => {
  const entry = builtEntry({ head: head('1'), finishedAt: daysBefore(1) });
  const artifact = historyArtifact([entry], {
    recordTips: [{ ref: 'refs/temrax/verdicts', commit: head('9') }],
  });
  const history = read(artifact);
  assert.equal(history.index.entries.length, 1);
  assert.equal(history.index.repository, REPOSITORY);
  // A file not under the digest of its bytes, an extra file, a missing file.
  const changed = new Map(artifact.files);
  changed.set(entry.entry.green, new TextEncoder().encode('{}'));
  assert.throws(() => readHistory(artifact.manifest, changed), refused('evidence_unbound'));
  const extra = new Map(artifact.files);
  extra.set('f'.repeat(64), new Uint8Array());
  assert.throws(() => readHistory(artifact.manifest, extra), refused('evidence_unbound'));
  const lacking = new Map(artifact.files);
  lacking.delete(entry.entry.green);
  assert.throws(() => readHistory(artifact.manifest, lacking), refused('evidence_unbound'));
  // A manifest that does not read.
  assert.throws(() => readHistory('{}', artifact.files), refused('manifest_unreadable'));
  // An index of another repository than the manifest names.
  const elsewhere = historyArtifact([entry], { repository: 'toy-owner/other-repo' });
  assert.throws(() => read(elsewhere), refused('index_unreadable'));
  // An entry whose green record names another scaffold: filed with another entry's green record.
  const other = builtEntry({ head: head('2'), finishedAt: daysBefore(1) });
  const swapped = historyArtifact([
    {
      ...entry,
      entry: { ...entry.entry, green: other.entry.green },
      texts: new Map([...entry.texts, ...other.texts]),
    },
  ]);
  assert.throws(() => read(swapped), refused('entry_unbound'));
});

test('nextHistory: kept entries within the retention, this run’s own entry, the tips it read', () => {
  const kept = builtEntry({ head: head('1'), finishedAt: daysBefore(10) });
  const old = builtEntry({
    pack: 'TOY-2',
    head: head('2'),
    finishedAt: daysBefore(historyRetentionDays + 2),
  });
  const donor = read(historyArtifact([kept, old]));
  const own = builtEntry({ head: head('3'), finishedAt: daysBefore(0) });
  const greenText = own.texts.get(own.entry.green)!;
  const next = nextHistory(
    donor,
    {
      scaffold: own.scaffold,
      basePlan: donor.plans.get(kept.entry.basePlan)!,
      green: JSON.parse(greenText),
      greenDigest: own.entry.green,
      steps: own.entry.steps.map((step) => JSON.parse(own.texts.get(step.record)!)),
      texts: own.texts,
      run: { id: '4800', attempt: 2 },
    },
    {
      repository: REPOSITORY,
      recordTips: [{ ref: 'refs/temrax/verdicts', commit: head('9') }],
      now: NOW,
    },
  );
  // The expired entry is dropped; the kept one and this run's own stay, sorted.
  assert.deepEqual(
    next.index.entries.map((entry) => entry.scaffold).sort(),
    [kept.entry.scaffold, own.entry.scaffold].sort(),
  );
  assert.equal(
    next.index.entries.find((entry) => entry.scaffold === own.entry.scaffold)!.run.id,
    '4800',
  );
  assert.deepEqual(next.index.recordTips, [{ ref: 'refs/temrax/verdicts', commit: head('9') }]);
  // Every record the entries name travels; nothing of the dropped entry does.
  for (const entry of next.index.entries)
    for (const digest of [entry.scaffold, entry.basePlan, entry.green])
      assert.ok(next.texts.has(digest), digest);
  assert.ok(!next.texts.has(old.entry.green));
  // Without a donor and without an own entry: an empty index with the tips.
  const empty = nextHistory(null, null, { repository: REPOSITORY, recordTips: [], now: NOW });
  assert.deepEqual(empty.index.entries, []);
});

test('checkStoreTips: a tip that only grew holds; a rewritten tip or a dropped entry does not', async (t) => {
  const toy = toyRepository(t, { 'a.json': '{"a":1}\n' });
  const recorded = toy.run('rev-parse', 'HEAD');
  const grown = toy.commit({ 'b.json': '{"b":2}\n' }, 'Grown');
  const tips = (commit: string | null) => [{ ref: 'refs/temrax/verdicts', commit }];
  const git = { repository: toy.repository, git: toy.git };
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(grown)), { outcome: 'grown' });
  // A ref the donor did not record, or recorded without a tip, checks nothing.
  assert.deepEqual(await checkStoreTips(git, tips(null), tips(grown)), { outcome: 'grown' });
  // The tip is gone.
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(null)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'tip_removed',
  });
  // A descendant that drops an entry.
  toy.run('rm', '--quiet', 'a.json');
  toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Dropped');
  const dropped = toy.run('rev-parse', 'HEAD');
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(dropped)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'entry_dropped',
  });
  // A tip that does not descend from the recorded one.
  const rewritten = toy.run(
    'commit-tree',
    toy.run('rev-parse', recorded + '^{tree}'),
    '-m',
    'Rewritten',
  );
  assert.deepEqual(await checkStoreTips(git, tips(recorded), tips(rewritten)), {
    outcome: 'rewritten',
    ref: 'refs/temrax/verdicts',
    reason: 'not_descendant',
  });
});
