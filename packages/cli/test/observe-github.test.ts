// The full collection, including the local inbox and journal. GitHub is a port answered from
// recorded JSON. No GitHub executable, network, token or running router is needed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GhRunner } from '@temrax/ci-github-actions';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git, MAIN, observed, PATTERN, PROMPT_CANARY, SESSION_CANARY } from './support/observed.ts';
import { makeWorld } from './support/world.ts';

const repository = 'toy-owner/toy-repo';
const options = ['--github-repository', repository];
const adapter = 'github-pull';

function project(t: TestContext) {
  const world = makeWorld(t);
  const { repository: root, runs } = observed(world, {
    schemaVersion: 2,
    observation: { predicate: 'merged-router-approval' },
  });
  const commit = git(root, null, 'rev-parse', MAIN);
  const answers = JSON.parse(
    readFileSync(
      new URL('../../ci-github-actions/test/fixtures/pull-facts.json', import.meta.url),
      'utf8',
    ).replaceAll('b'.repeat(40), commit),
  );
  const calls: { args: readonly string[]; input: Uint8Array | null }[] = [];
  const runner: GhRunner = {
    async run(args, input) {
      calls.push({ args, input });
      const response =
        args[1] === 'graphql'
          ? answers.timeline
          : args.at(-1)!.includes('event=pull_request')
            ? answers.ci
            : answers.group;
      if (response === null) return { exit: 1, stdout: new Uint8Array() };
      if (response instanceof Error) throw response;
      return { exit: 0, stdout: new TextEncoder().encode(JSON.stringify(response)) };
    },
  };
  async function observe(extra = options, environment = {}) {
    const exit = await run(
      [
        'observe',
        '--repository',
        root,
        '--main',
        MAIN,
        '--delivery-pattern',
        PATTERN,
        '--router-results',
        runs,
        ...extra,
      ],
      {
        ...world.host,
        environment: { ...world.host.environment, ...environment },
        github: () => runner,
      },
    );
    const line = JSON.parse(world.lines.at(-1)!);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.equal(line.collect, 'collected');
    const report: ObservationReport = JSON.parse(readFileSync(join(root, line.reportJson), 'utf8'));
    const delivery = report.deliveries.find((item) => item.delivery === 'TOY.1')!;
    const gaps = report.gaps.filter((gap) => gap.adapter === adapter);
    return { line, report, delivery, gaps };
  }
  return { world, root, commit, calls, answers, observe };
}

test('the registered source measures 24 ready minutes and the wait for CI only once', async (t) => {
  const { world, root, commit, calls, observe } = project(t);
  const local = await observe([]);
  assert.equal(calls.length, 0);
  assert.ok(!local.report.run!.sources.some((item) => item.adapter === adapter));
  const { delivery, report, gaps } = await observe([], {
    TEMRAX_OBS_OBSERVATION_GITHUB_REPOSITORY: repository,
  });
  assert.equal(calls.length, 3);
  assert.deepEqual(gaps, []);
  assert.equal(report.run!.sources.find((item) => item.adapter === adapter)!.read, 3);
  const phases = delivery.time.secondsByPhase;
  assert.equal(phases.opened_to_merge, 44 * 60);
  assert.equal(phases.ready_to_merge! / 60, 24);
  assert.equal(phases.queue, (2 + 10) * 60);
  assert.equal(phases.ci, (5 + 8) * 60);
  // The eight-minute group run falls entirely inside the second queue stay.
  assert.equal(delivery.time.waitSecondsByReason.ci, (5 + 2 + 10) * 60);
  assert.equal(delivery.time.openSpans, local.delivery.time.openSpans);
  assert.equal(delivery.state, local.delivery.state);
  assert.deepEqual(delivery.cost, local.delivery.cost);
  assert.equal(delivery.time.secondsByPhase.delivery, local.delivery.time.secondsByPhase.delivery);

  const again = await observe([...options, '--github-pull-request', '11']);
  assert.equal(again.line.appended, 0);
  assert.deepEqual(again.delivery, delivery);
  const outgoing = JSON.stringify(calls);
  for (const { input } of calls) assert.equal(input, null);
  for (const value of [
    'TOY.1',
    world.root,
    SESSION_CANARY,
    PROMPT_CANARY,
    'journal',
    'observedAt',
    'eventId',
  ])
    assert.ok(!outgoing.includes(value), value);
  const journal = world
    .listing(join(root, '.temrax', 'observation', 'operational', 'journal'))
    .map((name) =>
      readFileSync(join(root, '.temrax', 'observation', 'operational', 'journal', name), 'utf8'),
    )
    .join('');
  assert.ok(journal.includes(commit));
  assert.doesNotMatch(
    journal,
    /Invented workflow title|Invented group title|gh-readonly-queue|toy-owner|toy-repo|4700000000[12]/u,
  );
});

