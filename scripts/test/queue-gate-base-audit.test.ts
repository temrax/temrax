// The push audit of a group's base, as the queue gate records it. GitHub is replaced by invented
// answers. Every expected reason is written by hand from the rule in docs/design/queue-gate.md,
// "The audit of the base", and every refused case stands beside its valid twin.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { createAuditScopeGit, decideAuditScope, triggersFullScan } from '../ci/main-audit-range.ts';
import { baseAudit, baseAuditLine } from '../queue-gate/v5/base-audit.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const BASE = 'b'.repeat(40);
const PARENT = 'a'.repeat(40);
const GROUP = 'c'.repeat(40);
const REPOSITORY = '4242';
const AUDIT = '.github/workflows/main-audit.yml';
const SCOPE_STEP = 'Determine audit scope';
const HISTORY_SCAN = 'Scan history for secrets';
const LIST_SCAN = 'Scan history with the general search list';
const LEGACY_HISTORY_SCAN = 'Scan the whole history for secrets';
const LEGACY_LIST_SCAN = 'Scan the whole history with the general search list';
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
const STEPS = ['Set up job', SCOPE_STEP, HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF, 'Complete job'].map(
  (name) => step(name),
);
const LEGACY_STEPS = [
  'Set up job',
  LEGACY_HISTORY_SCAN,
  LEGACY_LIST_SCAN,
  QUEUE_PROOF,
  'Complete job',
].map((name) => step(name));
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
  ...[SCOPE_STEP, HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF].flatMap(
    (name): [string, string, GitHub][] => [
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
    ],
  ),
  [
    'a mixed partial step set (new secret scan + legacy list scan)',
    'base_audit_steps',
    {
      jobs: [
        job({
          steps: [
            step('Set up job'),
            step(SCOPE_STEP),
            step(HISTORY_SCAN),
            step(LEGACY_LIST_SCAN),
            step(QUEUE_PROOF),
          ],
        }),
      ],
    },
  ],
  [
    'legacy steps accompanied by a skipped scope step',
    'base_audit_steps',
    {
      jobs: [
        job({
          steps: [...LEGACY_STEPS, step(SCOPE_STEP, 'skipped')],
        }),
      ],
    },
  ],
  [
    'a duplicate audit step',
    'base_audit_steps',
    {
      jobs: [job({ steps: [...STEPS, step(HISTORY_SCAN)] })],
    },
  ],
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
  ['one green run with its job and its four steps', {}],
  [
    'one legacy green run with its job and its three steps',
    { jobs: [job({ steps: LEGACY_STEPS })] },
  ],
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

