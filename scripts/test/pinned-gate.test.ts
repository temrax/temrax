// The launcher of Temrax's own gate against real Git repositories in a temporary folder: a bare
// repository stands in for `origin`, GitHub answers with recorded answers through the seams, and the
// pinned gate is a seam that records its argument list. No test reaches the network or starts the
// gate. Commits, tags, configuration and accounts are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION, type MergingAccount } from '../checked-gh.ts';
import {
  checkConfirmation,
  CONFIRMATION_COMMAND_PATH,
  readConfirmationLine,
  launch,
  LAUNCHER_FILES,
  LauncherRefusal,
  parseOptions,
  publishRecords,
  RECORDS_COMMAND_PATH,
  type GateRun,
  type LauncherInput,
  type LauncherSeams,
} from '../pinned-gate.ts';
import { CONFIG_PATH, inside, KEEPER_RUNTIME_PATH, PIN_PATH } from '../pinned-review.ts';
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

/** An invented configuration: the router required and the gate at `stage` with `effect`. */
function config(fields: { stage?: string | null; effect?: string | null } = {}): string {
  const stages: Record<string, string>[] = [
    { component: 'router', stage: 'required', date: '2026-01-01', evidence: 'x', decision: 'x' },
  ];
  if (fields.stage !== null)
    stages.push({
      component: 'gate',
      stage: fields.stage ?? 'observing',
      date: '2026-01-01',
      evidence: 'x',
      decision: 'x',
    });
  return `${JSON.stringify(
    {
      schemaVersion: 5,
      delivery: { stages },
      ...(fields.effect === null
        ? {}
        : { mergeGovernance: { gate: { effectLevel: fields.effect ?? 'observing' } } }),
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
  /** A new base on origin's main with these files changed, fetched into the records repository. */
  rebase(files: Record<string, string | Buffer>): string;
}

// origin holds the pinned commit A without a tag and the base B on main (the launcher's files,
// the pin record naming A, the configuration). The records repository is a clone; the tool clone
// stands at A with its keeper runtime. With `recordsCommand`, A holds the records command's file.
function world(
  t: TestContext,
  baseConfig = config(),
  options: { readonly recordsCommand?: boolean; readonly confirmationCommand?: boolean } = {},
): World {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
  if (options.recordsCommand === true)
    write(source, RECORDS_COMMAND_PATH, '// the records command of the invented pin\n');
  if (options.confirmationCommand === true)
    write(source, CONFIRMATION_COMMAND_PATH, '// the confirmation query of the invented pin\n');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pinned');
  const pinned = git(source, 'rev-parse', 'HEAD');
  for (const [path, bytes] of OWN) write(source, path, bytes);
  write(
    source,
    PIN_PATH,
    `${JSON.stringify({ schemaVersion: 1, tag: 'pin-1', commit: pinned })}\n`,
  );
  write(source, CONFIG_PATH, baseConfig);
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'base');
  const base = git(source, 'rev-parse', 'HEAD');
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main');
  const records = join(root, 'records');
  git(root, 'clone', '-q', remote, records);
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
    rebase(files) {
      for (const [path, content] of Object.entries(files)) write(source, path, content);
      git(source, 'add', '.');
      git(source, 'commit', '-q', '-m', 'new base');
      git(source, 'push', '-q', 'origin', 'main');
      git(records, 'fetch', '-q', 'origin');
      return git(source, 'rev-parse', 'HEAD');
    },
  };
}

/** The recorded GraphQL answer on pull request 7 into main, with the base branch's tip `tip`. */
function submitAnswer(tip: string | null, pullRequest: Record<string, unknown> = {}): string {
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
          baseRef:
            tip === null
              ? null
              : { target: { oid: tip, file: { object: { text: config(), isTruncated: false } } } },
          ...pullRequest,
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

interface Desk {
  readonly seams: LauncherSeams;
  readonly writes: (readonly string[])[];
  readonly gates: (readonly string[])[];
  readonly lines: Record<string, any>[];
  reads: number;
}

/** Seams with recorded answers: `tips` names the base tip of each read in turn, the last repeats. */
function desk(
  t: TestContext,
  tips: readonly (string | null)[],
  gate: GateRun = { exit: 0, line: { outcome: 'observed' } },
): Desk {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-gate-seams-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const account: MergingAccount = { name: 'Ada Example', login: 'ada-example' };
  const record: Desk = {
    writes: [],
    gates: [],
    lines: [],
    reads: 0,
    seams: {
      runGh: (args) => {
        record.writes.push(args);
        return 0;
      },
      runGhForAnswer: (args) => {
        record.writes.push(args);
        const head = args.find((argument) => argument.startsWith('head='))?.slice(5) ?? '';
        return {
          status: 0,
          stdout: JSON.stringify({
            data: { enqueuePullRequest: { mergeQueueEntry: { id: `MQE_${head.slice(0, 8)}` } } },
          }),
        };
      },
      readTarget: () => ({ host: 'github.com', repository: 'o/r' }),
      readSubmitState: () => submitAnswer(tips[Math.min(record.reads++, tips.length - 1)]!),
      readAdmissionRuns: () => GREEN_RUNS,
      readRunJobs: () => GREEN_JOBS,
      // No required workflow in the active rules: the wait for it reads nothing more.
      readActiveRules: () => '[]',
      readRepository: () => assert.fail('no required workflow, no repository read'),
      readPullRequestRuns: () => assert.fail('no required workflow, no run read'),
      sleep: () => undefined,
      now: () => 0,
      readMergingAccount: () => account,
      say: () => undefined,
      workingFolder: folder,
      privateRoot: folder,
      runGate: (argv) => {
        record.gates.push(argv);
        return gate;
      },
      line: (value) => void record.lines.push(value),
    },
  };
  return record;
}

const searchList = (t: TestContext) => {
  const folder = mkdtempSync(join(tmpdir(), 'pinned-gate-list-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  return testSearchList(join(folder, 'private'));
};

const enqueues = (record: Desk) =>
  record.writes.filter((args) => args.includes(`query=${ENQUEUE_MUTATION}`));

test('a known pin: the pinned gate runs after today checks, then the expected head is enqueued', (t) => {
  const w = world(t);
  const record = desk(t, [w.base]);
  assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 0);
  assert.equal(record.gates.length, 1);
  const [argv] = record.gates;
  assert.deepEqual(argv, [
    join(realTool(w), 'packages', 'cli', 'src', 'main.ts'),
    'gate',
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
    '--green',
    '0'.repeat(64),
    '--git',
    GIT,
    '--gh',
    join(w.root, 'gh-stand-in'),
  ]);
  assert.deepEqual(
    enqueues(record).map((args) => args.find((arg) => arg.startsWith('head='))),
    [`head=${HEAD}`],
  );
  assert.deepEqual(record.lines, [
    {
      launcher: 'submitted',
      pin: { tag: 'pin-1', commit: w.pinned },
      base: w.base,
      gate: { exit: 0, line: { outcome: 'observed' } },
      // The invented pin has no confirmation query and no records command.
      confirmation: { status: 'pin_unsupported' },
      records: { status: 'pin_unsupported' },
      submit: 0,
    },
  ]);
});

const realTool = (w: World) => realpathSync(w.tool);

test('an observing gate never blocks the enqueue: a would-block and a failing gate are recorded', (t) => {
  for (const gate of [
    { exit: 0, line: { outcome: 'observed', decision: { decision: 'would-block' } } },
    { exit: 4, line: { outcome: 'error' } },
    { exit: 3, line: { refusal: 'git_failed' } },
    { exit: null, line: { error: 'the gate could not be started' } },
  ]) {
    const w = world(t);
    const record = desk(t, [w.base], gate);
    assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 0, JSON.stringify(gate));
    assert.equal(enqueues(record).length, 1);
    assert.deepEqual(record.lines[0]?.gate, gate);
  }
});

test('an unknown commit pin refuses before a gate or enqueue', (t) => {
  const cases: [string, (w: World) => string][] = [
    [
      'pin_not_on_main',
      (w) => w.rebase({ [PIN_PATH]: JSON.stringify({ schemaVersion: 2, commit: 'a'.repeat(40) }) }),
    ],
    // The tool checkout stands elsewhere.
    [
      'tool_head_not_pinned',
      (w) => {
        git(w.tool, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', w.base);
        return w.base;
      },
    ],
    // The pin record has not the pin form.
    ['pin_invalid', (w) => w.rebase({ [PIN_PATH]: '{"schemaVersion":1,"tag":"latest"}\n' })],
  ];
  for (const [check, change] of cases) {
    const w = world(t);
    const tip = change(w);
    const record = desk(t, [tip]);
    assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 3, check);
    assert.deepEqual(record.lines, [
      { launcher: 'refused', code: 'pin_unknown', check, message: record.lines[0]?.message },
    ]);
    assert.equal(record.gates.length, 0, check);
    assert.equal(record.writes.length, 0, check);
    assert.equal(record.reads, 1, check);
  }
});

test('the stage: only an observing gate is launched; required and absent refuse before any write', (t) => {
  const cases: [string, string][] = [
    [config({ stage: 'required' }), 'gate_required_unsupported'],
    [config({ stage: null }), 'gate_not_in_use'],
    [config({ stage: 'accepted' }), 'gate_not_in_use'],
    [config({ effect: 'required' }), 'gate_not_observing'],
    [config({ effect: null }), 'gate_not_observing'],
  ];
  for (const [text, code] of cases) {
    const w = world(t, text);
    const record = desk(t, [w.base]);
    assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 3, code);
    assert.equal(record.lines[0]?.code, code);
    assert.equal(record.gates.length + record.writes.length, 0, code);
  }
});

test('the base: the platform names it, the records hold it, and the launcher files are its own', (t) => {
  const w = world(t);
  const refused = (tips: (string | null)[], self = OWN) => {
    const record = desk(t, tips);
    assert.equal(launch(w.input(), searchList(t), record.seams, self), 3);
    assert.equal(record.gates.length + record.writes.length, 0);
    return record.lines[0]?.code;
  };
  assert.equal(refused([null]), 'base_unknown');
  assert.equal(refused(['f'.repeat(40)]), 'base_missing');
  const changed = new Map(OWN);
  changed.set(LAUNCHER_FILES[0], Buffer.concat([OWN.get(LAUNCHER_FILES[0])!, Buffer.from('\n')]));
  assert.equal(refused([w.base], changed), 'launcher_not_from_base');
  const shared = new Map(OWN);
  shared.set('scripts/checked-gh.ts', Buffer.from('// another submit\n'));
  assert.equal(refused([w.base], shared), 'launcher_not_from_base');
  // A base that moves between the launcher's check and the submit refuses before the gate.
  const later = w.rebase({ 'notes.txt': 'another delivery\n' });
  const record = desk(t, [w.base, later]);
  assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 2);
  assert.equal(record.lines[0]?.launcher, 'submit_refused');
  assert.equal(record.gates.length + record.writes.length, 0);
});

test('the command line is an allow-list of checked values; nothing is passed through', () => {
  const absolute = process.platform === 'win32' ? 'C:\\x' : '/x';
  const good = [
    '--pull-request',
    '7',
    '--expected-head',
    HEAD,
    '--repository',
    absolute,
    '--contract',
    absolute,
    '--tool',
    absolute,
  ];
  assert.equal(parseOptions(good).number, '7');
  for (const args of [
    [...good, '--force'],
    [...good, '--effect-level', 'required'],
    [...good, '--checkout', absolute],
    [...good, '--pull-request', '8'],
    good.map((value) => (value === HEAD ? 'abc' : value)),
    [...good, '--green', 'a'.repeat(64)],
    good.map((value) => (value === '7' ? '0' : value)),
    good.map((value) => (value === absolute ? 'relative' : value)),
    good.slice(2),
    [...good, '--git', 'git'],
  ])
    assert.throws(
      () => parseOptions(args),
      (error: Error) => error instanceof LauncherRefusal && error.code === 'invalid_option',
      args.join(' '),
    );
});

test('the pin and the configuration at the base are read exactly: a doubled key refuses', (t) => {
  const pin = world(t);
  const doubledPin = pin.rebase({
    [PIN_PATH]: `{"schemaVersion":1,"tag":"pin-9","tag":"pin-1","commit":"${pin.pinned}"}\n`,
  });
  let record = desk(t, [doubledPin]);
  assert.equal(launch(pin.input(), searchList(t), record.seams, OWN), 3);
  assert.deepEqual(
    [record.lines[0]?.code, record.lines[0]?.check],
    ['pin_unknown', 'base_file_invalid'],
  );
  const stages = (stage: string) =>
    `"delivery":{"stages":[{"component":"gate","stage":"${stage}"}]}`;
  const configuration = world(t);
  const doubledConfig = configuration.rebase({
    [CONFIG_PATH]: `{"schemaVersion":5,${stages('required')},${stages('observing')},"mergeGovernance":{"gate":{"effectLevel":"observing"}}}\n`,
  });
  record = desk(t, [doubledConfig]);
  assert.equal(launch(configuration.input(), searchList(t), record.seams, OWN), 3);
  assert.deepEqual(
    [record.lines[0]?.code, record.lines[0]?.check],
    ['config_unreadable', 'base_file_invalid'],
  );
  assert.equal(record.gates.length + record.writes.length, 0);
});

test('a change the tool checkout hides from status makes the pin unknown', (t) => {
  for (const flag of ['--assume-unchanged', '--skip-worktree']) {
    const w = world(t);
    git(w.tool, 'update-index', flag, 'notes.txt');
    write(w.tool, 'notes.txt', 'changed behind the index\n');
    assert.equal(git(w.tool, 'status', '--porcelain=v1'), '', flag);
    const record = desk(t, [w.base]);
    assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 3, flag);
    assert.deepEqual(
      [record.lines[0]?.code, record.lines[0]?.check],
      ['pin_unknown', 'tool_dirty'],
    );
    assert.equal(record.gates.length + record.writes.length, 0);
  }
});

test('folder containment is checked by path components', () => {
  const records = resolve('records');
  assert.equal(inside(records, join(records, '..tool')), true);
  assert.equal(inside(records, join(records, 'sub', 'tool')), true);
  assert.equal(inside(records, records), true);
  assert.equal(inside(records, resolve('tool')), false);
  assert.equal(inside(records, resolve('..', 'tool')), false);
});

test('a tool checkout whose Git reads another work tree makes the pin unknown', (t) => {
  const w = world(t);
  // A clean copy of the pinned files elsewhere, named as the work tree; the tool folder changes.
  const copy = join(w.root, 'clean-copy');
  git(w.root, 'clone', '-q', w.remote, copy);
  git(copy, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', w.pinned);
  write(copy, KEEPER_RUNTIME_PATH, 'invented runtime\n');
  git(w.tool, 'config', 'core.worktree', copy);
  write(w.tool, 'notes.txt', 'changed where status does not look\n');
  const record = desk(t, [w.base]);
  assert.equal(launch(w.input(), searchList(t), record.seams, OWN), 3);
  assert.deepEqual([record.lines[0]?.code, record.lines[0]?.check], ['pin_unknown', 'tool_dirty']);
  assert.equal(record.gates.length + record.writes.length, 0);
});

// The records before the enqueue (`docs/design/published-records.md`). The records repository's
// hooks path is its own `.githooks`, whose `pre-push` stand-in logs what it is shown and answers
// `hookExit`; the pinned records command is a seam whose answer the test writes. Nothing reaches
// the network: `origin` is the world's bare repository.

/** The records repository's own hooks folder with a logging `pre-push` stand-in Git runs. */
function hooked(w: World, hookExit = 0): string {
  const log = join(w.root, 'pre-push.log').replaceAll('\\', '/');
  write(w.records, '.githooks/pre-push', `#!/bin/sh\ncat >> "${log}"\nexit ${hookExit}\n`);
  chmodSync(join(w.records, '.githooks', 'pre-push'), 0o755);
  git(w.records, 'config', 'core.hooksPath', join(w.records, '.githooks'));
  return log;
}

