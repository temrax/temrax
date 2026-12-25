// The launcher under a required queue gate (row M7.7b; `docs/design/queue-gate.md`, "The launcher
// under `required`") against real Git repositories in a temporary folder: a bare repository stands
// in for `origin`, GitHub answers through recorded seams, and the pinned children (preliminary
// judgement, confirmation query, records command, gate) are seams that record their arguments and
// environment. No test reaches the network or starts a pinned tool. Commits, tags, configuration,
// records and accounts are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION, type MergingAccount } from '../checked-gh.ts';
import {
  CONFIRMATION_COMMAND_PATH,
  launch,
  LAUNCHER_FILES,
  PRELIMINARY_PATH,
  RECORDS_COMMAND_PATH,
  RECORDS_RUNS,
  type GateRun,
  type LauncherInput,
  type LauncherSeams,
  type RecordsRun,
} from '../pinned-gate.ts';
import { CONFIG_PATH, KEEPER_RUNTIME_PATH, PIN_PATH } from '../pinned-review.ts';
import { testSearchList } from './support/search-list.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWN = new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(ROOT, path))]));
const HEAD = 'a'.repeat(40);

const environment = (): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) clean[name] = value;
  return {
    ...clean,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture Author',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Author',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
};

function git(directory: string, ...args: string[]): string {
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    { env: environment(), encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** An invented configuration: the gate observing and, unless `null`, a `queue-gate` record. */
function config(queueGate: unknown = 'required', extra: unknown[] = []): string {
  const record = (component: string, stage: unknown) => ({
    component,
    stage,
    date: '2026-01-01',
    evidence: 'x',
    decision: 'x',
  });
  const stages: unknown[] = [record('router', 'required'), record('gate', 'observing')];
  if (queueGate !== null) stages.push(record('queue-gate', queueGate));
  stages.push(...extra);
  return `${JSON.stringify(
    {
      schemaVersion: 5,
      delivery: { stages },
      mergeGovernance: { gate: { effectLevel: 'observing' } },
    },
    null,
    2,
  )}\n`;
}

interface World {
  readonly root: string;
  readonly remote: string;
  readonly records: string;
  readonly tool: string;
  readonly pinned: string;
  readonly base: string;
  input(fields?: Partial<LauncherInput>): LauncherInput;
}

interface PinFiles {
  readonly commitPin?: boolean;
  readonly queueCommand?: boolean;
  /** The preliminary judgement's file: a regular file, a folder at its path, or none. */
  readonly preliminary?: 'file' | 'folder' | 'none';
  readonly records?: boolean;
  readonly confirmation?: boolean;
}

// origin holds the pinned commit A and the base B on main, B's first parent A. The
// records repository is a clone whose hooks path is its own `.githooks` with a passing `pre-push`;
// the tool clone stands at A with its keeper runtime.
function world(t: TestContext, baseConfig = config(), files: PinFiles = {}): World {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-required-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  if (files.queueCommand)
    write(source, 'packages/cli/src/gate-queue-run.ts', '// the queue command\n');
  const preliminary = files.preliminary ?? 'file';
  if (preliminary === 'file') write(source, PRELIMINARY_PATH, '// the preliminary judgement\n');
  if (preliminary === 'folder')
    write(source, `${PRELIMINARY_PATH}/inside.ts`, '// a folder at the path\n');
  if (files.records !== false) write(source, RECORDS_COMMAND_PATH, '// the records command\n');
  if (files.confirmation !== false)
    write(source, CONFIRMATION_COMMAND_PATH, '// the confirmation query\n');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pinned');
  const pinned = git(source, 'rev-parse', 'HEAD');
  for (const [path, bytes] of OWN) write(source, path, bytes);
  write(
    source,
    PIN_PATH,
    `${JSON.stringify(files.commitPin ? { schemaVersion: 2, commit: pinned } : { schemaVersion: 1, tag: 'pin-1', commit: pinned })}\n`,
  );
  write(source, CONFIG_PATH, baseConfig);
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main');
  const records = join(root, 'records');
  git(root, 'clone', '-q', remote, records);
  write(records, '.githooks/pre-push', '#!/bin/sh\ncat > /dev/null\nexit 0\n');
  chmodSync(join(records, '.githooks', 'pre-push'), 0o755);
  git(records, 'config', 'core.hooksPath', join(records, '.githooks'));
  const tool = join(root, 'tool');
  git(root, 'clone', '-q', remote, tool);
  git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pinned);
  write(tool, KEEPER_RUNTIME_PATH, 'invented runtime\n');
  write(root, 'contract.json', '{}\n');
  return {
    root,
    remote,
    records,
    tool,
    pinned,
    base,
    input: (fields = {}) => ({
      number: '7',
      expectedHead: HEAD,
      repository: records,
      contract: join(root, 'contract.json'),
      tool,
      git: GIT,
      gh: join(root, 'gh-stand-in'),
      ...fields,
    }),
  };
}

const PUBLISHED = [
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
/** The records command's answer with the records repository's local tips. */
const recordsChecked = (w: World): RecordsRun => ({
  exit: 0,
  text: JSON.stringify({
    command: 'gate',
    subcommand: 'records',
    exit: 0,
    pullRequest: 7,
    outcome: 'checked',
    tips: PUBLISHED.map((ref) => {
      const commit = spawnSync(GIT, ['-C', w.records, 'rev-parse', '--verify', '--quiet', ref], {
        env: environment(),
        encoding: 'utf8',
      }).stdout.trim();
      return { ref, commit: commit === '' ? null : commit };
    }),
    counts: {},
  }),
});
const recordsRefused = (code: string): RecordsRun => ({
  exit: 1,
  text: JSON.stringify({
    command: 'gate',
    subcommand: 'records',
    exit: 1,
    pullRequest: 7,
    outcome: 'refused',
    reason: { code, detail: null },
  }),
});

/** The preliminary line the pinned command writes, with `fields` replacing parts of it. */
const preliminaryLine = (w: World, fields: Record<string, unknown> = {}, exit = 0): GateRun => ({
  exit,
  line: {
    command: 'gate',
    mode: 'preliminary',
    exit,
    pullRequest: 7,
    base: w.base,
    head: HEAD,
    contract: { package: 'EXAMPLE.1', digest: 'e'.repeat(64) },
    queueGate: 'required',
    state: 'evidence_pending',
    reasons: [],
    pending: ['verify_missing'],
    tree: 'f'.repeat(40),
    ...fields,
  },
});
const confirmed = (w: World): GateRun => ({
  exit: 0,
  line: {
    command: 'verify',
    operation: 'confirmation',
    exit: 0,
    outcome: 'confirmed',
    subject: { base: w.base, head: HEAD, tree: 'd'.repeat(40) },
    approvals: ['9'.repeat(64)],
  },
});
const unconfirmed = (w: World): GateRun => ({
  exit: 1,
  line: {
    command: 'verify',
    operation: 'confirmation',
    exit: 1,
    outcome: 'unconfirmed',
    reason: 'confirmation_missing',
    subject: { base: w.base, head: HEAD, tree: 'd'.repeat(40) },
    approvals: [],
  },
});

const GREEN_RUNS = JSON.stringify({
  total_count: 1,
  workflow_runs: [
    {
      id: 100,
      run_number: 100,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      head_sha: HEAD,
      head_branch: 'claude/topic',
      head_repository: { full_name: 'o/r' },
      pull_requests: [{ number: 7 }],
      html_url: 'https://github.com/o/r/actions/runs/100',
    },
  ],
});
const GREEN_JOBS = JSON.stringify({
  total_count: 1,
  jobs: [{ name: 'ci-gate', status: 'completed', conclusion: 'success' }],
});

/** One pinned child's call: which, its arguments, and the temporary folders it was given. */
interface Call {
  readonly child: 'gate' | 'preliminary' | 'confirmation' | 'records';
  readonly argv: readonly string[];
  readonly temp: readonly (string | undefined)[];
  /** Whether the folder TEMP names existed during the call. */
  readonly existed: boolean;
}

interface Desk {
  readonly seams: LauncherSeams;
  readonly calls: Call[];
  readonly writes: (readonly string[])[];
  readonly lines: Record<string, any>[];
  /** The parent of the launcher's run folders: `launcher` below the private root. */
  readonly temporaryRoot: string;
}

interface Answers {
  readonly gate?: () => GateRun;
  readonly preliminary?: () => GateRun;
  readonly confirmation?: () => GateRun;
  /** The records command's answers in turn; the last repeats. */
  readonly records?: readonly (() => RecordsRun)[];
  /** Runs inside each child's call, while the launcher's folder exists. */
  readonly during?: (folder: string) => void;
  /** The CLI's private state folder as the seam names it; the desk's own folder by default. */
  readonly privateRoot?: string;
}

function desk(t: TestContext, w: World, answers: Answers = {}): Desk {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-gate-required-seams-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const account: MergingAccount = { name: 'Ada Example', login: 'ada-example' };
  const calls: Call[] = [];
  const writes: (readonly string[])[] = [];
  const lines: Record<string, any>[] = [];
  const privateRoot = answers.privateRoot ?? folder;
  const temporaryRoot = join(privateRoot, 'launcher');
  let records = 0;
  const child =
    <T>(name: Call['child'], answer: () => T) =>
    (argv: readonly string[], _tool: string, env: NodeJS.ProcessEnv): T => {
      const temp = env.TEMP ?? '';
      calls.push({
        child: name,
        argv,
        temp: [env.TEMP, env.TMP, env.TMPDIR],
        existed: temp !== '' && existsSync(temp),
      });
      answers.during?.(temp);
      return answer();
    };
  const recordAnswers = answers.records ?? [() => recordsChecked(w)];
  const seams: LauncherSeams = {
    runGh: (args) => {
      writes.push(args);
      return 0;
    },
    runGhForAnswer: (args) => {
      writes.push(args);
      const head = args.find((argument) => argument.startsWith('head='))?.slice(5) ?? '';
      return {
        status: 0,
        stdout: JSON.stringify({
          data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQE_${head.slice(0, 8)}` } } },
        }),
      };
    },
    readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
    readSubmitState: () => submitAnswer(w.base),
    readAdmissionRuns: () => GREEN_RUNS,
    readRunJobs: () => GREEN_JOBS,
    readActiveRules: () => '[]',
    readRepository: () => assert.fail('no required workflow, no repository read'),
    readPullRequestRuns: () => assert.fail('no required workflow, no run read'),
    sleep: () => undefined,
    now: () => 0,
    readMergingAccount: () => account,
    say: () => undefined,
    workingFolder: folder,
    privateRoot,
    runGate: child('gate', answers.gate ?? (() => ({ exit: 0, line: { outcome: 'observed' } }))),
    runPreliminary: child('preliminary', answers.preliminary ?? (() => preliminaryLine(w))),
    runConfirmation: child('confirmation', answers.confirmation ?? (() => confirmed(w))),
    runRecords: child('records', () =>
      recordAnswers[Math.min(records++, recordAnswers.length - 1)]!(),
    ),
    line: (value) => void lines.push(value),
  };
  return { seams, calls, writes, lines, temporaryRoot };
}

/** The recorded GraphQL answer on pull request 7 into main, with the base branch's tip `tip`. */
function submitAnswer(tip: string): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: 'PR_kwDOExample0007',
          state: 'OPEN',
          isDraft: false,
          headRefOid: HEAD,
          baseRefName: 'main',
          headRefName: 'claude/topic',
          headRepository: { nameWithOwner: 'o/r' },
          mergeQueueEntry: null,
          baseRef: {
            target: { oid: tip, file: { object: { text: config(), isTruncated: false } } },
          },
        },
      },
    },
  });
}

const searchList = (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-gate-required-list-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return testSearchList(join(folder, 'private'));
};

const enqueues = (d: Desk) => d.writes.filter((args) => args.includes(`query=${ENQUEUE_MUTATION}`));
const children = (d: Desk) => d.calls.map((call) => call.child);
const realTool = (w: World) => realpathSync(w.tool);

test('required: evidence pending is published and enqueued at the expected head; the plain gate never runs', (t) => {
  const w = world(t);
  const d = desk(t, w);
  assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, JSON.stringify(d.lines));
  assert.deepEqual(children(d), ['preliminary', 'confirmation', 'records']);
  assert.deepEqual(d.calls[0]!.argv, [
    join(realTool(w), 'packages', 'cli', 'src', 'main.ts'),
    'gate',
    '--preliminary',
    '--vcs',
    'github',
    '--repository',
    w.records,
    '--repository-name',
    'o/r',
    '--pull-request',
    '7',
    '--contract',
    join(w.root, 'contract.json'),
    '--git',
    GIT,
    '--gh',
    join(w.root, 'gh-stand-in'),
  ]);
  assert.deepEqual(
    enqueues(d).map((args) => args.find((arg) => arg.startsWith('head='))),
    [`head=${HEAD}`],
  );
  const line = d.lines[0]!;
  assert.equal(line.launcher, 'submitted');
  assert.equal(line.queueGate, 'required');
  assert.equal('gate' in line, false);
  assert.deepEqual(line.preliminary, preliminaryLine(w));
  assert.equal(line.records.status, 'published');
  assert.equal(line.attempts, 1);
  assert.equal(line.submit, 0);
});

test('required: the twin without its first review stops at the preliminary answer, with nothing published or enqueued', (t) => {
  const w = world(t);
  const stopped = preliminaryLine(
    w,
    {
      state: 'stopped',
      reasons: [{ code: 'assignment_missing', role: 'review' }],
      pending: ['verify_missing'],
    },
    1,
  );
  const d = desk(t, w, { preliminary: () => stopped });
  assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 2);
  assert.deepEqual(children(d), ['preliminary']);
  assert.deepEqual(enqueues(d), []);
  assert.equal(git(w.remote, 'for-each-ref', 'refs/temrax/'), '');
  assert.deepEqual(d.lines[0]?.stop, {
    step: 'preliminary',
    exit: 1,
    state: 'stopped',
    reasons: [{ code: 'assignment_missing', role: 'review' }],
    pending: ['verify_missing'],
    refusal: null,
  });
  assert.equal(d.lines[0]?.launcher, 'stopped');
});

test('required: every preliminary answer but a bound evidence_pending stops', (t) => {
  const w = world(t);
  const cases: [string, GateRun, Record<string, unknown>][] = [
    [
      'refused',
      preliminaryLine(w, { state: 'refused', refusal: { code: 'merge_conflict' } }, 2),
      { exit: 2, state: 'refused', refusal: { code: 'merge_conflict' } },
    ],
    ['exit 0, stopped', preliminaryLine(w, { state: 'stopped' }), { exit: 0, state: 'stopped' }],
    ['another head', preliminaryLine(w, { head: 'c'.repeat(40) }), { code: 'answer_unreadable' }],
    ['another base', preliminaryLine(w, { base: 'c'.repeat(40) }), { code: 'answer_unreadable' }],
    ['another pull request', preliminaryLine(w, { pullRequest: 8 }), { code: 'answer_unreadable' }],
    ['observing', preliminaryLine(w, { queueGate: 'observing' }), { code: 'answer_unreadable' }],
    ['exits differ', { ...preliminaryLine(w), exit: 1 }, { code: 'answer_unreadable' }],
    ['no mode', preliminaryLine(w, { mode: 'plain' }), { code: 'answer_unreadable' }],
    [
      'input refused',
      { exit: 3, line: { command: 'gate', exit: 3, refusal: 'invalid_option' } },
      { exit: 3, refusal: 'invalid_option' },
    ],
    [
      'not started',
      { exit: null, line: { error: 'x' } },
      { exit: null, code: 'answer_unreadable' },
    ],
    ['no line', { exit: 0, line: null }, { exit: 0, code: 'answer_unreadable' }],
  ];
  for (const [label, answer, expected] of cases) {
    const d = desk(t, w, { preliminary: () => answer });
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 2, label);
    assert.deepEqual(children(d), ['preliminary'], label);
    assert.deepEqual(enqueues(d), [], label);
    const stop = d.lines[0]?.stop as Record<string, unknown>;
    assert.equal(stop.step, 'preliminary', label);
    for (const [key, value] of Object.entries(expected))
      assert.deepEqual(stop[key], value, `${label}: ${key}`);
  }
});

test('required: a pin without the preliminary judgement refuses pin_unsupported before anything runs; the twin with it goes on', (t) => {
  for (const preliminary of ['none', 'folder'] as const) {
    const w = world(t, config(), { preliminary });
    const d = desk(t, w);
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 3, preliminary);
    assert.equal(d.lines[0]?.code, 'pin_unsupported', preliminary);
    assert.deepEqual(d.calls, [], preliminary);
    assert.deepEqual(d.writes, [], preliminary);
    assert.equal(existsSync(d.temporaryRoot), false, preliminary);
  }
  const twin = world(t, config(), { preliminary: 'file' });
  const d = desk(t, twin);
  assert.equal(launch(twin.input(), searchList(t), d.seams, OWN), 0);
});

test('observing and absent: the plain gate runs as today and the line has no field of the required path', (t) => {
  for (const stage of ['observing', null]) {
    // A pin without the preliminary judgement is no refusal outside `required`.
    const w = world(t, config(stage), { preliminary: 'none' });
    const d = desk(t, w);
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, String(stage));
    assert.deepEqual(children(d), ['gate', 'confirmation', 'records'], String(stage));
    assert.deepEqual(Object.keys(d.lines[0]!), [
      'launcher',
      'pin',
      'base',
      'gate',
      'confirmation',
      'records',
      'submit',
    ]);
    assert.equal(enqueues(d).length, 1);
  }
});

test('a queue gate stage outside the three refuses before anything runs', (t) => {
  const configs: [string, string][] = [
    ['another stage', config('enforcing')],
    ['no stage', config(null, [{ component: 'queue-gate', date: '2026-01-01' }])],
    ['a stage that is no string', config(1)],
    ['a record after it that is no object', config('required', ['queue-gate'])],
  ];
  for (const [label, text] of configs) {
    const w = world(t, text);
    const d = desk(t, w);
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 3, label);
    assert.equal(d.lines[0]?.code, 'queue_gate_stage_refused', label);
    assert.deepEqual(d.calls, [], label);
    assert.deepEqual(d.writes, [], label);
  }
});

test('records: a store that moved once is published on the next run and enqueued', (t) => {
  for (const stage of ['required', 'observing']) {
    const w = world(t, config(stage));
    const d = desk(t, w, {
      records: [() => recordsRefused('stores_moved'), () => recordsChecked(w)],
    });
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, stage);
    assert.equal(children(d).filter((name) => name === 'records').length, 2, stage);
    assert.equal(d.lines[0]?.records.status, 'published', stage);
    assert.equal(enqueues(d).length, 1, stage);
    if (stage === 'required') assert.equal(d.lines[0]?.attempts, 2);
  }
});

test('records: a store that moves on every run refuses after three runs; required stops, observing enqueues', (t) => {
  const expected = { status: 'refused', code: 'records_refused', reason: 'stores_moved' };
  const required = world(t, config('required'));
  const stopped = desk(t, required, { records: [() => recordsRefused('stores_moved')] });
  assert.equal(launch(required.input(), searchList(t), stopped.seams, OWN), 2);
  assert.equal(children(stopped).filter((name) => name === 'records').length, RECORDS_RUNS);
  assert.deepEqual(stopped.lines[0]?.records, expected);
  assert.deepEqual(stopped.lines[0]?.stop, {
    step: 'records',
    code: 'records_refused',
    reason: 'stores_moved',
  });
  assert.equal(stopped.lines[0]?.attempts, RECORDS_RUNS);
  assert.deepEqual(enqueues(stopped), []);
  const observing = world(t, config('observing'));
  const enqueued = desk(t, observing, { records: [() => recordsRefused('stores_moved')] });
  assert.equal(launch(observing.input(), searchList(t), enqueued.seams, OWN), 0);
  assert.equal(children(enqueued).filter((name) => name === 'records').length, RECORDS_RUNS);
  assert.deepEqual(enqueued.lines[0]?.records, expected);
  assert.equal(enqueues(enqueued).length, 1);
});

test('records: another refusal is not run again; required stops with it', (t) => {
  const w = world(t, config('required'));
  const d = desk(t, w, { records: [() => recordsRefused('choice_conflict')] });
  assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 2);
  assert.equal(children(d).filter((name) => name === 'records').length, 1);
  assert.deepEqual(d.lines[0]?.stop, {
    step: 'records',
    code: 'records_refused',
    reason: 'choice_conflict',
  });
  assert.deepEqual(enqueues(d), []);
  // A pin without the records command publishes nothing: under `required` that stops too.
  const without = world(t, config('required'), { records: false });
  const none = desk(t, without);
  assert.equal(launch(without.input(), searchList(t), none.seams, OWN), 2);
  assert.deepEqual(none.lines[0]?.stop, { step: 'records', code: 'pin_unsupported' });
  assert.deepEqual(enqueues(none), []);
  // Hooks that are not the repository's own refuse the publication: a stop as well.
  git(w.records, 'config', '--unset', 'core.hooksPath');
  const unhooked = desk(t, w);
  assert.equal(launch(w.input(), searchList(t), unhooked.seams, OWN), 2);
  assert.deepEqual(unhooked.lines[0]?.stop, { step: 'records', code: 'hooks_inactive' });
});

test('confirmation: under required the answer is recorded and stops nothing; P decides which counts', (t) => {
  const w = world(t);
  for (const [label, answer] of [
    ['unconfirmed', () => unconfirmed(w)],
    ['failed', () => ({ exit: null, line: { error: 'x' } })],
  ] as const) {
    const d = desk(t, w, { confirmation: answer });
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, label);
    assert.deepEqual(children(d), ['preliminary', 'confirmation', 'records'], label);
    assert.equal(enqueues(d).length, 1, label);
    assert.equal(d.lines[0]?.launcher, 'submitted', label);
    assert.notEqual(d.lines[0]?.confirmation.status, 'confirmed', label);
  }
  // A pin without the query: dormant, and the submit goes on.
  const without = world(t, config(), { confirmation: false });
  const d = desk(t, without);
  assert.equal(launch(without.input(), searchList(t), d.seams, OWN), 0);
  assert.equal(d.lines[0]?.confirmation.status, 'pin_unsupported');
});

test('the temporary folder: every pinned child gets the launcher folder, not the session one, and it is removed after the run', (t) => {
  const session = mkdtempSync(join(tmpdir(), 'pinned-gate-required-session-'));
  t.after(() => rmSync(session, { recursive: true, force: true }));
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  // The session's folder stands for one the helper would refuse.
  process.env.TEMP = session;
  process.env.TMP = session;
  process.env.TMPDIR = session;
  for (const stage of ['required', 'observing']) {
    const w = world(t, config(stage));
    const d = desk(t, w);
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, stage);
    assert.equal(d.calls.length, 3, stage);
    const folder = d.calls[0]!.temp[0]!;
    assert.equal(relative(d.temporaryRoot, dirname(folder)), '', stage);
    for (const call of d.calls) {
      assert.deepEqual(call.temp, [folder, folder, folder], `${stage} ${call.child}`);
      assert.equal(call.existed, true, `${stage} ${call.child}`);
    }
    assert.notEqual(folder, session);
    assert.equal(existsSync(folder), false, `${stage}: removed after the run`);
  }
});

test('the temporary folder: under required without the CLI private state folder the launcher refuses temporary_unavailable and makes none', (t) => {
  const w = world(t);
  const missing = join(w.root, 'no-state');
  const d = desk(t, w, { privateRoot: missing });
  assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 3);
  assert.equal(d.lines[0]?.code, 'temporary_unavailable');
  assert.deepEqual(d.calls, []);
  assert.deepEqual(d.writes, []);
  assert.equal(existsSync(missing), false);
  // A file in its place is no folder either.
  writeFileSync(missing, 'no folder\n');
  const file = desk(t, w, { privateRoot: missing });
  assert.equal(launch(w.input(), searchList(t), file.seams, OWN), 3);
  assert.equal(file.lines[0]?.code, 'temporary_unavailable');
});

test('the temporary folder: under observing without the state folder the children keep the session folder, as before, and the line says so', (t) => {
  for (const stage of ['observing', null]) {
    const w = world(t, config(stage));
    const missing = join(w.root, 'no-state');
    const d = desk(t, w, { privateRoot: missing });
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0, String(stage));
    assert.deepEqual(children(d), ['gate', 'confirmation', 'records'], String(stage));
    for (const call of d.calls)
      assert.deepEqual(
        call.temp,
        [process.env.TEMP, process.env.TMP, process.env.TMPDIR],
        `${stage} ${call.child}`,
      );
    assert.equal(d.lines[0]?.temporary, 'session', String(stage));
    assert.equal(enqueues(d).length, 1, String(stage));
    assert.equal(existsSync(missing), false, String(stage));
  }
  // The twin under required: refused, nothing enqueued (the test above).
});

test(
  'the temporary folder: below the CLI private folder the Windows owner check accepts the run folder',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { checkOwnedFolder } = await import('../../packages/supervisor/src/windows/folders.ts');
    const { createPrivateFolder } = await import('../../packages/cli/src/places.ts');
    const w = world(t);
    const home = mkdtempSync(join(tmpdir(), 'pinned-gate-required-home-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // The state folder as the CLI makes it: private to the user, the grant handed down.
    const state = join(home, 'state');
    createPrivateFolder(state, 'win32', process.env);
    let checked = 0;
    const d = desk(t, w, {
      privateRoot: state,
      during: (folder) => {
        checkOwnedFolder(folder);
        checked += 1;
      },
    });
    assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 0);
    assert.equal(checked, 3);
    // A plain folder beside the state folder, as a session makes its own: on a host whose home
    // folder hands write access to another account, the check refuses it.
    const plain = mkdtempSync(join(home, 'plain-'));
    let plainRefused = false;
    try {
      checkOwnedFolder(plain);
    } catch {
      plainRefused = true;
    }
    t.diagnostic(
      `a plain folder beside the state folder: ${plainRefused ? 'refused' : 'accepted'}`,
    );
  },
);

test('a single-user commit pin enqueues without a contract file or a confirmation query', (t) => {
  const w = world(
    t,
    JSON.stringify({ ...JSON.parse(config()), operation: { mode: 'single-user' } }),
    { commitPin: true },
  );
  const d = desk(t, w);
  assert.equal(
    launch(w.input({ contract: null }), searchList(t), d.seams, OWN),
    0,
    JSON.stringify(d.lines),
  );
  assert.deepEqual(children(d), ['preliminary', 'records']);
  for (const call of d.calls) assert.equal(call.argv.includes('--contract'), false);
  assert.equal(enqueues(d).length, 1);
});

test('a healthy pin judges a pin-only change and a local failure cannot replace its decision', (t) => {
  const w = world(
    t,
    JSON.stringify({ ...JSON.parse(config()), operation: { mode: 'single-user' } }),
    { commitPin: true, queueCommand: true },
  );
  write(w.records, PIN_PATH, JSON.stringify({ schemaVersion: 2, commit: w.base }));
  git(w.records, 'commit', '-qm', 'Update pin', '--', PIN_PATH);
  const head = git(w.records, 'rev-parse', 'HEAD');
  for (const state of ['clean', 'absent', 'missing Git', 'dirty']) {
    const d = desk(t, w, { preliminary: () => preliminaryLine(w, { head }) });
    if (state === 'dirty') write(w.tool, 'notes.txt', 'local change');
    const status = launch(
      w.input({
        expectedHead: head,
        tool: state === 'absent' ? join(w.root, 'absent') : w.tool,
        git: state === 'missing Git' ? join(w.root, 'missing') : GIT,
        contract: null,
      }),
      searchList(t),
      {
        ...d.seams,
        readSubmitState: () => submitAnswer(w.base).replaceAll(HEAD, head),
        readAdmissionRuns: () => GREEN_RUNS.replaceAll(HEAD, head),
      },
      OWN,
    );
    assert.notEqual(d.lines[0]?.repair, true);
    if (state === 'clean') {
      assert.equal(status, 0, JSON.stringify(d.lines));
      assert.ok(children(d).includes('preliminary') && children(d).includes('records'));
    } else {
      assert.equal(status, 3, JSON.stringify(d.lines));
      assert.deepEqual(children(d), []);
      assert.equal(enqueues(d).length, 0);
    }
  }
});

test('version 10 keeps required review in the preliminary judgement', (t) => {
  const w = world(t, JSON.stringify({ ...JSON.parse(config()), schemaVersion: 10 }));
  const missing = preliminaryLine(
    w,
    {
      state: 'stopped',
      reasons: [{ code: 'assignment_missing', role: 'review' }],
      pending: ['verify_missing'],
    },
    1,
  );
  const stopped = desk(t, w, { preliminary: () => missing });
  assert.equal(launch(w.input(), searchList(t), stopped.seams, OWN), 2);
  assert.deepEqual(children(stopped), ['preliminary']);
  assert.deepEqual(enqueues(stopped), []);
  const previous = world(t, JSON.stringify({ ...JSON.parse(config()), schemaVersion: 9 }));
  for (const base of [previous, w]) {
    const ready = desk(t, base);
    assert.equal(launch(base.input(), searchList(t), ready.seams, OWN), 0);
    assert.deepEqual(children(ready), ['preliminary', 'confirmation', 'records']);
    assert.equal(enqueues(ready).length, 1);
  }
});

test('unknown versions stop the launcher before a pinned child', (t) => {
  const w = world(t, JSON.stringify({ ...JSON.parse(config()), schemaVersion: 11 }));
  const d = desk(t, w);
  assert.equal(launch(w.input(), searchList(t), d.seams, OWN), 3);
  assert.equal(d.lines[0]?.code, 'config_unreadable');
  assert.deepEqual(children(d), []);
  assert.equal(enqueues(d).length, 0);
});

test('only an absent queue command at the pin and bound green admission permit repair', (t) => {
  const w = world(
    t,
    JSON.stringify({ ...JSON.parse(config()), operation: { mode: 'single-user' } }),
    { commitPin: true },
  );
  write(w.records, PIN_PATH, JSON.stringify({ schemaVersion: 2, commit: w.base }));
  git(w.records, 'add', '--', PIN_PATH);
  git(w.records, 'commit', '-q', '-m', 'Restore tool');
  const repair = git(w.records, 'rev-parse', 'HEAD');
  write(w.records, 'notes.txt', 'unrelated');
  git(w.records, 'commit', '-q', '-m', 'Change product', '--', 'notes.txt');
  const mixed = git(w.records, 'rev-parse', 'HEAD');
  for (const [head, green] of [
    [repair, true],
    [repair, false],
    [mixed, true],
  ] as const) {
    const d = desk(t, w);
    const seams = {
      ...d.seams,
      readSubmitState: () => submitAnswer(w.base).replaceAll(HEAD, head),
      readAdmissionRuns: () => GREEN_RUNS.replaceAll(HEAD, head),
      readRunJobs: () => (green ? GREEN_JOBS : GREEN_JOBS.replace('success', 'failure')),
    };
    const status = launch(
      w.input({ expectedHead: head, tool: join(w.root, 'absent'), contract: null }),
      searchList(t),
      seams,
      OWN,
    );
    const permitted = head === repair && green;
    assert.equal(status === 0, permitted, JSON.stringify(d.lines));
    assert.equal(enqueues(d).length, permitted ? 1 : 0);
    assert.deepEqual(children(d), []);
    if (permitted) assert.equal(d.lines[0]!.repair, true);
  }
});
