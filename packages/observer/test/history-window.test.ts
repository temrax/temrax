import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import {
  analyze,
  buildReport,
  defaultPredicate,
  outcomeLevels,
  outcomeLine,
  readMainLine,
  recordBlob,
  recordBlobs,
  renderReport,
  type DeliveryFacts,
  type HistoryWindow,
} from '../src/index.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';

const sha = (seed: string) => createHash('sha256').update(seed).digest('hex');

test('readMainLine respects since, reports truncation honestly, and refuses invalid timestamps', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-10T10:00:00Z', 'old.txt', 'old\n', 'TOY.1 Old change (#1)');
  repo.write('2026-06-15T10:00:00Z', 'mid.txt', 'mid\n', 'TOY.2 Mid change (#2)');
  repo.write('2026-09-20T10:00:00Z', 'new.txt', 'new\n', 'TOY.3 New change (#3)');

  const full = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  assert.equal(full.historyWindow, null);
  assert.deepEqual(
    full.merges.map((item) => item.delivery),
    ['TOY.1', 'TOY.2', 'TOY.3'],
  );

  // Window that cuts off TOY.1 and root commit -> truncated is true.
  const recent = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN }, [], {
    since: '2026-06-01T00:00:00Z',
  });
  assert.deepEqual(recent.historyWindow, { since: '2026-06-01T00:00:00Z', truncated: true });
  assert.deepEqual(
    recent.merges.map((item) => item.delivery),
    ['TOY.2', 'TOY.3'],
  );

  // Window starting before the root commit -> truncated is false.
  const allFromSince = await readMainLine(
    repo.repository,
    { main: MAIN, idPattern: ID_PATTERN },
    [],
    { since: '2025-01-01T00:00:00Z' },
  );
  assert.deepEqual(allFromSince.historyWindow, { since: '2025-01-01T00:00:00Z', truncated: false });
  assert.equal(allFromSince.merges.length, 3);

  // Window after every commit on a non-empty branch -> empty merges, still truncated.
  const afterAll = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN }, [], {
    since: '2027-01-01T00:00:00Z',
  });
  assert.deepEqual(afterAll.historyWindow, { since: '2027-01-01T00:00:00Z', truncated: true });
  assert.equal(afterAll.merges.length, 0);

  // Refusal on malformed timestamp before Git runs.
  await assert.rejects(
    readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN }, [], {
      since: '--all',
    }),
    TypeError,
  );
});

test('recordBlobs batches blob reads in order and answers null for missing or non-blob ids', async (t) => {
  const repo = toy(t);
  repo.write('2026-01-10T10:00:00Z', 'a.txt', 'alpha\nline2\n', 'TOY.1 A (#1)');
  repo.write('2026-01-11T10:00:00Z', 'b.txt', 'beta with utf8: äöü\n', 'TOY.2 B (#2)');
  const blobA = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD:a.txt').trim();
  const blobB = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD:b.txt').trim();
  const commitId = git(repo.repository, '2026-01-11T10:00:00Z', 'rev-parse', 'HEAD').trim();
  const missingId = 'f'.repeat(40);

  const batch = await recordBlobs(repo.repository, [blobA, missingId, blobB, commitId]);
  assert.equal(batch[0], await recordBlob(repo.repository, blobA));
  assert.equal(batch[1], null);
  assert.equal(batch[2], await recordBlob(repo.repository, blobB));
  assert.equal(batch[3], null);
  assert.deepEqual(await recordBlobs(repo.repository, []), []);
  await assert.rejects(recordBlobs(repo.repository, ['--batch']), TypeError);
});

test('renderReport and outcomeLine name cut-off figures when the history window truncated', () => {
  const analysis = analyze({
    journalLines: [],
    attribution: { attributed: [] },
    deliveries: [],
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  const report = buildReport({
    analysis,
    journalLines: [],
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-12-22T12:00:00Z',
    run: null,
  });
  const levels = outcomeLevels(analysis);
  const fullWindow: HistoryWindow = { since: '2026-01-01T00:00:00Z', truncated: false };
  const cutWindow: HistoryWindow = { since: '2026-09-23T12:00:00Z', truncated: true };

  assert.equal(renderReport(report, levels, fullWindow), renderReport(report, levels));
  const markdown = renderReport(report, levels, cutWindow);
  assert.match(markdown, /history window: main-line commits since 2026-09-23T12:00:00Z/u);
  assert.match(markdown, /`cost_per_checked_delivery`/u);
  assert.match(markdown, /`full_cost_per_successful_delivery`/u);
  assert.match(markdown, /`--all-history`/u);

  const sentence = outcomeLine(report, levels, cutWindow);
  assert.match(sentence, /2026-09-23/u);
  assert.match(sentence, /--all-history/u);
  assert.equal(outcomeLine(report, levels, fullWindow), outcomeLine(report, levels));
});

test('analyze and buildReport scale linearly across thousands of deliveries without quadratic scans', () => {
  const count = 4000;
  const deliveries: DeliveryFacts[] = [];
  const journalLines: string[] = [];
  let previousHash: string | null = null;
  for (let i = 1; i <= count; i += 1) {
    const id = String(i);
    const commit = sha(`commit-${i}`).slice(0, 40);
    const tree = sha(`tree-${i}`).slice(0, 40);
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    deliveries.push({
      delivery: id,
      merges: [{ delivery: id, commit, tree, mergedAt: at, pullRequest: i }],
    });
    const event = {
      schemaVersion: 2,
      kind: 'merge',
      eventId: sha(`event-${i}`),
      occurredAt: at,
      observedAt: '2026-12-22T12:00:00Z',
      stream: 'operational',
      source: {
        adapter: 'git-merge',
        adapterVersion: 1,
        formatVersion: 'git-1',
        clientVersion: null,
      },
      context: { delivery: id },
      payload: {
        delivery: id,
        commit,
        base: null,
        tree,
        pullRequest: i,
        repository: 'toy/large',
      },
    };
    const entryHash = sha(`entry-${i}-${previousHash ?? 'root'}`);
    journalLines.push(
      JSON.stringify({
        schemaVersion: 1,
        sequence: i,
        previousHash,
        entryHash,
        recordedAt: '2026-12-22T12:00:00Z',
        event,
      }),
    );
    previousHash = entryHash;
  }

  const started = performance.now();
  const analysis = analyze({
    journalLines,
    attribution: { attributed: [] },
    deliveries,
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  const report = buildReport({
    analysis,
    journalLines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-12-22T12:00:00Z',
    run: null,
  });
  const elapsedMs = performance.now() - started;
  assert.equal(report.deliveries.length, count);
  assert.ok(
    elapsedMs < 15_000,
    `expected linear analysis under 15s, took ${Math.round(elapsedMs)}ms`,
  );
});
