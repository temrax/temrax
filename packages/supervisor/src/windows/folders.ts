// The Windows supervisor's folders: job directories and the helper store's folders are created
// private to the user and checked alike before use (record 0009 decision 11).
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCause, classifyHelper, HelperFailure, type HelperFailureRecord } from '../helper.ts';
import { storageCheck } from './storage-reader.ts';

const directoryCheck = fileURLToPath(import.meta.resolve('#windows-storage'));
const DIRECTORY_CHECK_DIGEST = '9abdb153a92793b149c6e803e2cb19c4fede970aa0b95b772c51c365deb475f3';
// System tools run with only SystemRoot so shell keys never reach ACL or user-SID children. What
// they print on their error output belongs into the failure record, not on the user's terminal.
const quiet = (windows: string) =>
  ({ env: { SystemRoot: windows }, windowsHide: true, timeout: 15000, stdio: 'pipe' }) as const;

/**
 * One provisioning step. A failure keeps what Node reported and is classified as a helper failure;
 * a step that failed without an error output is described from its output by `describe`.
 */
export function step(
  call: string,
  executable: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
  describe: (output: string) => string | null = () => null,
): string {
  const since = Date.now();
  try {
    return execFileSync(executable, args, { ...options, encoding: 'utf8' });
  } catch (error) {
    const report = error as {
      status?: unknown;
      signal?: unknown;
      stderr?: unknown;
      stdout?: unknown;
    };
    // The step's own message, from its error output or else its output.
    const message = callCause(call, executable, { stderr: report.stderr }).detail;
    const output = message === null ? report.stdout : report.stderr;
    throw classifyHelper(
      callCause(
        call,
        executable,
        { error, status: report.status, signal: report.signal, stderr: output },
        message === null ? describe(String(report.stdout ?? '')) : null,
      ),
      since,
    );
  }
}

/** The Windows folder of a supported host; anything but Windows on x64 refuses. */
export function systemRoot(): string {
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !windows || !isAbsolute(windows))
    throw new Error('unsupported-windows-slot');
  return windows;
}

// The user's security identifier, asked once per process: it cannot change while the process runs.
let user: string | undefined;
export function currentUser(windows: string): string {
  if (user !== undefined) return user;
  const answer = step(
    'owner',
    join(windows, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    quiet(windows),
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(answer)?.[1];
  if (!sid) throw new Error('unknown-owner');
  return (user = sid);
}

interface RefusedFolder {
  readonly folder: string;
  readonly missing: 'create' | 'permissions';
}
// Beside the failure, whose record has a closed form and keeps only what Node and Windows said.
const refusedFolders = new WeakMap<HelperFailureRecord, RefusedFolder>();

/** The new folder that Windows did not let the user create or keep private, and which of the two. */
export const refusedNewFolder = (failure: HelperFailureRecord): RefusedFolder | null =>
  refusedFolders.get(failure) ?? null;

/** A refusal names the folder the user knows, not the staging folder that is gone again. */
function namingNewFolder<T>(folder: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    refuseNetworkDrive(folder);
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EPERM' || code === 'EACCES') {
      // Node made the folder itself. No program ran that a policy could have refused.
      const failure = new HelperFailure({
        outcome: 'helper_start_failed',
        cause: callCause('owner-create', folder, { error }),
        evidence: 'not_queried',
        policy: null,
      });
      refusedFolders.set(failure.record, { folder, missing: 'create' });
      throw failure;
    }
    // Only an answer of icacls is about the folder, not a program that did not start or did not end
    // and not a check that broke off.
    if (error instanceof HelperFailure) {
      const { call, status } = error.record.cause;
      if (status !== null && (call === 'owner-private' || call === 'owner-set'))
        refusedFolders.set(error.record, { folder, missing: 'permissions' });
    }
    throw error;
  }
}

// Publish by leaf name only. Node's rename can replace an existing file on Windows.
function publishFolder(staged: string, folder: string, windows: string): boolean {
  const since = Date.now();
  verifyDirectoryCheck(since);
  const answer = step(
    'owner-check',
    join(windows, 'System32', 'cscript.exe'),
    [
      '//nologo',
      '//E:JScript',
      directoryCheck,
      staged,
      currentUser(windows),
      'publish',
      basename(folder),
    ],
    quiet(windows),
    (output) => folderDiagnosis(output, [folder]),
  );
  if (answer === 'published\r\n') return true;
  if (answer === 'competing\r\n') return false;
  throw new Error('incomplete-folder-publication');
}

