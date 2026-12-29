import './support/helper-store.ts';
// Gegenprobe (independent counter-test) of the Linux keeper's back-pressure on streaming output.
// Its oracle was written from the README section "Streaming execution" of this package alone (the
// paragraph that begins "On Linux the keeper passes stdout and stderr on separately"), without
// reading the keeper's source or its author's tests. The workload, the slow caller and the expected
// bytes are this file's own. The claims it checks:
//   1. However slowly the caller reads, a job that ends by itself delivers stdout and stderr whole,
//      byte for byte and apart, and its end is confirmed complete only once the output was passed on.
//   2. While the caller takes nothing, the workload waits on its own write.
//   3. Only a stop request (a cancel) or the deadline ends that wait; the end is then confirmed
//      incomplete and the dropped bytes are counted as lost.
//   4. Through nativeExecution such an end refuses with `output-incomplete`; a complete output of
//      several MiB returns whole.
// The caller is made slow by blocking this thread: while it is blocked, Node reads nothing from the
// keeper's pipes, exactly like a caller that does not take its output.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeExecution } from '../src/execution.ts';
import type { ExecutionCommand, ExecutionResult } from '../src/execution.ts';
import { cancel, inspect, start } from '../src/posix/index.ts';
import type { State, Ticket } from '../src/posix/index.ts';

const skip =
  process.platform === 'linux' ? false : 'the keeper with back-pressure runs only on Linux';
const MiB = 1024 * 1024;

// Every wait is bounded; margins are seconds.
const TEST_TIMEOUT_MS = 120_000;
const POLL_MS = 20;
const HOLD_LOOK_MS = 50;
const READY_LIMIT_MS = 60_000;
const END_LIMIT_MS = 60_000;
const CLOSE_LIMIT_MS = 30_000;
// A deadline no case reaches: only the caller's reading decides these ends.
const WIDE_DEADLINE_MS = 120_000;
// Safety cap on how long claim 2 holds the caller while waiting for small to finish and large to
// stall for STILL_WINDOW_MS; well below WIDE_DEADLINE_MS.
const HOLD_LIMIT_MS = 15_000;
// The short deadline's floor. A deadline case gives its workloads STARTUP_FACTOR times the start-up
// measured just before it, when that is more: a machine that starts processes slowly moves the
// deadline, not the outcome.
const SHORT_DEADLINE_MS = 4_000;
const STARTUP_FACTOR = 4;
// The launch must leave the short deadline this much time, or the workload never gets to write.
const SHORT_DEADLINE_LEAD_MS = 1_000;
// The quiet window in which a waiting workload makes no progress at all.
const STILL_WINDOW_MS = 1_000;
const BEFORE_STOP_MS = 1_500;
const STOP_TO_END_LIMIT_MS = 30_000;
// Date.now() of this process against the keeper's own clock.
const CLOCK_SLACK_MS = 150;
// Several MiB in about a second: far slower than the workload writes.
const SLOW_READ_BYTES_PER_SECOND = 5 * MiB;
// At a confirmed end at most what the two pipes from keeper to caller hold is still unread; an
// unprivileged process cannot make a pipe larger than Linux's default pipe-max-size of 1 MiB.
const UNREAD_AT_END_BOUND = 2 * MiB;
const NATIVE_PAUSE_MS = 1_000;
const NATIVE_DEADLINE_MS = 5_000;
const NATIVE_READY_LEAD_MS = 1_000;
const AFTER_DEADLINE_HOLD_MS = 1_500;
const OUTPUT_BOUND = 32 * MiB;

type Channel = 'stdout' | 'stderr';
const CHANNELS: readonly Channel[] = ['stdout', 'stderr'];

