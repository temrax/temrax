// The supervisor of the running host and process identity as the supervisor reads it (record 0007
// decisions 2, 6 and 8). Packages above the supervisor (slots) use this entry and never branch on
// the platform themselves.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { darwinBuilder, darwinIdentity, prepareDarwin, validBirth } from './darwin/provision.ts';
import * as windows from './windows/index.ts';
import * as posix from './posix/index.ts';
import { FIRST_START_MS, keeperArguments, provision, windowsBuilder } from './windows/provision.ts';
import { posixBuilder, prepare as preparePosix } from './posix/compiler.ts';
import {
  failedBuildFolder,
  checkedHelper,
  HELPER_STORE_VARIABLE,
  helperStore,
  readArtifactRecord,
} from './artifact.ts';
import type { ArtifactRecord, HelperArtifact } from './artifact.ts';
import { processIdentity, requirePlatform } from './posix/state.ts';
import {
  callCause,
  classifyHelper,
  HelperFailure,
  helperFailureOf,
  helperRecordOf,
  LaunchUnconfirmed,
  settleFailedLaunch,
} from './helper.ts';
import type { HelperFailureRecord } from './helper.ts';
import type { Command, State, Ticket } from './windows/index.ts';

export type { Command, State, Ticket };
export type { ArtifactRecord, HelperArtifact };
export { HELPER_STORE_VARIABLE, helperStore };
export { HelperFailure, helperFailureOf, helperRecordOf, LaunchUnconfirmed, settleFailedLaunch };
export { policyContext } from './windows/policy.ts';
export { withoutCheckoutPath } from './checkout-path.ts';
export { disposableFolder } from './disposable.ts';
export { JobFolderFailure, prepareJobFolder } from './job-folder.ts';
export { withFolderChecks } from './windows/storage-reader.ts';
export { createOwnedFolder, processElevation } from './windows/folders.ts';
export type { PolicyContext } from './windows/policy.ts';
export type {
  HelperCause,
  HelperFailureRecord,
  HelperOutcome,
  PolicyEvidence,
  PolicyRecord,
} from './helper.ts';

/** A process as the supervisor identifies it: process ID and the OS start identity. */
export interface ProcessIdentity {
  readonly pid: number;
  /** Windows creation time, Linux boot and start ticks, or macOS boot and unique process ID. */
  readonly created: string;
}
/** `ended` only when the operating system proves it; anything not proven is `unknown`. */
export type IdentityState = 'living' | 'ended' | 'unknown';
export interface IdentityProbe {
  /**
   * The calling process; throws a `HelperFailure` when the helper gave no identity, or
   * `identity-unavailable` when the OS gives none.
   */
  current(): ProcessIdentity;
  state(identity: ProcessIdentity): IdentityState;
  /** The latest helper failure behind an `unknown` answer or a thrown `current`, or `null`. */
  lastFailure?(): HelperFailureRecord | null;
}
export interface HostSupervisor {
  /**
   * Starts a job under `requestId` (a fresh one when omitted). One request ID is started by one
   * caller at a time; a retry is sequential. A `HelperFailure` proves only that this call reserved
   * nothing; a caller that reuses an ID concurrently must not infer the request's state from it.
   */
  start(jobDirectory: string, command: Command, requestId?: string): Promise<Ticket>;
  inspect(ticket: Ticket): State;
  /** Normal slot waits alone may repeat one missed ownership read while the same job is wanted. */
  inspectWaiting?(
    ticket: Ticket,
    deadline: number,
    current: () => Promise<boolean>,
  ): Promise<State>;
  cancel(ticket: Ticket): State;
  /**
   * Whether a job this process started plainly still runs, so that an inspection could not tell
   * more yet. Only for a wait between inspections: `false` says nothing about the job.
   */
  seenRunning?(ticket: Ticket): boolean;
  /** The latest ticket of a job directory, or `undefined` when it holds none. */
  recover(jobDirectory: string): Ticket | undefined;
}

const windowsCreated = /^[1-9][0-9]{16,17}$/;
const linuxCreated = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9]{1,20}$/;
const validPid = (pid: unknown): pid is number =>
  typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && pid <= 0xffffffff;
/** Terminal states: the job's process tree is proven gone and a replacement may start. */
export const terminalStates: readonly State['state'][] = [
  'confirmed-end',
  'launch-failed',
  'crash-cleanup',
];

