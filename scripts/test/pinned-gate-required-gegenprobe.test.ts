// Counter-test of the gate launcher under a required queue gate (row M7.7b). The oracle below was
// written from the notes alone (`docs/design/queue-gate.md`, "The launcher under `required`", and
// `docs/design/vcs-github.md`, "The launcher of the own gate"); every scenario runs against the real
// launcher with real Git repositories (a bare repository stands in for `origin`), recorded GitHub
// answers, and seams for every pinned child, and the two answers are compared. No network, no pinned
// child and no product hook is started. Commits, tags, configuration and accounts are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION } from '../checked-gh.ts';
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
const EXPECTED_HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const GREEN = 'c'.repeat(64);
const TREE = 'e'.repeat(40);
/** A refusal code of the records command that is not `stores_moved`. */
const OTHER_REFUSAL = 'store_broken';
/** The record refs of the pre-push hook's list, in its order. */
const RECORD_REFS = [
  'refs/temrax/approvals',
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];
/** The keys of today's line (absent or observing queue gate). */
const TODAY_KEYS = ['base', 'confirmation', 'gate', 'launcher', 'pin', 'records', 'submit'];
/** The notes: the records command runs at most three times in all. */
const RUNS_AT_MOST = 3;

// ---- The scenarios ---------------------------------------------------------------------------------

/** The queue gate records of the base's stage plan, in order; the last one decides. */
const QUEUE_GATE_RECORDS = {
  absent: [],
  observing: ['observing'],
  required: ['required'],
  accepted: ['accepted'],
  'observing-then-required': ['observing', 'required'],
  'required-then-observing': ['required', 'observing'],
  'required-then-accepted': ['required', 'accepted'],
} as const satisfies Record<string, readonly string[]>;

type StageVariant = keyof typeof QUEUE_GATE_RECORDS;
type PinVariant = 'with-preliminary' | 'without-preliminary';
type PreliminaryVariant =
  'evidence-pending' | 'stopped' | 'refused' | 'other-head' | 'command-refusal';
type ConfirmationVariant = 'confirmed' | 'unconfirmed';
type RecordsVariant = 'checked' | 'moved-once' | 'moved-always' | 'other-refusal';
type PrivateRootVariant = 'folder' | 'missing' | 'file';

interface Scenario {
  readonly stage: StageVariant;
  readonly pin: PinVariant;
  readonly preliminary: PreliminaryVariant;
  readonly confirmation: ConfirmationVariant;
  readonly records: RecordsVariant;
  readonly privateRoot: PrivateRootVariant;
}

const STAGES = Object.keys(QUEUE_GATE_RECORDS) as StageVariant[];
const PINS: readonly PinVariant[] = ['with-preliminary', 'without-preliminary'];
const PRELIMINARIES: readonly PreliminaryVariant[] = [
  'evidence-pending',
  'stopped',
  'refused',
  'other-head',
  'command-refusal',
];
const CONFIRMATIONS: readonly ConfirmationVariant[] = ['confirmed', 'unconfirmed'];
const RECORDS: readonly RecordsVariant[] = [
  'checked',
  'moved-once',
  'moved-always',
  'other-refusal',
];

/**
 * The cover: the full product where the answers decide, pairwise elsewhere (each launch costs half
 * a second or more on Windows). Under a required queue gate at a pin with the preliminary judgement:
 * every preliminary answer with every confirmation and publication. Under an absent or observing
 * queue gate: every pin with every publication, the confirmation alternating and the preliminary
 * answer rotating (it is never asked there). A few scenarios each for a pin without the file, a
 * stage outside the queue gate's own, the last record deciding, and a private folder that is
 * missing or no folder.
 */
