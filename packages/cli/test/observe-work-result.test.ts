import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { observationDefaults } from '@temrax/core/observation';
import {
  fileDestination,
  readJournal,
  streamLayout,
  type ObservationReport,
} from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

// The example thread also has a rollout in this project. Its responses came at
// 04:00:05 and 04:00:09. Only the Git branch's last commit was squash-merged.
function setup(t: test.TestContext) {
  const world = makeWorld(t);
  const project = observed(world, {
    schemaVersion: 2,
    observation: { predicate: 'merged-router-approval' },
  });
  const file = new URL('../../telemetry/test/fixtures/router-work-result-v2.json', import.meta.url);
  const work = JSON.parse(readFileSync(file, 'utf8'));
  work.job = randomUUID();
  work.binding.base = git(project.worktree, null, 'rev-parse', 'HEAD~2');
  work.binding.head = git(project.worktree, null, 'rev-parse', 'HEAD~1');
  const review = JSON.parse(readFileSync(join(project.runs, 'approve', 'result.json'), 'utf8'));
  work.attempts[0].model = review.attempts[0].model;
  const folder = join(project.runs, 'work');
  mkdirSync(folder);
  const save = () => writeFileSync(join(folder, 'result.json'), JSON.stringify(work));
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
  };
  const collect = async (main = MAIN) => {
    const args = [
      'observe',
      '--repository',
      project.repository,
      '--main',
      main,
      '--delivery-pattern',
      PATTERN,
      '--router-results',
      project.runs,
    ];
    assert.equal(await run(args, world.host), EXIT.passed);
    const { reportJson, appended } = JSON.parse(world.lines.at(-1)!);
    const report: ObservationReport = JSON.parse(
      readFileSync(join(project.repository, reportJson), 'utf8'),
    );
    const gaps = report.gaps
      .filter((gap) => gap.adapter === 'router-work-result')
      .map((gap) => gap.key)
      .sort();
    return { appended, report, delivery: report.deliveries[0]!, gaps };
  };
  return { project, work, save, marker, collect };
}

test('an earlier work head binds to the landing, charges one attempt beside the review and survives a reread', async (t) => {
  const { save, marker, collect } = setup(t);
  const before = await collect();
  save();
  marker('started', 0);
  marker('ended', 12);
  const { delivery, gaps, report } = await collect();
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
  assert.equal(first.delivery.time.secondsByPhase.turn, 7);
  work.job = randomUUID();
  work.attempts[0].usage = null;
  marker('started', 8);
  marker('ended', 11);
  save();
  const second = await collect();
  assert.equal(second.delivery.time.secondsByPhase.turn, 10);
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
  const { project, save, marker, collect } = setup(t);
  git(project.repository, null, 'branch', 'before-landing', 'main~1');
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

test('an unknown job layout leaves the author usage and cost intact with a time gap', async (t) => {
  const { project, save, marker, collect } = setup(t);
  save();
  marker('started', 0, { layout: 'v99' });
  marker('ended', 12, { layout: 'v99' });
  const { delivery, gaps } = await collect();
  assert.deepEqual(gaps, ['cost/missing_cost', 'time/missing_time']);
  assert.equal(delivery.time.secondsByPhase.turn, undefined);
  assert.equal(delivery.cost.valued, 4);

  const layout = streamLayout(project.repository, observationDefaults, 'operational');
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

test('missing or nonempty markers leave measured cost intact, a later complete pair resolves the time gap', async (t) => {
  const { work, save, marker, collect } = setup(t);
  work.conversation = 'another-thread';
  save();
  marker('started', 0);
  const missing = await collect();
  assert.equal(missing.delivery.cost.valued, 4);
  assert.deepEqual(missing.gaps, ['cost/missing_cost', 'time/missing_time']);
  assert.equal(missing.delivery.time.secondsByPhase.turn, undefined);
  marker('ended', 12, { content: 'not empty' });
  assert.equal((await collect()).appended, 0);
  marker('ended', 12);
  const complete = await collect();
  assert.equal(complete.appended, 2);
  assert.equal(complete.delivery.time.secondsByPhase.turn, 12);
  assert.deepEqual(complete.gaps, ['cost/missing_cost']);
  assert.deepEqual(complete.delivery.cost, missing.delivery.cost);
});