/** Lines of output per stream; a line is about 88 bytes. */
interface Lines {
  readonly stdout: number;
  readonly stderr: number;
}
// Several MiB per stream: far beyond the few hundred KiB that pipes and keeper hold in between.
const LARGE: Lines = { stdout: 40_000, stderr: 40_000 };
// About 155 KiB per stream: more than one pipe holds, less than all buffers in between may hold,
// so the workload may finish writing while some of its bytes are not yet passed on.
const MEDIUM: Lines = { stdout: 1_800, stderr: 1_800 };
// Under one page per stream: fits into any pipe.
const SMALL: Lines = { stdout: 8, stderr: 8 };
const SLOW_READ: Lines = { stdout: 48_000, stderr: 30_000 };
const NATIVE_COMPLETE: Lines = { stdout: 80_000, stderr: 24_000 };

// Every line ends with multibyte characters (two, three and four UTF-8 bytes) and a line feed.
const LINE_END = ' ' + String.fromCharCode(0xe4, 0x20ac, 0xd834, 0xdd1e, 10);

const WORKLOAD_FILE = 'workload.cjs';
// The workload builds its output first, reports `ready`, waits for `go`, then writes stdout and
// stderr in alternating 16 KiB pieces, reporting its progress, and reports `wrote` once every byte
// is written. A write into a full pipe waits: blocking, or retried after EAGAIN.
const WORKLOAD_SOURCE = `'use strict';
const fs = require('node:fs');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const [folder, stdoutLines, stderrLines] = process.argv.slice(2);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const pause = (ms) => Atomics.wait(sleeper, 0, 0, ms);
const mark = (name, text) => {
  fs.writeFileSync(join(folder, name + '.part'), text);
  fs.renameSync(join(folder, name + '.part'), join(folder, name));
};
const lineEnd = ' ' + String.fromCharCode(0xe4, 0x20ac, 0xd834, 0xdd1e, 10);
const content = (label, lines) => {
  const parts = [];
  for (let index = 0; index < lines; index++)
    parts.push(label + ' ' + index + ' ' + createHash('sha256').update(label + ':' + index).digest('hex') + lineEnd);
  return Buffer.from(parts.join(''), 'utf8');
};
const write = (fd, bytes) => {
  let at = 0;
  while (at < bytes.length) {
    try {
      at += fs.writeSync(fd, bytes, at, bytes.length - at);
    } catch (error) {
      if (error.code !== 'EAGAIN') throw error;
      pause(2);
    }
  }
};
const streams = [
  { fd: 1, bytes: content('stdout', Number(stdoutLines)), at: 0 },
  { fd: 2, bytes: content('stderr', Number(stderrLines)), at: 0 },
];
mark('ready', String(process.pid));
const goBy = Date.now() + 60000;
while (!fs.existsSync(join(folder, 'go'))) {
  if (Date.now() > goBy) process.exit(90);
  pause(5);
}
mark('writing', String(process.pid));
let written = 0;
let reported = 0;
while (streams.some((stream) => stream.at < stream.bytes.length)) {
  for (const stream of streams) {
    const piece = stream.bytes.subarray(stream.at, stream.at + 16384);
    if (piece.length === 0) continue;
    write(stream.fd, piece);
    stream.at += piece.length;
    written += piece.length;
    if (written - reported >= 131072) {
      mark('progress', String(written));
      reported = written;
    }
  }
}
mark('progress', String(written));
mark('wrote', String(written));
`;

/** The bytes the workload writes to one stream, computed here independently of the job. */
function expectedOutput(channel: Channel, lines: number): Buffer {
  const parts: string[] = [];
  for (let index = 0; index < lines; index++)
    parts.push(
      channel +
        ' ' +
        index +
        ' ' +
        createHash('sha256')
          .update(channel + ':' + index)
          .digest('hex') +
        LINE_END,
    );
  return Buffer.from(parts.join(''), 'utf8');
}
const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