/** A store commit on `ref` of the records repository, on its tip. */
function storeCommit(w: World, ref: string, text: string, message = 'temrax verdict'): string {
  const blob = spawnSync(GIT, ['-C', w.records, 'hash-object', '-w', '--stdin'], {
    input: text,
    env: environment(),
    encoding: 'utf8',
  }).stdout.trim();
  const tree = spawnSync(GIT, ['-C', w.records, 'mktree'], {
    input: `100644 blob ${blob}\t${'c'.repeat(64)}\n`,
    env: environment(),
    encoding: 'utf8',
  }).stdout.trim();
  let parent: string[] = [];
  try {
    parent = ['-p', git(w.records, 'rev-parse', '--verify', '--quiet', ref)];
  } catch {
    parent = [];
  }
  const commit = git(w.records, 'commit-tree', tree, ...parent, '-m', message);
  git(w.records, 'update-ref', ref, commit);
  return commit;
}

const PUBLISHED = [
  'refs/temrax/choices',
  'refs/temrax/contracts',
  'refs/temrax/results',
  'refs/temrax/verdicts',
];

/** The answer line of `temrax gate records` with these tips; `fields` replace parts of it. */
function recordsAnswer(
  tips: readonly { ref: string; commit: string | null }[],
  fields: Record<string, unknown> = {},
  exit = 0,
): { exit: number; text: string } {
  return {
    exit,
    text: JSON.stringify({
      command: 'gate',
      subcommand: 'records',
      exit,
      pullRequest: 7,
      outcome: 'checked',
      tips,
      counts: {},
      ...fields,
    }),
  };
}

