// The guard of tests that build or start a helper or compile a toy executable. On a Windows host
// whose Smart App Control is in enforce mode, every freshly built unsigned executable is blocked,
// each block with a notice to the user. Such tests are skipped there, with the reason below, and
// run in CI. `TEMRAX_HOST_HELPER_TESTS=1` runs them anyway, for an evidence run announced to the
// host's owner. Anything but Windows, or any other answer of the registry, runs the tests.
//
// A support module never registers a test case, so a test file asks for the skip itself:
// `test(name, helperOptions(), run)`.
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { win32 } from 'node:path';
import type { TestOptions } from 'node:test';

/** The registry key and value that hold the Smart App Control state; `1` is enforce mode. */
export const POLICY_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy';
export const POLICY_VALUE = 'VerifiedAndReputablePolicyState';
export const OPT_IN_VARIABLE = 'TEMRAX_HOST_HELPER_TESTS';
export const SKIP_REASON =
  'Smart App Control enforce mode: runs in CI (set TEMRAX_HOST_HELPER_TESTS=1 for an announced evidence run)';

/** What a run of `reg.exe` gave, as far as the detector reads it. */
export interface RegistryAnswer {
  readonly status: number | null;
  readonly stdout: string;
}
export type RegistryReader = () => RegistryAnswer;
type Spawner = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; windowsHide: true; timeout: number },
) => { status: number | null; stdout: unknown };

/**
 * Asks `reg.exe` by its absolute path with a fixed argument list: no shell, no PowerShell, no WMI.
 * Any failure is an answer of its own, never an exception.
 */
export function readRegistry(
  systemRoot: string | undefined,
  spawner: Spawner = spawnSync,
): RegistryAnswer {
  if (systemRoot === undefined || systemRoot === '') return { status: null, stdout: '' };
  const answer = spawner(
    win32.join(systemRoot, 'System32', 'reg.exe'),
    ['query', POLICY_KEY, '/v', POLICY_VALUE],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
  );
  return { status: answer.status, stdout: typeof answer.stdout === 'string' ? answer.stdout : '' };
}

// `reg query` prints `    <name>    REG_DWORD    0x1`; the type name is not translated.
const DWORD_LINE = new RegExp(`^\\s*${POLICY_VALUE}\\s+REG_DWORD\\s+0x([0-9a-f]+)\\s*$`, 'imu');

/** True only when the registry answers with the number value exactly `1`. */
export function isEnforceMode(answer: RegistryAnswer): boolean {
  if (answer.status !== 0) return false;
  const digits = DWORD_LINE.exec(answer.stdout)?.[1];
  return digits !== undefined && BigInt('0x' + digits) === 1n;
}

export interface HostFacts {
  readonly platform: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly read: RegistryReader;
}

/**
 * The reason to skip helper-building tests on a host, or `false` when they run. The registry is
 * asked only on Windows and only without the opt-in.
 */
export function skipReason(host: HostFacts): string | false {
  if (host.platform !== 'win32') return false;
  if (host.environment[OPT_IN_VARIABLE] === '1') return false;
  return isEnforceMode(host.read()) ? SKIP_REASON : false;
}

/** The answer for `host`, asked once. */
export function askedOnce(host: HostFacts): () => string | false {
  let answer: string | false | undefined;
  return () => (answer ??= skipReason(host));
}

/** The reason to skip on the host this process runs on, or `false`; the registry is read once. */
export const hostSkipReason = askedOnce({
  platform: process.platform,
  environment: process.env,
  read: () => readRegistry(process.env.SystemRoot),
});

/** A skip the test names itself stays; otherwise the host's reason applies. */
export function withHostSkip(options: TestOptions, reason: string | false): TestOptions {
  return { ...options, skip: options.skip ? options.skip : reason };
}

/** Options of a test that builds or starts a helper or compiles a toy executable. */
export function helperOptions(options: TestOptions = {}): TestOptions {
  return withHostSkip(options, hostSkipReason());
}

const COMPILER = /(?:^|[\\/])csc\.exe$/iu;
const COMPILER_STARTS = ['spawn', 'spawnSync', 'execFile', 'execFileSync'] as const;
type Starts = Record<(typeof COMPILER_STARTS)[number], (...args: never[]) => unknown>;

/**
 * Makes every start of the .NET compiler through `target` fail with `reason` before a process is
 * made, the one step that gives a fresh unsigned executable. A test that reached a build without
 * the skip of `helperOptions` fails loudly here instead of making the host block it.
 */
export function refuseCompilerStarts(target: Starts, reason: string): void {
  for (const name of COMPILER_STARTS) {
    const original = target[name] as (...args: unknown[]) => unknown;
    target[name] = function refusing(this: unknown, file: unknown, ...rest: unknown[]) {
      if (typeof file === 'string' && COMPILER.test(file))
        throw new Error(
          `${name} of the compiler refused: ${reason}; the test needs helperOptions()`,
        );
      return Reflect.apply(original, this, [file, ...rest]);
    } as never;
  }
}

/** Support code that builds an executable asks first. */
export function assertMayBuildExecutables(what: string): void {
  const reason = hostSkipReason();
  if (reason !== false)
    throw new Error(`${what} refused: ${reason}; the test needs helperOptions()`);
}

/** On a host that skips helper-building tests, the compiler cannot be started by mistake. */
export function guardCompilerOnHost(): void {
  const reason = hostSkipReason();
  if (reason === false) return;
  refuseCompilerStarts(childProcess as unknown as Starts, reason);
  syncBuiltinESMExports();
}
