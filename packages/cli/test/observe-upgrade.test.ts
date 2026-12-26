import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  fileDestination,
  journalLines,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PATTERN } from './support/observed.ts';
import { dataOf } from './support/page.ts';
import { makeWorld } from './support/world.ts';

const store = (root: string) =>
  fileDestination(streamLayout(root, { namespace: 'observation' }, 'operational'));

async function history(
  t: TestContext,
  {
    legacy = true,
    overlap,
    numeric = false,
    unplaced = false,
  }: { legacy?: boolean; overlap?: string; numeric?: boolean; unplaced?: boolean } = {},
) {
  const world = makeWorld(t);
  const { repository, store: root } = observed(world, { schemaVersion: 2 });
  const target = ['--repository', repository, '--main', MAIN];
  const last = () => JSON.parse(world.lines.at(-1)!);
  const collect = async (folder: string, ...extra: string[]) => {
    assert.equal(
      await run(['observe', ...target, '--root', folder, ...extra], world.host),
      EXIT.passed,
    );
    return JSON.parse(
      readFileSync(resolve(folder, last().reportJson), 'utf8'),
    ) as ObservationReport;
  };
  const source = join(world.root, 'first');
  mkdirSync(source);
  if (numeric) {
    git(
      repository,
      '2030-01-03T00:00:00Z',
      'commit',
      '--quiet',
      '--amend',
      '--no-gpg-sign',
      '-m',
      '7 One thing (#11)',
    );
    git(
      repository,
      '2030-01-04T00:00:00Z',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'Another thing (#7)',
    );
  }
  const original = await collect(
    source,
    '--delivery-pattern',
    unplaced ? '^UNUSED$' : numeric ? '^7$' : PATTERN,
  );
  if (unplaced) assert.equal(original.figures.unattributed.valued, 2);
  else assert.equal(original.deliveries[0]!.cost.valued, 2);
  // Recreate the client versions and first-word windows of the original journal.
  const prior = await readJournal(store(source));
  const events = prior.entries.map(({ event }) => {
    if (legacy && event.source.adapter === 'git-work-window')
      return readObserverEvent(
        JSON.stringify({ ...event, source: { ...event.source, adapterVersion: 1 } }),
      );
    if (!legacy || !['claude-transcript', 'codex-rollout'].includes(event.source.adapter))
      return event;
    return readObserverEvent(
      JSON.stringify({ ...event, source: { ...event.source, adapterVersion: 2 } }),
    );
  });
  if (overlap) {
    // A later collection can add a separate window for the same work.
    const distinct = (value: string) => createHash('sha256').update(value).digest('hex');
    const windows = events.filter(
      (event) => event.source.adapter === 'git-work-window' && event.context.delivery === 'TOY.1',
    );
    assert.ok(windows.length >= 2);
    for (const event of windows) {
      assert.equal(event.kind, 'time_span');
      events.push(
        readObserverEvent(
          JSON.stringify({
            ...event,
            eventId: distinct(event.eventId),
            context: { ...event.context, delivery: overlap },
            payload: { ...event.payload, span: distinct(event.payload.span) },
          }),
        ),
      );
    }
  }
  const destination = store(root);
  await readJournal(destination);
  const { lines, refused } = journalLines(null, events, original.observedAt, false);
  assert.equal(refused, 0);
  await destination.appendAll(lines);
  return {
    repository,
    collect: (...extra: string[]) => collect(root, ...extra),
    original,
    output: world.output,
    destination,
    lines,
    last,
    async page() {
      assert.equal(
        await run(['ui', '--no-open', ...target, '--root', root], world.host),
        EXIT.passed,
      );
      return dataOf(readFileSync(last().page, 'utf8')).cost!;
    },
  };
}

