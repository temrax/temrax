// The checked `gh` command: its own verbs, texts checked before `gh` runs, `gh` is a stub, no
// network. gitleaks must be on PATH.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test, type TestContext } from 'node:test';

import { HookBlocked } from '../../.githooks/lib/process.ts';
import { PUBLIC_LIST_FOLDER, loadSearchList } from '../../.githooks/lib/search-list.ts';
import {
  PRIVATE_WORD,
  createSandbox,
  fakeGithubToken,
  writePrivateList,
} from '../../.githooks/test/sandbox.ts';
import {
  ADMISSION_POLL_MS,
  ADMISSION_WAIT_MS,
  CI_WORKFLOW,
  CommandRefused,
  ENQUEUE_MUTATION,
  enqueuedEntryOf,
  planCall,
  gateStageOf,
  readSubmitAnswer,
  runCheckedGh,
  submitStateText,
  submitToQueue,
  SUBMIT_QUERY,
  targetOfOrigin,
  type GatedSubmit,
  type GhSeams,
  type MergingAccount,
} from '../checked-gh.ts';
import { ENQUEUE_MUTATION as ADAPTER_ENQUEUE_MUTATION } from '../../packages/vcs-github/src/answers.ts';
import {
  answerFor,
  selectionMismatch,
} from '../../packages/vcs-github/test/support/graphql-shape.ts';

const CHECKED_GH = path.resolve(import.meta.dirname, '..', 'checked-gh.ts');
const EXIT_FINDINGS = 1;
const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const BASE_TIP = 'c'.repeat(40);
const SUBMIT = ['pr', 'submit', '7', '--expected-head', COMMIT];

/** A configuration text at the tip of the base branch whose stage plan holds `stages`. */
function configText(...stages: Record<string, unknown>[]): string {
  return JSON.stringify({ schemaVersion: 4, delivery: { stages } });
}
const ROUTER_ONLY = configText({ component: 'router', stage: 'required' });
const gateAt = (stage: string) =>
  configText({ component: 'router', stage: 'required' }, { component: 'gate', stage });

/** The base branch's tip with the configuration `text` there (`null`: no file). */
function baseRef(text: string | null = ROUTER_ONLY): Record<string, unknown> {
  return {
    target: {
      oid: BASE_TIP,
      file: text === null ? null : { object: { text, isTruncated: false } },
    },
  };
}

/** The GraphQL answer on a pull request to submit; open, ready, not queued unless changed. */
function submitAnswer(pullRequest: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: 'PR_kwDOAbc123',
          state: 'OPEN',
          isDraft: false,
          headRefOid: COMMIT,
          baseRefName: 'main',
          headRefName: 'claude/topic',
          headRepository: { nameWithOwner: 'o/r' },
          mergeQueueEntry: null,
          baseRef: baseRef(),
          ...pullRequest,
        },
      },
    },
  });
}

/** One CI workflow run of the pull request at the expected head, as the REST API lists it. */
function workflowRun(run: Record<string, unknown> = {}): Record<string, unknown> {
  const id = Number(run.id ?? 100);
  return {
    id,
    run_number: id,
    run_attempt: 1,
    event: 'pull_request',
    path: CI_WORKFLOW,
    status: 'completed',
    head_sha: COMMIT,
    head_branch: 'claude/topic',
    head_repository: { full_name: 'o/r' },
    pull_requests: [{ number: 7 }],
    html_url: `https://github.com/o/r/actions/runs/${id}`,
    ...run,
  };
}

function runsAnswer(...runs: Record<string, unknown>[]): string {
  return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
}

/** The jobs of a run's latest attempt: a part, and `ci-gate` in the given state. */
function jobsAnswer(status: string, conclusion: string | null): string {
  const jobs = [
    { name: 'plan', status: 'completed', conclusion: 'success' },
    { name: 'ci-gate', status, conclusion },
  ];
  return JSON.stringify({ total_count: jobs.length, jobs });
}

const GREEN_JOBS = jobsAnswer('completed', 'success');

interface GhCall {
  readonly args: readonly string[];
  /** Content of every `--option=<file>` argument at call time, by option. */
  readonly files: ReadonlyMap<string, string>;
}

interface Fixture {
  readonly folder: string;
  readonly calls: GhCall[];
  readonly output: string[];
  /** The admission reads, in order: `runs at <clock>` and `jobs of <run id>`. */
  readonly looks: string[];
  readonly clock: number;
  writeText(name: string, content: string): string;
  run(args: readonly string[], account?: MergingAccount): number;
  /** The submit of pull request 7 at the expected head, as the gate launcher calls it. */
  submit(gated: GatedSubmit, account?: MergingAccount): number;
}

const CLEAN_ACCOUNT: MergingAccount = { name: 'Ada Example', login: 'ada-example' };
const FILE_OPTIONS = ['--body-file'];

