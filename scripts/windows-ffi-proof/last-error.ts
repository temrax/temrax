// The key question of the node:ffi keeper prototype: can a failing call's Windows error code be
// captured reliably at the call? After helper loss only ERROR_FILE_NOT_FOUND may count as absent.
//
// Path A reads GetLastError through a second foreign call after a failing Win32 call. node:ffi has
// no last-error capture, so this reads whatever the thread's slot holds by then. Path B calls the
// ntdll function that returns the NTSTATUS as its own result and maps it with RtlNtStatusToDosError.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  JobAccess,
  Status,
  Win32Error,
  closeHandle,
  createEventWin32,
  createJob,
  createJobWin32,
  createOutputPipe,
  noAccessSecurity,
  ntJobName,
  openJob,
  raw,
  readPipe,
  nextPortPacket,
  unsigned,
  win32ErrorOf,
  wide,
  winJobName,
} from './native.ts';

assert.equal(process.platform, 'win32');
const { kernel32 } = raw;
const scratch = mkdtempSync(join(tmpdir(), 'temrax-ffi-last-error-'));
const access = JobAccess.terminate | JobAccess.query;
const sentinel = 0xdead;
const held: bigint[] = [];

interface Target {
  name: string;
  expected: number;
  ticket: string;
  win32Name: string;
  ntName: string;
}
function target(name: string, expected: number, prepare: (ticket: string) => bigint): Target {
  const ticket = randomUUID();
  const created = prepare(ticket);
  if (created !== 0n) held.push(created);
  return { name, expected, ticket, win32Name: winJobName(ticket), ntName: ntJobName(ticket) };
}
const targets: Target[] = [
  target('missing job', Win32Error.fileNotFound, () => 0n),
  target('job without access', Win32Error.accessDenied, (ticket) => {
    const job = createJobWin32(winJobName(ticket), noAccessSecurity());
    assert.notEqual(job, 0n, 'no-access job not created');
    return job;
  }),
  target('other object type under the name', Win32Error.invalidHandle, (ticket) => {
    const event = createEventWin32(winJobName(ticket));
    assert.notEqual(event, 0n, 'event not created');
    return event;
  }),
  target('present job', 0, (ticket) => {
    const job = createJobWin32(winJobName(ticket));
    assert.notEqual(job, 0n, 'job not created');
    return job;
  }),
];
// A name below a namespace directory that does not exist.
const missingDirectory: Target = {
  name: 'missing namespace directory',
  expected: Win32Error.pathNotFound,
  ticket: 'none',
  win32Name: 'Global\\Temrax.Missing\\Job.' + randomUUID(),
  ntName: '\\BaseNamedObjects\\Temrax.Missing\\Job.' + randomUUID(),
};
targets.push(missingDirectory);

function win32Open(t: Target): { handle: bigint } {
  return { handle: kernel32.OpenJobObjectW(access, 0, wide(t.win32Name)) };
}
function closeIfOpen(handle: bigint) {
  if (handle !== 0n) closeHandle(handle);
}

// Work the runtime does on the same thread between a failing call and the next foreign call.
const missingFile = join(scratch, 'missing');
const interventions: Record<string, () => Promise<void> | void> = {
  'nothing (consecutive calls)': () => {},
  'fs.existsSync on a missing file': () => void existsSync(missingFile),
  'fs.statSync on an existing folder': () => void statSync(scratch),
  'an await of a 1 ms timer': () => delay(1).then(() => {}),
  'allocation of 32 MB of objects': () => {
    const junk: number[][] = [];
    for (let i = 0; i < 200000; i++) junk.push([i, i, i, i, i, i, i, i, i, i, i, i, i, i, i, i]);
  },
};