interface Job {
  readonly folder: string;
  readonly slot: string;
  readonly workload: string;
}
function newJob(): Job {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-backpressure-gegenprobe-')));
  const workload = join(folder, WORKLOAD_FILE);
  writeFileSync(workload, WORKLOAD_SOURCE);
  return { folder, slot: join(folder, 'jobs'), workload };
}
function removeFolder(folder: string): void {
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
const workloadArgs = (job: Job, lines: Lines) => [
  job.workload,
  job.folder,
  String(lines.stdout),
  String(lines.stderr),
];
const isMarked = (job: Job, name: 'ready' | 'writing' | 'wrote') =>
  existsSync(join(job.folder, name));
function letWorkloadWrite(job: Job): void {
  writeFileSync(join(job.folder, 'go'), '');
}
/** The bytes the workload reported written so far (in steps of 128 KiB, and at its end). */
function writtenSoFar(job: Job): number {
  try {
    return Number(readFileSync(join(job.folder, 'progress'), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

/** What the caller took, per stream, in order. */
interface Taken {
  readonly chunks: Record<Channel, Buffer[]>;
  bytes: number;
  closed: boolean;
}
type Pace = (taken: Taken) => void;
const takeAtOnce: Pace = () => {};

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Blocks this thread; while it is blocked, Node reads nothing from any pipe. */
function blockThread(ms: number): void {
  if (ms > 0) Atomics.wait(sleeper, 0, 0, ms);
}
/** A caller that takes at most `bytesPerSecond`: after each chunk it blocks until its budget allows. */
function paced(bytesPerSecond: number): Pace {
  let firstAt: number | undefined;
  return (taken) => {
    firstAt ??= Date.now();
    blockThread(firstAt + (taken.bytes / bytesPerSecond) * 1000 - Date.now());
  };
}
/**
 * Holds the caller: blocks this thread for up to `ms` and runs `look` about every HOLD_LOOK_MS.
 * The first answer of `look` ends the hold and is returned.
 */
function holdCaller<T>(ms: number, look: () => T | undefined): T | undefined {
  const by = Date.now() + ms;
  for (;;) {
    const answer = look();
    if (answer !== undefined) return answer;
    const left = by - Date.now();
    if (left <= 0) return undefined;
    blockThread(Math.min(HOLD_LOOK_MS, left));
  }
}
const lookAtNothing = () => undefined;

function capturing(pace: Pace) {
  const taken: Taken = { chunks: { stdout: [], stderr: [] }, bytes: 0, closed: false };
  const capture = {
    output(channel: Channel, bytes: Buffer): void {
      taken.chunks[channel].push(Buffer.from(bytes));
      taken.bytes += bytes.length;
      pace(taken);
    },
    closed(): void {
      taken.closed = true;
    },
  };
  return { taken, capture };
}

const ENDING: ReadonlySet<State['state']> = new Set<State['state']>([
  'confirmed-end',
  'launch-failed',
  'crash-cleanup',
]);
const isEnding = (state: State) => ENDING.has(state.state);
type ConfirmedEnd = Extract<State, { readonly state: 'confirmed-end' }>;
function confirmedEnd(state: State): ConfirmedEnd {
  if (state.state !== 'confirmed-end') assert.fail('a confirmed end, not ' + JSON.stringify(state));
  return state;
}

async function eventually(isDone: () => boolean, limitMs: number, what: string): Promise<void> {
  const by = Date.now() + limitMs;
  while (!isDone()) {
    if (Date.now() > by) assert.fail(`${what}: not within ${limitMs} ms`);
    await delay(POLL_MS);
  }
}
async function endOf(ticket: Ticket, limitMs: number): Promise<State> {
  const by = Date.now() + limitMs;
  for (;;) {
    const state = inspect(ticket);
    if (isEnding(state)) return state;
    if (Date.now() > by) assert.fail(`no end within ${limitMs} ms: ${JSON.stringify(state)}`);
    await delay(POLL_MS);
  }
}
interface Observed {
  readonly state: State;
  readonly at: number;
}
/** Holds the caller until the job's end is observed (returned) or `ms` passed (undefined). */
function holdCallerUntilEnd(ticket: Ticket, ms: number): Observed | undefined {
  return holdCaller(ms, () => {
    const state = inspect(ticket);
    return isEnding(state) ? { state, at: Date.now() } : undefined;
  });
}
async function settle(ticket: Ticket): Promise<void> {
  if (isEnding(inspect(ticket))) return;
  cancel(ticket);
  await endOf(ticket, END_LIMIT_MS);
}

/** A job started with `start` and captured streams, its workload ready and waiting for `go`. */
interface Subject {
  readonly job: Job;
  readonly ticket: Ticket;
  readonly taken: Taken;
  readonly expected: Record<Channel, Buffer>;
}
async function launch(
  t: TestContext,
  lines: Lines,
  timeoutMs: number,
  pace: Pace = takeAtOnce,
): Promise<Subject> {
  const job = newJob();
  const { taken, capture } = capturing(pace);
  let ticket: Ticket;
  try {
    ticket = await start(job.slot, {
      executable: process.execPath,
      cwd: job.folder,
      args: workloadArgs(job, lines),
      timeoutMs,
      capture,
    });
  } catch (error) {
    removeFolder(job.folder);
    throw error;
  }
  t.after(async () => {
    await settle(ticket);
    removeFolder(job.folder);
  });
  await eventually(() => isMarked(job, 'ready'), READY_LIMIT_MS, 'the workload started');
  const expected = {
    stdout: expectedOutput('stdout', lines.stdout),
    stderr: expectedOutput('stderr', lines.stderr),
  };
  return { job, ticket, taken, expected };
}
/** How long a launch of the large workload takes on this machine until it is ready. */
async function measuredStartup(t: TestContext): Promise<number> {
  const from = Date.now();
  const subject = await launch(t, LARGE, WIDE_DEADLINE_MS);
  const took = Date.now() - from;
  await settle(subject.ticket);
  return took;
}
/** A deadline that leaves `lead` after STARTUP_FACTOR times the measured start-up, at least `floor`. */
async function deadlineAfterStartup(t: TestContext, floor: number, lead: number): Promise<number> {
  const startup = await measuredStartup(t);
  const deadline = Math.max(floor, STARTUP_FACTOR * startup + lead);
  t.diagnostic(`start-up ${startup} ms, deadline ${deadline} ms`);
  return deadline;
}
const expectedTotal = (subject: Subject) =>
  subject.expected.stdout.length + subject.expected.stderr.length;

function assertWhole(subject: Subject, channel: Channel): void {
  const taken = Buffer.concat(subject.taken.chunks[channel]);
  const expected = subject.expected[channel];
  assert.equal(taken.length, expected.length, channel + ' arrives with every byte');
  assert.equal(digestOf(taken), digestOf(expected), channel + ' arrives byte for byte');
}
function assertInOrderWithoutGap(subject: Subject, channel: Channel): void {
  const taken = Buffer.concat(subject.taken.chunks[channel]);
  const expected = subject.expected[channel];
  assert.ok(
    taken.length <= expected.length,
    channel + ' carries no byte the workload did not write',
  );
  assert.ok(
    taken.equals(expected.subarray(0, taken.length)),
    channel + ' carries the written bytes in order, from the first, without a gap',
  );
}
async function assertDeliveredWhole(subject: Subject): Promise<void> {
  const state = confirmedEnd(await endOf(subject.ticket, END_LIMIT_MS));
  assert.equal(state.exitCode, 0, 'the workload ended by itself');
  assert.equal(state.output, 'complete', 'the end is confirmed with complete output');
  assert.equal(state.lostBytes, 0, 'no byte is lost');
  await eventually(() => subject.taken.closed, CLOSE_LIMIT_MS, 'the keeper closes its streams');
  for (const channel of CHANNELS) assertWhole(subject, channel);
}
async function assertDroppedAndCounted(subject: Subject, state: ConfirmedEnd): Promise<void> {
  assert.equal(state.output, 'incomplete', 'the end is confirmed with incomplete output');
  assert.ok(state.lostBytes > 0, 'the bytes the caller did not take are counted as lost');
  await eventually(() => subject.taken.closed, CLOSE_LIMIT_MS, 'the keeper closes its streams');
  for (const channel of CHANNELS) assertInOrderWithoutGap(subject, channel);
  assert.ok(
    subject.taken.bytes < expectedTotal(subject),
    'the caller did not get the whole output',
  );
  assert.ok(
    subject.taken.bytes + state.lostBytes <= expectedTotal(subject),
    'taken and lost bytes together are no more than the workload wrote',
  );
}

type Outcome = { readonly result: ExecutionResult } | { readonly error: unknown };
interface Run {
  readonly outcome: Promise<Outcome>;
  finished: boolean;
}
function run(execution: Promise<ExecutionResult>): Run {
  const outcome = execution.then(
    (result): Outcome => ({ result }),
    (error: unknown): Outcome => ({ error }),
  );
  const handle: Run = { outcome, finished: false };
  void outcome.then(() => {
    handle.finished = true;
  });
  return handle;
}
function executionJob(t: TestContext): Job {
  const job = newJob();
  t.after(() => removeFolder(job.folder));
  return job;
}
function workloadExecution(job: Job, lines: Lines): ExecutionCommand {
  return {
    executable: process.execPath,
    cwd: job.folder,
    args: workloadArgs(job, lines),
    env: {},
    input: '',
  };
}
async function executionsReady(executions: readonly { job: Job; execution: Run }[]): Promise<void> {
  await eventually(
    () => executions.every(({ job, execution }) => isMarked(job, 'ready') || execution.finished),
    READY_LIMIT_MS,
    'the workloads started',
  );
  for (const { job, execution } of executions)
    if (!isMarked(job, 'ready'))
      assert.fail(
        'the execution ended before its workload started: ' +
          describeOutcome(await execution.outcome),
      );
}
const describeOutcome = (outcome: Outcome) =>
  'error' in outcome ? String(outcome.error) : JSON.stringify(outcome.result.terminal);

test(
  'however slowly the caller reads, a job that ends by itself delivers stdout and stderr whole, its end confirmed complete only once the output was passed on (claim 1)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const subject = await launch(t, SLOW_READ, WIDE_DEADLINE_MS, paced(SLOW_READ_BYTES_PER_SECOND));
    const from = Date.now();
    letWorkloadWrite(subject.job);
    const state = confirmedEnd(await endOf(subject.ticket, END_LIMIT_MS));
    // Read in the same turn as the end was observed: no chunk was taken in between.
    const unreadAtEnd = expectedTotal(subject) - subject.taken.bytes;
    t.diagnostic(`end after ${Date.now() - from} ms, ${unreadAtEnd} bytes not yet taken`);
    assert.equal(isMarked(subject.job, 'wrote'), true, 'the workload wrote all its output');
    assert.equal(state.exitCode, 0, 'the workload ended by itself');
    assert.equal(state.output, 'complete', 'the end is confirmed with complete output');
    assert.equal(state.lostBytes, 0, 'no byte is lost');
    assert.ok(
      unreadAtEnd <= UNREAD_AT_END_BOUND,
      `at the confirmed end only what the pipes to the caller hold is unread, not ${unreadAtEnd} bytes`,
    );
    await eventually(() => subject.taken.closed, CLOSE_LIMIT_MS, 'the keeper closes its streams');
    for (const channel of CHANNELS) assertWhole(subject, channel);
  },
);

test(
  'a caller that takes nothing makes a workload of several MiB wait on its own write with its end unconfirmed, while a small output is not held back; all arrive whole once the caller reads on (claim 2)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const large = await launch(t, LARGE, WIDE_DEADLINE_MS);
    const medium = await launch(t, MEDIUM, WIDE_DEADLINE_MS);
    const small = await launch(t, SMALL, WIDE_DEADLINE_MS);
    for (const channel of CHANNELS) assert.ok(large.expected[channel].length >= 3 * MiB);
    const seen = {
      largeStates: new Set<State['state']>(),
      largeWriting: false,
      largeWrote: false,
      smallWrote: false,
      mediumWrote: false,
      mediumEnded: false,
      heldStill: false,
    };
    for (const subject of [large, medium, small]) letWorkloadWrite(subject.job);
    let lastWritten = writtenSoFar(large.job);
    let stillSince = Date.now();
    holdCaller(HOLD_LIMIT_MS, () => {
      seen.largeStates.add(inspect(large.ticket).state);
      seen.mediumEnded ||= isEnding(inspect(medium.ticket));
      seen.mediumWrote ||= isMarked(medium.job, 'wrote');
      const began = !seen.largeWriting && isMarked(large.job, 'writing');
      if (began) {
        seen.largeWriting = true;
        stillSince = Date.now();
      }
      seen.largeWrote ||= isMarked(large.job, 'wrote');
      seen.smallWrote ||= isMarked(small.job, 'wrote');
      const nowWritten = writtenSoFar(large.job);
      if (nowWritten !== lastWritten) {
        lastWritten = nowWritten;
        stillSince = Date.now();
      }
      if (seen.smallWrote && seen.largeWriting && Date.now() - stillSince >= STILL_WINDOW_MS) {
        seen.heldStill = true;
        return true;
      }
      return undefined;
    });
    // Still in the hold's turn: the caller has taken nothing since `go`.
    const writtenAtRelease = writtenSoFar(large.job);
    t.diagnostic(
      `large workload wrote ${writtenAtRelease} of ${expectedTotal(large)} bytes while held; ` +
        `states ${[...seen.largeStates].join(', ')}; medium workload finished writing while held: ` +
        `${seen.mediumWrote}, its end confirmed while held: ${seen.mediumEnded}`,
    );
    assert.equal(seen.largeWriting, true, 'the large workload began writing');
    assert.equal(seen.largeWrote, false, 'the workload cannot finish writing');
    assert.ok(
      writtenAtRelease < expectedTotal(large),
      'the workload wrote only part of its output',
    );
    assert.equal(
      seen.heldStill && writtenAtRelease === lastWritten,
      true,
      'the workload makes no progress: it waits on its own write',
    );
    assert.deepEqual(
      [...seen.largeStates].filter((state) => ENDING.has(state)),
      [],
      'without a stop request and before the deadline the end stays unconfirmed (twin of claim 3)',
    );
    assert.equal(seen.smallWrote, true, 'twin: a small output is written while the caller waits');
    for (const subject of [large, medium, small]) await assertDeliveredWhole(subject);
  },
);

test(
  'a cancel ends the wait for a caller that takes nothing: the end is confirmed incomplete and the dropped bytes are counted (claim 3)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const subject = await launch(t, LARGE, WIDE_DEADLINE_MS);
    letWorkloadWrite(subject.job);
    const endBeforeStop = holdCallerUntilEnd(subject.ticket, BEFORE_STOP_MS);
    assert.equal(endBeforeStop, undefined, 'without a stop request the end stays unconfirmed');
    assert.equal(isMarked(subject.job, 'wrote'), false, 'the workload still waits on its write');
    cancel(subject.ticket);
    const observed = holdCallerUntilEnd(subject.ticket, STOP_TO_END_LIMIT_MS);
    assert.ok(
      observed,
      'after the cancel the end is confirmed while the caller still takes nothing',
    );
    const state = confirmedEnd(observed.state);
    await assertDroppedAndCounted(subject, state);
    t.diagnostic(`taken ${subject.taken.bytes} bytes, lost ${state.lostBytes} bytes`);
  },
);

test(
  'the deadline ends the wait for a caller that takes nothing, and not before it: the end is confirmed incomplete (claim 3)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const shortDeadline = await deadlineAfterStartup(t, SHORT_DEADLINE_MS, SHORT_DEADLINE_LEAD_MS);
    const launchedFrom = Date.now();
    const subject = await launch(t, LARGE, shortDeadline);
    assert.ok(
      Date.now() - launchedFrom <= shortDeadline - SHORT_DEADLINE_LEAD_MS,
      'precondition: the workload is ready well before the deadline',
    );
    letWorkloadWrite(subject.job);
    const observed = holdCallerUntilEnd(subject.ticket, shortDeadline + STOP_TO_END_LIMIT_MS);
    assert.ok(
      observed,
      'at the deadline the end is confirmed while the caller still takes nothing',
    );
    const endedAfter = observed.at - launchedFrom;
    assert.ok(
      endedAfter >= shortDeadline - CLOCK_SLACK_MS,
      `the end came ${endedAfter} ms after the start, before the deadline of ${shortDeadline} ms`,
    );
    const state = confirmedEnd(observed.state);
    await assertDroppedAndCounted(subject, state);
    t.diagnostic(
      `end ${endedAfter} ms after the start; taken ${subject.taken.bytes} bytes, lost ${state.lostBytes} bytes`,
    );
  },
);

test(
  'through nativeExecution a complete output of several MiB returns whole, also after the caller paused (claim 4)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const job = executionJob(t);
    const expected = {
      stdout: expectedOutput('stdout', NATIVE_COMPLETE.stdout),
      stderr: expectedOutput('stderr', NATIVE_COMPLETE.stderr),
    };
    const size = expected.stdout.length + expected.stderr.length;
    assert.ok(size >= 8 * MiB && size < OUTPUT_BOUND, 'precondition: several MiB under the bound');
    const execution = run(nativeExecution(job.slot)(workloadExecution(job, NATIVE_COMPLETE)));
    await executionsReady([{ job, execution }]);
    letWorkloadWrite(job);
    holdCaller(NATIVE_PAUSE_MS, lookAtNothing);
    const outcome = await execution.outcome;
    if ('error' in outcome)
      assert.fail('a complete output returns as a result: ' + describeOutcome(outcome));
    const { result } = outcome;
    assert.equal(result.confirmedEnd, true);
    assert.equal(result.code, 0);
    assert.ok(result.terminal, 'the result carries the terminal state');
    const terminal = confirmedEnd(result.terminal);
    assert.equal(terminal.output, 'complete');
    assert.equal(terminal.lostBytes, 0);
    for (const channel of CHANNELS) {
      const text = Buffer.from(result[channel], 'utf8');
      assert.equal(text.length, expected[channel].length, channel + ' returns every byte');
      assert.equal(digestOf(text), digestOf(expected[channel]), channel + ' returns byte for byte');
    }
  },
);