test('base audit: the audit workflow has the job and the four steps under these names', () => {
  const lines = readFileSync(path.join(ROOT, AUDIT), 'utf8').split(/\r?\n/u);
  for (const line of [
    '    name: main-audit',
    ...[SCOPE_STEP, HISTORY_SCAN, LIST_SCAN, QUEUE_PROOF].map((name) => `      - name: ${name}`),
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

// ---- main-audit-range.ts (V1.285 incremental push audit scope) -------------------------------

function gitRepo(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'temrax-v1285-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (args: readonly string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test Author',
        GIT_AUTHOR_EMAIL: '1+test@users.noreply.github.com',
        GIT_COMMITTER_NAME: 'Test Author',
        GIT_COMMITTER_EMAIL: '1+test@users.noreply.github.com',
      },
    }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test Author']);
  git(['config', 'user.email', '1+test@users.noreply.github.com']);
  const write = (rel: string, content: string) => {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };
  const commit = (message: string, files: Record<string, string>) => {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    git(['add', '-A']);
    git(['commit', '-q', '-m', message]);
    return git(['rev-parse', 'HEAD']);
  };
  return { dir, git, write, commit };
}

function apiForShas(bySha: ReadonlyMap<string, GitHub>) {
  const asked: string[] = [];
  const runToSha = new Map<number, string>();
  let nextRunId = 1000;
  const runIdsBySha = new Map<string, number>();
  for (const sha of bySha.keys()) {
    const id = nextRunId++;
    runIdsBySha.set(sha, id);
    runToSha.set(id, sha);
  }
  const api = async (question: string) => {
    asked.push(question);
    const shaMatch = /head_sha=([0-9a-f]{40})/u.exec(question);
    if (shaMatch) {
      const sha = shaMatch[1]!;
      const world = bySha.get(sha);
      if (!world)
        return { status: 200, text: JSON.stringify({ total_count: 0, workflow_runs: [] }) };
      if (world.silent === 'runs') throw new Error('the request timed out');
      if (world.answer?.runs) return world.answer.runs;
      const id = runIdsBySha.get(sha) ?? 900;
      const list = world.runs ?? [run({ id, head_sha: sha })];
      return {
        status: 200,
        text: JSON.stringify({ total_count: world.runsTotal ?? list.length, workflow_runs: list }),
      };
    }
    const jobMatch = /\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs\?/u.exec(question);
    assert.ok(jobMatch, `unexpected API question: ${question}`);
    const runId = Number(jobMatch[1]);
    const attempt = Number(jobMatch[2]);
    const sha = runToSha.get(runId);
    const world = sha ? bySha.get(sha) : undefined;
    if (world?.silent === 'jobs') throw new Error('the request timed out');
    if (world?.answer?.jobs) return world.answer.jobs;
    const list = world?.jobs ?? [job({ run_id: runId, run_attempt: attempt, head_sha: sha })];
    return {
      status: 200,
      text: JSON.stringify({ total_count: world?.jobsTotal ?? list.length, jobs: list }),
    };
  };
  return { api, asked };
}

test('audit scope: incremental when prior main commit is green and rules, scanner and tool are unchanged', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('base', { 'packages/core/src/a.ts': 'export const a = 1;\n' });
  const c2 = repo.commit('product change', { 'packages/core/src/a.ts': 'export const a = 2;\n' });
  const mock = apiForShas(new Map([[c1, {}]]));

  const scope = await decideAuditScope({
    expectedHead: c2,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: mock.api,
  });

  assert.deepEqual(scope, {
    mode: 'incremental',
    range: `${c1}..${c2}`,
    reason: 'unchanged_rules_scanner_and_tool',
    base: c1,
    head: c2,
    trigger: null,
  });
  assert.equal(mock.asked.length, 2, 'only checks HEAD^1 runs and jobs');
});

test('audit scope: falls back across a pending or failed parent to the closest green ancestor', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('green base', { 'packages/a.ts': 'export const a = 1;\n' });
  const c2 = repo.commit('pending middle', { 'packages/b.ts': 'export const b = 1;\n' });
  const c3 = repo.commit('latest product', { 'packages/c.ts': 'export const c = 1;\n' });
  const mock = apiForShas(
    new Map([
      [c2, { runs: [run({ id: 2002, head_sha: c2, status: 'in_progress', conclusion: null })] }],
      [c1, {}],
    ]),
  );

  const scope = await decideAuditScope({
    expectedHead: c3,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: mock.api,
  });

  assert.equal(scope.mode, 'incremental');
  assert.equal(scope.range, `${c1}..${c3}`);
  assert.equal(scope.base, c1);
});

test('audit scope: immediate full scan when a rule is changed and reverted inside the interval', async (t) => {
  const repo = gitRepo(t);
  const initialRule = 'Z1 - old-marker-only\n';
  const c1 = repo.commit('green base', { '.githooks/lists/general.txt': initialRule });
  const c2 = repo.commit('add rule', {
    '.githooks/lists/general.txt': `${initialRule}Z9 - temporary-rule\n`,
  });
  const c3 = repo.commit('revert rule', { '.githooks/lists/general.txt': initialRule });
  assert.equal(repo.git(['diff', c1, c3]), '', 'net diff between c1 and c3 is empty');
  const mock = apiForShas(
    new Map([
      [c2, { runs: [run({ id: 3002, head_sha: c2, status: 'in_progress', conclusion: null })] }],
      [c1, {}],
    ]),
  );

  const scope = await decideAuditScope({
    expectedHead: c3,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: mock.api,
  });

  assert.equal(scope.mode, 'full');
  assert.equal(scope.range, '');
  assert.equal(scope.reason, 'rule_scanner_or_tool_changed');
  assert.equal(scope.trigger, '.githooks/lists/general.txt');
});