test('a draft at merge has an opening and a merge, but no ready duration', async (t) => {
  const { answers, calls, observe } = project(t);
  const pull = answers.timeline.data.repository.pullRequest;
  pull.isDraft = true;
  pull.timelineItems.nodes = [];
  const { delivery, gaps } = await observe();
  assert.equal(calls.length, 2);
  assert.equal(delivery.time.secondsByPhase.opened_to_merge, 44 * 60);
  assert.equal(delivery.time.secondsByPhase.ready_to_merge, undefined);
  assert.equal(delivery.time.secondsByPhase.queue, undefined);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'time/missing_time', records: 1 }]);
});

for (const [failure, answer] of [
  ['offline', new Error('no network')],
  ['no token', null],
] as const)
  test(`${failure} gives one source gap and leaves the local run intact`, async (t) => {
    const { answers, calls, observe } = project(t);
    const local = await observe([]);
    answers.timeline = answer;
    const { delivery, gaps, line } = await observe();
    assert.equal(calls.length, 1);
    assert.equal(line.appended, 1);
    assert.deepEqual(gaps, [
      { id: 'source_gap', adapter, key: 'source/missing_source', records: 1 },
    ]);
    assert.deepEqual(delivery.time, local.delivery.time);
    assert.deepEqual(delivery.cost, local.delivery.cost);
    assert.equal(delivery.state, local.delivery.state);
    assert.equal((await observe()).line.appended, 0);
  });

test('a partial workflow answer gives a gap and leaves the timeline intact', async (t) => {
  const { answers, observe } = project(t);
  answers.group.total_count = 101;
  const { delivery, gaps } = await observe();
  assert.equal(delivery.time.secondsByPhase.ready_to_merge, 24 * 60);
  assert.equal(delivery.time.secondsByPhase.ci, 5 * 60);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/invalid_record', records: 1 }]);
});

test('an unbound pull request run leaves the group run measurable', async (t) => {
  const { answers, observe } = project(t);
  answers.ci.workflow_runs[0].pull_requests = [];
  const { delivery, gaps } = await observe();
  assert.equal(delivery.time.secondsByPhase.ci, 8 * 60);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/invalid_record', records: 1 }]);
});

test('an outage during an Actions call stops the source and keeps the landing', async (t) => {
  const { answers, observe, calls } = project(t);
  answers.ci = null;
  const { delivery, gaps } = await observe();
  assert.equal(calls.length, 2);
  assert.equal(delivery.time.secondsByPhase.ready_to_merge, 24 * 60);
  assert.equal(delivery.time.secondsByPhase.ci, undefined);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/missing_source', records: 1 }]);
});

test('a number outside the local deliveries cannot trigger a platform read', async (t) => {
  const { calls, observe } = project(t);
  const { gaps } = await observe([...options, '--github-pull-request', '12']);
  assert.equal(calls.length, 0);
  assert.deepEqual(gaps, [{ id: 'source_refused', adapter, records: 1 }]);
});