test(
  'through nativeExecution an end confirmed with incomplete output refuses with output-incomplete, while under the same deadline and pause a small output returns whole (claim 4)',
  { skip, timeout: TEST_TIMEOUT_MS },
  async (t) => {
    const lasts = await deadlineAfterStartup(t, NATIVE_DEADLINE_MS, NATIVE_READY_LEAD_MS);
    const large = executionJob(t);
    const small = executionJob(t);
    const deadline = Date.now() + lasts;
    const largeRun = run(
      nativeExecution(large.slot)({ ...workloadExecution(large, LARGE), deadline }),
    );
    const smallRun = run(
      nativeExecution(small.slot)({ ...workloadExecution(small, SMALL), deadline }),
    );
    await executionsReady([
      { job: large, execution: largeRun },
      { job: small, execution: smallRun },
    ]);
    assert.ok(
      deadline - Date.now() >= NATIVE_READY_LEAD_MS,
      'precondition: both workloads are ready well before the deadline',
    );
    letWorkloadWrite(large);
    letWorkloadWrite(small);
    // The caller takes nothing until well after the deadline.
    holdCaller(deadline + AFTER_DEADLINE_HOLD_MS - Date.now(), lookAtNothing);
    const largeOutcome = await largeRun.outcome;
    assert.ok('error' in largeOutcome, 'an incomplete output never returns as a result');
    assert.ok(largeOutcome.error instanceof Error, 'the refusal is an Error');
    assert.equal(largeOutcome.error.message, 'output-incomplete');
    const smallOutcome = await smallRun.outcome;
    if ('error' in smallOutcome)
      assert.fail('twin: the small output returns as a result: ' + describeOutcome(smallOutcome));
    for (const channel of CHANNELS)
      assert.equal(
        smallOutcome.result[channel],
        expectedOutput(channel, SMALL[channel]).toString('utf8'),
        'twin: the small output returns whole on ' + channel,
      );
  },
);
