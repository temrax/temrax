// The full collection, including the local inbox and journal. GitHub is a port answered from
// recorded JSON. No GitHub executable, network, token or running router is needed.
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { readTeamEntry, readTeamReport, type TimingReport } from '@temrax/schema/observer-event';
import { mergedPull, store as storeRounds } from './support/timing-pull.ts';
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GhRunner } from '@temrax/ci-github-actions';
import type { ObservationReport } from '@temrax/observer';
import { groupTimes } from '../src/observe-timing.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { markCaller } from '../src/session-mark.ts';
import { git, MAIN, observed, PATTERN, PROMPT_CANARY, SESSION_CANARY } from './support/observed.ts';
import { makeWorld, MODEL } from './support/world.ts';

const repository = 'toy-owner/toy-repo';
const options = ['--github-repository', repository];
const adapter = 'github-pull';

function project(t: TestContext, schemaVersion = 2, githubHost?: string) {
  const world = makeWorld(t);
  const {
    repository: root,
    store,
    runs,
    merged,
  } = observed(world, {
    schemaVersion,
    ...(githubHost ? { githubHost } : {}),
    observation: { predicate: 'merged-router-approval' },
  });
  if (githubHost)
    git(root, null, 'remote', 'add', 'origin', 'git@' + githubHost + ':' + repository + '.git');
  const commit = git(root, null, 'rev-parse', MAIN);
  const answers = JSON.parse(
    readFileSync(
      new URL('../../ci-github-actions/test/fixtures/pull-facts.json', import.meta.url),
      'utf8',
    ).replaceAll('b'.repeat(40), commit),
  );
  const vcs = mergedPull(
    answers.timeline.data.repository.pullRequest.headRefOid,
    git(root, null, 'rev-parse', MAIN + '^'),
  );
  /** The one job of a run, when the test gives its end. */
  const jobs = (path: string) => {
    const run = /runs\/(\d+)\/attempts\/\d+\/jobs/u.exec(path)?.[1];
    const end = run && answers.jobs?.[run];
    return end
      ? {
          total_count: 1,
          jobs: [{ run_id: Number(run), conclusion: 'success', completed_at: end }],
        }
      : undefined;
  };
  const calls: { args: readonly string[]; input: Uint8Array | null }[] = [];
  const runner: GhRunner = {
    async run(args, input) {
      calls.push({ args, input });
      const response =
        args[1] === 'graphql'
          ? args.some((arg) => arg.includes('baseRefName'))
            ? vcs
            : answers.timeline
          : (jobs(args.at(-1)!) ??
            (args.at(-1)!.includes('event=pull_request') ? answers.ci : answers.group));
      if (response === null) return { exit: 1, stdout: new Uint8Array() };
      if (response instanceof Error) throw response;
      return { exit: 0, stdout: new TextEncoder().encode(JSON.stringify(response)) };
    },
  };
  async function observe(extra = options, environment = {}, main = MAIN) {
    const exit = await run(
      [
        'observe',
        '--repository',
        root,
        '--root',
        store,
        '--main',
        main,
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
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const delivery = report.deliveries.find((item) => item.delivery === 'TOY.1')!;
    const gaps = report.gaps.filter((gap) => gap.adapter === adapter);
    return { line, report, delivery, gaps };
  }
  return { world, root, store, commit, calls, answers, vcs, observe, merged };
}

test('Enterprise observation names the pinned host on both queries and every Actions request', async (t) => {
  const host = 'source.example.org';
  const { observe, calls, world, root } = project(t, 10, host);
  const { gaps, delivery } = await observe();
  assert.deepEqual(gaps, []);
  assert.equal(delivery.process.readyToMergeSeconds, 1440);
  assert.equal(calls.length, 7);
  assert.equal(calls.filter(({ args }) => args[1] === 'graphql').length, 2);
  for (const { args } of calls) {
    assert.equal(args.filter((arg) => arg === '--hostname').length, 1);
    assert.equal(args[args.indexOf('--hostname') + 1], host);
  }
  assert.equal(
    await run(['ui', '--repository', root, '--main', MAIN, '--no-open'], world.host),
    EXIT.passed,
  );
  const page = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const data = JSON.parse(/id="data">([^<]+)/u.exec(page)![1]!);
  assert.equal(data.project.githubHost, host);
  assert.equal(data.project.github, repository);
  assert.equal(calls.length, 7);
  assert.equal((await observe()).line.appended, 0);
});

test('observe --fetch uses the pinned origin and drops the ambient host for Git', async (t) => {
  const host = 'source.example.org';
  const { observe, root, commit } = project(t, 10, host);
  const main = 'refs/remotes/origin/main';
  git(root, null, 'update-ref', main, commit);
  const previous = process.env.GH_HOST;
  const spawn = childProcess.spawn;
  const fetches: { destination: string | undefined; override: boolean }[] = [];
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previous;
  });
  process.env.GH_HOST = 'other.example.org';
  childProcess.spawn = new Proxy(spawn, {
    apply(fn, self, args) {
      const argv = args[1] as string[];
      if (!Array.isArray(argv) || !argv.includes('fetch')) return Reflect.apply(fn, self, args);
      fetches.push({
        destination: argv
          .find((arg) => arg.startsWith('remote.') && arg.includes('.url='))
          ?.split('=')[1],
        override: 'GH_HOST' in args[2].env,
      });
      // Exercise the real collection path up to the fetch without network access.
      return spawn(process.execPath, ['--version'], { stdio: 'ignore' });
    },
  });
  syncBuiltinESMExports();
  await observe([...options, '--fetch'], {}, main);
  assert.deepEqual(fetches, [
    { destination: 'https://' + host + '/' + repository + '.git', override: false },
  ]);
});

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