test('the previous first-word journal keeps the cost on the numbered change in the report and on the page', async (t) => {
  const h = await history(t);
  const report = await h.collect();
  assert.deepEqual(
    report.deliveries.map((row) => [row.delivery, row.cost]),
    [['11', h.original.deliveries[0]!.cost]],
  );
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(report.run!.olderReadingKept, 0);
  const page = await h.page();
  assert.deepEqual(
    page.outcomes.map((row) => [row.id, row.cost.valued]),
    [['11', 2]],
  );
  const after = await Array.fromAsync(h.destination.lines());
  assert.deepEqual(after.slice(0, h.lines.length), h.lines);
  assert.equal((await readJournal(h.destination)).outOfChain, 0);
});

test('overlapping old and new windows count the work once only for the same change', async (t) => {
  const same = await history(t, { overlap: '11' });
  const combined = await same.collect();
  assert.deepEqual(
    combined.deliveries.map((row) => [row.delivery, row.cost]),
    [['11', same.original.deliveries[0]!.cost]],
  );
  assert.equal(combined.figures.unattributed.valued, 0);
  const other = await history(t, { overlap: '12' });
  const separate = await other.collect();
  assert.equal(separate.figures.unattributed.valued, 2);
});

test('a selected pattern and a current journal keep their own naming', async (t) => {
  const h = await history(t, { legacy: false });
  const report = await h.collect();
  assert.equal(report.deliveries.find((row) => row.delivery === 'TOY.1')?.cost.valued, 2);
  const old = await history(t);
  assert.deepEqual(
    (await old.collect('--delivery-pattern', PATTERN)).deliveries.map((row) => [
      row.delivery,
      row.cost.valued,
    ]),
    [['TOY.1', 2]],
  );
});

test('new numbered windows place old unbound usage even if a later title starts with that number', async (t) => {
  for (const legacy of [false, true]) {
    const h = await history(t, { legacy, unplaced: true });
    const at = '2030-01-03T00:00:00Z';
    git(
      h.repository,
      at,
      'commit',
      '--quiet',
      '--amend',
      '--no-gpg-sign',
      '-m',
      'TOY.1 First change (#7)',
    );
    writeFileSync(join(h.repository, 'second.txt'), 'second\n');
    git(h.repository, null, 'add', '--', 'second.txt');
    git(
      h.repository,
      '2030-01-04T00:00:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      '7 More things (#11)',
    );
    for (const report of [await h.collect(), await h.collect()]) {
      assert.equal(report.deliveries.find((row) => row.delivery === '7')?.cost.valued, 2);
      assert.equal(report.deliveries.find((row) => row.delivery === '11')?.cost.valued, 0);
      assert.equal(report.figures.unattributed.valued, 0);
      assert.equal(h.last().deliveryHint, undefined);
    }
    const page = await h.page();
    assert.equal(page.outcomes.find((row) => row.id === '7')?.cost.valued, 2);
    assert.deepEqual(
      (await Array.fromAsync(h.destination.lines())).slice(0, h.lines.length),
      h.lines,
    );
  }
});

test('an old numeric name never charges an unrelated pull request with that number', async (t) => {
  const h = await history(t, { numeric: true });
  const report = await h.collect();
  assert.equal(report.deliveries.find((row) => row.delivery === '7')?.cost.valued, 0);
  assert.match(h.last().deliveryHint, /--delivery-pattern/u);
  assert.match(h.output.stderr, /--delivery-pattern/u);
  const before = h.output.stderr.length;
  await h.page();
  assert.match(h.output.stderr.slice(before), /--delivery-pattern/u);
});

test('one old name shared by two landings never assigns the whole cost to either number', async (t) => {
  const h = await history(t);
  git(
    h.repository,
    '2030-01-04T00:00:00Z',
    'commit',
    '--allow-empty',
    '--quiet',
    '-m',
    'TOY.1 Another change (#12)',
  );
  const report = await h.collect();
  assert.deepEqual(
    report.deliveries.filter((row) => row.delivery !== 'TOY.1').map((row) => row.cost.valued),
    [0, 0],
  );
  assert.match(h.last().deliveryHint, /--delivery-pattern/u);
});
