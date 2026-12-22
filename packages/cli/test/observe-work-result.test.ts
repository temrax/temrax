import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test, { before, describe } from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import {
  collect as drain,
  createInbox,
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { readTelemetryRecord, routerResultSource } from '@temrax/telemetry';
import { run } from '../src/cli.ts';
import { workTimes } from '../src/observe.ts';
import { EXIT } from '../src/outcome.ts';
import { markJob } from '../src/session-mark.ts';
import { git, MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

// The example thread also has a rollout in this project. Its responses came at
// 04:00:05 and 04:00:09. Only the Git branch's last commit was squash-merged.
function workHistory(t: test.TestContext) {
  const world = makeWorld(t);
  const project = observed(world, {
    schemaVersion: 2,
    observation: { predicate: 'merged-router-approval' },
  });
  git(project.repository, null, 'branch', 'before-landing', 'main~1');
  const base = git(project.worktree, null, 'rev-parse', 'HEAD~2');
  const head = git(project.worktree, null, 'rev-parse', 'HEAD~1');
  return { world, project, base, head };
}

let history: ReturnType<typeof workHistory>;
before((t) => {
  assert.ok('after' in t);
  history = workHistory(t);
});

// Git's worktree registrations and the recorded client paths stay at their original
// locations. Each collection writes to its own root, with its own job markers and runs.
function setup(t: test.TestContext, source?: string) {
  const root = mkdtempSync(join(history.world.root, 'case-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const lines: string[] = [];
  const host = { ...history.world.host, home, write: (line: string) => lines.push(line) };
  const world = { root, home, host, lines };
  const project = { ...history.project, runs: join(root, 'runs') };
  if (source) cpSync(source, root, { recursive: true });
  else {
    cpSync(history.world.home, home, { recursive: true });
    cpSync(history.project.runs, project.runs, { recursive: true });
  }
  const file = new URL('../../telemetry/test/fixtures/router-work-result-v2.json', import.meta.url);
  const work = JSON.parse(readFileSync(file, 'utf8'));
  work.job = randomUUID();
  work.binding.base = history.base;
  work.binding.head = history.head;
  const review = JSON.parse(readFileSync(join(project.runs, 'approve', 'result.json'), 'utf8'));
  work.attempts[0].model = review.attempts[0].model;
  const priceRollout = () => {
    const file = join(
      world.home,
      '.codex',
      'sessions',
      '2030',
      '01',
      '02',
      'rollout-2030-01-02T04-00-00-toy.jsonl',
    );
    writeFileSync(
      file,
      // The main checkout has no delivery window. Only the bound work
      // conversation can assign these two priced responses to the delivery.
      readFileSync(file, 'utf8')
        .replaceAll('example-model-b', review.attempts[0].model)
        .replaceAll(JSON.stringify(project.worktree), JSON.stringify(project.repository)),
    );
  };
  const folder = join(project.runs, 'work');
  mkdirSync(folder, { recursive: true });
  const save = (prefix = '') =>
    writeFileSync(join(folder, 'result.json'), prefix + JSON.stringify(work));
  const marker = (
    name: 'started' | 'ended',
    second: number,
    { content = '', layout = 'v1' } = {},
  ) => {
    const directory = join(world.home, '.temrax', 'state', 'work', layout, 'jobs', work.job);
    mkdirSync(directory, { recursive: true });
    const path = join(directory, name);
    writeFileSync(path, content);
    const time = new Date(Date.UTC(2030, 0, 2, 4, 0, second));
    utimesSync(path, time, time);
    return path;
  };
  const collect = async (main = MAIN) => {
    const args = [
      'observe',
      '--repository',
      project.repository,
      '--root',
      root,
      '--main',
      main,
      '--delivery-pattern',
      PATTERN,
      '--router-results',
      project.runs,
    ];
    assert.equal(await run(args, world.host), EXIT.passed);
    const { reportJson, appended } = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(readFileSync(join(root, reportJson), 'utf8'));
    const gaps = report.gaps
      .filter((gap) => gap.adapter === 'router-work-result')
      .map((gap) => gap.key)
      .sort();
    return { appended, report, delivery: report.deliveries[0]!, gaps };
  };
  return { world, project, work, save, marker, collect, priceRollout };
}

test('a marked work file binds its invalid-record gap and supplies no work measurements', async (t) => {
  const { world, save, marker, collect } = setup(t);
  const before = await collect();
  marker('started', 0);
  marker('ended', 12);
  save('\uFEFF');
  const marked = await collect();
  assert.deepEqual(marked.gaps, ['source/invalid_record']);
  assert.deepEqual(marked.delivery.cost, before.delivery.cost);
  // The conversation's own file records a turn from second 1 to second 10. The job adds nothing.
  assert.equal(before.delivery.time.secondsByPhase.turn, 9);
  assert.deepEqual(marked.delivery.time, before.delivery.time);
  const layout = streamLayout(world.root, observationDefaults, 'operational');
  const journal = await readJournal(fileDestination(layout));
  const events = journal.entries
    .map(({ event }) => event)
    .filter((event) => event.source.adapter === 'router-work-result');
  assert.equal(events.length, 1);
  assert.equal(events[0]!.context.delivery, 'TOY.1');
  assert.equal(events[0]!.kind, 'gap');
  assert.equal((await collect()).appended, 0);
  save();
  const plain = await collect();
  assert.equal(plain.delivery.cost.valued, before.delivery.cost.valued + 1);
  assert.equal(plain.delivery.time.secondsByPhase.turn, 12);
  assert.deepEqual(plain.gaps, ['cost/missing_cost', 'source/invalid_record']);
  assert.equal((await collect()).appended, 0);
});

test('an earlier work head binds to the landing, charges one attempt beside the review and survives a reread', async (t) => {
  const { world, work, save, marker, collect } = setup(t);
  const before = await collect();
  save();
  marker('started', 0);
  marker('ended', 12);
  // The result does not say which configured role ran. Its mark does.
  markJob(
    world.host,
    createHash('sha256').update(`work-job\n${work.job}`).digest('hex'),
    'work-codex',
  );
  const { delivery, gaps, report } = await collect();
  assert.ok(delivery.process.roles?.some(({ role }) => role === 'work-codex'));
  assert.equal(delivery.delivery, 'TOY.1');
  assert.equal(delivery.time.secondsByPhase.turn, 12);
  assert.equal(delivery.cost.valued, before.delivery.cost.valued + 1);
  assert.deepEqual(delivery.costByPart.review, before.delivery.costByPart.review);
  // The attempt's recorded 4,100 micro-USD plus half a micro-USD of rounding.
  const nano = (amount: string | null) => BigInt(amount!.replace('.', ''));
  assert.equal(nano(delivery.cost.maxUsd) - nano(before.delivery.cost.maxUsd), 4_100_500n);
  assert.deepEqual(delivery.cost.gaps, {});
  assert.deepEqual(gaps, ['cost/missing_cost']);
  assert.equal(report.figures.unattributed.valued, 0);
  assert.ok(
    report.run!.sources.some(
      (source) => source.adapter === 'router-work-result' && source.read === 1,
    ),
  );
  const again = await collect();
  assert.equal(again.appended, 0);
  assert.deepEqual(again.delivery, delivery);
  assert.deepEqual(again.report.journal, report.journal);
});

test('only responses within this job are covered, and an unavailable attempt leaves the rollout intact', async (t) => {
  const { save, marker, collect, work } = setup(t);
  marker('started', 0);
  marker('ended', 7);
  work.attempts[0].usage = { inputTokens: 1000, outputTokens: 50 };
  work.attempts[0].apiEquivalentCostUsd = null;
  save();
  const first = await collect();
  assert.equal(first.delivery.cost.gaps.model_not_in_catalog, 1);
  // Seven seconds of the job, and the three of the conversation's own turn after it.
  assert.equal(first.delivery.time.secondsByPhase.turn, 7 + 3);
  work.job = randomUUID();
  work.attempts[0].usage = null;
  marker('started', 8);
  marker('ended', 11);
  save();
  const second = await collect();
  // The second job covers seconds 8 to 11, so only one second stands beside the two jobs.
  assert.equal(second.delivery.time.secondsByPhase.turn, 7 + 3 + 1);
  assert.equal(second.delivery.cost.gaps.model_not_in_catalog, 1);
  assert.equal(second.delivery.cost.valued, first.delivery.cost.valued);
  assert.ok(second.gaps.includes('usage/missing_usage'));
});

test('a conflicting delivery or an unresolved head is a gap and cannot claim another delivery', async (t) => {
  const { work, project, save, marker, collect } = setup(t);
  marker('started', 0);
  marker('ended', 12);
  const { delivery: before } = await collect();
  work.binding.delivery = 'TOY.2';
  save();
  const conflict = await collect();
  assert.deepEqual(conflict.gaps, ['attribution/missing_source']);
  assert.deepEqual(conflict.delivery, before);
  work.binding.head = project.open;
  save();
  const pending = await collect();
  assert.equal(pending.report.run!.routerResultsAwaitingBinding, 2);
  assert.deepEqual(pending.gaps, ['attribution/missing_source']);
  assert.deepEqual(pending.delivery, before);
});

test('a missing binding is disclosed until Git records the landing', async (t) => {
  const { save, marker, collect } = setup(t);
  save();
  marker('started', 0);
  marker('ended', 12);
  const pending = await collect('refs/heads/before-landing');
  assert.deepEqual(pending.gaps, ['attribution/missing_source']);
  assert.equal(pending.report.deliveries.length, 0);
  assert.equal(pending.report.figures.unattributed.valued, 2);
  const landed = await collect();
  assert.deepEqual(landed.gaps, ['cost/missing_cost']);
  assert.equal(landed.delivery.cost.valued, 4);
  assert.equal(landed.delivery.time.secondsByPhase.turn, 12);
  assert.equal(landed.report.figures.unattributed.valued, 0);
  assert.equal((await collect()).appended, 0);
});

test('only the old version gap for the same result bytes retires, including on journal replay', async (t) => {
  const { world, project, work, save, marker, collect } = setup(t);
  const root = world.root;
  const settings = observationDefaults;
  const stream = 'operational';
  const destination = fileDestination(streamLayout(root, settings, stream));
  const inbox = createInbox({ root, settings });
  const gapCount = (report: ObservationReport) =>
    report.gaps.find(
      (gap) => gap.adapter === 'router-result' && gap.key === 'source/unknown_format_version',
    )?.records;
  // The toy project already contains one unrelated legacy result.
  const baseline = await collect();
  assert.equal(gapCount(baseline.report), 1);
  const formatted = JSON.stringify(work, null, 2);
  for (const text of [
    JSON.stringify(work),
    formatted,
    JSON.stringify({ ...work, job: randomUUID() }),
  ]) {
    const [old] = readTelemetryRecord(
      routerResultSource,
      {
        bytes: new TextEncoder().encode(text),
      },
      { stream, observedAt: baseline.report.observedAt, context: {} },
    );
    assert.equal(inbox.emit(JSON.parse(old!)).status, 'written');
  }
  assert.equal((await drain({ root, settings, stream, destination })).appended, 3);
  const previous = (await readJournal(destination)).entries;
  assert.equal(gapCount((await collect()).report), 4);
  save();
  marker('started', 0);
  marker('ended', 12);
  const current = await collect();
  assert.equal(gapCount(current.report), 3);
  assert.deepEqual(current.gaps, ['cost/missing_cost']);
  assert.equal(current.report.journal.conflictingEventIds, 0);
  assert.equal((await collect()).appended, 0);
  const file = join(project.runs, 'work', 'result.json');
  // A second old gap belongs to a different spelling of the very same job.
  writeFileSync(file, formatted);
  const second = await collect();
  assert.equal(gapCount(second.report), 2);
  assert.deepEqual(second.delivery, current.delivery);
  assert.equal((await collect()).appended, 0);
  writeFileSync(file, formatted + '\n');
  assert.equal((await collect()).appended, 0);
  unlinkSync(file);
  const replay = await collect();
  assert.equal(gapCount(replay.report), 2);
  assert.deepEqual(replay.report.figures, second.report.figures);
  assert.deepEqual((await readJournal(destination)).entries.slice(0, previous.length), previous);
});

test('an unknown job layout leaves the author usage and cost intact with a time gap', async (t) => {
  const { world, save, marker, collect } = setup(t);
  save();
  marker('started', 0, { layout: 'v99' });
  marker('ended', 12, { layout: 'v99' });
  const { delivery, gaps } = await collect();
  assert.deepEqual(gaps, ['cost/missing_cost', 'time/missing_time']);
  // The conversation's own file still times its turn.
  assert.equal(delivery.time.secondsByPhase.turn, 9);
  assert.equal(delivery.cost.valued, 4);

  const layout = streamLayout(world.root, observationDefaults, 'operational');
  const journal = await readJournal(fileDestination(layout));
  const events = journal.entries
    .map((entry) => entry.event)
    .filter((event) => event.source.adapter === 'router-work-result');
  assert.ok(
    events.every((event) => event.context.delivery === 'TOY.1' && event.context.role === 'author'),
  );
  const usage = events.find((event) => event.kind === 'usage');
  assert.equal(usage?.payload.tokens.input, 2500);
  assert.equal(usage?.payload.tokens.output, 90);
  const cost = events.find((event) => event.kind === 'cost');
  assert.equal(cost?.payload.amountUsd, 0.0041);
  assert.ok(!events.some((event) => event.kind === 'time_span'));
});

test('the marker reader accepts only a UUID as a single job directory name', (t) => {
  const { world, work, marker } = setup(t);
  const jobs = dirname(dirname(marker('started', 0)));
  marker('ended', 12);
  const valid = workTimes(world.host, work.job);
  assert.ok(valid && valid.ended - valid.started === 12000);
  // A separator is refused by the result schema too. Exercise the path check independently.
  const outside = join(world.root, 'outside');
  for (const job of [
    'nested/job',
    'nested\\job',
    '..',
    'example..job',
    'example-job',
    relative(jobs, outside),
  ]) {
    work.job = job;
    marker('started', 0);
    marker('ended', 12);
    assert.equal(workTimes(world.host, job), null, job);
  }
});

type AttemptState = 'priced' | 'unpriced' | 'missing usage';

// The clock cases start from the same priced rollout and its first journal.
let pricedRoot: string;
let baseline: Reading;
before(async (t) => {
  assert.ok('after' in t);
  const priced = setup(t);
  priced.priceRollout();
  pricedRoot = priced.world.root;
  baseline = await priced.collect();
});

function pricedResponses(t: test.TestContext, state: AttemptState, source?: string) {
  const scenario = setup(t, source);
  if (!source) scenario.priceRollout();
  const attempt = scenario.work.attempts[0];
  if (state !== 'priced') {
    attempt.apiEquivalentCostUsd = null;
    attempt.priceCatalog = null;
    if (state === 'unpriced') attempt.model = 'example-unpriced';
    else attempt.usage = null;
  }
  return scenario;
}

const faults = [
  'missing',
  'nonempty',
  'reversed',
  'hard link',
  'linked directory',
  'unknown layout',
  'non-UUID',
  'embedded dots',
  ...(process.platform === 'win32' ? [] : ['symbolic link']),
];
describe('rollout clocks', { concurrency: 3 }, () => {
  for (const state of ['priced', 'unpriced', 'missing usage'] as const) clockCases(state);
});

function clockCases(state: AttemptState) {
  const gaps = state === 'priced' ? ['cost/missing_cost'] : ['cost/missing_price'];
  if (state === 'missing usage') gaps.push('usage/missing_usage');
  for (const fault of faults) {
    test(`rollout costs stay on the delivery (attempt: ${state}, clock: ${fault})`, async (t) => {
      const { world, work, save, marker, collect } = pricedResponses(t, state, pricedRoot);
      assert.equal(baseline.report.figures.unattributed.valued, 2);
      const uuid = work.job;
      if (fault === 'non-UUID') work.job = 'example-job';
      if (fault === 'embedded dots') work.job = 'example..job';
      save();
      const layout = fault === 'unknown layout' ? 'v99' : 'v1';
      const start = marker('started', 0, { layout });
      const end = marker('ended', fault === 'reversed' ? -1 : 12, {
        layout,
        content: fault === 'nonempty' ? 'not empty' : '',
      });
      const outside = join(world.root, 'outside');
      if (fault === 'missing') unlinkSync(end);
      if (fault === 'hard link') linkSync(end, outside);
      if (fault === 'symbolic link') {
        renameSync(end, outside);
        symlinkSync(outside, end);
      }
      if (fault === 'linked directory') {
        renameSync(dirname(start), outside);
        symlinkSync(outside, dirname(start), 'junction');
      }
      const missing = await collect();
      assert.equal(workTimes(world.host, work.job), null);
      assert.deepEqual(missing.gaps, [...gaps, 'time/missing_time'].sort());
      assert.equal(missing.delivery.time.secondsByPhase.turn, undefined);
      assert.equal((await collect()).appended, 0);

      if (fault === 'linked directory') renameSync(dirname(start), join(world.root, 'unused-link'));
      if (fault === 'symbolic link' || fault === 'hard link') unlinkSync(end);
      if (work.job !== uuid) {
        // A different job needs its own journal for the valid twin.
        const twin = pricedResponses(t, state);
        twin.save();
        twin.marker('started', 0);
        twin.marker('ended', 12);
        assertSameCost(missing, await twin.collect(), baseline, state);
        return;
      }
      marker('started', 0);
      marker('ended', 12);
      const complete = await collect();
      assert.equal(complete.appended, 2);
      assertSameCost(missing, complete, baseline, state);
    });
  }
}

type Reading = Awaited<ReturnType<ReturnType<typeof setup>['collect']>>;

function assertSameCost(
  missing: Reading,
  complete: Reading,
  baseline: Reading,
  state: AttemptState,
) {
  assert.equal(complete.delivery.time.secondsByPhase.turn, 12);
  assert.deepEqual(
    complete.gaps,
    missing.gaps.filter((gap) => gap !== 'time/missing_time'),
  );
  assert.equal(
    complete.delivery.cost.valued,
    baseline.delivery.cost.valued + (state === 'priced' ? 1 : 2),
  );
  if (state !== 'priced') {
    const nano = (amount: string | null) => BigInt(amount!.replace('.', ''));
    assert.equal(
      nano(complete.delivery.cost.maxUsd),
      nano(baseline.delivery.cost.maxUsd) + nano(baseline.report.figures.unattributed.maxUsd),
    );
  }
  assert.equal(complete.report.figures.unattributed.valued, 0);
  assert.equal(missing.delivery.delivery, complete.delivery.delivery);
  assert.deepEqual(missing.delivery.cost, complete.delivery.cost);
  assert.deepEqual(missing.delivery.costByPart, complete.delivery.costByPart);
  const expected = complete.report.figures;
  const actual = missing.report.figures;
  assert.deepEqual(actual.unattributed, expected.unattributed);
  for (const key of ['costPerCheckedDelivery', 'fullCostPerSuccessfulDelivery'] as const) {
    assert.deepEqual(actual[key].total, expected[key].total);
    assert.deepEqual(actual[key].perDelivery, expected[key].perDelivery);
  }
}