// An earlier failure can hide the normal drive check. Only a confirmed share
// changes the diagnosis. A failed probe must leave the original refusal intact.
function networkDrive(folder: string): boolean {
  if (/^\\\\[^\\?:]+\\.+/u.test(folder)) return true;
  try {
    const windows = systemRoot();
    if (storageCheck(folder, 'drive', windows)) return false;
    verifyDirectoryCheck(Date.now());
    return (
      step(
        'owner-check',
        join(windows, 'System32', 'cscript.exe'),
        ['//nologo', '//E:JScript', directoryCheck, folder, 'drive'],
        quiet(windows),
      ) === 'network\r\n'
    );
  } catch {
    return false;
  }
}

export function refuseNetworkDrive(folder: string): void {
  const since = Date.now();
  if (networkDrive(folder))
    throw classifyHelper(
      callCause('owner-check', directoryCheck, { status: 1 }, 'network drive: ' + folder),
      since,
    );
}

// Only a complete private folder becomes visible under its final name.
export function createOwnedFolder(folder: string): void {
  const windows = systemRoot();
  if (existsSync(folder)) return checkOwnedFolder(folder);
  folder = resolve(folder);
  const parent = dirname(folder);
  if (parent === folder) throw new Error('unsupported-windows-slot');
  if (!existsSync(parent)) createOwnedFolder(parent);
  const staged = namingNewFolder(folder, () =>
    mkdtempSync(join(canonicalFolder(parent), '.temrax-')),
  );
  const fresh = lstatSync(staged, { bigint: true });
  const unchanged = (path: string) => {
    const now = lstatSync(path, { bigint: true });
    return now.isDirectory() && now.dev === fresh.dev && now.ino === fresh.ino;
  };
  const checkStaged = () => {
    if (!unchanged(staged) || canonicalFolder(staged) !== staged)
      throw new Error('redirected-slot');
  };
  let published = false;
  try {
    const icacls = (...args: readonly string[]) =>
      namingNewFolder(folder, () =>
        step(
          'owner-private',
          join(windows, 'System32', 'icacls.exe'),
          [staged, ...args],
          quiet(windows),
        ),
      );
    checkStaged();
    // New directories under a shared temp root can carry explicit copies of parent grants.
    // Normalize only our empty staging directory before removing inherited grants.
    icacls('/reset');
    checkStaged();
    icacls('/inheritance:r', '/grant:r', '*' + currentUser(windows) + ':(OI)(CI)F');
    checkStaged();
    // Setting an owner needs full control, and the parent may give less. Here the user has it, and
    // nobody else has any right, so the folder is not open to others while its owner changes.
    namingNewFolder(folder, () => ownFolder(staged));
    checkStaged();
    published = publishFolder(staged, folder, windows);
    if (!published) return checkOwnedFolder(folder);
    if (!unchanged(folder)) throw new Error('redirected-slot');
  } finally {
    if (!published) {
      try {
        if (unchanged(staged)) rmdirSync(staged);
      } catch {
        // Leave a changed or nonempty folder alone. Preserve the original failure.
      }
    }
  }
}

/**
 * Makes the user the owner of a folder this process just created. An elevated process gives new
 * folders to the administrators group; the store's check accepts only the user as owner. Setting
 * oneself as owner needs no privilege.
 */
export function ownFolder(folder: string): void {
  const windows = systemRoot();
  if (storageCheck(folder, 'owner', windows)) return;
  step(
    'owner-set',
    join(windows, 'System32', 'icacls.exe'),
    [folder, '/setowner', '*' + currentUser(windows)],
    quiet(windows),
  );
}

function canonicalFolder(folder: string): string {
  if (!isAbsolute(folder)) throw new Error('unsupported-windows-slot');
  folder = resolve(folder);
  if (realpathSync.native(folder).toLowerCase() !== folder.toLowerCase())
    throw new Error('redirected-slot');
  return folder;
}

/**
 * Refuses a folder under another path name (a link, a junction, a short name) and one that is not
 * owned by the user or that anyone but the user, the system and administrators may write. Job
 * directories and the helper store's folders are checked alike.
 */
export function checkOwnedFolder(folder: string): void {
  checkOwnedFolders([folder]);
}