test('a background collection stops asking GitHub when its time is over', async (t) => {
  const { observe, calls } = project(t);
  let elapsed = 0;
  // Each look at the clock is four seconds later.
  t.mock.method(performance, 'now', () => (elapsed += 4000));
  const byHand = await observe();
  assert.equal(calls.length, 7);
  assert.deepEqual(byHand.gaps, []);
  calls.length = 0;
  const { gaps } = await observe([...options, '--fetch']);
  assert.ok(calls.length > 0 && calls.length < 7, String(calls.length));
  assert.equal(gaps.length, 1);
});

test('the registered source measures 24 ready minutes and the wait for CI only once', async (t) => {
  const { world, root, store, commit, calls, observe } = project(t, 5);

  const local = await observe(['--ci', 'none']);
  assert.equal(calls.length, 0);
  assert.equal(local.report.timing.totals.gate.gap, 'ci_unavailable');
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
  // The query, the pull request, two listings, the group's identities and the jobs of two runs.
  assert.equal(calls.length, 7);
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
    .listing(join(store, '.temrax', 'observation', 'operational', 'journal'))
    .map((name) =>
      readFileSync(join(store, '.temrax', 'observation', 'operational', 'journal', name), 'utf8'),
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
  const { root, store, observe } = project(t);
  const current = await observe();
  const v3 = await observe([...options, '--report-version', '3']);
  assert.equal(v3.report.format, 'temrax-observation-report/3');
  assert.ok(!('timing' in v3.report));
  const legacy = await observe([...options, '--report-version', '2']);
  assert.equal(legacy.report.format, 'temrax-observation-report/2');
  const { process: _process, costByPart, costShares, ...previous } = current.delivery;
  const { architect: _architect, worker: _worker, ...amounts } = costByPart;
  const { architect: _architectShare, worker: _workerShare, ...shares } = costShares;
  const earlier = { ...previous, costByPart: amounts, costShares: shares };
  assert.deepEqual(v3.delivery, { ...earlier, process: _process });
  assert.equal(Object.hasOwn(legacy.report, 'timing'), false);
  assert.deepEqual(legacy.delivery, earlier);
  assert.deepEqual(legacy.report.figures, current.report.figures);
  const text = (path: string) => readFileSync(resolve(store, path), 'utf8');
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

test('a landing through the queue as GitHub reports it has its CI and queue times', async (t) => {
  const { answers, store, world, observe } = project(t);
  // After the merge: the queue entry is closed as merged, the run names no pull request, and only
  // the jobs say when a run ended.
  answers.timeline.data.repository.pullRequest.timelineItems.nodes.push({
    kind: 'RemovedFromMergeQueueEvent',
    createdAt: '2030-01-02T01:43:59Z',
    reason: 'merged',
  });
  answers.ci.workflow_runs[0].pull_requests = [];
  answers.jobs = {
    47000000001: '2030-01-02T01:24:00Z',
    47000000002: '2030-01-02T01:41:00Z',
  };
  const { delivery, report, gaps } = await observe();
  assert.deepEqual(gaps, []);
  const phases = delivery.time.secondsByPhase;
  assert.equal(phases.queue, (2 + 10) * 60);
  assert.equal(phases.group_ci, 6 * 60);
  assert.equal(phases.ci, (4 + 6) * 60);
  assert.equal(phases.ci_estimated, undefined);
  assert.equal(report.timing.totals.group_ci.seconds, 6 * 60);
  const folder = join(store, '.temrax', 'observation', 'operational', 'journal');
  const journal = world.listing(folder).map((name) => readFileSync(join(folder, name), 'utf8'));
  // One earlier entry was dropped. The one that landed is not.
  assert.equal(journal.join('').match(/pr-11-queue-\d-drop/gu)?.length, 2);
});

test('later measured completions supersede estimates of the same workflow attempts', async (t) => {
  const { answers, observe } = project(t);
  const initial = await observe();
  assert.equal(initial.delivery.process.gaps.ciSeconds, 'ci_estimated_only');
  assert.equal(initial.report.timing.totals.group_ci.gap, 'estimated');
  answers.ci.workflow_runs[0].completed_at = '2030-01-02T01:24:00Z';
  answers.group.workflow_runs[0].completed_at = '2030-01-02T01:41:00Z';
  const { delivery, report } = await observe();
  assert.equal(report.timing.totals.group_ci.seconds, 360);
  assert.equal(
    report.timing.deliveries[0]!.intervals.some((i) => i.estimated),
    false,
  );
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
  assert.equal(calls.length, 4);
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
    { ...run, id: 47000000003, pull_requests: [{ number: 12 }] },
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
  assert.equal(calls.length, 3);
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

test('disabled CI retains the VCS timeline, a contradictory VCS head cannot establish a landing', async (t) => {
  const { vcs, calls, observe } = project(t);
  const head = vcs.data.repository.pullRequest.headRefOid;
  vcs.data.repository.pullRequest.headRefOid = 'c'.repeat(40);
  const refused = await observe();
  assert.equal(refused.report.timing.totals.queue.seconds, null);
  assert.equal(refused.gaps[0]?.key, 'source/invalid_record');
  vcs.data.repository.pullRequest.headRefOid = head;
  const { report } = await observe([...options, '--ci', 'none']);
  assert.ok(calls.every((call) => call.args[1] === 'graphql'));
  assert.equal(report.timing.totals.queue.seconds, 720);
  assert.equal(report.timing.totals.group_ci.gap, 'ci_unavailable');
  assert.equal(report.timing.totals.gate.seconds, null);
});

const at = (seconds: number) => new Date(Date.UTC(2030, 0, 2, 1, 20, seconds)).toISOString();
test('a required gate needs the same attempt on both listings and a required workflow identity', () => {
  const input = { stream: 'operational', delivery: 'TOY.1', observedAt: at(10) } as const;
  const group = { repository, commit: 'b'.repeat(40), entered: at(0), merged: at(10) };
  const run = {
    repository,
    head: group.commit,
    event: 'merge_group',
    id: '1',
    attempt: 2,
    status: 'completed',
    conclusion: 'success',
    branch: null,
    title: 'Invented',
    path: '.github/workflows/queue-gate.yml',
    workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/1',
  } as const;
  const time = { id: '1', attempt: '2', start: at(1), completedAt: at(9), updatedAt: null };
  const complete = groupTimes(input, group, [run], [time]);
  assert.equal(complete.length, 2);
  const id = JSON.parse(complete[0]!).context.run;
  for (const [workflow, missing, adapter] of [
    [run, { ...time, completedAt: null }, 'group-gate-gap'],
    [run, { ...time, attempt: '1' }, 'group-gate-gap'],
    [{ ...run, conclusion: 'skipped' }, time, 'group-gate-gap'],
    [
      { ...run, path: '.github/workflows/ci.yml' },
      { ...time, completedAt: at(11) },
      'group-ci-gap',
    ],
    [{ ...run, path: '.github/workflows/ci.yml' }, { ...time, start: null }, 'group-ci-gap'],
  ] as const) {
    const lines = groupTimes(input, group, [workflow], [missing]);
    assert.equal(lines.length, 1);
    const gap = JSON.parse(lines[0]!);
    assert.equal(gap.kind, 'gap');
    assert.equal(gap.source.adapter, adapter);
    assert.match(id, /^[a-f0-9]{64}$/u);
    assert.equal(gap.context.run, id);
  }
  const ordinary = groupTimes(input, group, [{ ...run, workflowUrl: null }], [time]);
  assert.equal(ordinary.length, 1);
  assert.equal(JSON.parse(ordinary[0]!).kind, 'gap');
});

function rounds(folder: string, base: string, head: string, team: boolean) {
  return [1, 2].map((round) => {
    const directory = join(folder, String(round));
    mkdirSync(directory, { recursive: true });
    const result = fixtureObject('router-result-v1.json');
    const verdict = fixtureObject('verdict-v1.json');
    result.job = 'example-review-' + round;
    Object.assign(result.binding, { base, candidate: head });
    const text = JSON.stringify(result);
    const digest = createHash('sha256').update(text).digest('hex');
    writeFileSync(join(directory, 'result.json'), text);
    const start = round === 1 ? 3 : 60;
    const timing = {
      startedAt: at(start),
      endedAt: at(start + (round === 1 ? 40 : 25)),
      slot: { startedAt: at(round === 1 ? 0 : 58), endedAt: at(start) },
    };
    const record = {
      schemaVersion: 2,
      kind: 'router-job-record',
      job: result.job,
      result: digest,
      readConfinement: 'strict',
      probes: [],
      probeExceptions: [],
      deny: { leftOut: [], missing: [] },
      attempts: result.attempts.map(({ channel }: { channel: string }) => ({
        channel,
        billing: 'api',
        profile: 'toy',
      })),
    };
    writeFileSync(
      join(directory, 'job-record.json'),
      JSON.stringify({ schemaVersion: 3, kind: record.kind, record, timing }),
    );
    Object.assign(verdict.binding, { repository, pullRequest: 11, head, base });
    verdict.binding.assignment.round = round;
    verdict.job = { id: result.job, result: digest };
    verdict.verdictLine = result.verdictLine;
    verdict.findings = result.findings;
    if (team) Object.assign(verdict, { schemaVersion: 3, team: { account: 'First' } });
    return JSON.stringify(verdict);
  });
}

// Independent arithmetic and a closed field list. No adapter or production validator
// participates in the expected values or in detecting the three mutations.
function oracle(full: TimingReport, missing: TimingReport) {
  assert.equal(missing.totals.review.seconds, null);
  assert.equal(missing.totals.review.gap, 'missing_time');
  const { review, review_wait, queue, gate, group_ci } = full.totals;
  assert.deepEqual(
    [review.seconds, review_wait.seconds, queue.seconds, gate.seconds, group_ci.seconds],
    [65, 5, 720, 300, 420],
  );
  assert.equal(full.deliveries.length, 1);
  const row = full.deliveries[0]!;
  assert.deepEqual(row.phases, full.totals);
  assert.deepEqual(
    row.intervals.filter((i) => i.phase === 'review').map((i) => [i.round, i.attempts]),
    [
      [1, 2],
      [2, 2],
    ],
  );
  assert.deepEqual(
    row.intervals.filter((i) => i.phase === 'queue').map((i) => i.outcome),
    ['drop', 'merge'],
  );
  for (const interval of row.intervals) {
    assert.deepEqual(Object.keys(interval).sort(), [
      'attempts',
      'end',
      'estimated',
      'id',
      'outcome',
      'phase',
      'round',
      'start',
    ]);
    assert.match(interval.id, /^[a-f0-9]{64}$/u);
  }
  assert.doesNotMatch(JSON.stringify(full), /Invented|toy-owner|workflows|queue-gate.yml/u);
}

test('two review rounds and a dropped entry survive replay and the team projection', async (t) => {
  const { world, root, store, merged, answers, vcs, observe } = project(t);
  const base = vcs.data.repository.pullRequest.mergeCommit.parents.nodes[0]!.oid;
  answers.timeline.data.repository.pullRequest.headRefOid = merged;
  vcs.data.repository.pullRequest.headRefOid = merged;
  answers.ci.workflow_runs[0].head_sha = merged;
  const group = answers.group.workflow_runs[0];
  Object.assign(group, {
    path: '.github/workflows/ci.yml',
    run_started_at: '2030-01-02T01:36:00Z',
    completed_at: '2030-01-02T01:43:00Z',
  });
  answers.group.total_count = 2;
  answers.group.workflow_runs.push({
    ...group,
    id: 47000000003,
    path: '.github/workflows/queue-gate.yml',
    workflow_url: 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/1',
    run_started_at: '2030-01-02T01:35:00Z',
    completed_at: '2030-01-02T01:40:00Z',
  });
  const folder = join(world.root, 'rounds');
  const source = [...options, '--record-repository', repository, '--router-results', folder];
  storeRounds(root, 'verdicts', rounds(folder, base, merged, false));
  const missing = (await observe(source)).report.timing;
  const partial = await observe([...source, '--router-job-records', join(folder, '1')]);
  assert.equal(partial.report.timing.totals.review.seconds, 40);
  assert.equal(partial.report.timing.totals.review.gap, 'partial');
  const all = [...source, '--router-job-records', folder];
  const { report, line } = await observe(all);
  const full = report.timing;
  oracle(full, missing);
  assert.match(readFileSync(line.report, 'utf8'), /queue drop .*120 s/u);
  assert.deepEqual((await observe([])).report.timing, full);
  for (const mutate of [
    (a: TimingReport, b: TimingReport) => Object.assign(b.totals.review, { seconds: 0 }),
    (a: TimingReport) =>
      Object.assign(
        a.deliveries[0]!.intervals.find((i) => i.outcome === 'drop')!,
        { outcome: 'merge' },
      ),
    (a: TimingReport) => Object.assign(a.deliveries[0]!.intervals[0]!, { note: 'unlisted text' }),
  ]) {
    const a = structuredClone(full),
      b = structuredClone(missing);
    mutate(a, b);
    assert.throws(() => oracle(a, b), assert.AssertionError);
  }
  git(root, null, 'config', 'temrax.account', 'First');
  writeFileSync(
    join(root, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 7,
      operation: { mode: 'team' },
      observation: { destination: 'git-ref', predicate: 'merged-router-approval' },
      delivery: {
        stages: [
          {
            component: 'queue-gate',
            stage: 'required',
            date: '2026-01-01',
            evidence: 'test',
            decision: 'test',
          },
        ],
      },
      mergeGovernance: { approvers: ['toy-owner'] },
    }),
  );
  storeRounds(root, 'verdicts', rounds(folder, base, merged, true));
  const team = await observe([...all, '--config-dir', root]);
  const companion = readTeamReport(readFileSync(team.line.teamReportJson, 'utf8'));
  assert.equal(companion.schemaVersion, 2);
  oracle(companion.timing, missing);
  const journal = git(
    root,
    null,
    'show',
    'refs/temrax/observation/operational/team/person-first:entries.jsonl',
  );
  assert.doesNotMatch(journal, /TOY\.1|Invented|toy-owner|workflows|queue-gate.yml/u);
  const fact = journal
    .split('\n')
    .map((line) => readTeamEntry(line))
    .find((e) => e.event.kind === 'timing')!;
  assert.equal(fact.schemaVersion, 2);
  assert.throws(() =>
    readTeamEntry(
      JSON.stringify({
        ...fact,
        event: { ...fact.event, payload: { ...fact.event.payload, title: null } },
      }),
    ),
  );
});

test('a session is no architect of an open pull request once its marks name another change', async (t) => {
  const { world, root, observe } = project(t);
  const session = '1f2e3d4c-0000-4000-8000-000000000001';
  const folder = realpathSync.native(root);
  const [line] = readFileSync(
    new URL('../../telemetry/test/fixtures/claude-transcript-2.1.334.jsonl', import.meta.url),
    'utf8',
  )
    .split('\n')
    .filter((text) => text.includes('"assistant"'));
  // Answers in the main checkout before, twice during and after the time the pull request was open.
  const answers = ['00:50', '01:05', '01:20', '01:50'].map((minute) => {
    const entry = JSON.parse(line!);
    const timestamp = `2030-01-02T${minute}:00.000Z`;
    Object.assign(entry, { sessionId: session, cwd: folder, timestamp, requestId: minute });
    Object.assign(entry.message, { id: minute, model: MODEL });
    // Only the output costs something: 100,000 tokens at 0.50 USD per million.
    return JSON.stringify(entry, (key, value) =>
      typeof value === 'number' ? (key === 'output_tokens' ? 100_000 : 0) : value,
    );
  });
  const place = join(world.home, '.claude', 'projects', folder.replace(/[^A-Za-z0-9]/gu, '-'));
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, `${session}.jsonl`), answers.join('\n') + '\n');
  const costs = async () => {
    const { delivery, report, line } = await observe();
    const { architect } = delivery.costByPart;
    return [Number(architect?.maxUsd ?? 0), report.figures.unattributed.valued, line.appended];
  };
  const [guessed, open] = await costs();
  assert.equal(guessed, 0.1);
  // Then it says what it worked for: a change that has not landed. Nothing is guessed any more.
  await markCaller(
    {
      ...world.host,
      environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session },
      now: () => new Date('2030-01-02T01:55:00Z'),
    },
    ['verify', 'run', '--repository', join(world.root, 'wt-toy-two')],
  );
  const [marked, unattributed] = await costs();
  assert.deepEqual([marked, unattributed], [0, open! + 2]);
  assert.deepEqual(await costs(), [0, unattributed, 0]);
});

test('a review without a verdict on the landed head keeps its time, a contradicted one has none', async (t) => {
  const { world, root, store, merged, answers, vcs, observe } = project(t);
  const base = vcs.data.repository.pullRequest.mergeCommit.parents.nodes[0]!.oid;
  answers.timeline.data.repository.pullRequest.headRefOid = merged;
  vcs.data.repository.pullRequest.headRefOid = merged;
  answers.ci.workflow_runs[0].head_sha = merged;
  const folder = join(world.root, 'rounds');
  const source = [...options, '--record-repository', repository, '--router-results', folder];
  const [first] = rounds(folder, base, merged, false);
  const journal = join(store, '.temrax', 'observation', 'operational', 'journal');
  // The end of the work and the result of every timed review, read without the observer.
  const timed = () =>
    world
      .listing(journal)
      .flatMap((name) => readFileSync(join(journal, name), 'utf8').split('\n').filter(Boolean))
      .map((line) => JSON.parse(line).event)
      .filter(({ kind, payload }) => kind === 'time_span' && payload.phase === 'review')
      .map(({ occurredAt, payload, context }) => [context.run, payload.edge, occurredAt])
      .sort();
  const one = JSON.parse(first!).job.result;
  // The second review was blocked, so it has no verdict. It took its time all the same.
  const { verdictLine, findings, ...result } = JSON.parse(
    readFileSync(join(folder, '2', 'result.json'), 'utf8'),
  );
  Object.assign(result, { status: 'blocked', cause: 'probe_failed', attempts: [] });
  const blocked = JSON.stringify(result);
  const two = createHash('sha256').update(blocked).digest('hex');
  writeFileSync(join(folder, '2', 'result.json'), blocked);
  const job = JSON.parse(readFileSync(join(folder, '2', 'job-record.json'), 'utf8'));
  Object.assign(job.record, { result: two, attempts: [] });
  writeFileSync(join(folder, '2', 'job-record.json'), JSON.stringify(job));
  // Two rounds that claim one result contradict each other.
  const other = JSON.parse(first!);
  other.binding.assignment.round = 3;
  storeRounds(root, 'verdicts', [first!, JSON.stringify(other)]);
  await observe([...source, '--router-job-records', folder]);
  assert.deepEqual(timed(), [
    [two, 'end', at(85)],
    [two, 'start', at(60)],
  ]);
  // Without the contradiction the first review has its time as well, as one of an earlier commit.
  storeRounds(root, 'verdicts', []);
  await observe([...source, '--router-job-records', folder]);
  assert.deepEqual(
    timed(),
    [
      [one, 'end', at(43)],
      [one, 'start', at(3)],
      [two, 'end', at(85)],
      [two, 'start', at(60)],
    ].sort(),
  );
});
