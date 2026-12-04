// Injected failures of process creation for the helper tests: the replaced functions see the
// original and the call, and everything is restored when the body ends.
import childProcess from 'node:child_process';
import { statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

type Original = (...args: never[]) => unknown;
export interface Replacements {
  readonly execFileSync?: (original: Original, file: string, ...rest: unknown[]) => unknown;
  readonly spawnSync?: (original: Original, file: string, ...rest: unknown[]) => unknown;
  readonly spawn?: (original: Original, file: string, ...rest: unknown[]) => unknown;
}

export async function injected<T>(replace: Replacements, body: () => Promise<T> | T): Promise<T> {
  const saved = {
    execFileSync: childProcess.execFileSync,
    spawnSync: childProcess.spawnSync,
    spawn: childProcess.spawn,
  };
  const target = childProcess as unknown as Record<string, unknown>;
  for (const name of ['execFileSync', 'spawnSync', 'spawn'] as const) {
    const replacement = replace[name];
    if (replacement !== undefined)
      target[name] = (file: string, ...rest: unknown[]) =>
        replacement(saved[name] as unknown as Original, file, ...rest);
  }
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    Object.assign(target, saved);
    syncBuiltinESMExports();
  }
}

/** What Node reports when Windows refuses to create the process (libuv maps it to `UNKNOWN`). */
export function refusal(file: string, code = 'UNKNOWN', errno = -4094): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawnSync ${file} ${code}`), {
    code,
    errno,
    syscall: `spawnSync ${file}`,
  });
}

/** A `spawnSync` result for a call whose process was never created. */
export function refusedSync(file: string, code = 'UNKNOWN', errno = -4094) {
  return {
    pid: 0,
    output: [null, '', ''],
    stdout: '',
    stderr: '',
    status: null,
    signal: null,
    error: refusal(file, code, errno),
  };
}

/**
 * The NT device path of an existing drive path, as Code Integrity records name files: the
 * `\Device\HarddiskVolume<n>` the operating system shows holding the same file.
 */
export function devicePath(file: string): string {
  const own = statSync(file, { bigint: true });
  for (let n = 1; n <= 64; n++) {
    const device = `\\Device\\HarddiskVolume${n}${file.slice(2)}`;
    try {
      const named = statSync('\\\\?\\GLOBALROOT' + device, { bigint: true });
      if (named.dev === own.dev && named.ino === own.ino) return device;
    } catch {
      // Another volume, or none with that number.
    }
  }
  throw new Error('no device path found for the test file');
}

/** One invented 3077 record naming `file` (an existing drive path) with its whole-file SHA-256. */
export function blockRecord(file: string, flatSha256: string, time: string, record = 9): string {
  return (
    `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System>` +
    `<Provider Name='Microsoft-Windows-CodeIntegrity'/><EventID>3077</EventID>` +
    `<TimeCreated SystemTime='${time}'/><EventRecordID>${record}</EventRecordID>` +
    `<Channel>Microsoft-Windows-CodeIntegrity/Operational</Channel></System><EventData>` +
    `<Data Name='File Name'>${devicePath(file)}</Data>` +
    `<Data Name='Status'>0xc0e90002</Data><Data Name='SHA256 Flat Hash'>${flatSha256}</Data>` +
    `<Data Name='PolicyName'>FixturePolicy</Data><Data Name='PolicyGUID'>{fixture-guid}</Data>` +
    `</EventData></Event>`
  );
}
