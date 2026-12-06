// Proof cases for the node:ffi keeper prototype on Windows with Node 26. The process table (WMI)
// is the independent witness; the keeper's records are only what a supervisor would read.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixture as treeFixture, observe, sameProcess } from '../windows-proof/process-table.ts';
import {
  JobAccess,
  closeHandle,
  createEventWin32,
  createJobWin32,
  isProcessInJob,
  jobLimitFlags,
  noAccessSecurity,
  raw,
  wide,
  winJobName,
} from './native.ts';
import { readRecord } from './records.ts';
import {
  type Command,
  type Job,
  identityOf,
  inspect,
  keeperProbe,
  mayReplace,
  requestCancellation,
  startKeeper,
} from './supervisor.ts';

assert.equal(process.platform, 'win32');
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-ffi-keeper-'));
const supervisorScript = fileURLToPath(new URL('./supervisor.ts', import.meta.url));
const fixture = fileURLToPath(new URL('./fixture.ts', import.meta.url));
const cases: { name: string; observation: string; durationMs: number }[] = [];
const jobs: Job[] = [];
const runs: string[] = [];
const holders: Promise<unknown>[] = [];
let started = performance.now();

function measure(name: string, observation: string) {
  cases.push({ name, observation, durationMs: Math.round(performance.now() - started) });
  started = performance.now();
}
async function until(check: () => boolean, message: string, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(message);
    await delay(60);
  }
}
function newJob(): Job {
  const job = { generation: join(scratch, 'jobs', randomUUID()), ticket: randomUUID() };
  mkdirSync(job.generation, { recursive: true });
  jobs.push(job);
  return job;
}
function newWork(): { run: string; work: string } {
  const run = randomUUID();
  const work = join(scratch, 'work', run);
  mkdirSync(work, { recursive: true });
  runs.push(work);
  return { run, work };
}
const node = (args: readonly string[], cwd: string): Command => ({
  executable: process.execPath,
  args,
  cwd,
});
const treeCommand = (work: string, run: string) => node([treeFixture, work, run, 'root'], work);
const signal = (work: string, name: string) => writeFileSync(join(work, name), '');
function holder(args: readonly string[]) {
  const child = spawn(process.execPath, ['--no-warnings', fixture, ...args], {
    windowsHide: true,
    stdio: 'ignore',
  });
  const exit = new Promise((resolve) => child.once('exit', resolve));
  holders.push(exit);
  return exit;
}
const keeperPid = (job: Job) => Number(readRecord(job.generation, 'keeper', job.ticket)![0]);
const record = (job: Job, name: 'keeper' | 'root' | 'empty' | 'receipt') =>
  readRecord(job.generation, name, job.ticket);
async function confirmedEnd(job: Job) {
  await until(() => inspect(job).state === 'confirmed-end', 'Missing confirmed end');
  const end = inspect(job);
  assert(end.state === 'confirmed-end');
  return end;
}
async function startedTree(): Promise<{ job: Job; run: string; work: string }> {
  const { run, work } = newWork();
  const job = newJob();
  startKeeper(job, treeCommand(work, run));
  await until(() => observe(run).size === 5, 'Incomplete process tree');
  signal(work, 'orphanize');
  await until(() => !observe(run).has('bridge'), 'Orphan parent survived');
  return { job, run, work };
}
// Kill-on-close alone: neither breakaway flag is set, so no member can leave the job.
const killOnCloseOnly = 0x2000;
const replacementMarker = join(scratch, 'replacement-runs');
const replacement = node(
  ['-e', "require('node:fs').appendFileSync(process.argv[1], 'started\\n')", replacementMarker],
  scratch,
);
async function admitReplacement(previous: Job): Promise<boolean> {
  if (!mayReplace(previous)) return false;
  const next = newJob();
  startKeeper(next, replacement);
  await confirmedEnd(next);
  return true;
}
const replacementRuns = () =>
  existsSync(replacementMarker) ? readFileSync(replacementMarker, 'utf8') : '';

