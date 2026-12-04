import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { ExecFileSyncOptions } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

// One build step. A failure keeps what Node reported and is classified as a helper failure.
function step(
  call: string,
  executable: string,
  args: readonly string[],
  options: ExecFileSyncOptions,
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
    throw classifyHelper(
      callCause(call, executable, {
        error,
        status: report.status,
        signal: report.signal,
        stderr: message === null ? report.stdout : report.stderr,
      }),
      since,
    );
  }
}

// The build folder of the helper for this source, compiler and flags below `slot`.
function cacheOf(slot: string, windows: string): { compiler: string; cache: string } {
  const compiler = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const version = statSync(compiler, { bigint: true }).mtimeNs.toString();
  const cache = join(
    slot,
    'compiler-' +
      digest(JSON.stringify([source, compiler, digest(readFileSync(compiler)), version, flags])),
  );
  return { compiler, cache };
}

function verified(cache: string): string {
  if (!lstatSync(cache).isDirectory()) throw new Error('invalid-compiler-cache');
  const exe = join(cache, 'keeper.exe');
  const sum = join(cache, 'sha256');
  if (
    !lstatSync(exe).isFile() ||
    !lstatSync(sum).isFile() ||
    digest(readFileSync(exe)) !== readFileSync(sum, 'utf8')
  ) {
    throw new Error('invalid-compiler-cache');
  }
  return exe;
}

/**
 * The helper already built below `slot` for this source and compiler, or `undefined` when none is
 * there or it does not match its recorded digest. Builds and writes nothing.
 */
export function builtHelper(slot: string): string | undefined {
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || !isAbsolute(slot) || !windows || !isAbsolute(windows))
    return undefined;
  try {
    return verified(cacheOf(resolve(slot), windows).cache);
  } catch {
    return undefined;
  }
}

export function prepare(slot: string) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !isAbsolute(slot)) {
    throw new Error('unsupported-windows-slot');
  }
  slot = resolve(slot);
  if (realpathSync.native(slot).toLowerCase() !== slot.toLowerCase())
    throw new Error('redirected-slot');
  const windows = process.env.SystemRoot;
  if (!windows || !isAbsolute(windows)) throw new Error('unsupported-windows-slot');
  const quiet = { windowsHide: true, timeout: 15000 } as const;
  const user = step(
    'owner',
    join(windows, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    quiet,
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(user)?.[1];
  if (!sid) throw new Error('unknown-owner');
  step(
    'owner-check',
    join(windows, 'System32', 'cscript.exe'),
    ['//nologo', '//E:JScript', directoryCheck, slot, sid],
    quiet,
  );
  const { compiler, cache } = cacheOf(slot, windows);
  try {
    return verified(cache);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = mkdtempSync(join(slot, 'build-'));
  try {
    const input = join(temp, 'keeper.cs');
    const output = join(temp, 'keeper.exe');
    writeFileSync(input, source, { flag: 'wx' });
    step('compile', compiler, [...flags, '/out:' + output, input], {
      ...quiet,
      cwd: temp,
      env: { ...process.env, TEMP: temp, TMP: temp },
    });
    writeFileSync(join(temp, 'sha256'), digest(readFileSync(output)), { flag: 'wx' });
    try {
      renameSync(temp, cache);
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
    }
    const exe = verified(cache);
    rmSync(temp, { recursive: true, force: true });
    return exe;
  } catch (error) {
    // A cleanup that fails too never replaces the build's own failure.
    try {
      rmSync(temp, { recursive: true, force: true });
    } catch {
      // The temporary folder stays; the build's failure is the cause.
    }
    throw error;
  }
}
