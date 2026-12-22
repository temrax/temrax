// Hand-built platform answers, with invented values. All calls stop at the runner port.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import { readPullTimeline, readPullRunTimes, type GhRunner } from '@temrax/ci-github-actions';

const fixture = () =>
  JSON.parse(readFileSync(new URL('fixtures/pull-facts.json', import.meta.url), 'utf8'));
const target = { repository: 'toy-owner/toy-repo', pullRequest: 11, commit: 'b'.repeat(40) };
const subject = { event: 'pull_request', head: 'a'.repeat(40) } as const;
const refused = (error: unknown) => error instanceof CiRefusal && error.code === 'invalid_response';

function recorded(...answers: unknown[]) {
  const calls: { args: readonly string[]; input: Uint8Array | null }[] = [];
  const runner: GhRunner = {
    async run(args, input) {
      calls.push({ args, input });
      const answer = answers.shift();
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
      return { exit: 0, stdout: new TextEncoder().encode(text) };
    },
  };
  return { calls, runner };
}

/** The jobs of a run: each with its end, or with its conclusion and its end. */
const jobsOf = (run: number, ...ends: (string | null | [string, string | null])[]) => ({
  total_count: ends.length,
  jobs: ends.map((end) => {
    const [conclusion, at] = Array.isArray(end) ? end : ['success', end];
    return { run_id: run, conclusion, completed_at: at && `2030-01-02T${at}Z` };
  }),
});