async function containedTreeAcrossRestart() {
  const { run, work } = newWork();
  const job = newJob();
  const start = spawnSync(
    process.execPath,
    [
      '--no-warnings',
      supervisorScript,
      'start',
      job.generation,
      job.ticket,
      JSON.stringify(treeCommand(work, run)),
    ],
    { windowsHide: true },
  );
  assert.equal(start.status, 0, 'first supervisor failed');
  await until(() => observe(run).size === 5, 'Incomplete process tree');
  const initial = observe(run);
  assert.equal(initial.get('grandchild')!.parent, initial.get('branch')!.pid);
  assert.equal(initial.get('orphan')!.parent, initial.get('bridge')!.pid);
  assert.equal(initial.get('root')!.pid, Number(record(job, 'root')![0]));
  signal(work, 'orphanize');
  await until(() => !observe(run).has('bridge'), 'Orphan parent survived');
  signal(work, 'probe-writer');
  await until(
    () =>
      existsSync(join(job.generation, 'output')) &&
      readFileSync(join(job.generation, 'output'), 'utf8').includes('orphan writer alive'),
    'Missing orphan pipe write',
  );
  const observed = raw.kernel32.OpenJobObjectW(JobAccess.query, 0, wide(winJobName(job.ticket)));
  assert.notEqual(observed, 0n, 'oracle could not open the job');
  try {
    assert.equal(jobLimitFlags(observed), killOnCloseOnly);
    for (const role of ['root', 'branch', 'grandchild', 'orphan'])
      assert(isProcessInJob(observe(run).get(role)!.pid, observed), role + ' outside the job');
  } finally {
    closeHandle(observed);
  }
  assert.deepEqual(inspect(job), { state: 'running' });
  measure(
    'grandchild and orphan with the pipe held',
    'Root, branch, grandchild and the detached orphan were members (IsProcessInJob from the oracle); the only limit was kill-on-close, so no breakaway; the orphan wrote to the job pipe after its parent exited; the job stayed running.',
  );

  assert.equal(await admitReplacement(job), false);
  assert.equal(replacementRuns(), '');
  measure(
    'no replacement before a confirmed end',
    'Admission refused while the orphan lived; the replacement left no launch marker.',
  );

  const restart = spawnSync(
    process.execPath,
    ['--no-warnings', supervisorScript, 'restart', job.generation, job.ticket],
    {
      windowsHide: true,
      encoding: 'utf8',
    },
  );
  assert.equal(restart.status, 0, 'restarted supervisor failed');
  assert.deepEqual(JSON.parse(restart.stdout), {
    state: 'running',
    keeper: 0,
    root: 0,
    rootWithOtherBirth: 3,
  });
  assert(sameProcess(initial.get('orphan')!, observe(run).get('orphan')));
  const cancel = spawnSync(
    process.execPath,
    ['--no-warnings', supervisorScript, 'cancel', job.generation, job.ticket],
    { windowsHide: true },
  );
  assert.equal(cancel.status, 0, 'cancelling supervisor failed');
  measure(
    'supervisor restart with identity',
    'A fresh supervisor matched the keeper and the root by PID and birth time, rejected another birth time; WMI saw the same orphan across both lifetimes; a third lifetime requested cancellation.',
  );

  const end = await confirmedEnd(job);
  assert.equal(end.exitCode, 1);
  assert.match(end.output, /orphan writer alive/);
  assert.equal(observe(run).size, 0);
  assert.equal(await admitReplacement(job), true);
  assert.equal(replacementRuns(), 'started\n');
  measure(
    'forced end, then confirmed end',
    'Whole-job termination removed all five fixture processes from WMI; the receipt followed the empty notification and EOF; exactly one replacement then ran.',
  );
}

async function outsideWriterHoldsTheEnd() {
  const { work } = newWork();
  const job = newJob();
  const held = holder(['hold-writer', work]);
  startKeeper(job, node(['--no-warnings', fixture, 'share', work], work));
  await until(
    () => existsSync(join(work, 'writer.held')) && record(job, 'empty') !== undefined,
    'Writer or zero-member record missing',
  );
  await delay(1500);
  assert.deepEqual(inspect(job), { state: 'unconfirmed', reason: 'writer-outstanding' });
  assert.equal(record(job, 'receipt'), undefined);
  assert.equal(await admitReplacement(job), false);
  signal(work, 'release.writer');
  await held;
  const end = await confirmedEnd(job);
  assert.equal(end.exitCode, 0);
  assert.equal(end.output, 'shared writer\n');
  measure(
    'unconfirmed while EOF is missing',
    'A writer outside the job held the pipe after the last member exited: zero members recorded, no receipt and no replacement until the writer closed.',
  );
}

