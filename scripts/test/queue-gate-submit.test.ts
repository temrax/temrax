// `pr submit` and the gate launcher wait for the pull request stage run of every workflow the
// active rules of `main` require (scripts/checked-gh.ts, submitToQueue), and refuse without it.
// Offline answers, including the job fields recorded for the version 4 switch.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  ADMISSION_WAIT_MS,
  CI_WORKFLOW,
  CommandRefused,
  readSubmitAnswer,
  requiredRunOf,
  requiredRuns,
  requiredWorkflowEntries,
  submitToQueue,
  type GhSeams,
} from '../checked-gh.ts';
import { variant } from './support/script-variant.ts';
import { testSearchList } from './support/search-list.ts';

const HEAD = 'a'.repeat(40);
const BASE_TIP = 'c'.repeat(40);
const REPOSITORY_ID = 4242;
const REQUIRED = '.github/workflows/queue-gate.yml';
const REQUIRED_ID = 991;

const SUBMIT_ANSWER = JSON.stringify({
  data: {
    repository: {
      pullRequest: {
        id: 'PR_kwDOAbc123',
        state: 'OPEN',
        isDraft: false,
        headRefOid: HEAD,
        baseRefName: 'main',
        headRefName: 'claude/topic',
        headRepository: { nameWithOwner: 'o/r' },
        mergeQueueEntry: null,
        baseRef: {
          target: { oid: BASE_TIP, file: { object: { text: '{}', isTruncated: false } } },
        },
      },
    },
  },
});

const list = (key: string, items: unknown[]) =>
  JSON.stringify({ total_count: items.length, [key]: items });

const ADMISSION_RUNS = list('workflow_runs', [
  {
    id: 100,
    run_number: 100,
    event: 'pull_request',
    path: CI_WORKFLOW,
    status: 'completed',
    head_sha: HEAD,
    head_branch: 'claude/topic',
    head_repository: { full_name: 'o/r' },
    pull_requests: [{ number: 7 }],
    html_url: 'https://github.com/o/r/actions/runs/100',
  },
]);

const ADMISSION_JOBS = list('jobs', [
  { name: 'ci-gate', status: 'completed', conclusion: 'success' },
]);

const ENTRY = { repository_id: REPOSITORY_ID, path: REQUIRED, ref: 'refs/heads/main' };
const rulesWith = (...entries: unknown[]) =>
  JSON.stringify([
    { type: 'merge_queue', parameters: {} },
    ...(entries.length > 0
      ? [
          {
            type: 'workflows',
            parameters: { workflows: entries },
            ruleset_source_type: 'Organization',
          },
        ]
      : []),
  ]);

/** A pull request stage run of the required workflow at the head, as the run list shows it. */
function requiredRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const id = Number(overrides.id ?? 200);
  return {
    id,
    name: 'queue-gate',
    event: 'pull_request',
    path: REQUIRED,
    workflow_id: REQUIRED_ID,
    workflow_url: `https://api.github.com/repos/o/r/actions/required_workflows/${REQUIRED_ID}`,
    head_sha: HEAD,
    head_branch: 'claude/topic',
    head_repository: { full_name: 'o/r' },
    pull_requests: [{ number: 7 }],
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    ...overrides,
  };
}

const jobs = (status: string, conclusion: string | null) =>
  list('jobs', [{ name: 'queue-gate', status, conclusion }]);

interface Scenario {
  readonly rules?: string;
  /** The pull request runs at each look; the last one repeats. */
  readonly runs?: readonly unknown[][];
  /** The jobs of a required run by its ID. */
  readonly requiredJobs?: (runId: number) => string;
  readonly repositoryId?: number;
}