async function win32Code(t: Target, between: () => Promise<void> | void): Promise<number> {
  kernel32.SetLastError(sentinel);
  const { handle } = win32Open(t);
  await between();
  const code = kernel32.GetLastError();
  closeIfOpen(handle);
  return handle === 0n ? code : 0;
}
async function ntCode(t: Target, between: () => Promise<void> | void): Promise<number> {
  const { status, handle } = openJob(t.ntName, access);
  await between();
  closeIfOpen(handle);
  return status === Status.success ? 0 : win32ErrorOf(status);
}

const rows: {
  target: string;
  expected: number;
  intervention: string;
  win32: number;
  nt: number;
}[] = [];
for (const t of targets) {
  for (const [label, between] of Object.entries(interventions)) {
    rows.push({
      target: t.name,
      expected: t.expected,
      intervention: label,
      win32: await win32Code(t, between),
      nt: await ntCode(t, between),
    });
  }
}

// Consecutive Win32 calls under allocation churn: GC may run inside Node's call wrapper.
const repetitions = 20000;
let consecutiveMismatches = 0;
const churn: number[][] = [];
const denied = targets[1]!;
for (let i = 0; i < repetitions; i++) {
  kernel32.SetLastError(sentinel);
  const handle = kernel32.OpenJobObjectW(access, 0, wide(denied.win32Name));
  const code = kernel32.GetLastError();
  closeIfOpen(handle);
  if (handle !== 0n || code !== Win32Error.accessDenied) consecutiveMismatches++;
  churn.push(new Array(64).fill(i));
  if (churn.length > 4096) churn.length = 0;
}

// Creation under an existing name: Win32 succeeds and reports 183 in the slot; NT fails outright.
const present = targets[3]!;
kernel32.SetLastError(sentinel);
const reopened = createJobWin32(present.win32Name);
const win32Collision = kernel32.GetLastError();
closeIfOpen(reopened);
const ntCollision = createJob(present.ntName);
closeIfOpen(ntCollision.handle);

// The two other codes the keeper decides on: a port timeout and a pipe end.
const port = kernel32.CreateIoCompletionPort(0xffffffffffffffffn, 0n, 0n, 1);
const portTimeout = nextPortPacket(port, 10).status;
closeHandle(port);
const pipe = createOutputPipe();
closeHandle(pipe.writer);
const pipeEnd = readPipe(pipe.reader, Buffer.alloc(64));
closeHandle(pipe.reader);

for (const handle of held) closeHandle(handle);
rmSync(scratch, { recursive: true, force: true });

const ntReliable = rows.every((row) => row.nt === row.expected);
const win32Overwritten = rows.filter((row) => row.win32 !== row.expected);
const ntMatchesWin32 = rows
  .filter((row) => row.intervention === 'nothing (consecutive calls)')
  .every((row) => row.nt === row.win32);
const result = {
  windows: release(),
  node: process.version,
  rows,
  consecutive: { repetitions, mismatches: consecutiveMismatches },
  collision: {
    win32: { handleReturned: reopened !== 0n, lastError: win32Collision },
    nt: { status: '0x' + ntCollision.status.toString(16), refused: ntCollision.handle === 0n },
  },
  portTimeout: '0x' + unsigned(portTimeout).toString(16),
  pipeEnd: { status: '0x' + pipeEnd.status.toString(16), win32: win32ErrorOf(pipeEnd.status) },
  verdict: {
    win32LastErrorReliable: win32Overwritten.length === 0,
    win32Overwritten: win32Overwritten.map((row) => ({
      target: row.target,
      intervention: row.intervention,
      expected: row.expected,
      read: row.win32,
    })),
    ntStatusReliable: ntReliable,
    ntMatchesWin32OnConsecutiveCalls: ntMatchesWin32,
  },
};
console.log(JSON.stringify(result, null, 2));
assert(ntReliable, 'The status-returning calls did not report the expected codes');
assert(ntMatchesWin32, 'The status path decides differently from OpenJobObjectW');
assert.equal(ntCollision.status, Status.objectNameCollision);
assert.equal(portTimeout, Status.timeout);
assert.equal(win32ErrorOf(pipeEnd.status), Win32Error.brokenPipe);