test('one fixed query and bounded GETs read only the named pull, its heads and their jobs', async () => {
  const { timeline, ci, group } = fixture();
  const { calls, runner } = recorded(
    timeline,
    ci,
    jobsOf(47000000001, '01:24:30', '01:22:00', ['skipped', '01:24:50']),
    group,
    jobsOf(47000000002, '01:42:00'),
  );
  const facts = await readPullTimeline(target, runner);
  assert.deepEqual(facts, {
    opened: '2030-01-02T01:00:00Z',
    ready: '2030-01-02T01:20:00Z',
    merged: '2030-01-02T01:44:00Z',
    head: subject.head,
    queue: [
      { entered: '2030-01-02T01:28:00Z', removed: '2030-01-02T01:30:00Z' },
      { entered: '2030-01-02T01:34:00Z', removed: null },
    ],
  });
  assert.deepEqual(await readPullRunTimes(target, runner, subject), [
    {
      id: '47000000001',
      attempt: '2',
      start: '2030-01-02T01:20:00Z',
      completedAt: '2030-01-02T01:24:30Z',
      updatedAt: '2030-01-02T01:25:00Z',
    },
  ]);
  assert.deepEqual(await readPullRunTimes(target, runner, { event: 'merge_group' }), [
    {
      id: '47000000002',
      attempt: '1',
      start: '2030-01-02T01:35:00Z',
      completedAt: '2030-01-02T01:42:00Z',
      updatedAt: '2030-01-02T01:43:00Z',
    },
  ]);
  assert.deepEqual(
    calls.map(({ input }) => input),
    [null, null, null, null, null],
  );
  const query = calls[0]!.args[5]!;
  assert.match(query, /^query=query\(/u);
  assert.doesNotMatch(query, /mutation|actor|title|body|comments|login/iu);
  for (const node of timeline.data.repository.pullRequest.timelineItems.nodes)
    assert.match(query, new RegExp(`\\.\\.\\. on ${node.kind} \\{ createdAt (?:reason )?\\}`, 'u'));
  assert.deepEqual(calls[0]!.args, [
    'api',
    'graphql',
    '--hostname',
    'github.com',
    '-f',
    query,
    '-f',
    'owner=toy-owner',
    '-f',
    'name=toy-repo',
    '-F',
    'number=11',
  ]);
  const get = (path: string) => [
    'api',
    '--hostname',
    'github.com',
    '--method',
    'GET',
    '--header',
    'Accept: application/vnd.github+json',
    '--header',
    'X-GitHub-Api-Version: 2022-11-28',
    `repos/toy-owner/toy-repo/actions/runs${path}`,
  ];
  assert.deepEqual(
    calls.slice(1).map(({ args }) => args),
    [
      get(`?event=pull_request&head_sha=${subject.head}&per_page=100`),
      get('/47000000001/attempts/2/jobs?per_page=100'),
      get(`?event=merge_group&head_sha=${target.commit}&per_page=100`),
      get('/47000000002/attempts/1/jobs?per_page=100'),
    ],
  );
});

test('the removal at the merge lands the entry and any other removal drops it', async () => {
  for (const [reason, removed] of [
    ['merged', null],
    ['failed_checks', '2030-01-02T01:43:59Z'],
    [null, '2030-01-02T01:43:59Z'],
  ] as const) {
    const { timeline } = fixture();
    timeline.data.repository.pullRequest.timelineItems.nodes.push({
      kind: 'RemovedFromMergeQueueEvent',
      createdAt: '2030-01-02T01:43:59Z',
      reason,
    });
    const { queue } = await readPullTimeline(target, recorded(timeline).runner);
    assert.deepEqual(queue.at(-1), { entered: '2030-01-02T01:34:00Z', removed });
    assert.equal(queue.length, 2);
  }
});

test('after the merge a run belongs to the pull request in whose time it started', async () => {
  const during = { opened: '2030-01-02T01:00:00Z', merged: '2030-01-02T01:44:00Z' };
  const read = async (change: object, life?: typeof during) => {
    const { ci } = fixture();
    ci.workflow_runs[0] = { ...ci.workflow_runs[0], pull_requests: [], ...change };
    const [run] = await readPullRunTimes(target, recorded(ci).runner, {
      ...subject,
      during: life!,
    });
    return 'unbound' in run! ? 'unbound' : run!.start;
  };
  assert.equal(await read({}, during), '2030-01-02T01:20:00Z');
  assert.equal(await read({}), 'unbound');
  for (const change of [
    { run_started_at: '2030-01-02T00:59:59Z' },
    { run_started_at: '2030-01-02T01:44:01Z' },
    { run_started_at: null },
    { pull_requests: [{ number: 12 }] },
    { pull_requests: null },
  ])
    assert.equal(await read(change, during), 'unbound', JSON.stringify(change));
});

test('a run whose jobs give no certain end keeps its estimate', async () => {
  const { ci } = fixture();
  const run = 47000000001;
  for (const [what, jobs] of [
    ['a job that has not ended', jobsOf(run, '01:22:00', null)],
    ['only skipped jobs', jobsOf(run, ['skipped', '01:22:00'])],
    ['no jobs', jobsOf(run)],
    ['the jobs of another run', jobsOf(47000000009, '01:22:00')],
    ['more jobs than one page', { ...jobsOf(run, '01:22:00'), total_count: 101 }],
    ['an end before the start', jobsOf(run, '01:19:59')],
    ['no answer', ''],
  ] as const) {
    const [read] = await readPullRunTimes(target, recorded(ci, jobs).runner, subject);
    assert.ok(read && 'completedAt' in read);
    assert.equal(read.completedAt, null, what);
    assert.equal(read.updatedAt, '2030-01-02T01:25:00Z', what);
  }
});

test('a draft or absent ready transition has no ready time', async () => {
  const { timeline } = fixture();
  const pull = timeline.data.repository.pullRequest;
  pull.isDraft = true;
  assert.equal((await readPullTimeline(target, recorded(timeline).runner)).ready, null);
  pull.isDraft = false;
  for (const length of [0, 2]) {
    pull.timelineItems.nodes =
      fixture().timeline.data.repository.pullRequest.timelineItems.nodes.slice(0, length);
    assert.equal((await readPullTimeline(target, recorded(timeline).runner)).ready, null);
  }
});

test('a foreign landing, a partial query and malformed or unpaired transitions refuse', async () => {
  const raw = JSON.stringify(fixture().timeline);
  for (const [from, to] of [
    ['"data":', '"errors":[],"data":'],
    ['toy-repo', 'other'],
    ['"number":11', '"number":11.00000000000000001'],
    [target.commit, subject.head],
    ['"hasNextPage":false', '"hasNextPage":true'],
    ['01:44:00', '01:33:00'],
    ['01:15:00', '01:05:00'],
    ['2030-01-02', '2030-02-30'],
    ['ReadyForReviewEvent', 'UnknownEvent'],
    ['AddedToMergeQueueEvent', 'RemovedFromMergeQueueEvent'],
    ['RemovedFromMergeQueueEvent', 'AddedToMergeQueueEvent'],
    ['"isDraft":false', '"isDraft":null'],
    ['"number":11', '"number":11,"number":11'],
  ] as const) {
    assert.ok(raw.includes(from));
    await assert.rejects(
      readPullTimeline(target, recorded(raw.replace(from, to)).runner),
      refused,
      to,
    );
  }
});

test('a run without the requested pull leaves its two bound neighbours intact', async () => {
  const { ci } = fixture();
  const run = ci.workflow_runs[0];
  const other = { ...run, id: 47000000003, completed_at: '2030-01-02T01:24:00Z' };
  const bound = await readPullRunTimes(
    target,
    recorded({
      total_count: 2,
      workflow_runs: [run, other],
    }).runner,
    subject,
  );
  assert.ok(bound[1] && 'completedAt' in bound[1]);
  assert.equal(bound[1].completedAt, other.completed_at);
  for (const pull_requests of [[], [{ number: 12 }], [{ number: '11' }]]) {
    const unbound = { ...run, id: 47000000004, pull_requests };
    const mixed = { total_count: 3, workflow_runs: [run, unbound, other] };
    assert.deepEqual(await readPullRunTimes(target, recorded(mixed).runner, subject), [
      bound[0],
      { id: '47000000004', attempt: '2', unbound: true },
      bound[1],
    ]);
  }
});

test('a foreign, duplicate or truncated workflow listing supplies no times', async () => {
  const { ci, group } = fixture();
  const run = ci.workflow_runs[0];
  for (const change of [
    { head_sha: target.commit },
    { repository: { full_name: 'toy-owner/other' } },
    { event: 'push' },
    { run_attempt: 0 },
    { run_started_at: '2030-02-30T10:30:00Z' },
    { completed_at: 'unknown' },
    { updated_at: 'unknown' },
  ]) {
    const answer = { ...ci, workflow_runs: [{ ...run, ...change }] };
    await assert.rejects(readPullRunTimes(target, recorded(answer).runner, subject), refused);
  }
  const duplicate = { total_count: 2, workflow_runs: [run, run] };
  await assert.rejects(readPullRunTimes(target, recorded(duplicate).runner, subject), refused);
  await assert.rejects(readPullRunTimes(target, recorded(group).runner, subject), refused);
  await assert.rejects(
    readPullRunTimes(target, recorded({ ...ci, total_count: 101 }).runner, subject),
    (error: unknown) => error instanceof CiRefusal && error.code === 'too_many_entries',
  );
  run.status = 'in_progress';
  run.conclusion = null;
  const [pending] = await readPullRunTimes(target, recorded(ci).runner, subject);
  assert.ok(pending && 'completedAt' in pending);
  assert.equal(pending.completedAt, null);
  assert.equal(pending.updatedAt, null);
});

test('invalid request material reaches no runner', async () => {
  const { calls, runner } = recorded();
  for (const change of [{ repository: 'toy-owner/..' }, { pullRequest: -1 }, { commit: 'unknown' }])
    await assert.rejects(readPullTimeline({ ...target, ...change }, runner), CiRefusal);
  await assert.rejects(readPullRunTimes(target, runner, { ...subject, head: 'wrong' }), CiRefusal);
  assert.equal(calls.length, 0);
});