function verifyDirectoryCheck(since: number): void {
  try {
    if (!lstatSync(directoryCheck).isFile()) throw new Error('storage-check-changed');
    const scriptBytes = readFileSync(directoryCheck);
    if (createHash('sha256').update(scriptBytes).digest('hex') !== DIRECTORY_CHECK_DIGEST)
      throw new Error('storage-check-changed');
  } catch (error) {
    throw classifyHelper(
      callCause(
        'owner-check',
        directoryCheck,
        { error },
        error instanceof Error && error.message === 'storage-check-changed'
          ? 'storage-check-changed'
          : null,
      ),
      since,
    );
  }
}
const refusedFolder = (folder: string) =>
  'not owned by the user alone, or writable by others: ' + folder;

function folderDiagnosis(output: string, paths: readonly string[]): string | null {
  const match = /^(refused|network) ([1-9][0-9]*)\r\n$/.exec(output);
  if (!match) return null;
  const path = paths[Number(match[2]) - 1];
  if (path === undefined) return null;
  return match[1] === 'network' ? 'network drive: ' + path : refusedFolder(path);
}

/**
 * Refuses unless every one of the existing `folders` passes `checkOwnedFolder`. For questions of
 * one moment only: the bootstrap script answers them all in one process, and nothing is kept. The
 * command's storage reader already shares its process and answers each request on its own.
 */
export function checkOwnedFolders(folders: readonly string[]): void {
  const windows = systemRoot();
  const paths = folders.map(canonicalFolder);
  for (const [index, folder] of paths.entries()) {
    const detail = refusedFolder(folder);
    const since = Date.now();
    const allowed = storageCheck(folder, 'check', windows);
    if (allowed === true) continue;
    if (allowed === false) refuseNetworkDrive(folder);
    if (allowed === false || index !== 0)
      throw classifyHelper(callCause('owner-check', directoryCheck, { status: 1 }, detail), since);

    verifyDirectoryCheck(since);

    const answer = step(
      'owner-check',
      join(windows, 'System32', 'cscript.exe'),
      ['//nologo', '//E:JScript', directoryCheck, folder, currentUser(windows), ...paths.slice(1)],
      quiet(windows),
      (output) => (output === '' ? detail : folderDiagnosis(output, paths)),
    );
    if (answer !== `checked ${folders.length}\r\n`)
      throw classifyHelper(
        callCause('owner-check', directoryCheck, { status: 0 }, 'incomplete folder check'),
        since,
      );
    return;
  }
}

// Whether Windows gives the folders of this process to another owner, as it does when elevated.
// Learned from the first one. It only decides what is tried first, never what passes.
let foreignOwner = false;

/**
 * Whether `error` is the checker's refusal of exactly this folder, after all asked before it passed.
 * A path too long to stand whole in the message is no match.
 */
const isRefusalOf = (folder: string, error: unknown): boolean =>
  error instanceof HelperFailure &&
  error.record.cause.status === 1 &&
  error.record.cause.detail === refusedFolder(canonicalFolder(folder));

/**
 * Checks a folder this process has just created, together with the folders `above` it. One that
 * Windows gave to the administrators group is made the user's own and asked about again, but only
 * once the folders above it have passed: below a folder others may write, nothing is changed.
 */
export function checkCreatedFolder(created: string, above: readonly string[]): void {
  const folders = [...above, created];
  if (foreignOwner) checkOwnedFolders(above);
  else
    try {
      return checkOwnedFolders(folders);
    } catch (error) {
      // Only a refusal of the new folder can be cured by its owner. Any other failure stays.
      if (!isRefusalOf(created, error)) throw error;
    }
  ownFolder(created);
  checkOwnedFolders(folders);
  foreignOwner = true;
}

/**
 * Whether this process runs elevated, from the mandatory label `whoami` reports: `elevated`
 * (high or system integrity), `not_elevated` (medium or low) or `unknown`. Read only.
 */
export function processElevation(): 'elevated' | 'not_elevated' | 'unknown' {
  try {
    const windows = systemRoot();
    const groups = execFileSync(
      join(windows, 'System32', 'whoami.exe'),
      ['/groups', '/fo', 'csv', '/nh'],
      { env: { SystemRoot: windows }, encoding: 'utf8', windowsHide: true, timeout: 15000 },
    );
    const labels = new Set(groups.match(/S-1-16-[0-9]+/gu) ?? []);
    if (labels.size !== 1) return 'unknown';
    const [label] = labels;
    if (label === 'S-1-16-12288' || label === 'S-1-16-16384') return 'elevated';
    if (label === 'S-1-16-8192' || label === 'S-1-16-4096') return 'not_elevated';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
