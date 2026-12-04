import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import type { ExecFileSyncOptions } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { provisionHelper } from '../artifact.ts';
import type { HelperArtifact, HelperBuilder } from '../artifact.ts';
import { callCause, classifyHelper } from '../helper.ts';
import { keeperSource } from './keeper.ts';
import { win32Source } from './win32.ts';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const directoryCheck = fileURLToPath(import.meta.resolve('#windows-storage'));
const source = win32Source + keeperSource;
const flags = [
  '/nologo',
  '/noconfig',
  '/target:exe',
  '/platform:x64',
  '/reference:System.dll',
  '/reference:System.Core.dll',
];
const quiet = { windowsHide: true, timeout: 15000 } as const;

// One build step. A failure keeps what Node reported and is classified as a helper failure; a
// step that failed without a word of its own is described by `silent`, when given.
function step(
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

function systemRoot(): string {
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || process.arch !== 'x64' || !windows || !isAbsolute(windows))
    throw new Error('unsupported-windows-slot');
  return windows;
}

// The user's security identifier, asked once per process: it cannot change while the process runs.
let user: string | undefined;
function currentUser(windows: string): string {
  if (user !== undefined) return user;
  const answer = step(
    'owner',
    join(windows, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    quiet,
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
    quiet,
  );
}

/**
 * Makes the user the owner of a folder this process just created. An elevated process gives new
 * folders to the administrators group; the store's check accepts only the user as owner. Setting
 * oneself as owner needs no privilege.
 */
export function ownFolder(folder: string): void {
  const windows = systemRoot();
  step(
    'owner-set',
    join(windows, 'System32', 'icacls.exe'),
    [folder, '/setowner', '*' + currentUser(windows)],
    quiet,
  );
}

/**
 * Refuses a folder under another path name (a link, a junction, a short name) and one that is not
 * owned by the user or that anyone but the user, the system and administrators may write. Job
 * directories and the helper store's folders are checked alike.
 */
export function checkOwnedFolder(folder: string): void {
  const windows = systemRoot();
  if (!isAbsolute(folder)) throw new Error('unsupported-windows-slot');
  folder = resolve(folder);
  if (realpathSync.native(folder).toLowerCase() !== folder.toLowerCase())
    throw new Error('redirected-slot');
  // The check answers only with its exit status; a refusal names the folder it refused.
  step(
    'owner-check',
    join(windows, 'System32', 'cscript.exe'),
    ['//nologo', '//E:JScript', directoryCheck, folder, currentUser(windows)],
    quiet,
    'not owned by the user alone, or writable by others: ' + folder,
  );
}

/**
 * Whether this process runs elevated, from the mandatory label `whoami` reports: `elevated`
 * (high or system integrity), `not_elevated` (medium or low) or `unknown`. Read only.
 */
export function processElevation(): 'elevated' | 'not_elevated' | 'unknown' {
  try {
    const groups = execFileSync(
      join(systemRoot(), 'System32', 'whoami.exe'),
      ['/groups', '/fo', 'csv', '/nh'],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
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

// The compiler's identity: its path, the digest of its bytes and its modification time. The digest
// is read again whenever the file's size, time or file ID changes.
let compilerDigest: { stamp: string; sha256: string } | undefined;
function compilerOf(windows: string): { compiler: string; identity: string } {
  const compiler = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const stat = statSync(compiler, { bigint: true });
  const stamp = [compiler, stat.size, stat.mtimeNs, stat.ino].join('|');
  if (compilerDigest?.stamp !== stamp)
    compilerDigest = { stamp, sha256: digest(readFileSync(compiler)) };
  return {
    compiler,
    identity: JSON.stringify([
      source,
      compiler,
      compilerDigest.sha256,
      stat.mtimeNs.toString(),
      flags,
    ]),
  };
}

/** The Windows helper (`keeper.exe`), built from its embedded source with the inbox C# compiler. */
export const windowsBuilder: HelperBuilder = {
  variant: 'win32-x64',
  executable: 'keeper.exe',
  identity: () => compilerOf(systemRoot()).identity,
  createFolder: createOwnedFolder,
  ownFolder,
  checkFolder: checkOwnedFolder,
  build(temporary) {
    const { compiler } = compilerOf(systemRoot());
    const input = join(temporary, 'keeper.cs');
    const output = join(temporary, 'keeper.exe');
    writeFileSync(input, source, { flag: 'wx' });
    step('compile', compiler, [...flags, '/out:' + output, input], {
      ...quiet,
      cwd: temporary,
      env: { ...process.env, TEMP: temporary, TMP: temporary },
    });
    return output;
  },
  verify(file) {
    // The built helper answers its `birth` verb for this process before it is published.
    const since = Date.now();
    const result = spawnSync(file, ['birth', String(process.pid)], {
      windowsHide: true,
      timeout: 5000,
      encoding: 'utf8',
    });
    if (result.error !== undefined || result.status !== 0)
      throw classifyHelper(callCause('verify', file, result), since);
    if (!/^[1-9]\d{16,17}$/.test(result.stdout))
      throw classifyHelper(callCause('verify', file, result, 'unreadable-answer'), since);
  },
};

/** The current helper version for this user, provisioned in the helper store. */
export function provision(): HelperArtifact {
  systemRoot();
  return provisionHelper(windowsBuilder);
}

/**
 * Checks the job directory `slot` (as before) and returns the current helper version's executable
 * from the helper store; nothing is built into the job directory.
 */
export function prepare(slot: string): string {
  return prepareArtifact(slot).path;
}

/** As `prepare`, with the version's digest and key. */
export function prepareArtifact(slot: string): HelperArtifact {
  if (!isAbsolute(slot)) throw new Error('unsupported-windows-slot');
  checkOwnedFolder(slot);
  return provision();
}