// One call of the Windows keeper whose `python.exe` is `helper`: its answer, or the classified
// failure with its cause.
function helperCall(helper: string, args: readonly string[]) {
  const since = Date.now();
  const result = spawnSync(helper, keeperArguments(helper, args), {
    windowsHide: true,
    timeout: FIRST_START_MS,
    encoding: 'utf8',
  });
  return {
    status: result.error === undefined ? result.status : null,
    stdout: result.stdout,
    failure: (detail: string | null = null) =>
      classifyHelper(callCause(args[0]!, helper, result, detail), since),
  };
}

function windowsProbe(): IdentityProbe {
  let helper: HelperArtifact | undefined;
  let failure: HelperFailure | undefined;
  // A failed provisioning stays this probe's answer (a failed verification also the store's
  // record): it is never repeated behind the caller's back.
  let unbuilt: unknown;
  const run = (args: readonly string[]) => {
    if (unbuilt !== undefined) throw unbuilt;
    if (helper === undefined) {
      try {
        helper = provision();
      } catch (error) {
        if (error instanceof HelperFailure) failure = error;
        unbuilt = error;
        throw error;
      }
    }
    // The held version passes the one check before every call: a changed file is never run.
    return helperCall(checkedHelper(helper, windowsBuilder), args);
  };
  return {
    current() {
      const answer = run(['birth', String(process.pid)]);
      if (answer.status !== 0) throw (failure = answer.failure());
      if (!windowsCreated.test(answer.stdout))
        throw (failure = answer.failure('unreadable-answer'));
      return { pid: process.pid, created: answer.stdout };
    },
    state(identity) {
      if (!validPid(identity.pid) || !windowsCreated.test(identity.created)) return 'unknown';
      try {
        // The helper answers 0 for the same living process, 3 for a free PID, another creation
        // time or an exited process, and anything else when the OS query failed.
        const answer = run(['identity', String(identity.pid), identity.created]);
        if (answer.status === 0) return 'living';
        if (answer.status === 3) return 'ended';
        failure = answer.failure();
        return 'unknown';
      } catch {
        return 'unknown';
      }
    },
    lastFailure: () => failure?.record ?? null,
  };
}

const linuxProbe: IdentityProbe = {
  current() {
    requirePlatform();
    const identity = processIdentity(process.pid);
    if (!identity) throw new Error('identity-unavailable');
    return identity;
  },
  state(identity) {
    if (!validPid(identity.pid) || !linuxCreated.test(identity.created)) return 'unknown';
    try {
      requirePlatform();
      // Another boot, another start time or no process at the PID: the recorded process ended.
      return processIdentity(identity.pid)?.created === identity.created ? 'living' : 'ended';
    } catch {
      return 'unknown';
    }
  },
};

/** One run of the helper's verbs: the steps that answered as required, and the failure. */
export interface HelperExercise {
  /** The helper that ran; `null` when none was provisioned. */
  readonly executable: string | null;
  /** The SHA-256 of the helper that ran; `null` when none was provisioned. */
  readonly sha256: string | null;
  /** The steps that answered as required, in order: `provision`, then the verbs. */
  readonly steps: readonly string[];
  /** The first step that did not, classified with its cause; `null` when all did. */
  readonly failure: HelperFailureRecord | null;
}

// A refusal of the store itself (redirected, owned by another user, a damaged version) is no
// process failure; it is reported with its own message as the helper's cause.
function buildFailure(error: unknown, folder: string): HelperFailureRecord {
  if (error instanceof HelperFailure) return error.record;
  const message = error instanceof Error ? error.message : null;
  return classifyHelper(callCause('provision', folder, {}, message), Date.now()).record;
}

/**
 * The folder that records a failed build of the current helper version, when the helper store
 * holds one. A helper that comes ready with the installation keeps none, and what the store holds
 * of other versions or variants says nothing about this one: `null` then.
 */
export function currentFailedBuild(): string | null {
  const builder =
    process.platform === 'darwin'
      ? darwinBuilder
      : process.platform === 'win32'
        ? windowsBuilder
        : posixBuilder;
  if (builder.prebuilt) return null;
  try {
    const folder = failedBuildFolder(builder);
    lstatSync(folder);
    return folder;
  } catch {
    return null;
  }
}

/** The current helper version of this user and platform, provisioned in the helper store. */
export function provisionCurrentHelper(): HelperArtifact {
  if (process.platform === 'darwin') return prepareDarwin().artifact;
  return process.platform === 'win32' ? provision() : preparePosix();
}