test('audit scope: immediate full scan when a side-branch merge commit touches a tool or rule file', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('green base', { 'temrax.pin.json': '{"commit":"aaa"}\n' });
  repo.git(['checkout', '-qb', 'side']);
  repo.commit('side pin update', { 'temrax.pin.json': '{"commit":"bbb"}\n' });
  repo.git(['checkout', '-q', 'main']);
  repo.commit('main doc', { 'docs/note.md': 'hello\n' });
  repo.git(['merge', '-q', '--no-ff', 'side', '-m', 'merge side']);
  const head = repo.git(['rev-parse', 'HEAD']);
  const mock = apiForShas(new Map([[c1, {}]]));

  const scope = await decideAuditScope({
    expectedHead: head,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: mock.api,
  });

  assert.equal(scope.mode, 'full');
  assert.equal(scope.range, '');
  assert.equal(scope.reason, 'rule_scanner_or_tool_changed');
  assert.equal(scope.trigger, 'temrax.pin.json');
});

test('audit scope: triggersFullScan covers every rule, scanner, workflow, and tool path and ignores ordinary files', () => {
  for (const triggering of [
    '.githooks/lists/general.txt',
    '.githooks/lib/checks.ts',
    '.github/workflows/main-audit.yml',
    '.github/workflows/ci.yml',
    '.gitleaks.toml',
    '.gitleaksignore',
    'nested/.gitleaksignore',
    'scripts/ci/main-audit-range.ts',
    'scripts/ci/queue-rules.ts',
    'scripts/queue-gate/v5/base-audit.ts',
    'temrax.config.json',
    'temrax.pin.json',
  ])
    assert.equal(triggersFullScan(triggering), true, triggering);

  for (const ordinary of [
    'packages/cli/src/init.ts',
    'packages/verify/src/history.ts',
    'docs/delivery/merge-queue.md',
    'README.md',
    'test/packed-install.test.mjs',
  ])
    assert.equal(triggersFullScan(ordinary), false, ordinary);
});

test('audit scope: immediate full scan when no prior green audit, API fails, ambiguous runs, shallow repo, or root commit', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('root', { 'packages/a.ts': 'export const a = 1;\n' });
  const rootScope = await decideAuditScope({
    expectedHead: c1,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: apiForShas(new Map()).api,
  });
  assert.equal(rootScope.mode, 'full');
  assert.equal(rootScope.reason, 'no_prior_commit');

  const c2 = repo.commit('second', { 'packages/a.ts': 'export const a = 2;\n' });
  const noGreen = await decideAuditScope({
    expectedHead: c2,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: apiForShas(new Map()).api,
  });
  assert.equal(noGreen.mode, 'full');
  assert.equal(noGreen.reason, 'no_prior_green_audit');

  const failingApi = apiForShas(new Map([[c1, { silent: 'runs' }]]));
  const unread = await decideAuditScope({
    expectedHead: c2,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: failingApi.api,
  });
  assert.equal(unread.mode, 'full');
  assert.equal(unread.reason, 'prior_audit_unreadable');
  assert.equal(failingApi.asked.length, 1);

  const ambiguous = await decideAuditScope({
    expectedHead: c2,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: apiForShas(
      new Map([[c1, { runs: [run({ id: 1, head_sha: c1 }), run({ id: 2, head_sha: c1 })] }]]),
    ).api,
  });
  assert.equal(ambiguous.mode, 'full');
  assert.equal(ambiguous.reason, 'prior_audit_unreadable');

  const shallow = await decideAuditScope({
    expectedHead: c2,
    repositoryId: REPOSITORY,
    git: { ...createAuditScopeGit(repo.dir), isShallow: () => true },
    api: apiForShas(new Map([[c1, {}]])).api,
  });
  assert.equal(shallow.mode, 'full');
  assert.equal(shallow.reason, 'shallow_repository');

  await assert.rejects(
    decideAuditScope({
      expectedHead: '0'.repeat(40),
      repositoryId: REPOSITORY,
      git: createAuditScopeGit(repo.dir),
      api: apiForShas(new Map([[c1, {}]])).api,
    }),
    /GITHUB_SHA/u,
  );
});