function scenarios(): Scenario[] {
  const list: Scenario[] = [];
  const seen = new Set<string>();
  let turn = 0;
  const next = <T>(values: readonly T[]): T => values[turn++ % values.length]!;
  const add = (
    fields: Omit<Scenario, 'privateRoot'>,
    privateRoot: PrivateRootVariant = 'folder',
  ) => {
    const scenario = { ...fields, privateRoot };
    const key = JSON.stringify(scenario);
    if (!seen.has(key)) list.push(scenario);
    seen.add(key);
  };
  for (const preliminary of PRELIMINARIES)
    for (const confirmation of CONFIRMATIONS)
      for (const records of RECORDS)
        add({ stage: 'required', pin: 'with-preliminary', preliminary, confirmation, records });
  for (const [i, stage] of (['absent', 'observing'] as const).entries())
    for (const [j, pin] of PINS.entries())
      for (const [k, records] of RECORDS.entries())
        add({
          stage,
          pin,
          preliminary: next(PRELIMINARIES),
          confirmation: CONFIRMATIONS[(i + j + k) % 2]!,
          records,
        });
  for (const [k, records] of RECORDS.entries())
    add({
      stage: 'required',
      pin: 'without-preliminary',
      preliminary: next(PRELIMINARIES),
      confirmation: CONFIRMATIONS[k % 2]!,
      records,
    });
  for (const [j, pin] of PINS.entries())
    add({
      stage: 'accepted',
      pin,
      preliminary: next(PRELIMINARIES),
      confirmation: CONFIRMATIONS[j % 2]!,
      records: next(RECORDS),
    });
  for (const [preliminary, records] of [
    ['evidence-pending', 'checked'],
    ['stopped', 'checked'],
    ['evidence-pending', 'moved-always'],
  ] as const)
    add({
      stage: 'observing-then-required',
      pin: 'with-preliminary',
      preliminary,
      confirmation: next(CONFIRMATIONS),
      records,
    });
  add({
    stage: 'observing-then-required',
    pin: 'without-preliminary',
    preliminary: 'evidence-pending',
    confirmation: 'confirmed',
    records: 'checked',
  });
  for (const [pin, records] of [
    ['with-preliminary', 'checked'],
    ['with-preliminary', 'other-refusal'],
    ['without-preliminary', 'moved-always'],
  ] as const)
    add({
      stage: 'required-then-observing',
      pin,
      preliminary: 'stopped',
      confirmation: next(CONFIRMATIONS),
      records,
    });
  add({
    stage: 'required-then-accepted',
    pin: 'with-preliminary',
    preliminary: 'evidence-pending',
    confirmation: 'confirmed',
    records: 'checked',
  });
  // Without the private state folder: a refusal under a required queue gate, the session's own
  // temporary folder on the other paths.
  for (const [index, [privateRoot, stage, pin, records]] of (
    [
      ['missing', 'absent', 'with-preliminary', 'checked'],
      ['missing', 'observing', 'without-preliminary', 'moved-always'],
      ['missing', 'required-then-observing', 'with-preliminary', 'other-refusal'],
      ['missing', 'required', 'with-preliminary', 'checked'],
      ['missing', 'observing-then-required', 'with-preliminary', 'checked'],
      ['missing', 'required', 'without-preliminary', 'checked'],
      ['missing', 'accepted', 'with-preliminary', 'checked'],
      ['file', 'observing', 'with-preliminary', 'moved-once'],
      ['file', 'absent', 'without-preliminary', 'other-refusal'],
      ['file', 'required', 'with-preliminary', 'checked'],
    ] as const
  ).entries())
    add(
      {
        stage,
        pin,
        preliminary: PRELIMINARIES[index % PRELIMINARIES.length]!,
        confirmation: CONFIRMATIONS[index % 2]!,
        records,
      },
      privateRoot,
    );
  return list;
}

// ---- The oracle ------------------------------------------------------------------------------------

type Child = 'gate' | 'preliminary' | 'confirmation' | 'records';

interface Outcome {
  readonly enqueued: boolean;
  /** GitHub writes: the enqueue is the only one (the pull request is no draft). */
  readonly writes: number;
  readonly exit: number;
  /** How many output lines the launcher wrote: always one. */
  readonly lines: number;
  readonly launcher: string;
  /** The refusal code when the launcher refused. */
  readonly code: string | null;
  /** The pinned children in the order they ran. */
  readonly children: readonly Child[];
  readonly stop: Readonly<Record<string, string>> | null;
  /** Values the stop must carry: the answer's state, reason and refusal codes. */
  readonly stopCarries: readonly string[];
  /** Facts of the line beyond the fields above. */
  readonly line: Readonly<Record<string, unknown>>;
}

