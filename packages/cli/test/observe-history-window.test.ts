import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { type ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { SOURCE_OPTIONS, observedProject } from '../src/observe.ts';
import { parseOptions } from '../src/options.ts';
import { EXIT } from '../src/outcome.ts';
import { costModel } from '../src/ui/cost-model.ts';
import { renderPage } from '../src/ui/page.ts';
import { makeWorld } from './support/world.ts';

const V2 = { schemaVersion: 2, observation: { predicate: 'merged-router-approval' } };
const MAIN = 'refs/heads/main';

function gitAt(cwd: string, at: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Toy',
      GIT_AUTHOR_EMAIL: 'toy@example.invalid',
      GIT_COMMITTER_NAME: 'Toy',
      GIT_COMMITTER_EMAIL: 'toy@example.invalid',
      GIT_AUTHOR_DATE: at,
      GIT_COMMITTER_DATE: at,
    },
  }).trim();
}

function makeHistoryRepo(t: test.TestContext) {
  const world = makeWorld(t, { config: V2 });
  const repo = world.repository;
  const store = join(world.root, 'store');
  mkdirSync(store, { recursive: true });
  gitAt(repo, '2026-01-01T10:00:00Z', 'commit', '--amend', '--no-edit');
  writeFileSync(join(repo, 'old.txt'), 'old\n');
  gitAt(repo, '2026-03-01T10:00:00Z', 'add', 'old.txt');
  gitAt(repo, '2026-03-01T10:00:00Z', 'commit', '-m', 'Old feature (#10)');
  writeFileSync(join(repo, 'recent.txt'), 'recent\n');
  gitAt(repo, '2026-09-20T10:00:00Z', 'add', 'recent.txt');
  gitAt(repo, '2026-09-20T10:00:00Z', 'commit', '-m', 'Recent feature (#20)');
  return { world, repo, store };
}

function captureHost(world: ReturnType<typeof makeWorld>, now: () => Date) {
  const stderr: string[] = [];
  return {
    stderr,
    host: {
      ...world.host,
      now,
      output(stream: 'stdout' | 'stderr', bytes: Uint8Array) {
        if (stream === 'stderr') stderr.push(Buffer.from(bytes).toString('utf8'));
        world.host.output(stream, bytes);
      },
    },
  };
}

test('observe defaults to a 90-day main-line window, names cut-off figures, and --all-history reads all', async (t) => {
  const { world, repo, store } = makeHistoryRepo(t);
  const { host, stderr } = captureHost(world, () => new Date('2026-10-01T12:00:00Z'));

  const exitDefault = await run(
    ['observe', '--repository', repo, '--main', MAIN, '--root', store],
    host,
  );
  assert.equal(exitDefault, EXIT.passed);
  const lineDefault = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
  assert.equal(lineDefault.deliveries, 1);
  const windowInfo = lineDefault.historyWindow as {
    since: string;
    truncated: boolean;
    cutOffFigures: string[];
  };
  assert.equal(windowInfo.truncated, true);
  assert.equal(windowInfo.since, '2026-07-03T12:00:00.000Z');
  assert.ok(windowInfo.cutOffFigures.includes('cost_per_checked_delivery'));
  assert.ok(windowInfo.cutOffFigures.includes('full_cost_per_successful_delivery'));
  const reportDefault = JSON.parse(
    readFileSync(join(store, lineDefault.reportJson as string), 'utf8'),
  ) as ObservationReport;
  assert.deepEqual(
    reportDefault.deliveries.map((item) => item.delivery),
    ['20'],
  );
  const markdownDefault = readFileSync(join(store, lineDefault.report as string), 'utf8');
  assert.match(markdownDefault, /history window cut-off:/u);
  assert.match(markdownDefault, /`--all-history`/u);
  assert.match(stderr.join(''), /2026-07-03/u);
  assert.match(stderr.join(''), /--all-history/u);

  const allHost = captureHost(world, () => new Date('2026-10-01T12:00:05Z')).host;
  const exitAll = await run(
    ['observe', '--repository', repo, '--main', MAIN, '--root', store, '--all-history'],
    allHost,
  );
  assert.equal(exitAll, EXIT.passed);
  const lineAll = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
  assert.equal(lineAll.deliveries, 2);
  assert.equal(lineAll.historyWindow, undefined);
  const reportAll = JSON.parse(
    readFileSync(join(store, lineAll.reportJson as string), 'utf8'),
  ) as ObservationReport;
  assert.deepEqual(
    reportAll.deliveries.map((item) => item.delivery),
    ['10', '20'],
  );
});

