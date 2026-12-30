// Why a pair's view could not be built, in closed fields only (`docs/design/queue-gate.md`, "The
// queue run of `temrax gate`"): one case per class of the reader, of Git's first error line, of the
// supervisor's helper failure and of the view builder's refusal. Each twin carries a value that
// looks like a token or a home path in its message: the closed failure holds only list values,
// whatever the message says. The reader runs here through an execution of the test's own that
// starts Node directly, so no supervisor helper starts. Values are built at run time so that no file
// holds one; repositories and commits are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ValidityFailureError, type FailureReport, type ValidityFailure } from '@temrax/gate';
import { ViewRefusal } from '@temrax/router';
import { HelperFailure, SlotOccupied, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { Execution, ExecutionResult, HelperFailureRecord } from '@temrax/supervisor/execution';
import { GitReadFailure, readGitObjects } from '../src/git-objects.ts';
import { gitLineFailure, refusalClass, viewFailureOf } from '../src/view-failure.ts';
import { gitPath } from './support/world.ts';

const secretLike = ['gh', 'p_', 'A1b2'.repeat(6)].join('');
const homeLike = ['', 'home', 'Some One', 'repository'].join('/');
const windowsHomeLike = ['C:', 'Users', 'someone', 'repository'].join('\\');

/** The failure as the gate keeps it: every field closed against its list. */
const closed = (report: FailureReport): ValidityFailure => new ValidityFailureError(report).failure;

/** No free text of `message` survives in `failure`. */
function holdsNothingOf(failure: ValidityFailure, ...texts: string[]): void {
  const json = JSON.stringify(failure);
  for (const text of texts) assert.ok(!json.includes(text), `${json} holds ${text}`);
}

test("each class of Git's first error line, with the Git command that failed", () => {
  const cases: [string, string, string][] = [
    ['git rev-list failed: fatal: not a git repository', 'rev-list', 'not_a_repository'],
    ["git rev-list failed: fatal: bad revision 'x'", 'rev-list', 'bad_revision'],
    ['git rev-list failed: fatal: bad object e2e2', 'rev-list', 'object_missing'],
    ['git cat-file failed: error: unable to read e2e2', 'cat-file', 'object_missing'],
    ['git diff failed: error: Permission denied', 'diff', 'permission_denied'],
    ['git diff failed: fatal: the operation timed out', 'diff', 'timeout'],
    ['git rev-list failed: ENOENT', 'rev-list', 'program_missing'],
    ['git rev-list failed: EACCES', 'rev-list', 'permission_denied'],
    ['git rev-list failed: EIO', 'rev-list', 'other'],
    ['git rev-list failed', 'rev-list', 'other'],
    ['git rev-list failed: fatal: something new', 'rev-list', 'other'],
  ];
  for (const [line, operation, expected] of cases)
    assert.deepEqual(gitLineFailure(line), { operation, class: expected }, line);
  // A line of another form names no command.
  assert.deepEqual(gitLineFailure('object missing'), { operation: null, class: 'other' });
});

test('a Git line with a home path or a token yields only its class', () => {
  const line = `git rev-list failed: fatal: not a git repository: '${homeLike}' ${secretLike}`;
  const failure = closed(viewFailureOf(new GitReadFailure('exit', line), 'git_read_failed'));
  assert.deepEqual(failure, {
    cause: 'git_read_failed',
    class: 'not_a_repository',
    operation: 'rev-list',
    helper: null,
  });
  holdsNothingOf(failure, 'Some One', secretLike, homeLike);
});

test('each state of the reader that gave no objects', () => {
  for (const [state, expected] of [
    ['not_started', 'not_started'],
    ['end_unconfirmed', 'end_unconfirmed'],
    ['output_unreadable', 'output_unreadable'],
    ['unknown', 'other'],
  ] as const)
    assert.deepEqual(closed(viewFailureOf(new GitReadFailure(state), 'git_read_failed')), {
      cause: 'git_read_failed',
      class: expected,
      operation: null,
      helper: null,
    });
});

test("the supervisor's incomplete output is named; its twin, another error, is other", () => {
  const twin = (message: string) =>
    closed(viewFailureOf(new Error(message), 'git_read_failed')).class;
  assert.deepEqual(closed(viewFailureOf(new Error('output-incomplete'), 'git_read_failed')), {
    cause: 'git_read_failed',
    class: 'output_incomplete',
    operation: null,
    helper: null,
  });
  assert.equal(twin('output-incomplete: more'), 'other');
  assert.equal(twin('supervisor-execution-failed'), 'other');
});

const compileFailure: HelperFailureRecord = {
  outcome: 'helper_start_failed',
  cause: {
    call: 'compile',
    executable: '/usr/bin/cc',
    code: null,
    errno: null,
    status: 1,
    signal: null,
    detail: 'cc1: fatal error: cannot write',
  },
  evidence: 'not_queried',
  policy: null,
};

test("the supervisor's helper failure by its call, program, code, status and signal", () => {
  assert.deepEqual(closed(viewFailureOf(new HelperFailure(compileFailure), 'git_read_failed')), {
    cause: 'git_read_failed',
    class: 'helper_failed',
    operation: null,
    helper: { call: 'compile', program: 'cc', code: null, status: 1, signal: null },
  });
  const started = closed(
    viewFailureOf(
      new UnconfirmedEnd({
        ...compileFailure,
        cause: {
          ...compileFailure.cause,
          call: 'birth',
          executable: 'D:\\store\\helpers\\keeper.exe',
          code: 'ENOENT',
          status: null,
          signal: 'SIGKILL',
        },
      }),
      'end_unconfirmed',
    ),
  );
  assert.deepEqual(started, {
    cause: 'end_unconfirmed',
    class: 'end_unconfirmed',
    operation: null,
    helper: {
      call: 'birth',
      program: 'keeper.exe',
      code: 'ENOENT',
      status: null,
      signal: 'SIGKILL',
    },
  });
  assert.deepEqual(closed(viewFailureOf(new UnconfirmedEnd(), 'end_unconfirmed')), {
    cause: 'end_unconfirmed',
    class: 'end_unconfirmed',
    operation: null,
    helper: null,
  });
  const occupied = closed(
    viewFailureOf(
      new SlotOccupied({
        slot: `${windowsHomeLike}\\${secretLike}`,
        generation: 4,
        since: '2026-12-29T17:44:00.000Z',
        state: 'unconfirmed',
        reason: 'artifact-unavailable',
      }),
      'slot_occupied',
    ),
  );
  assert.deepEqual(occupied, {
    cause: 'slot_occupied',
    class: 'slot_occupied',
    operation: null,
    helper: null,
  });
  holdsNothingOf(occupied, secretLike, 'someone', 'Some One');
});

test('a helper failure off every list, with a token and a home path in its detail, yields only list values', () => {
  const failure = closed(
    viewFailureOf(
      new HelperFailure({
        ...compileFailure,
        cause: {
          call: `call ${secretLike}`,
          executable: `${windowsHomeLike}\\${secretLike}.exe`,
          code: 'EWHATEVER',
          errno: -99,
          status: 2.5,
          signal: 'SIGWHAT',
          detail: `${secretLike} at ${homeLike}`,
        },
      }),
      'git_read_failed',
    ),
  );
  assert.deepEqual(failure.helper, {
    call: 'other',
    program: 'other',
    code: 'other',
    status: null,
    signal: 'other',
  });
  holdsNothingOf(failure, secretLike, 'someone', 'Some One');
});

test("each reason of the view builder's refusal", () => {
  const cases: [string, string][] = [
    ['more than 20000 entries', 'too_many_entries'],
    ['more than 20000 withheld entries', 'too_many_entries'],
    ['tree too deep', 'tree_too_deep'],
    ['base and candidate must be full object ids of one format', 'invalid_object_ids'],
    ['invalid exclusion or secret pattern', 'invalid_patterns'],
    ['the Git objects could not be read', 'objects_unreadable'],
    ['released content over the size limit', 'over_size_limit'],
    ['unknown view', 'unknown_view'],
    ['git object: e2e2 is not a tree', 'object_invalid'],
    [`something else at ${homeLike}`, 'other'],
  ];
  for (const [reason, expected] of cases) {
    assert.equal(refusalClass(new ViewRefusal(reason).message), expected, reason);
    const failure = closed(viewFailureOf(new ViewRefusal(reason), 'view_refused'));
    assert.equal(failure.class, expected);
    holdsNothingOf(failure, 'Some One');
  }
});

test('any other error is an unknown class; its message stays out', () => {
  const failure = closed(
    viewFailureOf(new Error(`${secretLike} at ${windowsHomeLike}`), 'git_read_failed'),
  );
  assert.deepEqual(failure, {
    cause: 'git_read_failed',
    class: 'other',
    operation: null,
    helper: null,
  });
  holdsNothingOf(failure, secretLike, 'someone');
});

/** An execution that answers with `result`, as the supervisor would. */
const answering =
  (result: Partial<ExecutionResult>): Execution =>
  async () => ({
    started: true,
    code: 0,
    stdout: '',
    stderr: '',
    aborted: false,
    expired: false,
    confirmedEnd: true,
    ...result,
  });

async function readerFailure(execution: Execution): Promise<GitReadFailure> {
  try {
    await readGitObjects({
      execution,
      node: process.execPath,
      git: gitPath(),
      repository: tmpdir(),
      workingFolder: tmpdir(),
      base: 'a'.repeat(40),
      candidate: 'b'.repeat(40),
      environment: {},
      deadline: Date.now() + 60_000,
    });
  } catch (error) {
    assert.ok(error instanceof GitReadFailure);
    return error;
  }
  throw new Error('the read did not fail');
}

test('a reader run that gives no objects names its state, and its first error line when it exited', async () => {
  assert.equal((await readerFailure(answering({ started: false }))).state, 'not_started');
  assert.equal((await readerFailure(answering({ confirmedEnd: false }))).state, 'end_unconfirmed');
  const exited = await readerFailure(
    answering({ code: 3, stderr: '\ngit cat-file failed: fatal: x\nmore\n' }),
  );
  assert.equal(exited.state, 'exit');
  assert.equal(exited.line, 'git cat-file failed: fatal: x');
  assert.equal(
    (await readerFailure(answering({ stdout: 'not base64 json' }))).state,
    'output_unreadable',
  );
});

/** An execution that runs the command at once with Node's own child process: no supervisor. */
const direct: Execution = async (command) => {
  const result = spawnSync(command.executable, [...command.args], {
    cwd: command.cwd,
    env: { ...command.env },
    input: command.input ?? '',
    encoding: 'utf8',
    maxBuffer: 1 << 26,
  });
  return {
    started: result.error === undefined,
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    aborted: false,
    expired: false,
    confirmedEnd: true,
  };
};

test("the reader passes on Git's own first error line, classified; its twin reads both commits", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-view-failure-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'Example Author',
    GIT_AUTHOR_EMAIL: 'author@example.invalid',
    GIT_COMMITTER_NAME: 'Example Author',
    GIT_COMMITTER_EMAIL: 'author@example.invalid',
  };
  const git = (...args: string[]) =>
    spawnSync(gitPath(), ['-C', folder, ...args], { env, encoding: 'utf8' }).stdout.trim();
  git('init', '--quiet');
  writeFileSync(join(folder, 'a.txt'), 'one\n');
  git('add', 'a.txt');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'one');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(folder, 'a.txt'), 'two\n');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--all', '-m', 'two');
  const candidate = git('rev-parse', 'HEAD');
  const read = (head: string) =>
    readGitObjects({
      execution: direct,
      node: process.execPath,
      git: gitPath(),
      repository: folder,
      workingFolder: folder,
      base,
      candidate: head,
      environment: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {},
      deadline: Date.now() + 60_000,
    });
  await assert.rejects(read('c'.repeat(40)), (error: unknown) => {
    assert.ok(error instanceof GitReadFailure);
    assert.equal(error.state, 'exit');
    assert.match(error.line, /^git rev-list failed: fatal: /u);
    assert.deepEqual(closed(viewFailureOf(error, 'git_read_failed')), {
      cause: 'git_read_failed',
      class: 'object_missing',
      operation: 'rev-list',
      helper: null,
    });
    return true;
  });
  const objects = await read(candidate);
  assert.equal((await objects.objects.read(candidate)).type, 'commit');
});
