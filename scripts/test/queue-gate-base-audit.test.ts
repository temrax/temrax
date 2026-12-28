// The push audit of a group's base, as the queue gate records it. GitHub is replaced by invented
// answers. Every expected reason is written by hand from the rule in docs/design/queue-gate.md,
// "The audit of the base", and every refused case stands beside its valid twin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { baseAudit, baseAuditLine } from '../queue-gate/v5/base-audit.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = 'b'.repeat(40);
const PARENT = 'a'.repeat(40);
const GROUP = 'c'.repeat(40);
const REPOSITORY = '4242';
const AUDIT = '.github/workflows/main-audit.yml';
const HISTORY_SCAN = 'Scan the whole history for secrets';
const LIST_SCAN = 'Scan the whole history with the general search list';
const QUEUE_PROOF = 'Prove the merge queue is the only path into main';

type Fields = Record<string, unknown>;

const run = (change: Fields = {}): Fields => ({
  id: 900,
  path: AUDIT,
  event: 'push',
  head_branch: 'main',
  head_sha: BASE,
  run_attempt: 1,
  status: 'completed',
  conclusion: 'success',
  repository: { id: 4242 },
  head_repository: { id: 4242 },
  ...change,
});
const step = (name: string, conclusion: string | null = 'success', status = 'completed') => ({
  name,
  status,
  conclusion,
});
const STEPS = ['Set up job', HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF, 'Complete job'].map((name) =>
  step(name),
);
const job = (change: Fields = {}): Fields => ({
  name: 'main-audit',
  run_id: 900,
  run_attempt: 1,
  head_sha: BASE,
  status: 'completed',
  conclusion: 'success',
  steps: STEPS,
  ...change,
});
/** The audit's steps with one of them in another state, or absent. */
const stepsWith = (name: string, other?: ReturnType<typeof step>) =>
  STEPS.flatMap((entry) => (entry.name === name ? (other ? [other] : []) : [entry]));

interface GitHub {
  readonly runs?: readonly unknown[];
  readonly runsTotal?: number;
  readonly jobs?: readonly unknown[];
  readonly jobsTotal?: number;
  /** Replaces the answer to the question for runs or for jobs. */
  readonly answer?: Partial<Record<'runs' | 'jobs', { status: number; text: string }>>;
  readonly silent?: 'runs' | 'jobs';
}

/** Answers without filtering, so that each field has to be checked by the reader itself. */
function gitHub(world: GitHub) {
  const asked: string[] = [];
  const api = async (question: string) => {
    asked.push(question);
    const kind = question.includes('/jobs?') ? 'jobs' : 'runs';
    if (world.silent === kind) throw new Error('the request timed out');
    const replaced = world.answer?.[kind];
    if (replaced !== undefined) return replaced;
    const [key, list, total] =
      kind === 'jobs'
        ? ['jobs', world.jobs ?? [job()], world.jobsTotal]
        : ['workflow_runs', world.runs ?? [run()], world.runsTotal];
    return {
      status: 200,
      text: JSON.stringify({ total_count: total ?? list.length, [key]: list }),
    };
  };
  return { api, asked };
}
const reasonIn = async (world: GitHub) =>
  (await baseAudit(BASE, REPOSITORY, gitHub(world).api)).reason;