/** The local tips of the published refs, as the records command would answer them. */
function localTips(w: World) {
  return PUBLISHED.map((ref) => {
    try {
      return { ref, commit: git(w.records, 'rev-parse', '--verify', '--quiet', ref) };
    } catch {
      return { ref, commit: null };
    }
  });
}

const remoteRecords = (w: World) =>
  git(w.remote, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/temrax/');

/** Seams whose records command answers `answers` in turn; the last repeats. */
function recordsDesk(
  t: TestContext,
  w: World,
  answers: readonly (() => { exit: number; text: string })[],
) {
  const record = desk(t, [w.base]);
  const runs: (readonly string[])[] = [];
  const seams: LauncherSeams = {
    ...record.seams,
    runRecords: (argv) => {
      runs.push(argv);
      return answers[Math.min(runs.length - 1, answers.length - 1)]!();
    },
  };
  return { record, runs, seams };
}

test('records: the answered tips are pushed through the pre-push hook before the enqueue', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  const log = hooked(w);
  const verdict = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const contract = storeCommit(w, 'refs/temrax/contracts', 'revision 1');
  // Outside the list, with content: never pushed.
  storeCommit(w, 'refs/temrax/acceptances', 'acceptance');
  storeCommit(w, 'refs/temrax/decisions', 'decision');
  const { record, runs, seams } = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.deepEqual(runs, [
    [
      join(realTool(w), 'packages', 'cli', 'src', 'main.ts'),
      'gate',
      'records',
      '--repository',
      w.records,
      '--repository-name',
      'o/r',
      '--pull-request',
      '7',
      '--base',
      w.base,
      '--head',
      HEAD,
      '--contract',
      join(w.root, 'contract.json'),
      '--git',
      GIT,
    ],
  ]);
  assert.equal(
    remoteRecords(w),
    [`refs/temrax/contracts ${contract}`, `refs/temrax/verdicts ${verdict}`].join('\n'),
  );
  // The hook saw exactly these two updates.
  const seen = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' ')[2]);
  assert.deepEqual(seen.sort(), ['refs/temrax/contracts', 'refs/temrax/verdicts']);
  assert.deepEqual(record.lines[0]?.records, {
    status: 'published',
    tips: localTips(w),
    pushed: ['refs/temrax/contracts', 'refs/temrax/verdicts'],
  });
  assert.equal(enqueues(record).length, 1);
  // Again: the remote holds every tip, nothing is pushed.
  const again = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), again.seams, OWN), 0);
  assert.deepEqual(again.record.lines[0]?.records.pushed, []);
});