test('audit scope: newly added search rule immediately switches to full scan', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('old commit', { 'docs/old.txt': 'historical line\n' });
  const c2 = repo.commit('unrelated green commit', {
    'packages/ok.ts': 'export const ok = true;\n',
  });
  const c3 = repo.commit('add search rule matching old commit', {
    '.githooks/lists/general.txt': 'Z9 - new-rule\n',
  });
  assert.notEqual(c1, c2);

  const scope = await decideAuditScope({
    expectedHead: c3,
    repositoryId: REPOSITORY,
    git: createAuditScopeGit(repo.dir),
    api: apiForShas(new Map([[c2, {}]])).api,
  });
  assert.equal(scope.mode, 'full');
  assert.equal(scope.range, '');
  assert.equal(scope.reason, 'rule_scanner_or_tool_changed');
  assert.equal(scope.trigger, '.githooks/lists/general.txt');
});

test('audit scope CLI writes GITHUB_OUTPUT for both incremental and API-error full fallback', async (t) => {
  const repo = gitRepo(t);
  const c1 = repo.commit('base', { 'packages/a.ts': 'export const a = 1;\n' });
  const c2 = repo.commit('next', { 'packages/a.ts': 'export const a = 2;\n' });
  let failApi = false;
  const server = createServer((req, res) => {
    if (failApi) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"message":"boom"}');
      return;
    }
    const url = req.url ?? '';
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.includes(`/actions/runs?head_sha=${c1}&event=push`)) {
      res.end(JSON.stringify({ total_count: 1, workflow_runs: [run({ id: 777, head_sha: c1 })] }));
      return;
    }
    if (url.includes('/actions/runs/777/attempts/1/jobs?')) {
      res.end(
        JSON.stringify({
          total_count: 1,
          jobs: [job({ run_id: 777, run_attempt: 1, head_sha: c1 })],
        }),
      );
      return;
    }
    res.end(JSON.stringify({ total_count: 0, workflow_runs: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const apiUrl = `http://127.0.0.1:${address.port}`;
  const script = path.join(ROOT, 'scripts', 'ci', 'main-audit-range.ts');

  const outInc = path.join(repo.dir, 'out-inc.txt');
  await execFileAsync(process.execPath, [script], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: 'temrax/temrax',
      GITHUB_REPOSITORY_ID: REPOSITORY,
      GITHUB_SHA: c2,
      GITHUB_API_URL: apiUrl,
      GITHUB_TOKEN: 'test-token',
      GITHUB_OUTPUT: outInc,
    },
  });
  assert.equal(
    readFileSync(outInc, 'utf8'),
    `mode=incremental\nrange=${c1}..${c2}\nreason=unchanged_rules_scanner_and_tool\n`,
  );

  failApi = true;
  const outFull = path.join(repo.dir, 'out-full.txt');
  await execFileAsync(process.execPath, [script], {
    cwd: repo.dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REPOSITORY: 'temrax/temrax',
      GITHUB_REPOSITORY_ID: REPOSITORY,
      GITHUB_SHA: c2,
      GITHUB_API_URL: apiUrl,
      GITHUB_TOKEN: 'test-token',
      GITHUB_OUTPUT: outFull,
    },
  });
  assert.equal(readFileSync(outFull, 'utf8'), 'mode=full\nrange=\nreason=prior_audit_unreadable\n');
});