/**
 * Runs the helper verbs the supervisor needs from the current version in the helper store, the
 * artifact every new job uses; provisioning puts it there when the store has none. Windows: `birth`
 * and `identity` of the calling process and `cleanup` of a job that does not exist, all without
 * effect. Linux: provisioning ran the keeper once; running it again starts a job.
 */
export function exerciseHelper(): HelperExercise {
  const steps: string[] = [];
  let artifact: HelperArtifact;
  try {
    artifact = provisionCurrentHelper();
    steps.push('provision');
    if (process.platform === 'darwin') steps.push('desktop', 'coalition');
  } catch (error) {
    let store: string;
    try {
      store = helperStore();
    } catch {
      store = HELPER_STORE_VARIABLE;
    }
    return { executable: null, sha256: null, steps, failure: buildFailure(error, store) };
  }
  const executable = artifact.path;
  const ran = { executable, sha256: artifact.sha256 };
  if (process.platform !== 'win32') return { ...ran, steps, failure: null };
  // The version passes the one check immediately before every verb.
  const checked = (): string | HelperFailureRecord => {
    try {
      return checkedHelper(artifact, windowsBuilder);
    } catch (error) {
      return buildFailure(error, executable);
    }
  };
  const first = checked();
  if (typeof first !== 'string') return { ...ran, steps, failure: first };
  const birth = helperCall(first, ['birth', String(process.pid)]);
  if (birth.status !== 0 || !windowsCreated.test(birth.stdout))
    return {
      ...ran,
      steps,
      failure: birth.failure(birth.status === 0 ? 'unreadable-answer' : null).record,
    };
  steps.push('birth');
  for (const [verb, args] of [
    ['identity', [String(process.pid), birth.stdout]],
    ['cleanup', [randomUUID()]],
  ] as const) {
    const path = checked();
    if (typeof path !== 'string') return { ...ran, steps, failure: path };
    const answer = helperCall(path, [verb, ...args]);
    if (answer.status !== 0) return { ...ran, steps, failure: answer.failure().record };
    steps.push(verb);
  }
  return { ...ran, steps, failure: null };
}

/**
 * The identity probe of this host. On Windows it runs the current version of the supervisor's
 * keeper from the helper store. Linux reads procfs. macOS checks the native helper on every call.
 */
export function identityProbe(): IdentityProbe {
  if (process.platform !== 'darwin')
    return process.platform === 'win32' ? windowsProbe() : linuxProbe;
  let helper: HelperArtifact | undefined;
  const lookup = (pid: number) => darwinIdentity((helper ??= prepareDarwin().artifact), pid);
  return {
    current() {
      const identity = lookup(process.pid);
      if (!identity) throw new Error('identity-unavailable');
      return identity;
    },
    state(identity) {
      try {
        if (!validPid(identity.pid) || !validBirth(identity.created)) return 'unknown';
        return lookup(identity.pid)?.created === identity.created ? 'living' : 'ended';
      } catch {
        return 'unknown';
      }
    },
  };
}

/**
 * The helper version a job started with, from its generation's artifact record: the executable's
 * path and SHA-256. `undefined` for a generation reserved before artifacts were recorded; a record
 * of another form throws `record-unreadable`.
 */
export function jobArtifact(ticket: Ticket): ArtifactRecord | undefined {
  return readArtifactRecord(join(ticket.slot, 'generation-' + ticket.generation));
}

/** The processes a job holds now. `null` on Linux and macOS, where a caller reads their parents. */
export const jobProcesses = (ticket: Ticket): readonly number[] | null =>
  process.platform === 'win32' ? windows.members(ticket) : null;

export { runEnvironment } from './io.ts';

/** The supervisor implementation of this host: Windows, Linux including WSL 2, or macOS. */
export const hostSupervisor: HostSupervisor =
  process.platform === 'win32'
    ? {
        start(jobDirectory, command, requestId) {
          mkdirSync(jobDirectory, { recursive: true, mode: 0o700 });
          return windows.start(jobDirectory, command, requestId);
        },
        inspect: windows.inspect,
        inspectWaiting: windows.inspectWaiting,
        cancel: windows.cancel,
        seenRunning: windows.seenRunning,
        recover: windows.recover,
      }
    : {
        start: posix.start,
        inspect: posix.inspect,
        cancel: posix.cancel,
        recover: posix.recover,
      };