/** The queue gate's path the base selects: the last record decides; another stage refuses. */
function pathOf(stage: StageVariant): 'absent' | 'observing' | 'required' | 'refused' {
  const records: readonly string[] = QUEUE_GATE_RECORDS[stage];
  const last = records.at(-1);
  if (last === undefined) return 'absent';
  return last === 'observing' || last === 'required' ? last : 'refused';
}

/** What a preliminary answer's stop carries, or `null` for the one answer that goes on. */
const PRELIMINARY_STOPS: Record<PreliminaryVariant, readonly string[] | null> = {
  'evidence-pending': null,
  stopped: ['stopped', 'first_review_missing', 'verify_missing'],
  refused: ['refused', 'merge_conflict'],
  // Bound to another head: not the answer to the question asked.
  'other-head': ['answer_unreadable'],
  'command-refusal': ['base_unresolved'],
};

function expectedOutcome(scenario: Scenario): Outcome {
  const path = pathOf(scenario.stage);
  const refused = (code: string): Outcome => ({
    enqueued: false,
    writes: 0,
    exit: 3,
    lines: 1,
    launcher: 'refused',
    code,
    children: [],
    stop: null,
    stopCarries: [],
    line: {},
  });
  if (path === 'refused') return refused('queue_gate_stage_refused');
  if (path === 'required' && scenario.pin === 'without-preliminary')
    return refused('pin_unsupported');
  const required = path === 'required';
  // The launcher never creates the private state folder. Under a required queue gate the check is
  // the last of step 3; on the other paths the children keep the session's own temporary folder and
  // the line says so.
  const session = scenario.privateRoot !== 'folder';
  if (required && session) return refused('temporary_unavailable');
  const requiredLine = (stop: boolean) => ({
    queueGate: 'required',
    'has:gate': false,
    'has:preliminary': true,
    'has:stop': stop,
    'has:temporary': false,
  });
  const children: Child[] = [];
  if (required) {
    children.push('preliminary');
    const carries = PRELIMINARY_STOPS[scenario.preliminary];
    if (carries !== null)
      return {
        enqueued: false,
        writes: 0,
        exit: 2,
        lines: 1,
        launcher: 'stopped',
        code: null,
        children,
        stop: { step: 'preliminary' },
        stopCarries: carries,
        line: requiredLine(true),
      };
  } else children.push('gate');
  // The confirmation is asked and recorded; it stops nothing in any stage.
  children.push('confirmation');
  const runs =
    scenario.records === 'moved-once' ? 2 : scenario.records === 'moved-always' ? RUNS_AT_MOST : 1;
  for (let run = 0; run < runs; run += 1) children.push('records');
  const refusal =
    scenario.records === 'moved-always'
      ? 'stores_moved'
      : scenario.records === 'other-refusal'
        ? OTHER_REFUSAL
        : null;
  if (required && refusal !== null)
    return {
      enqueued: false,
      writes: 0,
      exit: 2,
      lines: 1,
      launcher: 'stopped',
      code: null,
      children,
      stop: { step: 'records', code: 'records_refused', reason: refusal },
      stopCarries: [],
      line: { ...requiredLine(true), attempts: runs },
    };
  return {
    enqueued: true,
    writes: 1,
    exit: 0,
    lines: 1,
    launcher: 'submitted',
    code: null,
    children,
    stop: null,
    stopCarries: [],
    line: required
      ? { ...requiredLine(false), attempts: runs }
      : session
        ? { keys: [...TODAY_KEYS, 'temporary'].sort(), temporary: 'session' }
        : { keys: TODAY_KEYS },
  };
}

// ---- The world -------------------------------------------------------------------------------------