test('records: a refusal of the records command or an answer outside its form pushes nothing', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const tips = () => localTips(w);
  const cases: readonly [string, () => { exit: number; text: string }, Record<string, unknown>][] =
    [
      [
        'a refusal',
        () =>
          recordsAnswer(
            [],
            { outcome: 'refused', reason: { code: 'store_refused', ref: null, detail: {} } },
            1,
          ),
        { status: 'refused', code: 'records_refused', reason: 'store_refused' },
      ],
      [
        'a refusal without a reason code',
        () => recordsAnswer([], { outcome: 'refused', reason: { ref: null, detail: {} } }, 1),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'a refusal of the command line, before any write',
        () => ({
          exit: 3,
          text: `${JSON.stringify({ command: 'gate', exit: 3, refusal: 'base_unresolved', message: 'x' })}\n`,
        }),
        { status: 'refused', code: 'records_refused', reason: 'base_unresolved' },
      ],
      [
        'a ref outside the list',
        () =>
          recordsAnswer([...tips().slice(0, 3), { ref: 'refs/temrax/reports/7', commit: null }]),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'a ref missing',
        () => recordsAnswer(tips().slice(1)),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'refs out of order',
        () => recordsAnswer([...tips()].reverse()),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'a tip that is no object ID',
        () =>
          recordsAnswer(
            tips().map((tip) => ({ ...tip, commit: tip.commit === null ? null : 'HEAD' })),
          ),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'a tip with another field',
        () => recordsAnswer(tips().map((tip) => ({ ...tip, extra: 1 }))),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'an exit that disagrees',
        () => ({ ...recordsAnswer(tips()), exit: 1 }),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'a doubled key',
        () => ({ exit: 0, text: recordsAnswer(tips()).text.replace('{', '{"outcome":"checked",') }),
        { status: 'refused', code: 'answer_unreadable' },
      ],
      [
        'no answer',
        () => ({ exit: null as unknown as number, text: '' }),
        { status: 'refused', code: 'answer_unreadable' },
      ],
    ];
  for (const [label, answer, expected] of cases) {
    const { record, seams } = recordsDesk(t, w, [answer]);
    assert.equal(launch(w.input(), searchList(t), seams, OWN), 0, label);
    assert.deepEqual(record.lines[0]?.records, expected, label);
    // Observing: the enqueue goes on.
    assert.equal(enqueues(record).length, 1, label);
    assert.equal(remoteRecords(w), '', label);
  }
});

test('records: without the repository own pre-push hook nothing is pushed', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  // No hooks path of its own.
  const unhooked = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), unhooked.seams, OWN), 0);
  assert.deepEqual(unhooked.record.lines[0]?.records, {
    status: 'refused',
    code: 'hooks_inactive',
  });
  // A hooks folder of its own without the pre-push entry.
  hooked(w);
  rmSync(join(w.records, '.githooks', 'pre-push'));
  const entryless = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), entryless.seams, OWN), 0);
  assert.deepEqual(entryless.record.lines[0]?.records, {
    status: 'refused',
    code: 'hooks_inactive',
  });
  assert.equal(remoteRecords(w), '');
  // Twin: the hook in place.
  hooked(w);
  const twin = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), twin.seams, OWN), 0);
  assert.equal(twin.record.lines[0]?.records.status, 'published');
});

