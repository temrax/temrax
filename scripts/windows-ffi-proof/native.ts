// Windows x64 calls for the node:ffi keeper prototype. Requires Node 26.9 or later on Windows.
//
// Where the containment contract decides on an error code, this module calls the ntdll function that
// returns the NTSTATUS as its own result. The Win32 wrapper would put the code into the thread's
// last-error slot, which node:ffi does not capture (see last-error.ts).
import { dlopen, getRawPointer } from 'node:ffi';

export type Handle = bigint;

const H = 'pointer';
const kernel32 = dlopen('kernel32.dll', {
  GetLastError: { return: 'u32' },
  SetLastError: { arguments: ['u32'] },
  CloseHandle: { arguments: [H], return: 'i32' },
  CreateJobObjectW: { arguments: [H, H], return: H },
  OpenJobObjectW: { arguments: ['u32', 'i32', H], return: H },
  CreateEventW: { arguments: [H, 'i32', 'i32', H], return: H },
  SetInformationJobObject: { arguments: [H, 'i32', H, 'u32'], return: 'i32' },
  QueryInformationJobObject: { arguments: [H, 'i32', H, 'u32', H], return: 'i32' },
  TerminateJobObject: { arguments: [H, 'u32'], return: 'i32' },
  IsProcessInJob: { arguments: [H, H, H], return: 'i32' },
  CreateIoCompletionPort: { arguments: [H, H, 'u64', 'u32'], return: H },
  GetQueuedCompletionStatus: { arguments: [H, H, H, H, 'u32'], return: 'i32' },
  CreatePipe: { arguments: [H, H, H, 'u32'], return: 'i32' },
  SetHandleInformation: { arguments: [H, 'u32', 'u32'], return: 'i32' },
  CreateFileW: { arguments: [H, 'u32', 'u32', H, 'u32', 'u32', H], return: H },
  InitializeProcThreadAttributeList: { arguments: [H, 'u32', 'u32', H], return: 'i32' },
  UpdateProcThreadAttribute: { arguments: [H, 'u32', 'u64', H, 'u64', H, H], return: 'i32' },
  DeleteProcThreadAttributeList: { arguments: [H] },
  CreateProcessW: { arguments: [H, H, H, H, 'i32', 'u32', H, H, H, H], return: 'i32' },
  ResumeThread: { arguments: [H], return: 'u32' },
  GetProcessTimes: { arguments: [H, H, H, H, H], return: 'i32' },
  GetExitCodeProcess: { arguments: [H, H], return: 'i32' },
  WaitForSingleObject: { arguments: [H, 'u32'], return: 'u32' },
  OpenProcess: { arguments: ['u32', 'i32', 'u32'], return: H },
  GetCurrentProcess: { return: H },
  DuplicateHandle: { arguments: [H, H, H, H, 'u32', 'i32', 'u32'], return: 'i32' },
  GetStdHandle: { arguments: ['u32'], return: H },
}).functions;
const advapi32 = dlopen('advapi32.dll', {
  InitializeSecurityDescriptor: { arguments: [H, 'u32'], return: 'i32' },
  SetSecurityDescriptorDacl: { arguments: [H, 'i32', H, 'i32'], return: 'i32' },
  InitializeAcl: { arguments: [H, 'u32', 'u32'], return: 'i32' },
}).functions;
const ntdll = dlopen('ntdll.dll', {
  NtCreateJobObject: { arguments: [H, 'u32', H], return: 'i32' },
  NtOpenJobObject: { arguments: [H, 'u32', H], return: 'i32' },
  NtRemoveIoCompletion: { arguments: [H, H, H, H, H], return: 'i32' },
  NtReadFile: { arguments: [H, H, H, H, H, H, 'u32', H, H], return: 'i32' },
  NtOpenProcess: { arguments: [H, 'u32', H, H], return: 'i32' },
  RtlNtStatusToDosError: { arguments: ['u32'], return: 'u32' },
}).functions;

export const raw = { kernel32, ntdll };