function git(directory: string, ...args: string[]): string {
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    { env: environment(), encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function gitWithInput(directory: string, input: string, ...args: string[]): string {
  const result = spawnSync(GIT, ['-C', directory, ...args], {
    input,
    env: environment(),
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function environment(): NodeJS.ProcessEnv {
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
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** The base's configuration: the gate observing with an observing effect level, then the stage's queue gate records. */
function configText(stage: StageVariant): string {
  const record = (component: string, value: string) => ({
    component,
    stage: value,
    date: '2026-01-01',
    evidence: 'x',
    decision: 'x',
  });
  const stages = [
    record('router', 'required'),
    record('gate', 'observing'),
    ...QUEUE_GATE_RECORDS[stage].map((value) => record('queue-gate', value)),
  ];
  return `${JSON.stringify({
    schemaVersion: 5,
    delivery: { stages },
    mergeGovernance: { gate: { effectLevel: 'observing' } },
  })}\n`;
}

interface RecordTip {
  readonly ref: string;
  readonly commit: string | null;
}

interface World {
  readonly root: string;
  readonly remote: string;
  readonly records: string;
  readonly tools: Readonly<Record<PinVariant, string>>;
  readonly bases: ReadonlyMap<string, string>;
  /** The records repository's local tips of the hook's refs; they do not move during the test. */
  readonly tips: readonly RecordTip[];
  readonly working: string;
  readonly privateRoots: Readonly<Record<PrivateRootVariant, string>>;
}

// origin holds two pinned commits: pin-1 with the records command and the confirmation query, and
// its child pin-2 that adds the preliminary judgement's file. One base per pin and stage variant,
// each on a branch of its own, holds the launcher files, the pin record and the configuration. The
// records repository is a clone with its own pre-push hook and one verdict in its store; each tool
// clone stands at its pinned commit with its keeper runtime.
function buildWorld(root: string): World {
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  write(source, RECORDS_COMMAND_PATH, '// the records command of the invented pin\n');
  write(source, CONFIRMATION_COMMAND_PATH, '// the confirmation query of the invented pin\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pin without the preliminary judgement');
  const without = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', without);
  write(source, PRELIMINARY_PATH, '// the preliminary judgement of the invented pin\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pin with the preliminary judgement');
  const withPreliminary = git(source, 'rev-parse', 'HEAD');
  git(source, 'tag', '-a', 'pin-2', '-m', 'second pin', withPreliminary);
  const pins: Record<PinVariant, { tag: string; commit: string }> = {
    'without-preliminary': { tag: 'pin-1', commit: without },
    'with-preliminary': { tag: 'pin-2', commit: withPreliminary },
  };
  const bases = new Map<string, string>();
  for (const pin of PINS)
    for (const stage of STAGES) {
      git(source, 'checkout', '-q', '-B', `base-${pin}-${stage}`, pins[pin].commit);
      for (const [path, bytes] of OWN) write(source, path, bytes);
      write(source, PIN_PATH, `${JSON.stringify({ schemaVersion: 1, ...pins[pin] })}\n`);
      write(source, CONFIG_PATH, configText(stage));
      git(source, 'add', '.');
      git(source, 'commit', '-q', '-m', `base ${pin} ${stage}`);
      bases.set(`${pin} ${stage}`, git(source, 'rev-parse', 'HEAD'));
    }
  git(source, 'checkout', '-q', 'main');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', '--all');
  git(source, 'push', '-q', 'origin', '--tags');
  const records = join(root, 'records');
  git(root, 'clone', '-q', remote, records);
  // The records repository's own hooks folder with a pre-push stand-in Git runs; it lets every push pass.
  write(records, '.githooks/pre-push', '#!/bin/sh\ncat > /dev/null\nexit 0\n');
  chmodSync(join(records, '.githooks', 'pre-push'), 0o755);
  git(records, 'config', 'core.hooksPath', join(records, '.githooks'));
  // One verdict in the store, so the first publication pushes it.
  const blob = gitWithInput(records, 'round 1', 'hash-object', '-w', '--stdin');
  const tree = gitWithInput(records, `100644 blob ${blob}\t${'d'.repeat(64)}\n`, 'mktree');
  const verdict = git(records, 'commit-tree', tree, '-m', 'temrax verdict');
  git(records, 'update-ref', 'refs/temrax/verdicts', verdict);
  const tips = RECORD_REFS.map((ref) => ({
    ref,
    commit: ref === 'refs/temrax/verdicts' ? verdict : null,
  }));
  const tools = {} as Record<PinVariant, string>;
  for (const pin of PINS) {
    const tool = join(root, `tool-${pin}`);
    git(root, 'clone', '-q', remote, tool);
    git(tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', pins[pin].commit);
    write(tool, KEEPER_RUNTIME_PATH, 'invented runtime\n');
    tools[pin] = tool;
  }
  write(root, 'contract.json', '{}\n');
  const working = join(root, 'working');
  mkdirSync(working);
  const state = join(root, 'state');
  mkdirSync(state);
  write(root, 'state-file', 'no folder\n');
  return {
    root,
    remote,
    records,
    tools,
    bases,
    tips,
    working,
    privateRoots: {
      folder: state,
      missing: join(root, 'no-state'),
      file: join(root, 'state-file'),
    },
  };
}

// ---- The answers of GitHub and the pinned children ------------------------------------------------

function submitAnswer(base: string, stage: StageVariant): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          id: 'PR_kwDOExample0007',
          state: 'OPEN',
          isDraft: false,
          headRefOid: EXPECTED_HEAD,
          baseRefName: 'main',
          headRefName: 'claude/topic',
          headRepository: { nameWithOwner: 'o/r' },
          mergeQueueEntry: null,
          baseRef: {
            target: {
              oid: base,
              file: { object: { text: configText(stage), isTruncated: false } },
            },
          },
        },
      },
    },
  });
}

const GREEN_RUNS = JSON.stringify({
  total_count: 1,
  workflow_runs: [
    {
      id: 100,
      run_number: 100,
      event: 'pull_request',
      path: '.github/workflows/ci.yml',
      status: 'completed',
      head_sha: EXPECTED_HEAD,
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

/** The preliminary form's answer line, as the CLI writes it. */
function preliminaryRun(variant: PreliminaryVariant, base: string): GateRun {
  const reason = (code: string, role: string | null = null) => ({
    code,
    role,
    surface: null,
    record: null,
  });
  const answer = (exit: number, head: string, fields: Record<string, unknown>): GateRun => ({
    exit,
    line: {
      command: 'gate',
      mode: 'preliminary',
      exit,
      pullRequest: 7,
      base,
      head,
      contract: { package: 'M7.7b', digest: 'f'.repeat(64) },
      queueGate: 'required',
      ...fields,
    },
  });
  const pending = {
    state: 'evidence_pending',
    reasons: [],
    pending: [reason('verify_missing')],
    tree: TREE,
  };
  switch (variant) {
    case 'evidence-pending':
      return answer(0, EXPECTED_HEAD, pending);
    case 'other-head':
      return answer(0, OTHER_HEAD, pending);
    case 'stopped':
      return answer(1, EXPECTED_HEAD, {
        state: 'stopped',
        reasons: [reason('first_review_missing', 'reviewer')],
        pending: [reason('verify_missing')],
        tree: TREE,
      });
    case 'refused':
      return answer(2, EXPECTED_HEAD, {
        state: 'refused',
        refusal: { code: 'merge_conflict', detail: {} },
        tree: null,
      });
    case 'command-refusal':
      return {
        exit: 3,
        line: {
          command: 'gate',
          exit: 3,
          refusal: 'base_unresolved',
          message: 'the base could not be resolved',
        },
      };
  }
}

function confirmationRun(variant: ConfirmationVariant, base: string): GateRun {
  const exit = variant === 'confirmed' ? 0 : 1;
  return {
    exit,
    line: {
      command: 'verify',
      operation: 'confirmation',
      exit,
      subject: { base, head: EXPECTED_HEAD, tree: TREE },
      ...(variant === 'confirmed'
        ? { outcome: 'confirmed', approvals: ['d'.repeat(64)] }
        : { outcome: 'unconfirmed', reason: 'confirmation_missing' }),
    },
  };
}

/** The records command's answer on its `run`-th run (from 1). */
function recordsRun(variant: RecordsVariant, run: number, tips: readonly RecordTip[]): RecordsRun {
  const line = (exit: number, fields: Record<string, unknown>): RecordsRun => ({
    exit,
    text: `${JSON.stringify({ command: 'gate', subcommand: 'records', exit, pullRequest: 7, ...fields })}\n`,
  });
  const checked = line(0, { outcome: 'checked', tips, counts: {} });
  const refused = (code: string) =>
    line(1, { outcome: 'refused', tips: [], counts: {}, reason: { code, ref: null, detail: {} } });
  switch (variant) {
    case 'checked':
      return checked;
    case 'moved-once':
      return run === 1 ? refused('stores_moved') : checked;
    case 'moved-always':
      return refused('stores_moved');
    case 'other-refusal':
      return refused(OTHER_REFUSAL);
  }
}

// ---- One launch ------------------------------------------------------------------------------------

interface ChildCall {
  readonly child: Child;
  readonly argv: readonly string[];
  /** Every variable whose name is TEMP, TMP or TMPDIR in any case, with its value. */
  readonly temporary: readonly (readonly [string, string | undefined])[];
  readonly folder: string | undefined;
  readonly existed: boolean;
  readonly parent: string | null;
  readonly mode: number | null;
}

interface Launched {
  readonly actual: Outcome;
  readonly calls: readonly ChildCall[];
  readonly line: Record<string, unknown>;
  readonly problems: readonly string[];
}

const remoteRecords = (world: World) =>
  git(world.remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/');

function pick(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const object = (typeof value === 'object' && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  return Object.fromEntries(keys.map((key) => [key, object[key]]));
}

function launchScenario(
  world: World,
  list: ReturnType<typeof testSearchList>,
  scenario: Scenario,
  expected: Outcome,
): Launched {
  const base = world.bases.get(`${scenario.pin} ${scenario.stage}`)!;
  const privateRoot = world.privateRoots[scenario.privateRoot];
  const calls: ChildCall[] = [];
  const writes: (readonly string[])[] = [];
  const lines: Record<string, unknown>[] = [];
  let recordsRuns = 0;
  const observe = (child: Child, argv: readonly string[], given: NodeJS.ProcessEnv) => {
    // A child given no environment of its own inherits the session's.
    const env = given ?? process.env;
    const temporary = Object.entries(env).filter(([name]) =>
      ['temp', 'tmp', 'tmpdir'].includes(name.toLowerCase()),
    );
    const folder = env.TEMP;
    let existed = false;
    let parent: string | null = null;
    let mode: number | null = null;
    if (typeof folder === 'string' && existsSync(folder)) {
      const stat = statSync(folder);
      existed = stat.isDirectory();
      parent = realpathSync(dirname(folder));
      mode = stat.mode & 0o777;
    }
    calls.push({ child, argv, temporary, folder, existed, parent, mode });
  };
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
    renderMarkdown: () => {
      throw new Error('nothing is rendered');
    },
    readSubmitState: () => submitAnswer(base, scenario.stage),
    readAdmissionRuns: () => GREEN_RUNS,
    readRunJobs: () => GREEN_JOBS,
    // No required workflow in the active rules: the wait for it reads nothing more.
    readActiveRules: () => '[]',
    readRepository: () => {
      throw new Error('no required workflow, no repository read');
    },
    readPullRequestRuns: () => {
      throw new Error('no required workflow, no run read');
    },
    sleep: () => undefined,
    now: () => 0,
    readMergingAccount: () => ({ name: 'Ada Example', login: 'ada-example' }),
    say: () => undefined,
    workingFolder: world.working,
    privateRoot,
    runGate: (argv, _tool, env) => {
      observe('gate', argv, env);
      return { exit: 0, line: { outcome: 'observed', decision: { decision: 'would-merge' } } };
    },
    runPreliminary: (argv, _tool, env) => {
      observe('preliminary', argv, env);
      return preliminaryRun(scenario.preliminary, base);
    },
    runConfirmation: (argv, _tool, env) => {
      observe('confirmation', argv, env);
      return confirmationRun(scenario.confirmation, base);
    },
    runRecords: (argv, _tool, env) => {
      observe('records', argv, env);
      recordsRuns += 1;
      return recordsRun(scenario.records, recordsRuns, world.tips);
    },
    line: (value) => void lines.push(value),
  };
  const input: LauncherInput = {
    number: '7',
    expectedHead: EXPECTED_HEAD,
    repository: world.records,
    contract: join(world.root, 'contract.json'),
    green: GREEN,
    tool: world.tools[scenario.pin],
    precedingTool: null,
    git: GIT,
    gh: join(world.root, 'gh-stand-in'),
  };
  const before = remoteRecords(world);
  let exit: number;
  try {
    exit = launch(input, list, seams, OWN);
  } catch (error) {
    exit = -1;
    lines.push({ thrown: error instanceof Error ? `${error.name}: ${error.message}` : 'unknown' });
  }
  const problems: string[] = [];
  const line = lines[0] ?? {};
  const enqueues = writes.filter((args) => args.includes(`query=${ENQUEUE_MUTATION}`));
  if (enqueues.some((args) => !args.includes(`head=${EXPECTED_HEAD}`)))
    problems.push('another head was enqueued');
  // Nothing is published when the launcher does not submit.
  if (expected.launcher !== 'submitted' && remoteRecords(world) !== before)
    problems.push('records were published without a submit');
  // The temporary folder: one fresh folder below `<privateRoot>/launcher`, the same for every child
  // of the run, present during each call and gone afterwards. Without the private state folder
  // (only reachable off the required path) every child keeps the session's own TEMP, TMP and TMPDIR.
  const runParent = join(privateRoot, 'launcher');
  const folders = new Set(calls.map((call) => call.folder));
  if (folders.size > 1) problems.push(`the children ran in ${folders.size} folders`);
  const session = scenario.privateRoot !== 'folder';
  for (const call of calls) {
    const label = `${call.child}:`;
    if (session) {
      for (const name of ['TEMP', 'TMP', 'TMPDIR']) {
        const own = process.env[name];
        const given = call.temporary
          .filter(([key]) => key.toLowerCase() === name.toLowerCase())
          .map(([, value]) => value);
        if (own === undefined ? given.some((value) => value !== undefined) : given.length === 0)
          problems.push(`${label} ${name} is not the session value`);
        if (given.some((value) => value !== own))
          problems.push(`${label} ${name} differs from the session value`);
      }
      continue;
    }
    if (typeof call.folder !== 'string') {
      problems.push(`${label} no TEMP`);
      continue;
    }
    for (const name of ['TEMP', 'TMP', 'TMPDIR'])
      if (!call.temporary.some(([given]) => given === name))
        problems.push(`${label} ${name} is not set`);
    for (const [name, value] of call.temporary)
      if (value !== call.folder) problems.push(`${label} ${name} differs from TEMP`);
    if (!call.existed) problems.push(`${label} the folder did not exist during the call`);
    if (call.parent === null || !existsSync(runParent) || call.parent !== realpathSync(runParent))
      problems.push(`${label} the folder is not directly below the private root launcher folder`);
    if (!basename(call.folder).startsWith('run-'))
      problems.push(`${label} the folder is not named run- plus a suffix`);
    if (process.platform !== 'win32' && call.mode !== 0o700)
      problems.push(`${label} the folder mode is ${call.mode?.toString(8)}`);
    if (existsSync(call.folder)) problems.push(`${label} the folder is left after the run`);
  }
  if (
    scenario.privateRoot === 'folder' &&
    existsSync(runParent) &&
    readdirSync(runParent).length > 0
  )
    problems.push(
      `folders are left below the launcher folder: ${readdirSync(runParent).join(' ')}`,
    );
  if (scenario.privateRoot === 'missing' && existsSync(privateRoot))
    problems.push('the launcher created the private state folder');
  if (scenario.privateRoot === 'file' && !statSync(privateRoot).isFile())
    problems.push('the private root file was changed');
  const stopText = JSON.stringify(line.stop ?? null);
  const lineFacts: Record<string, unknown> = {};
  for (const key of Object.keys(expected.line)) {
    if (key === 'keys') lineFacts.keys = Object.keys(line).sort();
    else if (key.startsWith('has:')) lineFacts[key] = Object.hasOwn(line, key.slice(4));
    else if (key === 'attempts')
      // The notes say the line names the runs; a count or a list of the runs both name them.
      lineFacts.attempts = Array.isArray(line.attempts) ? line.attempts.length : line.attempts;
    else lineFacts[key] = line[key];
  }
  const actual: Outcome = {
    enqueued: enqueues.some((args) => args.includes(`head=${EXPECTED_HEAD}`)),
    writes: writes.length,
    exit,
    lines: lines.length,
    launcher: String(line.launcher),
    code: line.launcher === 'refused' ? String(line.code) : null,
    children: calls.map((call) => call.child),
    stop:
      line.stop === undefined
        ? null
        : (pick(line.stop, Object.keys(expected.stop ?? { step: '' })) as Record<string, string>),
    stopCarries: expected.stopCarries.filter((value) => stopText.includes(JSON.stringify(value))),
    line: lineFacts,
  };
  return { actual, calls, line, problems };
}

const title = (scenario: Scenario) =>
  [
    `queue gate ${scenario.stage}`,
    `pin ${scenario.pin}`,
    `preliminary ${scenario.preliminary}`,
    `confirmation ${scenario.confirmation}`,
    `records ${scenario.records}`,
    `private root ${scenario.privateRoot}`,
  ].join(', ');

/** The gate's argument list without `--green` and its value. */
function withoutGreen(argv: readonly string[]): string[] {
  const index = argv.indexOf('--green');
  return index === -1 ? [...argv] : [...argv.slice(0, index), ...argv.slice(index + 2)];
}

test('the launcher under a required queue gate answers every oracle scenario as the notes say', async (t) => {
  assert.equal(RECORDS_RUNS, RUNS_AT_MOST);
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-required-gegenprobe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const world = buildWorld(root);
  const list = testSearchList(join(root, 'private-list'));
  const gateArguments = new Map<string, readonly string[]>();
  const preliminaryArguments: [string, readonly string[]][] = [];
  const seenFolders = new Set<string>();
  const all = scenarios();
  t.diagnostic(`scenarios: ${all.length}`);
  for (const scenario of all)
    await t.test(title(scenario), () => {
      const expected = expectedOutcome(scenario);
      const { actual, calls, line, problems } = launchScenario(world, list, scenario, expected);
      for (const call of calls) {
        if (call.child === 'gate') gateArguments.set(scenario.pin, call.argv);
        if (call.child === 'preliminary') preliminaryArguments.push([scenario.pin, call.argv]);
      }
      // Fresh for each run: no earlier run used the same folder (the session folder is not one).
      const fresh: string[] = [];
      for (const folder of new Set(calls.map((call) => call.folder)))
        if (typeof folder === 'string' && scenario.privateRoot === 'folder') {
          if (seenFolders.has(folder)) fresh.push('the run folder is not fresh');
          seenFolders.add(folder);
        }
      assert.deepEqual(
        { ...actual, problems: [...problems, ...fresh] },
        { ...expected, problems: [] },
        `the line: ${JSON.stringify(line)}`,
      );
    });
  await t.test('the preliminary form gets the plain gate arguments without --green', () => {
    assert.ok(preliminaryArguments.length > 0);
    for (const [pin, argv] of preliminaryArguments) {
      assert.equal(argv.filter((argument) => argument === '--preliminary').length, 1);
      assert.ok(!argv.includes('--green') && !argv.includes(GREEN));
      const gate = gateArguments.get(pin);
      assert.ok(gate !== undefined, `no plain gate ran at ${pin}`);
      assert.deepEqual(
        argv.filter((argument) => argument !== '--preliminary'),
        withoutGreen(gate),
      );
    }
  });
});