test('records: a hook finding pushes nothing of the set; a remote the local store did not grow from is refused', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w, 1);
  const first = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  storeCommit(w, 'refs/temrax/results', 'qa 1');
  const blocked = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), blocked.seams, OWN), 0);
  assert.deepEqual(blocked.record.lines[0]?.records, { status: 'refused', code: 'push_refused' });
  assert.equal(remoteRecords(w), '');
  // The remote holds the first round; the local store grew from it: a fast-forward.
  hooked(w);
  git(w.records, 'push', '-q', 'origin', `${first}:refs/temrax/verdicts`);
  const second = storeCommit(w, 'refs/temrax/verdicts', 'round 2');
  const grown = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), grown.seams, OWN), 0);
  assert.equal(grown.record.lines[0]?.records.status, 'published');
  assert.match(remoteRecords(w), new RegExp(`refs/temrax/verdicts ${second}`));
  // Advance two independent children of round 2. Neither may replace the other.
  const other = join(w.root, 'other');
  git(w.root, 'clone', '-q', w.remote, other);
  const foreignTree = git(other, 'mktree');
  git(other, 'fetch', '-q', 'origin', 'refs/temrax/verdicts');
  const foreign = git(other, 'commit-tree', foreignTree, '-p', second, '-m', 'temrax verdict');
  git(other, 'push', '-q', 'origin', `${foreign}:refs/temrax/verdicts`);
  storeCommit(w, 'refs/temrax/verdicts', 'round 3');
  const diverged = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), diverged.seams, OWN), 0);
  assert.deepEqual(diverged.record.lines[0]?.records, {
    status: 'refused',
    code: 'remote_diverged',
  });
  assert.match(remoteRecords(w), new RegExp(`refs/temrax/verdicts ${foreign}`));
  // An empty local store beside a remote one is diverged too.
  git(w.records, 'update-ref', '-d', 'refs/temrax/verdicts');
  const emptied = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), emptied.seams, OWN), 0);
  assert.deepEqual(emptied.record.lines[0]?.records, {
    status: 'refused',
    code: 'remote_diverged',
  });
});

test('records: a later round written between the check and the enqueue is published once more', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const checked = localTips(w);
  const later = storeCommit(w, 'refs/temrax/verdicts', 'round 2 requests changes');
  // The first answer names the tip before the later round; the second the tip now.
  const moved = recordsDesk(t, w, [
    () => recordsAnswer(checked),
    () => recordsAnswer(localTips(w)),
  ]);
  assert.equal(launch(w.input(), searchList(t), moved.seams, OWN), 0);
  assert.equal(moved.runs.length, 2);
  assert.equal(moved.record.lines[0]?.records.status, 'published');
  assert.match(remoteRecords(w), new RegExp(`refs/temrax/verdicts ${later}`));
  // An answer behind a remote that already holds the later round: the remote did not grow from it.
  const behind = recordsDesk(t, w, [() => recordsAnswer(checked)]);
  assert.equal(launch(w.input(), searchList(t), behind.seams, OWN), 0);
  assert.deepEqual(behind.record.lines[0]?.records, { status: 'refused', code: 'remote_diverged' });
});

test('records: a store that keeps moving past two answers is named; the enqueue goes on', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const checked = localTips(w);
  storeCommit(w, 'refs/temrax/verdicts', 'round 2');
  const stale = recordsDesk(t, w, [() => recordsAnswer(checked)]);
  assert.equal(launch(w.input(), searchList(t), stale.seams, OWN), 0);
  assert.equal(stale.runs.length, 2);
  assert.deepEqual(stale.record.lines[0]?.records, { status: 'refused', code: 'records_moved' });
  assert.equal(enqueues(stale.record).length, 1);
});

test('records: the answer is the last line of the output; an earlier line is not read', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  const verdict = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const progress = recordsDesk(t, w, [
    () => ({ exit: 0, text: `{"progress":1}\n${recordsAnswer(localTips(w)).text}\n` }),
  ]);
  assert.equal(launch(w.input(), searchList(t), progress.seams, OWN), 0);
  assert.equal(progress.record.lines[0]?.records.status, 'published');
  assert.equal(remoteRecords(w), `refs/temrax/verdicts ${verdict}`);
  // Twin: the answer followed by another line is no answer.
  const trailing = recordsDesk(t, w, [
    () => ({ exit: 0, text: `${recordsAnswer(localTips(w)).text}\n{"progress":2}\n` }),
  ]);
  assert.equal(launch(w.input(), searchList(t), trailing.seams, OWN), 0);
  assert.deepEqual(trailing.record.lines[0]?.records, {
    status: 'refused',
    code: 'answer_unreadable',
  });
});

test('records: a local ref named like the answered commit does not change what is pushed', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  const answered = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  // Another store commit under a branch named like the answered object.
  const other = storeCommit(w, 'refs/temrax/results', 'qa 1');
  git(w.records, 'update-ref', `refs/heads/${answered}`, other);
  const tips = localTips(w).map((tip) =>
    tip.ref === 'refs/temrax/results' ? { ...tip, commit: null } : tip,
  );
  git(w.records, 'update-ref', '-d', 'refs/temrax/results');
  const { record, seams } = recordsDesk(t, w, [() => recordsAnswer(tips)]);
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.equal(record.lines[0]?.records.status, 'published');
  assert.equal(remoteRecords(w), `refs/temrax/verdicts ${answered}`);
});

test(
  'records: a pre-push entry Git would not run is no hook',
  { skip: process.platform === 'win32' },
  (t) => {
    const w = world(t, config(), { recordsCommand: true });
    hooked(w);
    chmodSync(join(w.records, '.githooks', 'pre-push'), 0o644);
    storeCommit(w, 'refs/temrax/verdicts', 'round 1');
    const { record, seams } = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
    assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
    assert.deepEqual(record.lines[0]?.records, { status: 'refused', code: 'hooks_inactive' });
    assert.equal(remoteRecords(w), '');
    // Twin: executable again.
    chmodSync(join(w.records, '.githooks', 'pre-push'), 0o755);
    const twin = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
    assert.equal(launch(w.input(), searchList(t), twin.seams, OWN), 0);
    assert.equal(twin.record.lines[0]?.records.status, 'published');
  },
);

test('records: an answered tip that is a tag, not a commit, is never pushed', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  const commit = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const tag = spawnSync(GIT, ['-C', w.records, 'mktag'], {
    input: `object ${commit}\ntype commit\ntag records\ntagger Fixture Author <fixture@example.invalid> 1765000000 +0000\n\ninvented\n`,
    env: environment(),
    encoding: 'utf8',
  }).stdout.trim();
  const tips = localTips(w).map((tip) =>
    tip.ref === 'refs/temrax/verdicts' ? { ...tip, commit: tag } : tip,
  );
  const { record, seams } = recordsDesk(t, w, [() => recordsAnswer(tips)]);
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.deepEqual(record.lines[0]?.records, { status: 'refused', code: 'tip_not_commit' });
  assert.equal(remoteRecords(w), '');
});