export const Status = {
  success: 0,
  timeout: 0x102,
  objectNameNotFound: 0xc0000034,
  objectNameCollision: 0xc0000035,
} as const;
export const Win32Error = {
  fileNotFound: 2,
  pathNotFound: 3,
  accessDenied: 5,
  invalidHandle: 6,
  invalidParameter: 87,
  brokenPipe: 109,
  alreadyExists: 183,
  waitTimeout: 258,
} as const;
export const JobAccess = { query: 0x0004, terminate: 0x0008, all: 0x1f003f } as const;
export const activeProcessZero = 4;
export const keeperPortKey = 1n;
const invalidHandle = 0xffffffffffffffffn;
const caseInsensitive = 0x40;
const killOnJobClose = 0x2000;
const extendedLimitInformation = 9;
const basicAccountingInformation = 1;
const associateCompletionPortInformation = 7;
const waitTimeoutReturn = 258;

export class NativeCallFailed extends Error {
  readonly call: string;
  constructor(call: string) {
    super(call + ' failed');
    this.call = call;
  }
}
function check(success: boolean, call: string): void {
  if (!success) throw new NativeCallFailed(call);
}

// Buffers whose address is written into another buffer stay reachable until the call returns.
const pinned = new Set<Buffer>();
function withPinned<T>(buffers: readonly Buffer[], invoke: () => T): T {
  for (const buffer of buffers) pinned.add(buffer);
  try {
    return invoke();
  } finally {
    for (const buffer of buffers) pinned.delete(buffer);
  }
}
const address = (buffer: Buffer): bigint => getRawPointer(buffer);

export function wide(text: string): Buffer {
  const buffer = Buffer.alloc((text.length + 1) * 2);
  buffer.write(text, 'utf16le');
  return buffer;
}
export const unsigned = (status: number): number => status >>> 0;
export const win32ErrorOf = (status: number): number => ntdll.RtlNtStatusToDosError(status);
export const winJobName = (ticket: string): string => 'Global\\Temrax.Job.' + ticket;
export const ntJobName = (ticket: string): string => '\\BaseNamedObjects\\Temrax.Job.' + ticket;

function objectAttributes(name: string | undefined): { block: Buffer; parts: Buffer[] } {
  const block = Buffer.alloc(48);
  block.writeUInt32LE(48, 0);
  if (name === undefined) return { block, parts: [] };
  const text = wide(name);
  const unicode = Buffer.alloc(16);
  unicode.writeUInt16LE(name.length * 2, 0);
  unicode.writeUInt16LE(name.length * 2 + 2, 2);
  unicode.writeBigUInt64LE(address(text), 8);
  block.writeBigUInt64LE(address(unicode), 16);
  block.writeUInt32LE(caseInsensitive, 24);
  return { block, parts: [text, unicode] };
}

export interface StatusAndHandle {
  status: number;
  handle: Handle;
}
function objectCall(
  name: string | undefined,
  invoke: (out: Buffer, attributes: Buffer) => number,
  extra: Buffer[] = [],
): StatusAndHandle {
  const out = Buffer.alloc(8);
  const { block, parts } = objectAttributes(name);
  const status = withPinned([...parts, ...extra], () => unsigned(invoke(out, block)));
  return { status, handle: status === Status.success ? out.readBigUInt64LE(0) : 0n };
}

