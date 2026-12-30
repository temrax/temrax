// The Windows supervisor's folders: job directories and the helper store's folders are created
// private to the user and checked alike before use (record 0009 decision 11).
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callCause, classifyHelper } from '../helper.ts';
import { storageCheck } from './storage-reader.ts';

const directoryCheck = fileURLToPath(import.meta.resolve('#windows-storage'));
const DIRECTORY_CHECK_DIGEST = '1f74d22d8ddf0b82a86edb5080ca6d734bd8ac7deacd18efb75bdbf87da608c0';
// System tools run with only SystemRoot so shell keys never reach ACL or user-SID children.
const quiet = (windows: string) =>
  ({ env: { SystemRoot: windows }, windowsHide: true, timeout: 15000 }) as const;

/**
 * One provisioning step. A failure keeps what Node reported and is classified as a helper failure;
 * a step that failed without a word of its own is described by `silent`, when given.
 */
export function step(
  call: string,
  executable: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
  silent: string | null = null,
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
    const said = callCause(call, executable, { stderr: output }).detail;
    throw classifyHelper(
      callCause(
        call,
        executable,
        { error, status: report.status, signal: report.signal, stderr: output },
        said === null ? silent : null,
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

/**
 * Creates a missing folder so that only the user may write it: the first folder created gets an
 * access list of its own with only the user (an existing folder keeps its list and is checked).
 */
export function createOwnedFolder(folder: string): void {
  const created = mkdirSync(folder, { recursive: true });
  if (created === undefined) return;
  ownFolder(created);
  const windows = systemRoot();
  step(
    'owner-private',
    join(windows, 'System32', 'icacls.exe'),
    [created, '/inheritance:r', '/grant:r', '*' + currentUser(windows) + ':(OI)(CI)F'],
    quiet(windows),
  );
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

// Only the bootstrap script shares a process across the three existing folders. The command's
// storage reader already shares its process and must answer each request independently.
export function checkOwnedFolders(
  folders: readonly [string] | readonly [string, string, string],
): void {
  const windows = systemRoot();
  for (const [index, path] of folders.entries()) {
    const folder = canonicalFolder(path);
    const detail = 'not owned by the user alone, or writable by others: ' + folder;
    const since = Date.now();
    const allowed = storageCheck(folder, 'check', windows);
    if (allowed === true) continue;
    if (allowed === false || index !== 0)
      throw classifyHelper(callCause('owner-check', directoryCheck, { status: 1 }, detail), since);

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

    const answer = step(
      'owner-check',
      join(windows, 'System32', 'cscript.exe'),
      [
        '//nologo',
        '//E:JScript',
        directoryCheck,
        folder,
        currentUser(windows),
        ...folders.slice(1).map(canonicalFolder),
      ],
      quiet(windows),
      detail,
    );
    if (folders.length === 3 && answer !== 'checked 3\r\n')
      throw classifyHelper(
        callCause('owner-check', directoryCheck, { status: 0 }, 'incomplete folder check'),
        since,
      );
    return;
  }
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