test(
  'records: a hooks path that differs from the own folder only by a trailing space is not it',
  { skip: process.platform === 'win32' },
  (t) => {
    const w = world(t, config(), { recordsCommand: true });
    hooked(w);
    mkdirSync(join(w.records, '.githooks '));
    git(w.records, 'config', 'core.hooksPath', join(w.records, '.githooks '));
    storeCommit(w, 'refs/temrax/verdicts', 'round 1');
    const { record, seams } = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
    assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
    assert.deepEqual(record.lines[0]?.records, { status: 'refused', code: 'hooks_inactive' });
    assert.equal(remoteRecords(w), '');
  },
);

// ---- The confirmation, asked of the pinned tool before the enqueue ---------------------------------

test('confirmation: the pinned query is asked with checked values; each answer is recorded and the enqueue goes on', (t) => {
  const digest = 'd'.repeat(64);
  // The query's answer to the question asked: its command, operation, exit and subject.
  const of = (
    exit: number,
    fields: Record<string, unknown>,
    subject: Record<string, unknown> = {},
  ): ((base: string) => GateRun) => {
    return (base) => ({
      exit,
      line: {
        command: 'verify',
        operation: 'confirmation',
        exit,
        subject: { base, head: HEAD, tree: 'e'.repeat(40), ...subject },
        ...fields,
      },
    });
  };
  const answers: [GateRun | ((base: string) => GateRun), Record<string, unknown>][] = [
    [
      of(0, { outcome: 'confirmed', approvals: [digest] }),
      { status: 'confirmed', approvals: [digest] },
    ],
    [
      of(1, { outcome: 'unconfirmed', reason: 'confirmation_missing' }),
      { status: 'missing', reason: 'confirmation_missing' },
    ],
    [
      of(1, { outcome: 'unconfirmed', reason: 'merge_conflict' }, { tree: null }),
      { status: 'missing', reason: 'merge_conflict' },
    ],
    // An answer to another question is no answer: another head or base, another operation, an
    // exit the line does not repeat. Each is the twin of the first two rows.
    [
      of(0, { outcome: 'confirmed', approvals: [digest] }, { head: 'f'.repeat(40) }),
      { status: 'failed', refusal: null },
    ],
    [
      of(0, { outcome: 'confirmed', approvals: [digest] }, { base: 'f'.repeat(40) }),
      { status: 'failed', refusal: null },
    ],
    [
      of(1, { outcome: 'unconfirmed', reason: 'confirmation_missing', operation: 'plan' }),
      { status: 'failed', refusal: null },
    ],
    [
      of(0, { outcome: 'confirmed', approvals: [digest], exit: 1 }),
      { status: 'failed', refusal: null },
    ],
    [
      { exit: 0, line: { outcome: 'confirmed', approvals: [digest] } },
      { status: 'failed', refusal: null },
    ],
    [
      { exit: 3, line: { command: 'verify', exit: 3, refusal: 'verify_refused', message: 'x' } },
      { status: 'failed', refusal: 'verify_refused' },
    ],
    // A refusal that is not the query's own line keeps no code: another command, another exit.
    [
      { exit: 3, line: { command: 'gate', exit: 3, refusal: 'verify_refused' } },
      { status: 'failed', refusal: null },
    ],
    [
      { exit: 3, line: { command: 'verify', exit: 1, refusal: 'verify_refused' } },
      { status: 'failed', refusal: null },
    ],
    // An answer outside its form is no confirmation.
    [
      { exit: 0, line: { outcome: 'confirmed', approvals: ['short'] } },
      { status: 'failed', refusal: null },
    ],
    [
      { exit: 0, line: { outcome: 'confirmed', approvals: [] } },
      { status: 'failed', refusal: null },
    ],
    [
      { exit: null, line: { error: 'the gate could not be started' } },
      { status: 'failed', refusal: null },
    ],
    // A reason or refusal outside the code form is not carried into the line.
    [
      { exit: 1, line: { outcome: 'unconfirmed', reason: 'Not A Code' } },
      { status: 'failed', refusal: null },
    ],
    [
      { exit: 3, line: { refusal: 'x'.repeat(65) } },
      { status: 'failed', refusal: null },
    ],
  ];
  for (const [answerOf, expected] of answers) {
    const w = world(t, config(), { confirmationCommand: true });
    const answer = typeof answerOf === 'function' ? answerOf(w.base) : answerOf;
    const record = desk(t, [w.base]);
    const asked: (readonly string[])[] = [];
    const seams = {
      ...record.seams,
      runConfirmation: (argv: readonly string[]) => {
        asked.push(argv);
        return answer;
      },
    };
    assert.equal(launch(w.input(), searchList(t), seams, OWN), 0, JSON.stringify(answer));
    assert.deepEqual(record.lines[0]?.confirmation, expected, JSON.stringify(answer));
    assert.equal(enqueues(record).length, 1);
    assert.deepEqual(asked, [
      [
        join(realTool(w), 'packages', 'cli', 'src', 'main.ts'),
        'verify',
        'confirmation',
        '--repository',
        w.records,
        '--base',
        w.base,
        '--head',
        HEAD,
        '--contract',
        join(w.root, 'contract.json'),
        '--git',
        GIT,
      ],
    ]);
  }
});

test('confirmation: a pin without the query is not asked; the twin above with the query is', (t) => {
  const w = world(t);
  const record = desk(t, [w.base]);
  let asked = 0;
  const seams = {
    ...record.seams,
    runConfirmation: () => {
      asked += 1;
      return { exit: 0, line: {} };
    },
  };
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.equal(asked, 0);
  assert.deepEqual(record.lines[0]?.confirmation, { status: 'pin_unsupported' });
});

test('confirmation: a query that throws is recorded as failed; the enqueue goes on while the gate observes', (t) => {
  const w = world(t, config(), { confirmationCommand: true });
  const record = desk(t, [w.base]);
  const seams = {
    ...record.seams,
    runConfirmation: (): GateRun => {
      throw new Error('the query broke');
    },
  };
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.deepEqual(record.lines[0]?.confirmation, { status: 'failed', refusal: null });
  assert.equal(record.lines[0]?.launcher, 'submitted');
  assert.equal(enqueues(record).length, 1);
});