test('default window stretches back to the oldest open outcome recorded in the journal and surfaces in UI', async (t) => {
  const { world, repo, store } = makeHistoryRepo(t);
  const { host } = captureHost(world, () => new Date('2026-10-01T12:00:00Z'));

  // Emit an open span for delivery 10 from 2026-02-15 (earlier than both 90 days ago and the #10 merge).
  const emitExit = await run(
    [
      'observe',
      'emit',
      '--repository',
      repo,
      '--main',
      MAIN,
      '--root',
      store,
      '--kind',
      'time_span',
      '--delivery',
      '10',
      '--role',
      'author',
      '--span',
      'work-10',
      '--edge',
      'start',
      '--phase',
      'delivery',
      '--at',
      '2026-02-15T08:00:00Z',
    ],
    host,
  );
  assert.equal(emitExit, EXIT.passed);

  // First collection ingests the open span into the journal (window starts at 90 days since journal was empty).
  const firstExit = await run(
    ['observe', '--repository', repo, '--main', MAIN, '--root', store],
    host,
  );
  assert.equal(firstExit, EXIT.passed);

  // Second default collection sees the open outcome from 2026-02-15 in the journal and stretches the window back to include #10.
  const secondHost = captureHost(world, () => new Date('2026-10-01T12:01:00Z')).host;
  const secondExit = await run(
    ['observe', '--repository', repo, '--main', MAIN, '--root', store],
    secondHost,
  );
  assert.equal(secondExit, EXIT.passed);
  const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
  const windowInfo = line.historyWindow as { since: string; truncated: boolean };
  assert.equal(windowInfo.since, '2026-02-15T08:00:00.000Z');
  assert.equal(windowInfo.truncated, true);
  const report = JSON.parse(
    readFileSync(join(store, line.reportJson as string), 'utf8'),
  ) as ObservationReport;
  assert.deepEqual(report.deliveries.map((item) => item.delivery).sort(), ['10', '20']);

  // UI stored view carries the truncated window so the rendered page discloses the cut-off.
  const options = parseOptions(
    ['--repository', repo, '--main', MAIN, '--root', store],
    SOURCE_OPTIONS,
  );
  const opened = await (await observedProject(secondHost, options)).open();
  const view = await opened.stored();
  assert.ok(view !== null);
  const model = costModel(view);
  assert.deepEqual(model.historyWindow, { since: '2026-02-15T08:00:00.000Z', truncated: true });
  const html = renderPage({
    format: 'temrax-ui/1',
    generatedAt: '2026-10-01T12:01:00Z',
    project: { name: 'toy', github: null },
    journal: { state: 'stored', code: null, message: null, lastCollection: null },
    cost: model,
  });
  assert.match(html, /historyWindowNote/u);
  assert.match(html, /2026-02-15T08:00:00\.000Z/u);

  // `temrax ui --no-open --all-history` accepts `--all-history` cleanly.
  const uiExit = await run(
    ['ui', '--repository', repo, '--main', MAIN, '--root', store, '--no-open', '--all-history'],
    captureHost(world, () => new Date('2026-10-01T12:02:00Z')).host,
  );
  assert.equal(uiExit, EXIT.passed);
});