/** Opens a job by its full NT name; the status is the call's own result. */
export function openJob(ntName: string, access: number): StatusAndHandle {
  return objectCall(ntName, (out, block) => ntdll.NtOpenJobObject(out, access, block));
}
/** Creates a job by its full NT name. An existing name fails with a collision status. */
export function createJob(ntName: string): StatusAndHandle {
  return objectCall(ntName, (out, block) => ntdll.NtCreateJobObject(out, JobAccess.all, block));
}
export function closeHandle(handle: Handle): void {
  kernel32.CloseHandle(handle);
}
export function setKillOnClose(job: Handle): void {
  const limits = Buffer.alloc(144);
  limits.writeUInt32LE(killOnJobClose, 16);
  const done = kernel32.SetInformationJobObject(job, extendedLimitInformation, limits, 144);
  check(done !== 0, 'SetInformationJobObject(limits)');
}
export function associateCompletionPort(job: Handle): Handle {
  const port = kernel32.CreateIoCompletionPort(invalidHandle, 0n, 0n, 1);
  check(port !== 0n, 'CreateIoCompletionPort');
  const binding = Buffer.alloc(16);
  binding.writeBigUInt64LE(keeperPortKey, 0);
  binding.writeBigUInt64LE(port, 8);
  const done = kernel32.SetInformationJobObject(
    job,
    associateCompletionPortInformation,
    binding,
    16,
  );
  check(done !== 0, 'SetInformationJobObject(port)');
  return port;
}
export interface PortPacket {
  status: number;
  key: bigint;
  message: number;
  process: bigint;
}
/** Waits at most `milliseconds` for one packet; a timeout is the status 0x102. */
export function nextPortPacket(port: Handle, milliseconds: number): PortPacket {
  const key = Buffer.alloc(8);
  const context = Buffer.alloc(8);
  const io = Buffer.alloc(16);
  const timeout = Buffer.alloc(8);
  timeout.writeBigInt64LE(BigInt(-milliseconds) * 10000n, 0);
  const status = unsigned(ntdll.NtRemoveIoCompletion(port, key, context, io, timeout));
  return {
    status,
    key: key.readBigUInt64LE(0),
    message: Number(io.readBigUInt64LE(8)),
    process: context.readBigUInt64LE(0),
  };
}
export interface JobCounts {
  total: number;
  active: number;
  terminated: number;
}
export function jobCounts(job: Handle): JobCounts {
  const counts = Buffer.alloc(48);
  const done = kernel32.QueryInformationJobObject(job, basicAccountingInformation, counts, 48, 0n);
  check(done !== 0, 'QueryInformationJobObject');
  return {
    total: counts.readUInt32LE(36),
    active: counts.readUInt32LE(40),
    terminated: counts.readUInt32LE(44),
  };
}
/** The job's limit flags (used by the test oracle). */
export function jobLimitFlags(job: Handle): number {
  const limits = Buffer.alloc(144);
  const done = kernel32.QueryInformationJobObject(job, extendedLimitInformation, limits, 144, 0n);
  check(done !== 0, 'QueryInformationJobObject(limits)');
  return limits.readUInt32LE(16);
}
/** Whether a process belongs to the job (used by the test oracle). */
export function isProcessInJob(pid: number, job: Handle): boolean {
  const queryLimited = 0x1000;
  const process = kernel32.OpenProcess(queryLimited, 0, pid);
  check(process !== 0n, 'OpenProcess(query)');
  try {
    const inside = Buffer.alloc(4);
    check(kernel32.IsProcessInJob(process, job, inside) !== 0, 'IsProcessInJob');
    return inside.readInt32LE(0) !== 0;
  } finally {
    closeHandle(process);
  }
}
export function terminateJob(job: Handle, exitCode: number): void {
  check(kernel32.TerminateJobObject(job, exitCode) !== 0, 'TerminateJobObject');
}

function inheritable(): Buffer {
  const security = Buffer.alloc(24);
  security.writeUInt32LE(24, 0);
  security.writeInt32LE(1, 16);
  return security;
}
export interface Pipe {
  reader: Handle;
  writer: Handle;
}
/** An anonymous pipe whose writer is inheritable and whose reader is not. */
export function createOutputPipe(): Pipe {
  const reader = Buffer.alloc(8);
  const writer = Buffer.alloc(8);
  check(kernel32.CreatePipe(reader, writer, inheritable(), 0) !== 0, 'CreatePipe');
  const pipe = { reader: reader.readBigUInt64LE(0), writer: writer.readBigUInt64LE(0) };
  check(kernel32.SetHandleInformation(pipe.reader, 1, 0) !== 0, 'SetHandleInformation');
  return pipe;
}
export function openNullInput(): Handle {
  const genericRead = 0x80000000;
  const shareReadWrite = 3;
  const openExisting = 3;
  const input = kernel32.CreateFileW(
    wide('NUL'),
    genericRead,
    shareReadWrite,
    inheritable(),
    openExisting,
    0,
    0n,
  );
  check(input !== 0n && input !== invalidHandle, 'CreateFileW(NUL)');
  return input;
}