test('confirmation: the pin is read at its commit; a pin commit the tool cannot read is failed, the twin is asked', (t) => {
  const w = world(t, config(), { confirmationCommand: true });
  const input = w.input();
  const answer: GateRun = { exit: 1, line: null };
  let asked = 0;
  const run = () => {
    asked += 1;
    return answer;
  };
  const prepared = (commit: string) => ({
    base: w.base,
    pin: { tag: 'pin-1', commit },
    tool: realTool(w),
  });
  // The twin: the pin's own commit holds the query's file, so the query is asked.
  assert.deepEqual(checkConfirmation(input, prepared(w.pinned), run), {
    status: 'failed',
    refusal: null,
  });
  assert.equal(asked, 1);
  // A commit the tool clone does not hold: Git fails, the check is failed and nothing is asked.
  assert.deepEqual(checkConfirmation(input, prepared('f'.repeat(40)), run), {
    status: 'failed',
    refusal: null,
  });
  assert.equal(asked, 1);
  // A pin commit without the file: dormant, and Git writes no error for it.
  const bare = world(t);
  const quiet = spawnSync(
    GIT,
    ['-C', realTool(bare), 'ls-tree', '--name-only', bare.pinned, '--', CONFIRMATION_COMMAND_PATH],
    { encoding: 'utf8' },
  );
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout + quiet.stderr, '');
  assert.deepEqual(
    checkConfirmation(
      bare.input(),
      {
        base: bare.base,
        pin: { tag: 'pin-1', commit: bare.pinned },
        tool: realTool(bare),
      },
      run,
    ),
    { status: 'pin_unsupported' },
  );
  assert.equal(asked, 1);
});

test('confirmation: the answer line is read exactly; a duplicate key or a rounded number is unreadable', () => {
  const canonical = JSON.stringify({
    command: 'verify',
    operation: 'confirmation',
    exit: 0,
    outcome: 'confirmed',
    approvals: ['d'.repeat(64)],
  });
  // The twin: the line as the CLI writes it, after other output, with its line end.
  assert.deepEqual(readConfirmationLine(`a warning\n${canonical}\n`), JSON.parse(canonical));
  for (const line of [
    canonical.replace('"exit":0', '"exit":1e-400'),
    canonical.replace('"exit":0', '"exit":0.0'),
    canonical.replace('"exit":0', '"exit":1,"exit":0'),
    canonical.replace('"outcome":"confirmed"', '"outcome":"unconfirmed","outcome":"confirmed"'),
    canonical.replace('{', '{ '),
    canonical.replace('"confirmed"', '"\\u0063onfirmed"'),
    '{',
  ])
    assert.deepEqual(readConfirmationLine(`${line}\n`), { unreadable: true }, line);
  assert.equal(readConfirmationLine(''), null);
});

test('confirmation: a replace ref in the tool clone does not change what the pin holds', (t) => {
  const answer: GateRun = { exit: 1, line: null };
  let asked = 0;
  const run = () => {
    asked += 1;
    return answer;
  };
  const prepared = (w: World) => ({
    base: w.base,
    pin: { tag: 'pin-1', commit: w.pinned },
    tool: realTool(w),
  });
  const tool = (w: World, ...args: string[]) =>
    spawnSync(GIT, ['-C', realTool(w), ...args], { encoding: 'utf8' }).stdout.trim();
  const replacement = (w: World, tree: string) =>
    tool(
      w,
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@example.invalid',
      'commit-tree',
      tree,
      '-m',
      'replacement',
    );
  // A pin with the query, replaced by a commit of the empty tree: still asked.
  const withQuery = world(t, config(), { confirmationCommand: true });
  const empty = tool(withQuery, 'mktree');
  tool(withQuery, 'replace', withQuery.pinned, replacement(withQuery, empty));
  assert.equal(tool(withQuery, 'ls-tree', '--name-only', withQuery.pinned), '');
  assert.deepEqual(checkConfirmation(withQuery.input(), prepared(withQuery), run), {
    status: 'failed',
    refusal: null,
  });
  assert.equal(asked, 1);
  // A pin without the query, replaced by a commit whose tree holds it: still dormant.
  const without = world(t);
  const blob = spawnSync(GIT, ['-C', realTool(without), 'hash-object', '-w', '--stdin'], {
    input: 'export {};\n',
    encoding: 'utf8',
  }).stdout.trim();
  const tree = spawnSync(GIT, ['-C', realTool(without), 'mktree'], {
    input: `100644 blob ${blob}\tverify-confirm.ts\n`,
    encoding: 'utf8',
  }).stdout.trim();
  const nest = (name: string, inner: string) =>
    spawnSync(GIT, ['-C', realTool(without), 'mktree'], {
      input: `040000 tree ${inner}\t${name}\n`,
      encoding: 'utf8',
    }).stdout.trim();
  const root = nest('packages', nest('cli', nest('src', tree)));
  tool(without, 'replace', without.pinned, replacement(without, root));
  assert.notEqual(tool(without, 'ls-tree', '-r', '--name-only', without.pinned), '');
  assert.deepEqual(checkConfirmation(without.input(), prepared(without), run), {
    status: 'pin_unsupported',
  });
  assert.equal(asked, 1);
});

test('records: an answer that lists the approvals ref publishes its tip too; the four-ref answer above is an earlier pin', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  const log = hooked(w);
  const approval = storeCommit(w, 'refs/temrax/approvals', 'approval 1', 'temrax plan approval');
  const verdict = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const five = ['refs/temrax/approvals', ...PUBLISHED].map((ref) => {
    try {
      return { ref, commit: git(w.records, 'rev-parse', '--verify', '--quiet', ref) };
    } catch {
      return { ref, commit: null };
    }
  });
  const { record, seams } = recordsDesk(t, w, [() => recordsAnswer(five)]);
  assert.equal(launch(w.input(), searchList(t), seams, OWN), 0);
  assert.equal(
    remoteRecords(w),
    [`refs/temrax/approvals ${approval}`, `refs/temrax/verdicts ${verdict}`].join('\n'),
  );
  const seen = readFileSync(log, 'utf8')
    .trim()
    .split('\n')
    .map((line) => line.split(' ')[2]);
  assert.deepEqual(seen.sort(), ['refs/temrax/approvals', 'refs/temrax/verdicts']);
  assert.deepEqual(record.lines[0]?.records, {
    status: 'published',
    tips: five,
    pushed: ['refs/temrax/approvals', 'refs/temrax/verdicts'],
  });
  assert.equal(enqueues(record).length, 1);
});

