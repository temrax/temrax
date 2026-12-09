// The launcher of Temrax's own gate against real Git repositories in a temporary folder: a bare
// repository stands in for `origin`, GitHub answers with recorded answers through the seams, and the
// pinned gate is a seam that records its argument list. No test reaches the network or starts the
// gate. Commits, tags, configuration and accounts are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import { ENQUEUE_MUTATION, type MergingAccount } from '../checked-gh.ts';
import {
  launch,
  LAUNCHER_FILES,
  LauncherRefusal,
  parseOptions,
  type GateRun,
  type LauncherInput,
  type LauncherSeams,
} from '../pinned-gate.ts';
import {
  CONFIG_PATH,
  inside,
  KEEPER_RUNTIME_PATH,
  PIN_PATH,
  StarterRefusal,
  tagCommitOf,
} from '../pinned-review.ts';
import { testSearchList } from './support/search-list.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWN = new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(ROOT, path))]));
const HEAD = 'a'.repeat(40);
const GREEN = 'b'.repeat(64);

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

// origin holds the pinned commit A with tag pin-1 and the base B on main (the launcher's files,
// the pin record naming A, the configuration). The records repository is a clone; the tool clone
// stands at A with its keeper runtime.
function world(t: TestContext, baseConfig = config()): World {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, 'notes.txt', 'pinned state\n');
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
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', pinned);
  git(source, 'remote', 'add', 'origin', remote);
  git(source, 'push', '-q', 'origin', 'main', 'refs/tags/pin-1');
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
      green: GREEN,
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
      renderMarkdown: () => {
        throw new Error('nothing is rendered');
      },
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
    GREEN,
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

test('recovery case 3: an unknown pin refuses before any write and any gate; nothing is judged or enqueued', (t) => {
  const cases: [string, (w: World) => string][] = [
    // The base names a pin whose tag this host and origin do not know.
    [
      'tag_missing_local',
      (w) =>
        w.rebase({
          [PIN_PATH]: `${JSON.stringify({ schemaVersion: 1, tag: 'pin-2', commit: w.pinned })}\n`,
        }),
    ],
    // The tag is gone at origin.
    [
      'tag_missing_remote',
      (w) => {
        git(w.remote, 'tag', '-d', 'pin-1');
        return w.base;
      },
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
    '--green',
    GREEN,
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
    good.map((value) => (value === GREEN ? 'x' : value)),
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

test('folder containment and the tag advertisement are read exactly', () => {
  const records = resolve('records');
  assert.equal(inside(records, join(records, '..tool')), true);
  assert.equal(inside(records, join(records, 'sub', 'tool')), true);
  assert.equal(inside(records, records), true);
  assert.equal(inside(records, resolve('tool')), false);
  assert.equal(inside(records, resolve('..', 'tool')), false);
  const pinned = 'a'.repeat(40);
  const tagObject = 'b'.repeat(40);
  const other = 'c'.repeat(40);
  assert.equal(
    tagCommitOf(`${tagObject}\trefs/tags/pin-1\n${pinned}\trefs/tags/pin-1^{}\n`, 'pin-1'),
    pinned,
  );
  assert.equal(tagCommitOf(`${pinned}\trefs/tags/pin-1\n`, 'pin-2'), null);
  for (const listed of [
    `${other}\trefs/tags/pin-1^{}\n${pinned}\trefs/tags/pin-1^{}\n`,
    `${pinned}\trefs/tags/pin-1\n${other}\trefs/tags/pin-1\n`,
    `${pinned} refs/tags/pin-1\n`,
    `${pinned}\trefs/heads/main\n`,
    `${pinned.slice(1)}\trefs/tags/pin-1\n`,
  ])
    assert.throws(
      () => tagCommitOf(listed, 'pin-1'),
      (error: Error) => error instanceof StarterRefusal && error.code === 'tag_unverified',
      listed,
    );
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