const second = { run_attempt: 2 };
/** One row per refusal of the rule: what GitHub answers, and the reason that has to be recorded. */
const REFUSED: readonly (readonly [string, string, GitHub])[] = [
  ['no audit run at all', 'base_audit_missing', { runs: [] }],
  ['a queued run', 'base_audit_pending', { runs: [run({ status: 'queued', conclusion: null })] }],
  [
    'a run in progress',
    'base_audit_pending',
    { runs: [run({ status: 'in_progress', conclusion: null })] },
  ],
  [
    'a job still in progress',
    'base_audit_pending',
    { jobs: [job({ status: 'in_progress', conclusion: null })] },
  ],
  ['a failed run', 'base_audit_failed', { runs: [run({ conclusion: 'failure' })] }],
  ['a cancelled run', 'base_audit_failed', { runs: [run({ conclusion: 'cancelled' })] }],
  ['a run out of time', 'base_audit_failed', { runs: [run({ conclusion: 'timed_out' })] }],
  ['no job main-audit', 'base_audit_job', { jobs: [job({ name: 'other' })] }],
  ['two jobs main-audit', 'base_audit_job', { jobs: [job(), job()] }],
  ['a skipped job', 'base_audit_job', { jobs: [job({ conclusion: 'skipped' })] }],
  ['a job of another commit', 'base_audit_job', { jobs: [job({ head_sha: PARENT })] }],
  ['a job of another run', 'base_audit_job', { jobs: [job({ run_id: 901 })] }],
  ['a job of another attempt', 'base_audit_job', { jobs: [job(second)] }],
  ...[HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF].flatMap((name): [string, string, GitHub][] => [
    [
      `a skipped step "${name}"`,
      'base_audit_steps',
      { jobs: [job({ steps: stepsWith(name, step(name, 'skipped')) })] },
    ],
    [`no step "${name}"`, 'base_audit_steps', { jobs: [job({ steps: stepsWith(name) })] }],
    [
      `a renamed step "${name}"`,
      'base_audit_steps',
      { jobs: [job({ steps: stepsWith(name, step(`${name} again`)) })] },
    ],
  ]),
  ['only the audit of the parent', 'base_audit_missing', { runs: [run({ head_sha: PARENT })] }],
  ['only an audit of the group', 'base_audit_missing', { runs: [run({ head_sha: GROUP })] }],
  [
    'a green attempt with a red second one',
    'base_audit_failed',
    { runs: [run({ ...second, conclusion: 'failure' })] },
  ],
  [
    'a green attempt with a running second one',
    'base_audit_pending',
    { runs: [run({ ...second, status: 'in_progress', conclusion: null })] },
  ],
  ['two matching runs', 'base_audit_unreadable', { runs: [run(), run({ id: 901 })] }],
  ['a cut list of runs', 'base_audit_unreadable', { runsTotal: 2 }],
  ['a cut list of jobs', 'base_audit_unreadable', { jobsTotal: 2 }],
  ['a run without a number', 'base_audit_unreadable', { runs: [run({ id: '900' })] }],
  ['a run without a state', 'base_audit_unreadable', { runs: [run({ status: null })] }],
  [
    'an answer that is no list',
    'base_audit_unreadable',
    { answer: { runs: { status: 200, text: '{"total_count":0}' } } },
  ],
  [
    'an answer that is no JSON',
    'base_audit_unreadable',
    { answer: { jobs: { status: 200, text: '<html>' } } },
  ],
  [
    'a refused question that still carries a green run',
    'base_audit_unreadable',
    {
      answer: {
        runs: { status: 403, text: JSON.stringify({ total_count: 1, workflow_runs: [run()] }) },
      },
    },
  ],
  [
    'a run of another workflow',
    'base_audit_missing',
    { runs: [run({ path: '.github/workflows/other.yml' })] },
  ],
  ['a run of another event', 'base_audit_missing', { runs: [run({ event: 'workflow_dispatch' })] }],
  ['a run of another branch', 'base_audit_missing', { runs: [run({ head_branch: 'other' })] }],
  [
    'a run of another repository',
    'base_audit_missing',
    { runs: [run({ repository: { id: 4243 } })] },
  ],
  [
    'a run from the head of another repository',
    'base_audit_missing',
    { runs: [run({ head_repository: { id: 4243 } })] },
  ],
  ['no answer about the runs', 'base_audit_unreadable', { silent: 'runs' }],
  ['no answer about the jobs', 'base_audit_unreadable', { silent: 'jobs' }],
];

for (const [name, reason, world] of REFUSED)
  test(`base audit: ${name} is ${reason}`, async () => {
    assert.equal(await reasonIn(world), reason);
  });

/** The valid twins: the same surroundings with the one real, green audit of the base. */
const GREEN: readonly (readonly [string, GitHub])[] = [
  ['one green run with its job and its three steps', {}],
  [
    'a red first attempt with a green second one',
    { runs: [run(second)], jobs: [job({ run_attempt: 2 })] },
  ],
  [
    'the real run beside runs of another workflow, commit, event, branch and repository',
    {
      runs: [
        run({ id: 1, path: '.github/workflows/other.yml', conclusion: 'failure' }),
        run({ id: 2, head_sha: PARENT, conclusion: 'failure' }),
        run({ id: 3, event: 'workflow_dispatch', conclusion: 'failure' }),
        run({ id: 4, head_branch: 'other', conclusion: 'failure' }),
        run({ id: 5, repository: { id: 4243 }, conclusion: 'failure' }),
        run(),
      ],
    },
  ],
  [
    'another job beside main-audit',
    { jobs: [job({ name: 'other', conclusion: 'failure' }), job()] },
  ],
];

for (const [name, world] of GREEN)
  test(`base audit: ${name} is green`, async () => {
    assert.equal(await reasonIn(world), null);
  });

test('base audit: two questions about the base alone, however old the project is', async () => {
  const world = gitHub({ runs: [run(second)], jobs: [job({ run_attempt: 2 })] });
  await baseAudit(BASE, REPOSITORY, world.api);
  assert.deepEqual(world.asked, [
    `/actions/runs?head_sha=${BASE}&event=push&per_page=100`,
    '/actions/runs/900/attempts/2/jobs?per_page=100',
  ]);
});

test('base audit: the line names the verdict, the run and that nothing is blocked', () => {
  const judged = { id: 900, attempt: 2 };
  assert.equal(
    baseAuditLine({ reason: null, run: judged }),
    '- base audit (observing, blocks nothing): green; run 900 attempt 2',
  );
  assert.equal(
    baseAuditLine({ reason: 'base_audit_failed', run: judged }),
    '- base audit (observing, blocks nothing): base_audit_failed; run 900 attempt 2',
  );
  assert.equal(
    baseAuditLine({ reason: 'base_audit_missing', run: null }),
    '- base audit (observing, blocks nothing): base_audit_missing',
  );
});

test('base audit: the audit workflow has the job and the three steps under these names', () => {
  const lines = readFileSync(path.join(ROOT, AUDIT), 'utf8').split(/\r?\n/u);
  for (const line of [
    '    name: main-audit',
    ...[HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF].map((name) => `      - name: ${name}`),
  ])
    assert.equal(lines.filter((entry) => entry === line).length, 1, line);
});

test('base audit: the configuration records the stage observing', () => {
  const { delivery } = JSON.parse(readFileSync(path.join(ROOT, 'temrax.config.json'), 'utf8')) as {
    delivery: { stages: { component: string; stage: string }[] };
  };
  assert.deepEqual(
    delivery.stages.filter((entry) => entry.component === 'base-audit').map(({ stage }) => stage),
    ['observing'],
  );
});