test('V1.281b: launcher passes origin record tips as --confirmed-tip when pinned tool supports it and omits them on older pins', (t) => {
  const w = world(t, config(), { recordsCommand: true });
  hooked(w);
  // Seed origin with two published record tips.
  const verdict = storeCommit(w, 'refs/temrax/verdicts', 'round 1');
  const contract = storeCommit(w, 'refs/temrax/contracts', 'revision 1');
  git(
    w.records,
    'push',
    '-q',
    'origin',
    `${verdict}:refs/temrax/verdicts`,
    `${contract}:refs/temrax/contracts`,
  );
  // Older pin (stub RECORDS_COMMAND_PATH without '--confirmed-tip'): no --confirmed-tip flags.
  const oldDesk = recordsDesk(t, w, [() => recordsAnswer(localTips(w))]);
  assert.equal(launch(w.input(), searchList(t), oldDesk.seams, OWN), 0);
  assert.equal(oldDesk.runs.length, 1);
  assert.equal(oldDesk.runs[0]!.includes('--confirmed-tip'), false);

  // Newer pin whose gate-records.ts declares '--confirmed-tip': passes sorted origin tips.
  const wNew = world(t, config(), { recordsCommand: true });
  hooked(wNew);
  const v2 = storeCommit(wNew, 'refs/temrax/verdicts', 'round 1');
  const c2 = storeCommit(wNew, 'refs/temrax/contracts', 'revision 1');
  git(
    wNew.records,
    'push',
    '-q',
    'origin',
    `${v2}:refs/temrax/verdicts`,
    `${c2}:refs/temrax/contracts`,
  );
  // Rewrite the pinned tool commit to declare '--confirmed-tip' in RECORDS_COMMAND_PATH.
  const toolDir = realTool(wNew);
  const blob = spawnSync(GIT, ['-C', toolDir, 'hash-object', '-w', '--stdin'], {
    input: "export const GATE_RECORDS_OPTIONS = { '--confirmed-tip': 'list' };\n",
    encoding: 'utf8',
  }).stdout.trim();
  const srcTree = spawnSync(GIT, ['-C', toolDir, 'mktree'], {
    input: `100644 blob ${blob}\tgate-records.ts\n`,
    encoding: 'utf8',
  }).stdout.trim();
  const nest = (name: string, inner: string) =>
    spawnSync(GIT, ['-C', toolDir, 'mktree'], {
      input: `040000 tree ${inner}\t${name}\n`,
      encoding: 'utf8',
    }).stdout.trim();
  const rootTree = nest('packages', nest('cli', nest('src', srcTree)));
  const newPin = spawnSync(
    GIT,
    [
      '-C',
      toolDir,
      '-c',
      'user.name=Example',
      '-c',
      'user.email=example@example.invalid',
      'commit-tree',
      rootTree,
      '-m',
      'pin with confirmed-tip',
    ],
    { encoding: 'utf8' },
  ).stdout.trim();
  const wNewInput = wNew.input();
  const newDesk = recordsDesk(t, wNew, [() => recordsAnswer(localTips(wNew))]);
  const prepared = {
    base: wNew.base,
    pin: { tag: 'pin-2', commit: newPin },
    tool: toolDir,
    queueGate: 'required' as const,
  };
  const pub = publishRecords(
    wNewInput,
    prepared,
    'owner/repo',
    newDesk.seams.runRecords!,
    process.env,
  );
  assert.equal(pub.publication.status, 'published');
  assert.equal(newDesk.runs.length, 1);
  const extractConfirmed = (argv: readonly string[]) => {
    const pairs: string[] = [];
    for (let i = 0; i < argv.length; i += 1)
      if (argv[i] === '--confirmed-tip') pairs.push(argv[i + 1]!);
    return pairs;
  };
  assert.deepEqual(extractConfirmed(newDesk.runs[0]!), [
    `refs/temrax/contracts=${c2}`,
    `refs/temrax/verdicts=${v2}`,
  ]);

  // Retry after stores_moved refreshes --confirmed-tip flags from origin before the next attempt.
  let v3 = '';
  const retryDesk = recordsDesk(t, wNew, [
    () => {
      v3 = storeCommit(wNew, 'refs/temrax/verdicts', 'round 2');
      git(wNew.records, 'push', '-q', 'origin', `${v3}:refs/temrax/verdicts`);
      return {
        exit: 1,
        text: JSON.stringify({
          command: 'gate',
          subcommand: 'records',
          exit: 1,
          outcome: 'refused',
          reason: { code: 'stores_moved', ref: null, detail: {} },
        }),
      };
    },
    () => recordsAnswer(localTips(wNew)),
  ]);
  const retried = publishRecords(
    wNewInput,
    prepared,
    'owner/repo',
    retryDesk.seams.runRecords!,
    process.env,
  );
  assert.equal(retried.publication.status, 'published');
  assert.equal(retried.runs, 2);
  assert.equal(retryDesk.runs.length, 2);
  assert.deepEqual(extractConfirmed(retryDesk.runs[0]!), [
    `refs/temrax/contracts=${c2}`,
    `refs/temrax/verdicts=${v2}`,
  ]);
  assert.deepEqual(extractConfirmed(retryDesk.runs[1]!), [
    `refs/temrax/contracts=${c2}`,
    `refs/temrax/verdicts=${v3}`,
  ]);

  // Unreadable origin refuses remote_unreadable before invoking runRecords.
  git(wNew.records, 'remote', 'set-url', 'origin', join(wNew.root, 'missing-remote.git'));
  let called = 0;
  const unreadable = publishRecords(
    wNewInput,
    prepared,
    'owner/repo',
    () => {
      called += 1;
      return recordsAnswer(localTips(wNew));
    },
    process.env,
  );
  assert.deepEqual(unreadable.publication, {
    status: 'refused',
    code: 'remote_unreadable',
  });
  assert.equal(called, 0);
});