function fixture(t: TestContext, scenario: Scenario) {
  const folder = mkdtempSync(join(tmpdir(), 'queue-gate-submit-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const searchList = testSearchList(join(folder, 'private'));
  const record = { enqueued: 0, runLooks: 0, repositoryReads: 0, said: [] as string[] };
  let clock = 0;
  const seams: GhSeams = {
    runGh: () => 0,
    runGhForAnswer: () => {
      record.enqueued += 1;
      return {
        status: 0,
        stdout: JSON.stringify({
          data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1' } } },
        }),
      };
    },
    readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
    renderMarkdown: () => {
      throw new Error('nothing is rendered');
    },
    readSubmitState: () => SUBMIT_ANSWER,
    readAdmissionRuns: () => ADMISSION_RUNS,
    readRunJobs: (runId) =>
      runId === 100
        ? ADMISSION_JOBS
        : (scenario.requiredJobs?.(runId) ?? jobs('completed', 'success')),
    readActiveRules: () => scenario.rules ?? rulesWith(ENTRY),
    readRepository: () => {
      record.repositoryReads += 1;
      return JSON.stringify({ id: scenario.repositoryId ?? REPOSITORY_ID, full_name: 'o/r' });
    },
    readPullRequestRuns: (head) => {
      assert.equal(head, HEAD);
      const looks = scenario.runs ?? [[requiredRun()]];
      const runs = looks[Math.min(record.runLooks, looks.length - 1)] ?? [];
      record.runLooks += 1;
      return list('workflow_runs', runs);
    },
    sleep: (milliseconds) => void (clock += milliseconds),
    now: () => clock,
    readMergingAccount: () => ({ name: 'Ada Example', login: 'ada-example' }),
    say: (line) => void record.said.push(line),
    workingFolder: folder,
  };
  const submit = () => {
    try {
      return submitToQueue(
        { number: '7', expectedHead: HEAD },
        { host: 'github.com', repository: 'o/r' },
        searchList,
        seams,
        { base: BASE_TIP, run: () => undefined },
      );
    } catch (error) {
      if (error instanceof CommandRefused) return error;
      throw error;
    }
  };
  return { record, submit };
}

test('no required workflow: the submit reads no run of it and enqueues after the admission', (t) => {
  const f = fixture(t, { rules: rulesWith(), runs: [[]] });
  assert.equal(f.submit(), 0);
  assert.equal(f.record.enqueued, 1);
  assert.equal(f.record.runLooks, 0);
  assert.equal(f.record.repositoryReads, 0);
});

test('a required workflow with a green pull request stage run at the head: enqueued', (t) => {
  const f = fixture(t, {});
  assert.equal(f.submit(), 0);
  assert.equal(f.record.enqueued, 1);
  assert.ok(f.record.said.some((line) => line.includes(`required workflow ${REQUIRED} green`)));
});

test('a required workflow without a run at the head: refused after the wait, nothing enqueued', (t) => {
  const f = fixture(t, { runs: [[]] });
  const refused = f.submit();
  assert.ok(refused instanceof CommandRefused);
  assert.match(
    refused.message,
    /no green run of the required workflow .* needs a new push; nothing enqueued/,
  );
  assert.equal(f.record.enqueued, 0);
  assert.ok(f.record.runLooks > ADMISSION_WAIT_MS / 60_000);
});

test('the run arrives while the submit waits: enqueued once it is green', (t) => {
  const f = fixture(t, { runs: [[], [requiredRun({ id: 201 })]] });
  assert.equal(f.submit(), 0);
  assert.equal(f.record.enqueued, 1);
  assert.equal(f.record.runLooks, 2);
});

test('a red, running or draft-only run is not green; a newer green run decides', (t) => {
  const red = fixture(t, { requiredJobs: () => jobs('completed', 'failure') });
  const refused = red.submit();
  assert.ok(refused instanceof CommandRefused);
  assert.match(refused.message, /is red at the expected head \(job queue-gate ended failure\)/);
  assert.equal(red.record.enqueued, 0);
  for (const requiredJobs of [
    () => jobs('in_progress', null),
    () => jobs('completed', 'skipped'),
  ]) {
    const pending = fixture(t, { requiredJobs });
    assert.ok(pending.submit() instanceof CommandRefused);
    assert.equal(pending.record.enqueued, 0);
  }
  // A successful helper cannot stand in for a skipped launcher.
  const mixed = fixture(t, {
    requiredJobs: () =>
      list('jobs', [
        { name: 'helper', status: 'completed', conclusion: 'success' },
        { name: 'queue-gate', status: 'completed', conclusion: 'skipped' },
      ]),
  });
  const mixedRefusal = mixed.submit();
  assert.ok(mixedRefusal instanceof CommandRefused);
  assert.match(mixedRefusal.message, /job queue-gate ended skipped/);
  assert.equal(mixed.record.enqueued, 0);
  const newer = fixture(t, {
    runs: [[requiredRun({ id: 200 }), requiredRun({ id: 210 })]],
    requiredJobs: (runId) =>
      runId === 210 ? jobs('completed', 'success') : jobs('completed', 'failure'),
  });
  assert.equal(newer.submit(), 0);
});

// Run 49124015214. GitHub left the matrix expressions in the skipped job's name.
const recordedJobs = [
  { name: 'queue-gate', status: 'completed', conclusion: 'success' },
  { name: 'queue-gate P', status: 'completed', conclusion: 'skipped' },
  {
    name: 'queue-gate V ${{ matrix.index }} of ${{ needs.plan.outputs.count }}',
    status: 'completed',
    conclusion: 'skipped',
  },
];

test('the recorded v4 jobs on the required path are green, all skipped stays pending', () => {
  const runs = requiredRuns(
    list('workflow_runs', [requiredRun()]),
    requiredWorkflowEntries(rulesWith(ENTRY))[0]!,
    { number: '7', expectedHead: HEAD },
    readSubmitAnswer(SUBMIT_ANSWER),
    { host: 'github.com', repository: 'o/r' },
  );
  const draft = recordedJobs.map((job) => ({ ...job, conclusion: 'skipped' }));
  assert.equal(requiredRunOf(runs, () => list('jobs', recordedJobs)).kind, 'green');
  assert.equal(requiredRunOf(runs, () => list('jobs', draft)).kind, 'pending');
});

test('submit takes the required run even beside a newer shadow with the same name', (t) => {
  const shadow = requiredRun({
    id: 201,
    path: '.github/workflows/queue-gate-shadow.yml',
    workflow_id: 992,
    workflow_url: 'https://api.github.com/repos/o/r/actions/workflows/992',
  });
  const f = fixture(t, {
    runs: [[shadow, requiredRun()]],
    requiredJobs: (id) => {
      assert.equal(id, 200);
      return list('jobs', recordedJobs);
    },
  });
  assert.equal(f.submit(), 0);
  assert.equal(f.record.enqueued, 1);
});

test('only the required run counts: a repository workflow at the same path, another head or event is not it', (t) => {
  for (const other of [
    { workflow_url: `https://api.github.com/repos/o/r/actions/workflows/${REQUIRED_ID}` },
    { workflow_url: `https://api.github.com/repos/x/y/actions/required_workflows/${REQUIRED_ID}` },
    {
      workflow_url: `https://elsewhere.example/repos/o/r/actions/required_workflows/${REQUIRED_ID}`,
    },
    {
      workflow_url: `https://api.github.com/repos/o/r/actions/required_workflows/${REQUIRED_ID + 1}`,
    },
    { head_sha: 'b'.repeat(40) },
    { event: 'merge_group' },
    { path: '.github/workflows/queue-gate-shadow.yml' },
    { pull_requests: [{ number: 8 }] },
    { head_branch: 'claude/other' },
  ]) {
    const f = fixture(t, { runs: [[requiredRun(other)]] });
    assert.ok(f.submit() instanceof CommandRefused, JSON.stringify(other));
    assert.equal(f.record.enqueued, 0);
  }
});

// Hand-written outcomes for the latest attempt. Only the exact launcher can supply success.
const completed = (name: string) => (conclusion: string) => ({
  name,
  status: 'completed',
  conclusion,
});
const plan = completed('queue-gate P');
const verify = completed('queue-gate V 1 of 1');
const gate = completed('queue-gate');
const outcomes = [
  ['v3', [gate('success')], 'green'],
  ['ready', [plan('skipped'), verify('skipped'), gate('success')], 'green'],
  ['draft', [plan('skipped'), verify('skipped'), gate('skipped')], 'pending'],
  ['skipped launcher', [plan('success'), gate('skipped')], 'red'],
  ['missing launcher', [plan('success')], 'red'],
  ['two launchers', [gate('success'), gate('success')], 'red'],
  ['failed launcher', [gate('failure')], 'red'],
  ['cancelled launcher', [gate('cancelled')], 'red'],
  ['failed part', [plan('success'), gate('success'), verify('failure')], 'red'],
  ['timeout', [plan('timed_out'), gate('success')], 'red'],
  ['all passed', [plan('success'), gate('success'), verify('success')], 'green'],
] as const;

function disagreements(judge: typeof requiredRunOf) {
  const runs = [{ id: 200, url: 'https://github.com/o/r/actions/runs/200' }];
  return outcomes.flatMap(([label, attempt, expected]) => {
    const result = judge(runs, () => list('jobs', [...attempt]));
    return result.kind === expected ? [] : [label];
  });
}

test('the job oracle accepts the submit reader and detects each wrong decision in memory', async () => {
  assert.deepEqual(disagreements(requiredRunOf), []);
  const skipped = 'return job === launchers[0];';
  for (const [label, from, to] of [
    ['skipped launcher', skipped, 'return false;'],
    ['ready', skipped, 'return true;'],
    [
      'failed part',
      "return conclusion !== 'success';",
      "return conclusion !== 'success' && (job === launchers[0] || conclusion !== 'failure');",
    ],
    [
      'draft',
      "kind: 'pending',\n      reason: 'the newest run skipped every job (a draft run)',",
      "kind: 'green',",
    ],
  ] as const) {
    const mutant: typeof import('../checked-gh.ts') = await variant('checked-gh', label, [
      [from, to],
    ]);
    assert.deepEqual(disagreements(mutant.requiredRunOf), [label]);
  }
});

test('an entry of another repository is refused before any run is read', (t) => {
  const f = fixture(t, { rules: rulesWith({ ...ENTRY, repository_id: REPOSITORY_ID + 1 }) });
  const refused = f.submit();
  assert.ok(refused instanceof CommandRefused);
  assert.match(refused.message, /of another repository; nothing enqueued/);
  assert.equal(f.record.runLooks, 0);
  assert.equal(f.record.enqueued, 0);
});

test('the active rules are read exactly; any other form blocks', () => {
  assert.deepEqual(requiredWorkflowEntries(rulesWith({ ...ENTRY, sha: null })), [
    { path: REQUIRED, repositoryId: REPOSITORY_ID, ref: 'refs/heads/main', sha: null },
  ]);
  for (const answer of [
    '{}',
    '[{}]',
    '[{"type":"workflows","parameters":{}}]',
    rulesWith({ ...ENTRY, extra: 1 }),
    rulesWith({ ...ENTRY, sha: 'short' }),
    '[{"type":"workflows","type":"x"}]',
  ])
    assert.throws(() => requiredWorkflowEntries(answer), answer);
});