/** A stub `gh` that records its arguments and the content of every file argument at call time. */
function fixture(
  t: TestContext,
  options: {
    readSubmit?: () => string;
    postStatus?: number;
    /** The runs answer at each look; the last one repeats. Default: one green admission run. */
    runs?: readonly string[];
    /** The jobs answer of a run by its id. Default: a green `ci-gate`. */
    jobs?: (runId: number) => string;
    /** The enqueue answer. Default: an entry at the head the call names. */
    enqueueAnswer?: (head: string) => string;
    queueAnswer?: (index: number) => { status: number; stdout: string };
  } = {},
): Fixture {
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-checked-gh-test-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const searchList = loadSearchList({
    publicFolder: PUBLIC_LIST_FOLDER,
    privateFile: writePrivateList(path.join(folder, 'private')),
  });
  const calls: GhCall[] = [];
  const output: string[] = [];
  const looks: string[] = [];
  let clock = 0;
  return {
    folder,
    calls,
    output,
    looks,
    get clock() {
      return clock;
    },
    writeText(name, content) {
      const file = path.join(folder, name);
      writeFileSync(file, content);
      return file;
    },
    run(args, account = CLEAN_ACCOUNT) {
      return runCheckedGh(args, searchList, seams(account));
    },
    submit(gated, account = CLEAN_ACCOUNT) {
      return submitToQueue(
        { number: '7', expectedHead: COMMIT },
        { host: 'github.com', repository: 'o/r' },
        searchList,
        seams(account),
        gated,
      );
    },
  };
  function seams(account: MergingAccount): GhSeams {
    return {
      runGh(ghArgs) {
        const files = new Map<string, string>();
        for (const argument of ghArgs) {
          const [option = '', value = ''] = argument.split(/=(.*)/s);
          if (FILE_OPTIONS.includes(option)) {
            files.set(option, readFileSync(path.resolve(folder, value), 'utf8'));
          }
        }
        calls.push({ args: ghArgs, files });
        return options.postStatus ?? 0;
      },
      runGhForAnswer(ghArgs) {
        calls.push({ args: ghArgs, files: new Map() });
        if (options.queueAnswer) return options.queueAnswer(calls.length - 1);
        const head = ghArgs.find((argument) => argument.startsWith('head='))?.slice(5) ?? '';
        return {
          status: options.postStatus ?? 0,
          stdout:
            options.enqueueAnswer?.(head) ??
            JSON.stringify({
              data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQE_${head.slice(0, 8)}` } } },
            }),
        };
      },
      readSubmitState: options.readSubmit ?? (() => submitAnswer()),
      readAdmissionRuns(head, target) {
        assert.equal(head, COMMIT);
        assert.deepEqual(target, { host: 'github.com', repository: 'o/r' });
        const answers = options.runs ?? [runsAnswer(workflowRun())];
        looks.push(`runs at ${clock}`);
        return answers[Math.min(looks.length - 1, answers.length - 1)] ?? '';
      },
      readRunJobs(runId) {
        looks.push(`jobs of ${runId}`);
        return options.jobs?.(runId) ?? GREEN_JOBS;
      },
      // No required workflow: the wait for its pull request stage reads nothing more
      // (queue-gate-submit.test.ts covers the entry case).
      readActiveRules: () => '[]',
      readRepository: () => assert.fail('no required workflow, no repository read'),
      readPullRequestRuns: () => assert.fail('no required workflow, no run read'),
      sleep(milliseconds) {
        clock += milliseconds;
      },
      now: () => clock,
      readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
      readMergingAccount: () => account,
      say: (line) => output.push(line),
      workingFolder: folder,
    };
  }
}

test('a pull request text with a blocked name is rejected; list and rule are named, the text is not', (t) => {
  const f = fixture(t);
  const body = f.writeText('body.md', `## Summary\n\nWritten with ${PRIVATE_WORD}.\n`);

  const status = f.run(['pr', 'create', '--title', 'Add a feature', '--body-file', body]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0, 'gh must not run');
  const printed = f.output.join('\n');
  assert.match(printed, /blocked: private list rule line 2 \[Z3\] in text body\.md line 3/);
  assert.match(printed, /nothing posted/);
  assert.doesNotMatch(printed, new RegExp(PRIVATE_WORD, 'i'));
  assert.doesNotMatch(printed, /Written with/);
});

test('a clean text reaches gh unchanged, through a checked copy that is removed afterwards', (t) => {
  const f = fixture(t);
  const text =
    '## Summary\n\nA clean body with ümlauts and `code`.\r\n\r\n| A | B |\r\n| --- | --- |\r\n| a | b |\r\n';
  const body = f.writeText('body.md', text);

  const status = f.run([
    'pr',
    'create',
    '--title',
    'Add a feature',
    '--body-file',
    body,
    '--draft',
  ]);

  assert.equal(status, 0);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.ok(call);
  assert.deepEqual(call.args.slice(0, 5), [
    'pr',
    'create',
    '--repo=github.com/o/r',
    '--title=Add a feature',
    '--draft',
  ]);
  assert.equal(call.files.get('--body-file'), text);
  const copy = call.args.at(-1) ?? '';
  assert.match(copy, /^--body-file=\.checked-gh-[^\\/]+[\\/]text-0$/, 'short relative path');
  assert.throws(() => readFileSync(path.resolve(f.folder, copy.split('=')[1] ?? '')), /ENOENT/);
});

test('the command builds the gh call of each verb itself', () => {
  const plans: ReadonlyArray<readonly [readonly string[], readonly string[]]> = [
    [
      ['pr', 'edit', '7', '--title=New'],
      ['pr', 'edit', '7', '--title=New'],
    ],
    [
      ['pr', 'review', '7', '--approve'],
      ['pr', 'review', '7', '--approve'],
    ],
    [
      ['pr', 'ready', '7'],
      ['pr', 'ready', '7'],
    ],
    [
      ['pr', 'update-branch', '7'],
      ['pr', 'update-branch', '7'],
    ],
    [
      ['pr', 'create', '--title', '-starts with a dash', '--body-file', 'b.md'],
      ['pr', 'create', '--title=-starts with a dash'],
    ],
  ];
  for (const [args, ghArgs] of plans) assert.deepEqual(planCall(args).ghArgs, ghArgs);
});

test('ci run starts only the full workflow on main at the repository of origin', (t) => {
  const f = fixture(t);
  const args = ['ci', 'run'];
  for (const extra of [
    ['release.yml'],
    ['--ref=other'],
    ['--repo=other/project'],
    ['--field', 'part=1'],
  ])
    assert.throws(() => planCall([...args, ...extra]), CommandRefused);
  assert.equal(f.run(args), 0);
  assert.deepEqual(
    f.calls.map((call) => call.args),
    [['workflow', 'run', '--repo=github.com/o/r', 'ci.yml', '--ref=main']],
  );
});

const RUN_ID = '50000000001';
const RERUN = ['ci', 'rerun', RUN_ID];
const RUN_API = 'repos/o/r/actions/runs/50000000001';
const READ_RUN = ['api', '--hostname=github.com', '-X', 'GET', RUN_API];
const FULL_RUN = workflowRun({
  id: Number(RUN_ID),
  event: 'workflow_dispatch',
  head_branch: 'main',
  repository: { id: 17, full_name: 'o/r' },
  head_repository: { id: 17, full_name: 'o/r' },
  pull_requests: [],
  conclusion: 'failure',
});

test('ci rerun repeats the whole original run after a failed manual or scheduled full check', (t) => {
  for (const [event, conclusion] of [
    ['workflow_dispatch', 'failure'],
    ['schedule', 'cancelled'],
    ['workflow_dispatch', 'timed_out'],
  ]) {
    const f = fixture(t, {
      queueAnswer: () => ({
        status: 0,
        stdout: JSON.stringify({ ...FULL_RUN, event, conclusion }),
      }),
    });
    assert.equal(f.run(RERUN), 0);
    assert.deepEqual(
      f.calls.map((call) => call.args),
      [READ_RUN, ['api', '--hostname=github.com', '-X', 'POST', RUN_API + '/rerun']],
    );
  }
});

test('ci rerun refuses green, unfinished, unrelated and unreadable runs before writing', (t) => {
  const refusals = [
    { conclusion: 'success' },
    { conclusion: null },
    { conclusion: 'unknown' },
    { status: 'in_progress' },
    { status: 'queued' },
    { id: 123 },
    { path: '.github/workflows/release.yml' },
    { head_branch: 'topic' },
    { head_sha: '' },
    { event: 'pull_request' },
    { event: 'merge_group' },
    { event: 'push' },
    { repository: { id: 17, full_name: 'elsewhere/repo' } },
    { head_repository: { id: 18, full_name: 'fork/r' } },
    { head_repository: null },
  ];
  for (const answer of [
    ...refusals.map((fields) => ({
      status: 0,
      stdout: JSON.stringify({ ...FULL_RUN, ...fields }),
    })),
    { status: 1, stdout: JSON.stringify(FULL_RUN) },
    { status: 0, stdout: '{' },
  ]) {
    const f = fixture(t, { queueAnswer: () => answer });
    assert.throws(() => f.run(RERUN), /CI run/u);
    assert.deepEqual(
      f.calls.map((call) => call.args),
      [READ_RUN],
    );
  }
});

test('ci rerun takes only a run ID and leaves existing number limits alone', () => {
  for (const id of ['', '0', '-1', '01', '12/jobs', '9007199254740992', '1e2'])
    assert.throws(() => planCall(['ci', 'rerun', id]), CommandRefused);
  for (const extra of ['--failed', '--job=1', '--repo=o/other', '1', '--debug'])
    assert.throws(() => planCall([...RERUN, extra]), CommandRefused);
  assert.throws(() => planCall(['pr', 'ready', RUN_ID]), CommandRefused);
});

test('closing a withdrawn pull request cannot publish a comment or delete its branch', () => {
  const args = ['pr', 'close', '7'];
  assert.deepEqual(planCall(args).ghArgs, args);
  for (const extra of [['--comment', 'text'], ['--delete-branch'], ['--repo', 'another/project']]) {
    assert.throws(() => planCall([...args, ...extra]), CommandRefused);
  }
});

test('a blocked name in the title is rejected', (t) => {
  const f = fixture(t);
  const body = f.writeText('body.md', 'clean\n');

  const status = f.run([
    'issue',
    'create',
    '--title',
    `About ${PRIVATE_WORD}`,
    '--body-file',
    body,
  ]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.match(f.output.join('\n'), /private list rule line 2 \[Z3\] in text arguments line 2/);
});

test('a secret in a comment body is rejected by gitleaks without printing it', (t) => {
  const f = fixture(t);
  const token = fakeGithubToken();
  const body = f.writeText('comment.md', `token ${token}\n`);

  const status = f.run(['pr', 'comment', '7', '--body-file', body]);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  const printed = f.output.join('\n');
  assert.match(printed, /blocked: gitleaks rule github-pat \[Z0\]/);
  assert.ok(!printed.includes(token));
});

test('review, edit and issue comment bodies are checked like pull request bodies', (t) => {
  const f = fixture(t);
  const dirty = f.writeText('dirty.md', `${PRIVATE_WORD}\n`);

  assert.equal(f.run(['pr', 'review', '7', '--comment', '--body-file', dirty]), EXIT_FINDINGS);
  assert.equal(f.run(['pr', 'edit', '7', `--body-file=${dirty}`]), EXIT_FINDINGS);
  assert.equal(f.run(['issue', 'comment', '3', '--body-file', dirty]), EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.equal(f.run(['pr', 'update-branch', '7']), 0);
  assert.deepEqual(f.calls[0]?.args, ['pr', 'update-branch', '--repo=github.com/o/r', '7']);
});

test('pr merge is refused in every form before anything is read: no direct merge exists', (t) => {
  const f = fixture(t, {
    readSubmit: () => {
      throw new Error('no read');
    },
  });
  for (const args of [
    ['pr', 'merge', '7', '--match-head-commit', COMMIT],
    ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--delete-branch'],
    ['pr', 'merge', '7'],
  ])
    assert.throws(
      () => f.run(args, { name: `Ada ${PRIVATE_WORD}`, login: 'ada-example' }),
      (error: Error) =>
        error instanceof CommandRefused && /pr merge is refused/.test(error.message),
    );
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.output, []);
  // Its twin: the queue's entrance runs.
  assert.equal(fixture(t).run(SUBMIT), 0);
});

test('every call targets the repository of origin; GH_REPO and GH_HOST are refused', () => {
  const target = { host: 'github.com', repository: 'temrax/temrax' };
  for (const url of [
    'https://github.com/temrax/temrax.git',
    'https://github.com/temrax/temrax',
    'git@github.com:temrax/temrax.git',
    'ssh://git@github.com/temrax/temrax.git',
  ]) {
    assert.deepEqual(targetOfOrigin(`${url}\n`, {}), target, url);
  }
  assert.throws(
    () => targetOfOrigin('https://github.com/temrax/temrax.git', { GH_REPO: 'o/r' }),
    CommandRefused,
  );
  assert.throws(
    () => targetOfOrigin('https://github.com/temrax/temrax.git', { GH_HOST: 'x.example' }),
    CommandRefused,
  );
  assert.throws(() => targetOfOrigin('/srv/git/temrax.git', {}), CommandRefused);
});

// Earlier versions passed gh arguments through; the rows marked with a review round are forms that
// then reached gh unchecked. Now nothing outside the verbs and their options is accepted.
const REFUSED: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['unknown verb', ['release', 'create', 'v1']],
  ['read verb', ['pr', 'view', '7']],
  ['no verb', []],
  ['inline body', ['pr', 'create', '--title', 'x', '--body', 'inline']],
  ['short body option', ['pr', 'create', '--title', 'x', '-b', 'inline']],
  ['fill from commits', ['pr', 'create', '--fill']],
  ['browser', ['pr', 'create', '--title', 'x', '--body-file', 'b.md', '--web']],
  ['editor', ['issue', 'create', '--title', 'x', '--editor']],
  ['template', ['pr', 'create', '--title', 'x', '--template', 'bug.md']],
  ['body from standard input', ['issue', 'comment', '3', '--body-file', '-']],
  ['missing body', ['pr', 'comment', '3']],
  ['missing title', ['pr', 'create', '--body-file', 'b.md']],
  ['body option without value', ['pr', 'comment', '3', '--body-file']],
  ['option twice', ['pr', 'comment', '3', '--body-file', 'a.md', '--body-file', 'b.md']],
  ['flag with a value', ['pr', 'create', '--title', 'x', '--body-file', 'b.md', '--draft=yes']],
  ['extra word', ['pr', 'comment', '3', 'extra', '--body-file', 'b.md']],
  ['bad number', ['pr', 'comment', '-3', '--body-file', 'b.md']],
  ['edit without change', ['pr', 'edit', '7']],
  ['review without mode', ['pr', 'review', '7', '--body-file', 'b.md']],
  ['review with two modes', ['pr', 'review', '7', '--approve', '--comment', '--body-file', 'b.md']],
  ['review comment without body', ['pr', 'review', '7', '--request-changes']],
  ['merge without head commit', ['pr', 'merge', '7']],
  ['merge with short head commit', ['pr', 'merge', '7', '--match-head-commit', 'abc123']],
  ['merge admin', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--admin']],
  ['merge auto', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--auto']],
  ['merge with inline body', ['pr', 'merge', '7', '--match-head-commit', COMMIT, '-b', 'x']],
  [
    'round 5: base64 content through a generic API write',
    ['api', 'PUT', 'repos/o/r/contents/a.txt', '--body-file', 'b.json'],
  ],
  ['round 5: merge through a generic API write', ['api', 'PUT', 'repos/o/r/pulls/7/merge']],
  ['update-branch as rebase', ['pr', 'update-branch', '7', '--rebase']],
  ['round 1: field file with =', ['api', 'POST', 'repos/o/r/issues', '-F=body=@body.md']],
  ['round 1: options before merge', ['pr', '--repo=o/r', 'merge', '7', '--admin']],
  [
    'round 3: merge on another repository',
    ['pr', 'merge', '7', '--match-head-commit', COMMIT, '--repo', 'other.example/o/r'],
  ],
  [
    'round 2: template hides input',
    ['api', 'POST', 'repos/o/r/issues', '--template', '-F', '--input', 'dirty.json'],
  ],
  [
    'round 4: JSON escapes in a generic API body',
    ['api', 'POST', 'repos/o/r/issues', '--input', 'body.json'],
  ],
  ['api field', ['api', 'POST', 'repos/o/r/issues', '-f', 'title=x']],
  ['api cluster', ['api', 'POST', 'repos/o/r/issues', '-iF', 'body=@b.md']],
  ['api GET', ['api', 'GET', 'repos/o/r']],
  ['api lower-case method', ['api', 'post', 'repos/o/r/issues']],
  ['api endpoint like an option', ['api', 'POST', '--input']],
  ['api endpoint with a host', ['api', 'POST', 'https://example.com/x']],
  ['api graphql query inline', ['api', 'POST', 'graphql', '-f', 'query=x']],
];

test('refused: every form in the table is refused before anything runs', (t) => {
  const f = fixture(t);
  for (const [name, args] of REFUSED) {
    assert.throws(() => f.run(args), CommandRefused, name);
  }
  assert.equal(f.calls.length, 0);
});

test('a refusal never prints the refused argument', () => {
  assert.throws(
    () => planCall(['pr', 'comment', '3', PRIVATE_WORD, '--body-file', 'b.md']),
    (error: Error) => error instanceof CommandRefused && !error.message.includes(PRIVATE_WORD),
  );
});

test('a submit is refused when the display name of the merging account hits a list; the name is never printed', (t) => {
  const f = fixture(t);
  const account = { name: `Ada ${PRIVATE_WORD}`, login: 'ada-example' };

  const status = f.run(SUBMIT, account);

  assert.equal(status, EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  const printed = f.output.join('\n');
  assert.match(printed, /private list rule line 2 \[Z3\] in merging account display name/);
  assert.match(printed, /merge refused/);
  assert.doesNotMatch(printed, new RegExp(PRIVATE_WORD, 'i'));
  assert.doesNotMatch(printed, /Ada/);
  // An empty name is replaced by the login, which is checked the same way.
  assert.equal(fixture(t).run(SUBMIT, { name: ' ', login: PRIVATE_WORD }), EXIT_FINDINGS);
  assert.equal(fixture(t).run(SUBMIT, { name: ' ', login: 'ada-example' }), 0);
});

// ---- pr submit ----
const ENQUEUE_CALL = [
  'api',
  'graphql',
  '--hostname=github.com',
  '-f',
  `query=${ENQUEUE_MUTATION}`,
  '-f',
  'id=PR_kwDOAbc123',
  '-f',
  `head=${COMMIT}`,
];

test('submit: a draft is marked ready, then exactly the expected head is enqueued', (t) => {
  const f = fixture(t, { readSubmit: () => submitAnswer({ isDraft: true }) });
  assert.equal(f.run(SUBMIT), 0);
  assert.deepEqual(
    f.calls.map((call) => call.args),
    [['pr', 'ready', '7', '--repo=github.com/o/r'], ENQUEUE_CALL],
  );
  assert.match(ENQUEUE_MUTATION, /expectedHeadOid: \$head/);
  assert.doesNotMatch(ENQUEUE_MUTATION, /jump/);
});

test('submit: a ready pull request is only enqueued; a failed ready step enqueues nothing', (t) => {
  const ready = fixture(t);
  assert.equal(ready.run(SUBMIT), 0);
  assert.deepEqual(
    ready.calls.map((call) => call.args),
    [ENQUEUE_CALL],
  );
  const failing = fixture(t, { readSubmit: () => submitAnswer({ isDraft: true }), postStatus: 4 });
  assert.equal(failing.run(SUBMIT), 4);
  assert.equal(failing.calls.length, 1, 'nothing after the failed ready step');
});

test('submit: the same head again is a no-op; a merged pull request changes nothing', (t) => {
  const queued = fixture(t, {
    readSubmit: () => submitAnswer({ mergeQueueEntry: { id: 'MQE_kwDOAbc123' } }),
    // Even with a red admission now: the queued head is not enqueued again or taken out.
    jobs: () => jobsAnswer('completed', 'failure'),
  });
  assert.equal(queued.run(SUBMIT), 0);
  assert.equal(queued.calls.length, 0);
  assert.deepEqual(queued.looks, [], 'a queued head reads no admission');
  assert.match(queued.output.join('\n'), /already in the merge queue/);
  const merged = fixture(t, { readSubmit: () => submitAnswer({ state: 'MERGED' }) });
  assert.equal(merged.run(SUBMIT), 0);
  assert.equal(merged.calls.length, 0);
});

test('submit: another head, on the pull request or in the queue, is refused before any write', (t) => {
  const refusals: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ['head moved', { headRefOid: OTHER_COMMIT }],
    ['closed', { state: 'CLOSED' }],
    ['other base', { baseRefName: 'release' }],
  ];
  for (const [name, change] of refusals) {
    const f = fixture(t, { readSubmit: () => submitAnswer(change) });
    assert.throws(() => f.run(SUBMIT), CommandRefused, name);
    assert.equal(f.calls.length, 0, name);
  }
});

test('submit: an unreadable answer blocks; options are exact; there is no admin path', (t) => {
  for (const answer of [
    'not json',
    JSON.stringify({ errors: [{ message: 'x' }] }),
    submitAnswer({ id: 'MDExO..' }),
    submitAnswer({ headRefOid: 'abc' }),
    submitAnswer({ isDraft: 'false' }),
    submitAnswer({ mergeQueueEntry: { id: 7 } }),
    submitAnswer({ mergeQueueEntry: {} }),
    submitAnswer({ mergeQueueEntry: undefined }),
    submitAnswer({ headRefName: undefined }),
    submitAnswer({ headRepository: {} }),
  ])
    assert.throws(() => readSubmitAnswer(answer), HookBlocked, answer);
  const f = fixture(t);
  for (const args of [
    ['pr', 'submit', '7'],
    ['pr', 'submit', '7', '--expected-head', 'abc'],
    ['pr', 'submit', '7', '--expected-head', COMMIT, '--admin'],
    ['pr', 'submit', 'x', '--expected-head', COMMIT],
  ])
    assert.throws(() => f.run(args), CommandRefused, args.join(' '));
  assert.equal(f.calls.length, 0);
});

test('submit: the merging account is checked like a merge before anything is written', (t) => {
  const f = fixture(t, { readSubmit: () => submitAnswer({ isDraft: true }) });
  assert.equal(f.run(SUBMIT, { name: `Ada ${PRIVATE_WORD}`, login: 'ada-example' }), EXIT_FINDINGS);
  assert.equal(f.calls.length, 0);
  assert.doesNotMatch(f.output.join('\n'), new RegExp(PRIVATE_WORD, 'i'));
});

// ---- pr submit: the admission run ----

function enqueued(f: Fixture): boolean {
  return f.calls.some((call) => call.args.includes(`query=${ENQUEUE_MUTATION}`));
}

test('submit: a green admission of the newest run at the expected head enqueues at once', (t) => {
  const f = fixture(t);
  assert.equal(f.run(SUBMIT), 0);
  assert.ok(enqueued(f));
  assert.deepEqual(f.looks, ['runs at 0', 'jobs of 100']);
  assert.equal(f.clock, 0, 'no wait');
  assert.match(f.output.join('\n'), /admission ci-gate green .*runs\/100/);
});

test('submit: a red, older-green-only, missing or running admission never enqueues', (t) => {
  const cases: ReadonlyArray<
    readonly [string, { runs?: readonly string[]; jobs?: (runId: number) => string }, RegExp]
  > = [
    ['red', { jobs: () => jobsAnswer('completed', 'failure') }, /is red .*failure.*runs\/100/],
    ['cancelled', { jobs: () => jobsAnswer('completed', 'cancelled') }, /is red/],
    [
      'an older green run under a newer red one',
      {
        runs: [runsAnswer(workflowRun({ id: 100 }), workflowRun({ id: 101 }))],
        jobs: (runId) => (runId === 101 ? jobsAnswer('completed', 'failure') : GREEN_JOBS),
      },
      /is red .*runs\/101/,
    ],
    [
      'an older green run under a newer running one',
      {
        runs: [
          runsAnswer(workflowRun({ id: 101, status: 'in_progress' }), workflowRun({ id: 100 })),
        ],
        jobs: (runId) => (runId === 101 ? jobsAnswer('in_progress', null) : GREEN_JOBS),
      },
      /within 300 s .*in_progress.*runs\/101/,
    ],
    ['missing', { runs: [runsAnswer()] }, /within 300 s \(no CI run/],
    ['running', { jobs: () => jobsAnswer('queued', null) }, /within 300 s .*queued/],
    [
      'only a draft run with a skipped gate',
      { jobs: () => jobsAnswer('completed', 'skipped') },
      /within 300 s .*draft run/,
    ],
    [
      'a run that ended without ci-gate',
      { jobs: () => JSON.stringify({ total_count: 0, jobs: [] }) },
      /is red .*without ci-gate/,
    ],
  ];
  for (const [name, options, message] of cases) {
    const f = fixture(t, options);
    assert.throws(() => f.run(SUBMIT), message, name);
    assert.equal(enqueued(f), false, name);
    assert.ok(f.clock <= ADMISSION_WAIT_MS + ADMISSION_POLL_MS, `${name}: bounded wait`);
  }
});

test('submit: runs of another workflow, event, head, branch, repository or pull request do not count', (t) => {
  for (const other of [
    { path: '.github/workflows/main-audit.yml' },
    { event: 'merge_group' },
    { event: 'push' },
    { head_sha: OTHER_COMMIT },
    { head_branch: 'claude/other' },
    { head_repository: { full_name: 'fork/r' } },
    { pull_requests: [{ number: 8 }] },
  ]) {
    const f = fixture(t, { runs: [runsAnswer(workflowRun({ id: 105, ...other }))] });
    assert.throws(() => f.run(SUBMIT), /no CI run/, JSON.stringify(other));
    assert.equal(enqueued(f), false);
  }
  // GitHub leaves the pull request list of a run empty in some states: branch and head decide.
  const unnamed = fixture(t, { runs: [runsAnswer(workflowRun({ pull_requests: [] }))] });
  assert.equal(unnamed.run(SUBMIT), 0);
  assert.ok(enqueued(unnamed));
  // A pull request whose head repository is gone matches no run.
  const gone = fixture(t, { readSubmit: () => submitAnswer({ headRepository: null }) });
  assert.throws(() => gone.run(SUBMIT), /no CI run/);
});

test('submit: after marking a draft ready it waits, bounded, for the admission run it started', (t) => {
  const draftRun = workflowRun({ id: 100 });
  const readyRun = workflowRun({ id: 101, status: 'in_progress' });
  const f = fixture(t, {
    readSubmit: () => submitAnswer({ isDraft: true }),
    runs: [
      runsAnswer(draftRun),
      runsAnswer(readyRun, draftRun),
      runsAnswer({ ...readyRun, status: 'completed' }, draftRun),
    ],
    jobs: (runId) => {
      if (runId === 100) return jobsAnswer('completed', 'skipped');
      return f.looks.filter((look) => look === 'jobs of 101').length < 2
        ? jobsAnswer('in_progress', null)
        : GREEN_JOBS;
    },
  });
  assert.equal(f.run(SUBMIT), 0);
  assert.deepEqual(f.calls[0]?.args, ['pr', 'ready', '7', '--repo=github.com/o/r']);
  assert.ok(enqueued(f));
  assert.equal(f.calls.length, 2);
  assert.equal(f.clock, 2 * ADMISSION_POLL_MS);
  assert.deepEqual(f.looks, [
    'runs at 0',
    'jobs of 100',
    `runs at ${ADMISSION_POLL_MS}`,
    'jobs of 101',
    `runs at ${2 * ADMISSION_POLL_MS}`,
    'jobs of 101',
  ]);
  assert.match(f.output.join('\n'), /waiting for the admission ci-gate/);
});

test('submit: a newer run with a missing or malformed binding blocks; it never leaves an older green run as the newest', (t) => {
  for (const binding of [
    'event',
    'path',
    'head_sha',
    'head_branch',
    'head_repository',
    'pull_requests',
  ]) {
    const newer = workflowRun({ id: 101 });
    delete newer[binding];
    const f = fixture(t, { runs: [runsAnswer(newer, workflowRun({ id: 100 }))] });
    assert.throws(() => f.run(SUBMIT), HookBlocked, binding);
    assert.equal(enqueued(f), false, binding);
  }
  for (const malformed of [
    { head_sha: 'abc' },
    { head_branch: 7 },
    { head_repository: { full_name: 7 } },
    { head_repository: { full_name: null } },
    { head_repository: 'o/r' },
    { head_repository: {} },
    { pull_requests: [{ number: '7' }] },
    { event: null },
  ]) {
    const f = fixture(t, {
      runs: [runsAnswer(workflowRun({ id: 101, ...malformed }), workflowRun({ id: 100 }))],
    });
    assert.throws(() => f.run(SUBMIT), HookBlocked, JSON.stringify(malformed));
    assert.equal(enqueued(f), false);
  }
  // A run of a pull request from a deleted fork names no head repository: it is read, and
  // matches no pull request with a repository.
  const gone = fixture(t, {
    runs: [runsAnswer(workflowRun({ id: 101, head_repository: null }), workflowRun({ id: 100 }))],
  });
  assert.equal(gone.run(SUBMIT), 0);
  assert.deepEqual(gone.looks, ['runs at 0', 'jobs of 100']);
});

test('submit: an unreadable or incomplete admission answer blocks and enqueues nothing', (t) => {
  for (const options of [
    { runs: ['not json'] },
    { runs: [JSON.stringify({ workflow_runs: [] })] },
    { runs: [JSON.stringify({ total_count: 2, workflow_runs: [workflowRun()] })] },
    { runs: [runsAnswer(...Array.from({ length: 100 }, (_, at) => workflowRun({ id: at + 1 })))] },
    { runs: [runsAnswer(workflowRun({ html_url: 'javascript:x' }))] },
    { runs: [runsAnswer(workflowRun({ id: 'x' }))] },
    { jobs: () => 'not json' },
    { jobs: () => JSON.stringify({ total_count: 3, jobs: [] }) },
    {
      jobs: () =>
        JSON.stringify({
          total_count: 2,
          jobs: [
            { name: 'ci-gate', status: 'completed', conclusion: 'success' },
            { name: 'ci-gate', status: 'completed', conclusion: 'failure' },
          ],
        }),
    },
    { jobs: () => JSON.stringify({ total_count: 1, jobs: [{ name: 'ci-gate' }] }) },
  ]) {
    const f = fixture(t, options);
    assert.throws(() => f.run(SUBMIT), HookBlocked, JSON.stringify(options).slice(0, 80));
    assert.equal(enqueued(f), false);
  }
});

// End to end through the command line with a stub `gh` first on PATH. The stub is a shell script,
// which Node starts only on POSIX; Linux CI runs this test.
test('command line: blocked text exits 1 without running gh, a clean text reaches gh', (t) => {
  if (process.platform === 'win32') {
    t.skip('the stub gh is a shell script');
    return;
  }
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'temrax.privateCheck', writePrivateList(path.join(sandbox.root, 'p'))]);
  sandbox.git(['remote', 'add', 'origin', 'https://github.com/o/r.git']);
  const bin = path.join(sandbox.root, 'bin');
  mkdirSync(bin);
  const record = path.join(sandbox.root, 'gh-record.txt');
  const stub = path.join(bin, 'gh');
  writeFileSync(
    stub,
    [
      '#!/bin/sh',
      'if [ "$1" = api ]; then exit 2; fi',
      `printf '%s\\n' "$@" > "${record}"`,
      'for last; do :; done',
      `cat "\${last#--body-file=}" >> "${record}"`,
      // A response that echoes the URL, and one line that shows a blocked name.
      'echo "https://github.example/o/r/pull/1"',
      `echo "account ${PRIVATE_WORD}" >&2`,
      '',
    ].join('\n'),
  );
  chmodSync(stub, 0o755);
  const env = { ...sandbox.env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` };
  const run = (body: string) => {
    sandbox.write('body.md', body);
    return spawnSync(
      process.execPath,
      [CHECKED_GH, 'pr', 'create', '--title', 'T', '--body-file', 'body.md'],
      { cwd: sandbox.repository, env, encoding: 'utf8' },
    );
  };

  const blocked = run(`uses ${PRIVATE_WORD}\n`);
  assert.equal(blocked.status, EXIT_FINDINGS, blocked.stderr);
  assert.match(blocked.stderr, /checked-gh: blocked: private list rule line 2 \[Z3\]/);
  assert.ok(!blocked.stderr.toLowerCase().includes(PRIVATE_WORD));
  assert.throws(() => readFileSync(record), /ENOENT/);

  const clean = run('clean body\n');
  assert.equal(clean.status, 0, clean.stderr);
  const recorded = readFileSync(record, 'utf8');
  assert.match(
    recorded,
    /^pr\ncreate\n--repo=github\.com\/o\/r\n--title=T\n--body-file=\.checked-gh-[^/]+\/text-0\nclean body\n$/,
  );
  // gh's output is passed on line by line; a line that hits the search list is withheld.
  assert.equal(clean.stdout, 'https://github.example/o/r/pull/1\n');
  assert.match(clean.stderr, /\[output line withheld: it hits the search list\]/);
  assert.ok(!clean.stderr.toLowerCase().includes(PRIVATE_WORD));
});

// ---- pr submit: the gate as the entrance ----

test('submit: while the stage plan at the base names the gate, only the launcher submits', (t) => {
  for (const stage of ['observing', 'required']) {
    for (const document of [
      gateAt(stage),
      JSON.stringify({ ...JSON.parse(gateAt(stage)), schemaVersion: 10 }),
    ]) {
      assert.equal(gateStageOf(document), stage);
      const f = fixture(t, { readSubmit: () => submitAnswer({ baseRef: baseRef(document) }) });
      assert.throws(
        () => f.run(SUBMIT),
        (error: Error) => error instanceof CommandRefused && /pinned-gate\.ts/.test(error.message),
        stage,
      );
      assert.equal(f.calls.length, 0, stage);
    }
  }
  // Its twins: no gate record, a gate in another stage, no configuration, a base branch gone.
  for (const ref of [baseRef(), baseRef(gateAt('accepted')), baseRef(null), null]) {
    const f = fixture(t, { readSubmit: () => submitAnswer({ baseRef: ref }) });
    assert.equal(f.run(SUBMIT), 0, JSON.stringify(ref));
    assert.ok(enqueued(f));
  }
  // The last gate record decides.
  const later = configText(
    { component: 'gate', stage: 'observing' },
    { component: 'gate', stage: 'off' },
  );
  assert.equal(gateStageOf(later), 'off');
  assert.equal(gateStageOf(null), null);
  for (const schemaVersion of [9, 10])
    assert.equal(
      gateStageOf(
        JSON.stringify({
          schemaVersion,
          delivery: { stages: [{ component: 'gate', stage: 'required' }] },
        }),
      ),
      'required',
    );
  for (const schemaVersion of [undefined, 0, 11, 5.5, '6', null])
    assert.throws(
      () => gateStageOf(JSON.stringify({ schemaVersion, delivery: { stages: [] } })),
      HookBlocked,
    );
});

// ---- pr submit: a base without the configuration file ----

/** The error GitHub adds when the selected file is missing at the base tip (live shape, 2026-12-09). */
function notFound(
  pathOfError: readonly string[] = ['repository', 'pullRequest', 'baseRef', 'target', 'file'],
  type = 'NOT_FOUND',
): Record<string, unknown> {
  return {
    type,
    path: pathOfError,
    locations: [{ line: 1, column: 276 }],
    message: "Could not resolve file for path 'temrax.config.json'.",
  };
}

/**
 * The answer to the submit query's own selection on a base without the configuration file: the
 * file field is `null`, the pull request changed by `change`, and `errors` as given (GitHub's
 * NOT_FOUND unless given).
 */
function missingConfigAnswer(
  errors: readonly unknown[] = [notFound()],
  change: Record<string, unknown> = {},
): string {
  const leaves = {
    id: 'PR_kwDOAbc123',
    state: 'OPEN',
    isDraft: false,
    headRefOid: COMMIT,
    baseRefName: 'main',
    headRefName: 'claude/topic',
    nameWithOwner: 'o/r',
    oid: BASE_TIP,
    text: 'unused',
    isTruncated: false,
  };
  const { data } = JSON.parse(answerFor(SUBMIT_QUERY, leaves)) as {
    data: { repository: { pullRequest: Record<string, unknown> } };
  };
  Object.assign(
    data.repository.pullRequest,
    { mergeQueueEntry: null, baseRef: baseRef(null) },
    change,
  );
  return JSON.stringify({ data, errors });
}

test('submit: a base without the configuration file is no gate, though gh exits 1 on its answer', (t) => {
  const answer = missingConfigAnswer();
  // The recorded data is exactly the query's selection, its file `null`.
  const { data } = JSON.parse(answer);
  assert.equal(selectionMismatch(SUBMIT_QUERY, JSON.stringify({ data })), null);
  // gh's exit 1 on it is read on, and the answer reads as a base without configuration.
  assert.equal(submitStateText(1, answer), answer);
  const state = readSubmitAnswer(answer);
  assert.equal(state.baseConfig, null);
  assert.equal(state.baseTip, BASE_TIP);
  assert.equal(gateStageOf(state.baseConfig), null);
  const f = fixture(t, { readSubmit: () => submitStateText(1, answer) });
  assert.equal(f.run(SUBMIT), 0);
  assert.ok(enqueued(f));
  // Its twin with the file present: exit 0 and the same reading as before.
  assert.equal(submitStateText(0, submitAnswer()), submitAnswer());
});

test('submit: any other error with a missing configuration file still blocks before any write', (t) => {
  const refusals: ReadonlyArray<readonly [string, string]> = [
    ['another error alongside', missingConfigAnswer([notFound(), { message: 'x' }])],
    ['the same error twice', missingConfigAnswer([notFound(), notFound()])],
    [
      'NOT_FOUND for another path',
      missingConfigAnswer([notFound(['repository', 'pullRequest', 'baseRef'])]),
    ],
    [
      'NOT_FOUND for the pull request',
      missingConfigAnswer([notFound(['repository', 'pullRequest'])]),
    ],
    [
      'a longer path',
      missingConfigAnswer([
        notFound(['repository', 'pullRequest', 'baseRef', 'target', 'file', 'object']),
      ]),
    ],
    ['another type at the file', missingConfigAnswer([notFound(undefined, 'FORBIDDEN')])],
    ['no type', missingConfigAnswer([{ ...notFound(), type: undefined }])],
    ['a path of another form', missingConfigAnswer([{ ...notFound(), path: 'file' }])],
    ['no errors listed', missingConfigAnswer([])],
    ['errors no list', JSON.stringify({ data: null, errors: notFound() })],
  ];
  for (const [name, answer] of refusals) {
    assert.throws(() => submitStateText(1, answer), HookBlocked, name);
    assert.throws(() => readSubmitAnswer(answer), HookBlocked, name);
    const f = fixture(t, { readSubmit: () => submitStateText(1, answer) });
    assert.throws(() => f.run(SUBMIT), HookBlocked, name);
    assert.equal(f.calls.length, 0, name);
  }
  // The error alone is not enough: the data must be there and say the same.
  const inconsistent: ReadonlyArray<readonly [string, string]> = [
    ['data empty', JSON.stringify({ data: {}, errors: [notFound()] })],
    ['data null', JSON.stringify({ data: null, errors: [notFound()] })],
    ['no data member', JSON.stringify({ errors: [notFound()] })],
    ['no pull request', JSON.stringify({ data: { repository: null }, errors: [notFound()] })],
    ['a file in the data', missingConfigAnswer(undefined, { baseRef: baseRef(ROUTER_ONLY) })],
    [
      'a gated file in the data',
      missingConfigAnswer(undefined, { baseRef: baseRef(gateAt('observing')) }),
    ],
    ['no base branch', missingConfigAnswer(undefined, { baseRef: null })],
  ];
  for (const [name, answer] of inconsistent) {
    assert.throws(() => readSubmitAnswer(answer), HookBlocked, name);
    const f = fixture(t, { readSubmit: () => submitStateText(1, answer) });
    assert.throws(() => f.run(SUBMIT), HookBlocked, name);
    assert.equal(f.calls.length, 0, name);
  }
  // Another exit, or an answer that is no JSON read exactly, is a failed gh.
  for (const [status, answer] of [
    [2, missingConfigAnswer()],
    [4, missingConfigAnswer()],
    [1, ''],
    [1, 'not json'],
    [1, submitAnswer()],
    [1, missingConfigAnswer().replace('"errors":', '"errors":[],"errors":')],
  ] as const)
    assert.throws(
      () => submitStateText(status, answer),
      (error: Error) => error instanceof HookBlocked && /gh failed/.test(error.message),
      `${status} ${answer}`,
    );
});

test('submit: a base configuration that cannot be read exactly blocks before any write', (t) => {
  const blob = (object: unknown) => ({ target: { oid: BASE_TIP, file: { object } } });
  for (const ref of [
    { target: { oid: 'abc', file: null } },
    { target: { file: null } },
    { target: { oid: BASE_TIP } },
    blob(null),
    blob({ text: null, isTruncated: false }),
    blob({ text: ROUTER_ONLY, isTruncated: true }),
    blob({ text: ROUTER_ONLY }),
    blob({ text: 'not json', isTruncated: false }),
    blob({ text: '[]', isTruncated: false }),
    blob({ text: JSON.stringify({ delivery: { stages: {} } }), isTruncated: false }),
    blob({
      text: JSON.stringify({ delivery: { stages: [{ component: 'gate' }] } }),
      isTruncated: false,
    }),
  ]) {
    const f = fixture(t, { readSubmit: () => submitAnswer({ baseRef: ref }) });
    assert.throws(() => f.run(SUBMIT), HookBlocked, JSON.stringify(ref));
    assert.equal(f.calls.length, 0);
  }
  assert.throws(() => readSubmitAnswer(submitAnswer({ baseRef: undefined })), HookBlocked);
});

test('submit through the launcher: its gate runs after the checks and the admission, right before the enqueue', (t) => {
  const f = fixture(t, {
    readSubmit: () => submitAnswer({ isDraft: true, baseRef: baseRef(gateAt('observing')) }),
  });
  const order: string[] = [];
  const status = f.submit({
    base: BASE_TIP,
    run: (state) => {
      order.push(`gate after ${f.calls.length} call(s), ${f.looks.length} look(s)`);
      assert.equal(state.head, COMMIT);
    },
  });
  assert.equal(status, 0);
  // Ready, then the admission, then the gate, then the enqueue.
  assert.deepEqual(order, ['gate after 1 call(s), 2 look(s)']);
  assert.equal(f.calls.length, 2);
  assert.ok(enqueued(f));
  // A base that moved since the launcher checked it refuses before any write and any gate.
  const moved = fixture(t, {
    readSubmit: () => submitAnswer({ baseRef: baseRef(gateAt('observing')) }),
  });
  let ran = false;
  assert.throws(
    () => moved.submit({ base: OTHER_COMMIT, run: () => void (ran = true) }),
    (error: Error) => error instanceof CommandRefused && /base moved/.test(error.message),
  );
  assert.equal(ran, false);
  assert.equal(moved.calls.length, 0);
  // Today's checks stay: another head or a red admission refuse before the gate runs.
  const other = fixture(t, {
    readSubmit: () =>
      submitAnswer({ headRefOid: OTHER_COMMIT, baseRef: baseRef(gateAt('observing')) }),
  });
  assert.throws(
    () => other.submit({ base: BASE_TIP, run: () => void (ran = true) }),
    CommandRefused,
  );
  const red = fixture(t, {
    readSubmit: () => submitAnswer({ baseRef: baseRef(gateAt('observing')) }),
    jobs: () => jobsAnswer('completed', 'failure'),
  });
  assert.throws(() => red.submit({ base: BASE_TIP, run: () => void (ran = true) }), CommandRefused);
  assert.equal(ran, false);
  assert.ok(!enqueued(other) && !enqueued(red));
});

test('submit: every answer is read exactly; a doubled key, a malformed job or a foreign enqueue answer blocks', (t) => {
  // A doubled member that would hide the gate record of the base's stage plan.
  const doubled =
    '{"schemaVersion":4,"delivery":{"stages":[{"component":"gate","stage":"observing"}]},' +
    '"delivery":{"stages":[]}}';
  const hidden = fixture(t, { readSubmit: () => submitAnswer({ baseRef: baseRef(doubled) }) });
  assert.throws(() => hidden.run(SUBMIT), HookBlocked);
  assert.equal(hidden.calls.length, 0);
  // A doubled key, or a number not read exactly, in the GraphQL and REST answers themselves.
  assert.throws(
    () =>
      readSubmitAnswer(submitAnswer().replace('"state":"OPEN"', '"state":"MERGED","state":"OPEN"')),
    HookBlocked,
  );
  const rounded = fixture(t, {
    runs: [runsAnswer(workflowRun()).replace('"run_number":100', '"run_number":100.0')],
  });
  assert.throws(() => rounded.run(SUBMIT), HookBlocked);
  assert.ok(!enqueued(rounded));
  // A malformed job beside a green `ci-gate` is no admission; its well-formed twin is.
  const gate = { name: 'ci-gate', status: 'completed', conclusion: 'success' };
  const malformed = fixture(t, {
    jobs: () => JSON.stringify({ total_count: 2, jobs: [{}, gate] }),
  });
  assert.throws(() => malformed.run(SUBMIT), HookBlocked);
  assert.ok(!enqueued(malformed));
  const wellFormed = fixture(t, {
    jobs: () =>
      JSON.stringify({
        total_count: 2,
        jobs: [{ name: 'plan', status: 'completed', conclusion: null }, gate],
      }),
  });
  assert.equal(wellFormed.run(SUBMIT), 0);
  // The enqueue's answer must name the expected head; anything else is no submission.
  for (const answer of [
    JSON.stringify({
      data: { enqueuePullRequest: { mergeQueueEntry: null } },
    }),
    JSON.stringify({
      data: { enqueuePullRequest: { mergeQueueEntry: { headCommit: { oid: COMMIT } } } },
    }),
    JSON.stringify({ data: null }),
    JSON.stringify({
      data: {
        enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_kwDOAbc123' }, extra: true },
      },
    }),
    '',
  ]) {
    const f = fixture(t, { enqueueAnswer: () => answer });
    assert.throws(() => f.run(SUBMIT), HookBlocked, answer);
    assert.ok(enqueued(f));
    assert.ok(!f.output.some((line) => /enqueued at the expected head/.test(line)));
  }
  const confirmed = fixture(t);
  assert.equal(confirmed.run(SUBMIT), 0);
  assert.ok(confirmed.output.some((line) => /enqueued at the expected head/.test(line)));
});

test('each GraphQL text selects what its reader reads, and the enqueue is the adapter text', () => {
  // The answer built from the submit query's own selection is read whole.
  const config = configText({ component: 'router', stage: 'required' });
  const state = readSubmitAnswer(
    answerFor(SUBMIT_QUERY, {
      id: 'PR_kwDOAbc123',
      state: 'OPEN',
      isDraft: false,
      headRefOid: COMMIT,
      baseRefName: 'main',
      headRefName: 'claude/topic',
      nameWithOwner: 'o/r',
      oid: BASE_TIP,
      text: config,
      isTruncated: false,
    }),
  );
  assert.deepEqual(state, {
    id: 'PR_kwDOAbc123',
    state: 'OPEN',
    isDraft: false,
    head: COMMIT,
    base: 'main',
    headBranch: 'claude/topic',
    headRepository: 'o/r',
    queued: true,
    baseTip: BASE_TIP,
    baseConfig: config,
  });
  // The enqueue's answer, built from its selection, names the head the submit confirms.
  assert.equal(enqueuedEntryOf(answerFor(ENQUEUE_MUTATION, { id: 'MQE_kwDOAbc123' })), true);
  assert.equal(ENQUEUE_MUTATION, ADAPTER_ENQUEUE_MUTATION);
  // Its twin: the earlier selection of the entry's position names no head, so the submit that sent
  // it could never confirm the head it had enqueued.
  for (const [selection, leaves] of [
    ['position', { position: 1 }],
    ['headCommit { oid }', { oid: COMMIT }],
  ] as const) {
    const earlier = ENQUEUE_MUTATION.replace(
      'mergeQueueEntry { id }',
      `mergeQueueEntry { ${selection} }`,
    );
    assert.equal(enqueuedEntryOf(answerFor(earlier, leaves)), false, selection);
  }
});

test('a queue entry names the merge group commit, not the head: the live shape is queued at the head', (t) => {
  // Read live on 2026-12-08: a pull request in the queue at its head 1d4b708, whose entry's
  // `headCommit` was dab2095, the commit of its merge-group run on the queue branch.
  const head = '1d4b7087a62667059a36942aecbdb4a47e555e78';
  const group = 'dab209516660ac89e42c7418a719fd37d2697051';
  const submit = ['pr', 'submit', '7', '--expected-head', head];
  // The answer to the selection of the entry's ID: queued at the head, whatever its group commit.
  const queued = fixture(t, {
    readSubmit: () => submitAnswer({ headRefOid: head, mergeQueueEntry: { id: 'MQE_kwDOAbc123' } }),
  });
  assert.equal(queued.run(submit), 0);
  assert.ok(
    queued.output.some((line) => /already in the merge queue at the expected head/.test(line)),
  );
  assert.equal(queued.calls.length, 0);
  // Its twin: the same entry while the pull request's own head moved is refused before any write.
  const moved = fixture(t, {
    readSubmit: () =>
      submitAnswer({ headRefOid: group, mergeQueueEntry: { id: 'MQE_kwDOAbc123' } }),
  });
  assert.throws(() => moved.run(submit), CommandRefused);
  assert.equal(moved.calls.length, 0);
  // The group commit is never read: an entry with a field the query does not select blocks.
  for (const entry of [
    { id: 'MQE_kwDOAbc123', headCommit: { oid: group } },
    { id: 'MQE_kwDOAbc123', extra: true },
  ]) {
    const foreign = fixture(t, {
      readSubmit: () => submitAnswer({ headRefOid: head, mergeQueueEntry: entry }),
    });
    assert.throws(() => foreign.run(submit), HookBlocked, JSON.stringify(entry));
    assert.equal(foreign.calls.length, 0);
  }
});

describe('pr dequeue', () => {
  const head = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const command = ['pr', 'dequeue', '7', '--expected-head', head];
  const queue = { id: 'MQ_1' };
  const entry = { id: 'MQE_1', mergeQueue: queue };
  const pull = {
    id: 'PR_7',
    number: 7,
    state: 'OPEN',
    isDraft: false,
    baseRefName: 'main',
    headRefOid: head,
    isInMergeQueue: true,
    mergeQueueEntry: entry,
  };
  const absent = { isInMergeQueue: false, mergeQueueEntry: null };
  function snapshot(change: object = {}, repository: object = {}) {
    return JSON.stringify({
      data: {
        repository: {
          nameWithOwner: 'o/r',
          mergeQueue: queue,
          pullRequest: { ...pull, ...change },
          ...repository,
        },
      },
    });
  }
  function receipt(id = entry.id, headRefOid = head, pr = pull.id) {
    const mergeQueueEntry = { id, pullRequest: { id: pr, headRefOid } };
    return JSON.stringify({ data: { dequeuePullRequest: { mergeQueueEntry } } });
  }

  function dequeueFixture(t: TestContext) {
    const replies = [snapshot(), snapshot(), receipt(), snapshot(absent)];
    let failedCall = -1;
    const gh = fixture(t, {
      queueAnswer: (index) => ({
        status: index === failedCall ? 1 : 0,
        stdout: replies[index] ?? '',
      }),
    });
    function run(failure = -1) {
      gh.calls.length = gh.output.length = 0;
      failedCall = failure;
      return gh.run(command);
    }
    return {
      get calls() {
        return gh.calls.map((call) => call.args);
      },
      lines: gh.output,
      replies,
      run,
    };
  }

  test('dequeue accepts just the number and full expected head', () => {
    assert.equal(planCall(command).verb, 'pr dequeue');
    for (const args of [
      ['pr', 'dequeue', '0', '--expected-head', head],
      ['pr', 'dequeue', '7'],
      ['pr', 'dequeue', '7', '--expected-head', head.slice(1)],
      [...command, '8'],
      [...command, '--expected-head', other],
      [...command, '--repo=o/elsewhere'],
      [...command, '--body-file', 'comment.md'],
      [...command, '--comment', 'text'],
      [...command, '--github-app-id', '1', '--github-app-key', path.join(tmpdir(), 'unused')],
    ])
      assert.throws(() => planCall(args), CommandRefused);
  });

  test('only the confirmed entry on main can be removed, once, without publishing text', (t) => {
    const f = dequeueFixture(t);
    assert.equal(f.run(), 0);
    const api = ['api', 'graphql', '--hostname=github.com', '-f'];
    const read = [
      ...api,
      'query=query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { nameWithOwner mergeQueue(branch: "main") { id } pullRequest(number: $number) { id number state isDraft baseRefName headRefOid isInMergeQueue mergeQueueEntry { id mergeQueue { id } } } } }',
      '-f',
      'owner=o',
      '-f',
      'name=r',
      '-F',
      'number=7',
    ];
    const write = [
      ...api,
      'query=mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { mergeQueueEntry { id pullRequest { id headRefOid } } } }',
      '-f',
      'id=PR_7',
    ];
    assert.deepEqual(f.calls, [read, read, write, read]);
    assert.deepEqual(f.lines, ['dequeued pull request 7 from main at the expected head']);
  });

  test('a missing, different or ambiguous target stops before any mutation', (t) => {
    const f = dequeueFixture(t);
    for (const answer of [
      snapshot({ headRefOid: other }),
      snapshot(absent),
      snapshot({ number: 8 }),
      snapshot({ id: 'other' }),
      snapshot({ state: 'CLOSED' }),
      snapshot({ state: 'MERGED' }),
      snapshot({ isDraft: true }),
      snapshot({ baseRefName: 'release' }),
      snapshot({ isInMergeQueue: false }),
      snapshot({ mergeQueueEntry: null }),
      snapshot({ mergeQueueEntry: { ...entry, id: '' } }),
      snapshot({ mergeQueueEntry: { ...entry, mergeQueue: { id: 'MQ_2' } } }),
      snapshot({}, { mergeQueue: null }),
      snapshot({}, { nameWithOwner: 'o/elsewhere' }),
      snapshot().replace('"data":', '"errors":[],"data":'),
      snapshot().replace('"number":7', '"number":8,"number":7'),
      'invalid',
    ]) {
      f.replies[0] = answer;
      assert.throws(f.run, CommandRefused);
      assert.equal(f.calls.length, 1);
      assert.match(f.calls[0]![4]!, /^query=query\(/u);
      assert.deepEqual(f.lines, []);
    }
    f.replies[0] = snapshot();
    assert.equal(f.run(), 0);
  });

  test('a changed entry or head at the last read cannot authorize removal', (t) => {
    const f = dequeueFixture(t);
    for (const answer of [
      snapshot({ id: 'PR_8' }),
      snapshot({ headRefOid: other }),
      snapshot({ mergeQueueEntry: { ...entry, id: 'MQE_2' } }),
      snapshot(absent),
    ]) {
      f.replies[1] = answer;
      assert.throws(f.run, CommandRefused);
      assert.equal(f.calls.length, 2);
      assert.ok(f.calls.every((args) => args[4]?.startsWith('query=query(')));
    }
    f.replies[1] = snapshot();
    assert.equal(f.run(), 0);
  });

  test('an uncertain result never repeats the write or reports a successful removal', (t) => {
    const f = dequeueFixture(t);
    for (const [index, answer] of [
      [2, receipt('MQE_2')],
      [2, receipt(entry.id, other)],
      [2, receipt(entry.id, head, 'PR_8')],
      [2, receipt().replace('"data":', '"errors":[],"data":')],
      [2, '{}'],
      [3, snapshot()],
      [3, snapshot({ ...absent, id: 'PR_8' })],
      [3, snapshot({ ...absent, headRefOid: other })],
    ] as const) {
      const saved = f.replies[index]!;
      f.replies[index] = answer;
      assert.throws(f.run, HookBlocked);
      assert.equal(f.calls.filter((args) => args[4]?.startsWith('query=mutation(')).length, 1);
      assert.deepEqual(f.lines, []);
      f.replies[index] = saved;
    }
    for (const index of [0, 1, 2, 3]) {
      assert.throws(() => f.run(index), index < 2 ? CommandRefused : HookBlocked);
      assert.equal(f.calls.length, index + 1);
      assert.deepEqual(f.lines, []);
    }
    assert.equal(f.run(), 0);
  });
});