async function missingNotificationStaysUnconfirmed() {
  const job = newJob();
  startKeeper(job, node(['-e', "process.stdout.write('finished')"], scratch), false);
  await until(() => identityOf(record(job, 'root')) === 3, 'Root did not end');
  await delay(1500);
  assert.deepEqual(inspect(job), { state: 'running' });
  assert.equal(record(job, 'empty'), undefined);
  assert.equal(record(job, 'receipt'), undefined);
  assert.equal(await admitReplacement(job), false);
  process.kill(keeperPid(job));
  await until(() => identityOf(record(job, 'keeper')) === 3, 'Keeper did not end');
  assert.deepEqual(inspect(job), { state: 'crash-cleanup' });
  measure(
    'unconfirmed while the notification is missing',
    'Without the completion port the keeper saw the root end and EOF but recorded neither zero members nor a receipt; only its death plus an absent job admitted a replacement.',
  );
}

async function helperLossWithAbsentJob() {
  const { job, run } = await startedTree();
  process.kill(keeperPid(job));
  await until(() => observe(run).size === 0, 'Kill-on-close left fixture processes');
  assert.equal(keeperProbe(['cleanup', job.ticket]), 0);
  assert.deepEqual(inspect(job), { state: 'crash-cleanup' });
  measure(
    'helper loss, job gone',
    'Killing the keeper closed the only job handle; kill-on-close removed root, grandchild and orphan; the reopen found no job name and cleanup confirmed.',
  );
  return job;
}

async function helperLossWithOpenJob() {
  const { job, run, work } = await startedTree();
  const held = holder(['hold-job', work, job.ticket]);
  await until(() => existsSync(join(work, 'job.held')), 'Job holder missing');
  process.kill(keeperPid(job));
  await until(() => identityOf(record(job, 'keeper')) === 3, 'Keeper did not end');
  await delay(500);
  assert.equal(observe(run).size, 4, 'members must survive while another handle holds the job');
  assert.deepEqual(inspect(job), { state: 'crash-cleanup' });
  assert.equal(observe(run).size, 0);
  signal(work, 'release.job');
  await held;
  measure(
    'helper loss, job still open',
    'With a second handle open the members survived the keeper; cleanup reopened the job, terminated four members and confirmed zero.',
  );
}

async function otherErrorsLeaveCleanupUnconfirmed(gone: Job) {
  const event = createEventWin32(winJobName(gone.ticket));
  assert.notEqual(event, 0n);
  assert.equal(keeperProbe(['cleanup', gone.ticket]), 4);
  assert.deepEqual(inspect(gone), { state: 'unconfirmed', reason: 'cleanup-pending' });
  assert.equal(mayReplace(gone), false);
  closeHandle(event);
  const denied = createJobWin32(winJobName(gone.ticket), noAccessSecurity());
  assert.notEqual(denied, 0n);
  assert.equal(keeperProbe(['cleanup', gone.ticket]), 4);
  closeHandle(denied);
  assert.deepEqual(inspect(gone), { state: 'crash-cleanup' });
  measure(
    'helper loss, other errors',
    'An event under the job name (type mismatch) and a job without access each left cleanup unconfirmed and admission closed; once the name was free again, cleanup confirmed.',
  );
}

try {
  await containedTreeAcrossRestart();
  await outsideWriterHoldsTheEnd();
  await missingNotificationStaysUnconfirmed();
  const gone = await helperLossWithAbsentJob();
  await helperLossWithOpenJob();
  await otherErrorsLeaveCleanupUnconfirmed(gone);
  console.log(JSON.stringify({ windows: release(), node: process.version, cases }, null, 2));
} finally {
  for (const job of jobs) requestCancellation(job);
  for (const work of runs) {
    for (const marker of ['stop', 'release.writer', 'release.job', 'writer.held'])
      signal(work, marker);
  }
  await Promise.all(holders);
  await delay(500);
  rmSync(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
}