// The quoting rule of CommandLineToArgvW, as the C# keeper applies it.
function quote(value: string): string {
  let quoted = '"';
  let slashes = 0;
  for (const c of value) {
    if (c === '\\') {
      slashes++;
      continue;
    }
    quoted += '\\'.repeat(c === '"' ? 2 * slashes + 1 : slashes) + c;
    slashes = 0;
  }
  return quoted + '\\'.repeat(2 * slashes) + '"';
}

export interface RootLaunch {
  executable: string;
  args: readonly string[];
  cwd: string;
  job: Handle;
  input: Handle;
  output: Handle;
}
export interface LaunchedProcess {
  process: Handle;
  thread: Handle;
  pid: number;
}
const handleListAttribute = 0x20002n;
const jobListAttribute = 0x2000dn;
const extendedStartupInfoPresent = 0x80000;
const createNoWindow = 0x8000000;
const createNewProcessGroup = 0x200;
const createSuspended = 4;
const useStdHandles = 0x100;

/**
 * Creates the root suspended, in a new console group, assigned to the job at birth through the job
 * list attribute, and inheriting only the standard handles.
 */
export function launchSuspendedInJob(launch: RootLaunch): LaunchedProcess {
  const size = Buffer.alloc(8);
  kernel32.InitializeProcThreadAttributeList(null, 2, 0, size);
  const bytes = Number(size.readBigUInt64LE(0));
  check(bytes > 0, 'InitializeProcThreadAttributeList(size)');
  const list = Buffer.alloc(bytes);
  const handles = Buffer.alloc(16);
  handles.writeBigUInt64LE(launch.input, 0);
  handles.writeBigUInt64LE(launch.output, 8);
  const jobs = Buffer.alloc(8);
  jobs.writeBigUInt64LE(launch.job, 0);
  const startup = Buffer.alloc(112);
  startup.writeUInt32LE(112, 0);
  startup.writeUInt32LE(useStdHandles, 60);
  startup.writeBigUInt64LE(launch.input, 80);
  startup.writeBigUInt64LE(launch.output, 88);
  startup.writeBigUInt64LE(launch.output, 96);
  const information = Buffer.alloc(24);
  const commandLine = wide([launch.executable, ...launch.args].map(quote).join(' '));
  return withPinned([list, handles, jobs, commandLine], () => {
    check(kernel32.InitializeProcThreadAttributeList(list, 2, 0, size) !== 0, 'InitAttributes');
    try {
      const listed = kernel32.UpdateProcThreadAttribute(
        list,
        0,
        handleListAttribute,
        handles,
        16n,
        0n,
        0n,
      );
      check(listed !== 0, 'UpdateProcThreadAttribute(handles)');
      const joined = kernel32.UpdateProcThreadAttribute(
        list,
        0,
        jobListAttribute,
        jobs,
        8n,
        0n,
        0n,
      );
      check(joined !== 0, 'UpdateProcThreadAttribute(job)');
      startup.writeBigUInt64LE(address(list), 104);
      const flags =
        extendedStartupInfoPresent | createNoWindow | createNewProcessGroup | createSuspended;
      const created = kernel32.CreateProcessW(
        wide(launch.executable),
        commandLine,
        0n,
        0n,
        1,
        flags,
        0n,
        wide(launch.cwd),
        startup,
        information,
      );
      check(created !== 0, 'CreateProcessW');
    } finally {
      kernel32.DeleteProcThreadAttributeList(list);
    }
    return {
      process: information.readBigUInt64LE(0),
      thread: information.readBigUInt64LE(8),
      pid: information.readUInt32LE(16),
    };
  });
}
export function resumeThread(thread: Handle): void {
  check(kernel32.ResumeThread(thread) !== 0xffffffff, 'ResumeThread');
}
/** The process creation time as a FILETIME count. */
export function processBirth(process: Handle): bigint {
  const [created, ended, kernel, user] = [8, 8, 8, 8].map((size) => Buffer.alloc(size));
  const done = kernel32.GetProcessTimes(process, created!, ended!, kernel!, user!);
  check(done !== 0, 'GetProcessTimes');
  return created!.readBigUInt64LE(0);
}
export function exitCodeOf(process: Handle): number {
  const code = Buffer.alloc(4);
  check(kernel32.GetExitCodeProcess(process, code) !== 0, 'GetExitCodeProcess');
  return code.readUInt32LE(0);
}
export const currentProcess = (): Handle => kernel32.GetCurrentProcess();

