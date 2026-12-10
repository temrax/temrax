// Why a pair's view could not be built, as a short text for the run's report (`docs/design/
// queue-gate.md`, "The queue run of `temrax gate`"): the Git reader's own account, the supervisor's
// helper failure, or the error's name and message, bounded and without control characters. The
// reader runs here through an execution of the test's own that starts Node directly, so no
// supervisor helper starts. Repositories and commits are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HelperFailure, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { Execution, ExecutionResult, HelperFailureRecord } from '@temrax/supervisor/execution';
import { GitReadFailure, readGitObjects } from '../src/git-objects.ts';
import { viewFailureDetail } from '../src/job-run.ts';
import { gitPath } from './support/world.ts';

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

test('each kind of failure is named by its own account', () => {
  assert.equal(
    viewFailureDetail(new GitReadFailure('reader exit 3: git rev-list failed: fatal: bad object')),
    'reader exit 3: git rev-list failed: fatal: bad object',
  );
  assert.equal(
    viewFailureDetail(new HelperFailure(compileFailure)),
    'helper_start_failed at compile of cc (status 1): cc1: fatal error: cannot write',
  );
  assert.equal(
    viewFailureDetail(new UnconfirmedEnd(compileFailure)),
    'helper_start_failed at compile of cc (status 1): cc1: fatal error: cannot write',
  );
  assert.equal(viewFailureDetail(new UnconfirmedEnd()), 'end unconfirmed');
  assert.equal(viewFailureDetail(new RangeError('too far')), 'RangeError: too far');
  assert.equal(viewFailureDetail(42), 'unknown');
  // A program in a folder is named by its file name alone; a spawn error by its code.
  assert.equal(
    viewFailureDetail(
      new HelperFailure({
        ...compileFailure,
        cause: {
          ...compileFailure.cause,
          call: 'birth',
          executable: 'D:\\store\\helpers\\keeper.exe',
          code: 'ENOENT',
          errno: -2,
          status: null,
          detail: null,
        },
      }),
    ),
    'helper_start_failed at birth of keeper.exe (code ENOENT)',
  );
});

test('a detail is bounded widely and holds no control or format character', () => {
  const detail = viewFailureDetail(new Error(`first\nsecond\u0007\u009b\u2066${'x'.repeat(5000)}`));
  // Wide: `publicDetail` makes it public first and only then shortens it.
  assert.equal(detail.length, 4096);
  assert.match(detail, /^Error: first second {3}x+$/u);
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

async function readerDetail(execution: Execution): Promise<string> {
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
    return error.detail;
  }
  throw new Error('the read did not fail');
}

test('a reader run that gives no objects names its state, exit and first error line', async () => {
  assert.equal(await readerDetail(answering({ started: false })), 'reader not started');
  assert.equal(await readerDetail(answering({ confirmedEnd: false })), 'reader end unconfirmed');
  assert.equal(
    await readerDetail(answering({ code: 3, stderr: '\n git cat-file failed: fatal: x\nmore\n' })),
    'reader exit 3:  git cat-file failed: fatal: x',
  );
  assert.equal(await readerDetail(answering({ code: 3 })), 'reader exit 3');
  assert.equal(
    await readerDetail(answering({ stdout: 'not base64 json' })),
    'reader output unreadable',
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

test("the reader passes on Git's own first error line; its twin reads both commits", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-view-detail-'));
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
  const missing = 'c'.repeat(40);
  await assert.rejects(read(missing), (error: unknown) => {
    assert.ok(error instanceof GitReadFailure);
    assert.match(error.detail, /^reader exit 3: git rev-list failed: fatal: /u);
    return true;
  });
  const objects = await read(candidate);
  assert.equal((await objects.objects.read(candidate)).type, 'commit');
});
