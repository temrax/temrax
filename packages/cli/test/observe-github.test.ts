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

function project(t: TestContext, schemaVersion = 2) {
  const world = makeWorld(t);
  const { repository: root, runs } = observed(world, {
    schemaVersion,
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

test('a slow process history leaves gaps while collection and the platform report finish', async (t) => {
  const { observe } = project(t);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => (elapsed += 6000));
  const { delivery } = await observe();
  const { process } = delivery;
  assert.equal(process.readyToMergeSeconds, 1440);
  assert.equal(process.size, null);
  assert.equal(process.gaps.size, 'git_size_unavailable');
  for (const key of ['atStart', 'atMerge'] as const) {
    assert.equal(process[key], null);
    assert.equal(process.gaps[key], 'process_state_unavailable');
  }
});

test('the registered source measures 24 ready minutes and the wait for CI only once', async (t) => {
  const { world, root, commit, calls, observe } = project(t, 5);
  const refused = await run(['observe', '--repository', root, ...options, '--ci', 'none'], {
    ...world.host,
    github: () => assert.fail('no GitHub read before the CI check'),
  });
  assert.equal(refused, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'ci_unavailable');
  const local = await observe(['--ci', 'none', '--report-version', '3']);
  assert.equal(local.report.format, 'temrax-observation-report/3');
  assert.equal(calls.length, 0);
  assert.ok(!local.report.run!.sources.some((item) => item.adapter === adapter));
  const { delivery, report, gaps } = await observe([], {
    TEMRAX_OBS_OBSERVATION_GITHUB_REPOSITORY: repository,
  });
  assert.equal(report.format, 'temrax-observation-report/4');
  assert.deepEqual(delivery.process.size, { files: 2, additions: 2, deletions: 0 });
  assert.equal(delivery.process.atMerge?.commit, commit);
  // The initial commit has a committer date and no recorded landing.
  assert.equal(delivery.process.atStart, null);
  assert.equal(delivery.process.gaps.atStart, 'landing_time_unknown');
  assert.equal(delivery.process.readyToMergeSeconds, 1440);
  assert.equal(delivery.process.aboveTarget, false);
  assert.equal(delivery.process.ciSeconds, null);
  assert.equal(delivery.process.gaps.ciSeconds, 'ci_estimated_only');
  assert.equal(calls.length, 3);
  assert.deepEqual(gaps, []);
  assert.equal(report.run!.sources.find((item) => item.adapter === adapter)!.read, 3);
  const phases = delivery.time.secondsByPhase;
  assert.equal(phases.opened_to_merge, 44 * 60);
  assert.equal(phases.ready_to_merge! / 60, 24);
  assert.equal(phases.queue, (2 + 10) * 60);
  assert.equal(phases.ci, undefined);
  assert.equal(phases.ci_estimated, (5 + 8) * 60);
  // Only the two measured queue stays contribute to waiting when both run ends are estimates.
  assert.equal(delivery.time.waitSecondsByReason.ci, (2 + 10) * 60);
  assert.equal(delivery.time.openSpans, local.delivery.time.openSpans);
  assert.equal(delivery.state, local.delivery.state);
  assert.deepEqual(delivery.cost, local.delivery.cost);
  assert.equal(delivery.time.secondsByPhase.delivery, local.delivery.time.secondsByPhase.delivery);

  const again = await observe([
    ...options,
    '--github-pull-request',
    '11',
    '--ci',
    'github-actions',
  ]);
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
  assert.match(journal, /"kind":"session_place"/u);
  assert.match(journal, /"primary":false/u);
  assert.doesNotMatch(journal, /"primary":true/u);
  assert.equal(journal.match(/"phase":"ci_estimated"/gu)?.length, 4);
  assert.doesNotMatch(journal, /"phase":"ci"/u);
  assert.doesNotMatch(
    journal,
    /Invented workflow title|Invented group title|gh-readonly-queue|toy-owner|toy-repo|4700000000[12]/u,
  );
});

test('the CLI keeps version 2 JSON and Markdown available to previous readers', async (t) => {
  const { root, observe } = project(t);
  const current = await observe();
  const legacy = await observe([...options, '--report-version', '2']);
  assert.equal(legacy.report.format, 'temrax-observation-report/2');
  const { process: _process, costByPart, costShares, ...previous } = current.delivery;
  const { architect: _architect, worker: _worker, ...amounts } = costByPart;
  const { architect: _architectShare, worker: _workerShare, ...shares } = costShares;
  assert.deepEqual(legacy.delivery, { ...previous, costByPart: amounts, costShares: shares });
  assert.deepEqual(legacy.report.figures, current.report.figures);
  const text = (path: string) => readFileSync(join(root, path), 'utf8');
  assert.match(text(current.line.report), /Ready to merge 1440 s/u);
  assert.doesNotMatch(text(legacy.line.report), /## `process`|Ready to merge/u);
  for (const item of [current.line.report, current.line.reportJson]) {
    for (const hidden of [root, SESSION_CANARY, PROMPT_CANARY, 'one.txt', 'claim.txt'])
      assert.ok(!text(item).includes(hidden));
  }
});

test('an explicit completion measures CI even when the last update was later', async (t) => {
  const { answers, observe } = project(t);
  // Twin of the listed attempt above with a separately supplied completion timestamp.
  answers.ci.workflow_runs[0].completed_at = '2030-01-02T01:24:00Z';
  const { delivery, gaps } = await observe();
  assert.deepEqual(gaps, []);
  assert.equal(delivery.time.secondsByPhase.ci, 4 * 60);
  assert.equal(delivery.process.ciSeconds, 4 * 60);
  assert.equal(delivery.process.gaps.ciSeconds, 'ci_partly_estimated');
  assert.equal(delivery.time.secondsByPhase.ci_estimated, 8 * 60);
  assert.equal(delivery.time.waitSecondsByReason.ci, (4 + 2 + 10) * 60);
});

test('later measured completions supersede estimates of the same workflow attempts', async (t) => {
  const { answers, observe } = project(t);
  assert.equal((await observe()).delivery.process.gaps.ciSeconds, 'ci_estimated_only');
  answers.ci.workflow_runs[0].completed_at = '2030-01-02T01:24:00Z';
  answers.group.workflow_runs[0].completed_at = '2030-01-02T01:41:00Z';
  const { delivery } = await observe();
  assert.equal(delivery.process.ciSeconds, (4 + 6) * 60);
  assert.equal(delivery.process.gaps.ciSeconds, undefined);
  assert.equal(delivery.time.secondsByPhase.ci_estimated, (5 + 8) * 60);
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
  assert.equal(delivery.process.readyToMergeSeconds, null);
  assert.equal(delivery.process.aboveTarget, null);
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
  assert.equal(delivery.time.secondsByPhase.ci_estimated, 5 * 60);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/invalid_record', records: 1 }]);
});

test('one unbound run leaves both bound runs and the group estimate in the report', async (t) => {
  const { answers, observe } = project(t);
  const run = answers.ci.workflow_runs[0];
  answers.ci.total_count = 3;
  answers.ci.workflow_runs.push(
    { ...run, id: 47000000003, pull_requests: [] },
    { ...run, id: 47000000004, completed_at: '2030-01-02T01:23:00Z' },
  );
  const { delivery, gaps } = await observe();
  assert.equal(delivery.time.secondsByPhase.ci, 3 * 60);
  assert.equal(delivery.time.secondsByPhase.ci_estimated, (5 + 8) * 60);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/invalid_record', records: 1 }]);
});

test('an outage during an Actions call stops the source and keeps the landing', async (t) => {
  const { answers, observe, calls } = project(t);
  answers.ci = null;
  const { delivery, gaps } = await observe();
  assert.equal(calls.length, 2);
  assert.equal(delivery.time.secondsByPhase.ready_to_merge, 24 * 60);
  assert.equal(delivery.time.secondsByPhase.ci, undefined);
  assert.equal(delivery.time.secondsByPhase.ci_estimated, undefined);
  assert.deepEqual(gaps, [{ id: 'source_gap', adapter, key: 'source/missing_source', records: 1 }]);
});

test('a malformed repository from the option or the host refuses the source before any call', async (t) => {
  const { calls, observe } = project(t);
  const local = await observe([]);
  for (const result of [
    await observe(['--github-repository', 'invalid']),
    await observe([], { TEMRAX_OBS_OBSERVATION_GITHUB_REPOSITORY: 'toy-owner/..' }),
  ]) {
    assert.deepEqual(result.gaps, [{ id: 'source_refused', adapter, records: 1 }]);
    assert.equal(result.line.appended, 0);
    assert.deepEqual(result.delivery, local.delivery);
  }
  assert.equal(calls.length, 0);
});

test('a number outside the local deliveries cannot trigger a platform read', async (t) => {
  const { calls, observe } = project(t);
  const { gaps } = await observe([...options, '--github-pull-request', '12']);
  assert.equal(calls.length, 0);
  assert.deepEqual(gaps, [{ id: 'source_refused', adapter, records: 1 }]);
});