/** Opens a process for identity checks; the status is the call's own result. */
export function openProcessForIdentity(pid: number): StatusAndHandle {
  const queryLimitedAndSynchronize = 0x101000;
  const client = Buffer.alloc(16);
  client.writeBigUInt64LE(BigInt(pid), 0);
  return objectCall(
    undefined,
    (out, block) => ntdll.NtOpenProcess(out, queryLimitedAndSynchronize, block, client),
    [client],
  );
}
export type WaitResult = 'signalled' | 'timeout' | 'failed';
export function waitFor(handle: Handle, milliseconds: number): WaitResult {
  const result = kernel32.WaitForSingleObject(handle, milliseconds);
  return result === 0 ? 'signalled' : result === waitTimeoutReturn ? 'timeout' : 'failed';
}

export interface PipeRead {
  status: number;
  count: number;
}
/** One synchronous read of a pipe; the status is the call's own result. */
export function readPipe(reader: Handle, into: Buffer): PipeRead {
  const io = Buffer.alloc(16);
  const status = unsigned(ntdll.NtReadFile(reader, 0n, 0n, 0n, io, into, into.length, null, null));
  return { status, count: status === Status.success ? Number(io.readBigUInt64LE(8)) : 0 };
}

/** Copies a handle of another process into this one (used by the test oracle only). */
export function duplicateFrom(pid: number, sourceHandle: Handle): Handle {
  const duplicateAccess = 0x40;
  const sameAccess = 2;
  const source = kernel32.OpenProcess(duplicateAccess, 0, pid);
  check(source !== 0n, 'OpenProcess(duplicate)');
  try {
    const copy = Buffer.alloc(8);
    const done = kernel32.DuplicateHandle(
      source,
      sourceHandle,
      currentProcess(),
      copy,
      0,
      0,
      sameAccess,
    );
    check(done !== 0, 'DuplicateHandle');
    return copy.readBigUInt64LE(0);
  } finally {
    closeHandle(source);
  }
}
export const standardOutput = (): Handle => kernel32.GetStdHandle(0xfffffff5);

/** A security descriptor with an empty access list: nobody but the owner's implicit rights. */
export function noAccessSecurity(): { attributes: Buffer; parts: Buffer[] } {
  const descriptor = Buffer.alloc(64);
  const acl = Buffer.alloc(8);
  check(advapi32.InitializeSecurityDescriptor(descriptor, 1) !== 0, 'InitSecurityDescriptor');
  check(advapi32.InitializeAcl(acl, 8, 2) !== 0, 'InitializeAcl');
  check(advapi32.SetSecurityDescriptorDacl(descriptor, 1, acl, 0) !== 0, 'SetDacl');
  const attributes = Buffer.alloc(24);
  attributes.writeUInt32LE(24, 0);
  attributes.writeBigUInt64LE(address(descriptor), 8);
  return { attributes, parts: [descriptor, acl] };
}
export function createJobWin32(name: string, security?: { attributes: Buffer; parts: Buffer[] }) {
  return withPinned(security?.parts ?? [], () =>
    kernel32.CreateJobObjectW(security?.attributes ?? null, wide(name)),
  );
}
export function createEventWin32(name: string): Handle {
  return kernel32.CreateEventW(null, 1, 0, wide(name));
}
