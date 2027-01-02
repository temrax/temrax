// Read-only staleness proof for unconfirmed verify job directories (`jobs.verify`).
// Never terminates a process and never modifies or deletes any folder or record file.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { provisionCurrentHelper } from '@temrax/supervisor/host';
import type { IdentityProbe, IdentityState, ProcessIdentity } from '@temrax/supervisor/host';
import type { JobDirectoryReport } from './job-directories.ts';

export type StaleJobProof = 'rebooted' | 'process_ended';
export type VerifyUnconfirmedAdvice = 'unreadable' | 'restart' | 'blocked';
export type WindowsJobObjectState = 'empty' | 'active' | 'unknown';

export interface StaleJobProbes {
  readonly identityState: (identity: ProcessIdentity) => IdentityState;
  /** Current boot UUID on Linux/macOS, or null when unavailable. */
  readonly currentBootId: () => string | null;
  /** Estimated host boot epoch milliseconds on Windows, or null when unavailable. */
  readonly windowsBootTimeMs: () => number | null;
  /** Read-only `JOB_OBJECT_QUERY` check for `Global\\Temrax.Job.<token>`. Never terminates. */
  readonly windowsJobObjectState: (token: string) => WindowsJobObjectState;
}

export interface StaleVerifyJobInput {
  readonly jobDirectory: string;
  readonly records: string;
  readonly report: JobDirectoryReport;
  readonly platform: NodeJS.Platform;
}

// Conservative margin against sub-second rounding or minor wall-clock adjustments on Windows.
export const WINDOWS_BOOT_MARGIN_MS = 60_000;
const WINDOWS_EPOCH_TICKS = 116_444_736_000_000_000n;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const OWN_FOLDER = /^[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/u;
const WINDOWS_CREATED = /^[1-9][0-9]{16,17}$/u;
const LINUX_CREATED = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[0-9]{1,20}$/u;
const DARWIN_COUNTER = /^[1-9][0-9]{0,19}$/u;
const POSITIVE_INT = /^[1-9][0-9]{0,9}$/u;
const JOB_QUERY_TIMEOUT_MS = 15_000;

// Reasons whose generation records remain structurally intact enough to judge process liveness.
// Corrupt/unclear states (`record-unreadable`, `identity-mismatch`, `witness-lost`) are
// intentionally excluded and stay blocked. Windows `helper-failed` with a known generation is
// handled separately via the strict read-only reboot proof below (never same-boot).
const STALE_ELIGIBLE_REASONS = new Set([
  'launch-undecided',
  'keeper-lost',
  'artifact-unavailable',
  'pipe-read-failed',
  'writer-outstanding',
  'cleanup-pending',
  'seal-failed',
]);

/** Whether a restart can clear this `jobs.verify` reason in `temrax doctor` today. */
export function isRebootClearableVerifyReason(
  reason: string | null,
  platform: NodeJS.Platform,
): boolean {
  if (reason === null) return false;
  if (STALE_ELIGIBLE_REASONS.has(reason)) return true;
  return platform === 'win32' && reason === 'helper-failed';
}

// Read-only Windows Job Object query (`JOB_OBJECT_QUERY = 4`). Exit 0: job absent (`ERROR_FILE_NOT_FOUND`)
// or zero active processes; exit 1: at least one active process; exit 4: query error / unknown.
const WINDOWS_JOB_QUERY = [
  'import ctypes, sys',
  'k = ctypes.WinDLL("kernel32", use_last_error=True)',
  'k.OpenJobObjectW.restype = ctypes.c_void_p',
  'k.OpenJobObjectW.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_wchar_p]',
  'k.QueryInformationJobObject.restype = ctypes.c_int',
  'k.QueryInformationJobObject.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p]',
  'k.CloseHandle.argtypes = [ctypes.c_void_p]',
  'job = k.OpenJobObjectW(4, 0, sys.argv[1])',
  'if not job: sys.exit(0 if ctypes.get_last_error() == 2 else 4)',
  'class Counts(ctypes.Structure):',
  '    _fields_ = [("u", ctypes.c_longlong), ("k", ctypes.c_longlong), ("pu", ctypes.c_longlong), ("pk", ctypes.c_longlong), ("f", ctypes.c_uint32), ("t", ctypes.c_uint32), ("a", ctypes.c_uint32), ("x", ctypes.c_uint32)]',
  'c = Counts()',
  'ok = k.QueryInformationJobObject(ctypes.c_void_p(job), 1, ctypes.byref(c), ctypes.sizeof(c), None)',
  'k.CloseHandle(ctypes.c_void_p(job))',
  'sys.exit(4 if not ok else (0 if c.a == 0 else 1))',
].join('\n');

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

function readRegularFile(path: string): string | undefined {
  try {
    if (!lstatSync(path).isFile()) throw new Error('not-regular-file');
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (absent(error)) return undefined;
    throw error;
  }
}

function validCreated(platform: NodeJS.Platform, created: string): boolean {
  if (platform === 'win32') return WINDOWS_CREATED.test(created);
  if (platform === 'linux') return LINUX_CREATED.test(created);
  if (platform === 'darwin') {
    const [boot, counter, ...extra] = created.split(':');
    return (
      extra.length === 0 &&
      UUID.test(boot ?? '') &&
      DARWIN_COUNTER.test(counter ?? '') &&
      BigInt(counter!) <= 0xffffffffffffffffn
    );
  }
  return false;
}

function validPid(platform: NodeJS.Platform, pid: number): boolean {
  const max = platform === 'darwin' ? 0x7fffffff : 0xffffffff;
  return Number.isSafeInteger(pid) && pid > 0 && pid <= max;
}

function parseIdentity(
  platform: NodeJS.Platform,
  pid: unknown,
  created: unknown,
): ProcessIdentity | null {
  if (typeof pid !== 'number' || typeof created !== 'string') return null;
  return validPid(platform, pid) && validCreated(platform, created) ? { pid, created } : null;
}

function parseIdentityLines(
  platform: NodeJS.Platform,
  lines: readonly string[],
  expectedToken: string,
): ProcessIdentity | null {
  if (lines.length !== 3 || lines[0] !== expectedToken || !POSITIVE_INT.test(lines[1] ?? ''))
    return null;
  return parseIdentity(platform, Number(lines[1]), lines[2]);
}

export function windowsFiletimeToMs(created: string): number | null {
  if (!WINDOWS_CREATED.test(created)) return null;
  const ticks = BigInt(created) - WINDOWS_EPOCH_TICKS;
  if (ticks < 0n) return null;
  const ms = Number(ticks / 10_000n);
  return Number.isSafeInteger(ms) ? ms : null;
}

function bootIdOf(created: string): string | null {
  const colon = created.indexOf(':');
  if (colon < 0) return null;
  const boot = created.slice(0, colon);
  return UUID.test(boot) ? boot : null;
}

interface ParsedGeneration {
  readonly token: string;
  readonly requestMtimeMs: number;
  readonly hasIntent: boolean;
  readonly parent: ProcessIdentity;
  readonly keeper: ProcessIdentity | 'retired' | null;
  readonly root: ProcessIdentity | null;
  readonly starter: ProcessIdentity | null;
}

function readGeneration(
  records: string,
  generation: number,
  jobDirectory: string,
  platform: NodeJS.Platform,
): ParsedGeneration | null {
  try {
    const folder = join(records, `generation-${generation}`);
    if (!lstatSync(folder).isDirectory()) return null;
    const requestPath = join(folder, 'request');
    const requestStat = lstatSync(requestPath);
    if (!requestStat.isFile() || !Number.isFinite(requestStat.mtimeMs)) return null;
    const requestMtimeMs = requestStat.mtimeMs;
    const rawRequest = readFileSync(requestPath, 'utf8');

    let token: string;
    let parent: ProcessIdentity | null;
    if (platform === 'win32') {
      const parts = rawRequest.split('\n');
      if (
        parts.length !== 5 ||
        !UUID.test(parts[0] ?? '') ||
        !UUID.test(parts[1] ?? '') ||
        !parts[2] ||
        !POSITIVE_INT.test(parts[3] ?? '')
      )
        return null;
      token = parts[1]!;
      parent = parseIdentity(platform, Number(parts[3]), parts[4]);
    } else {
      const parsed = JSON.parse(rawRequest) as {
        id?: unknown;
        token?: unknown;
        command?: unknown;
        parent?: { pid?: unknown; created?: unknown };
      };
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.id !== 'string' ||
        !UUID.test(parsed.id) ||
        typeof parsed.token !== 'string' ||
        !UUID.test(parsed.token) ||
        typeof parsed.command !== 'string' ||
        !parsed.parent ||
        typeof parsed.parent !== 'object'
      )
        return null;
      token = parsed.token;
      parent = parseIdentity(platform, parsed.parent.pid, parsed.parent.created);
    }
    if (parent === null) return null;

    let keeper: ProcessIdentity | 'retired' | null = null;
    const rawKeeper = readRegularFile(join(folder, 'keeper'));
    if (rawKeeper !== undefined) {
      const lines = rawKeeper.split('\n');
      if (lines.length === 2 && lines[0] === token && lines[1] === 'retired') keeper = 'retired';
      else {
        keeper = parseIdentityLines(platform, lines, token);
        if (keeper === null) return null;
      }
    }

    let hasIntent = false;
    if (platform === 'win32') {
      const rawIntent = readRegularFile(join(folder, 'intent'));
      if (rawIntent !== undefined) {
        if (rawIntent !== `${token}\nlaunch`) return null;
        hasIntent = true;
      }
    }

    let root: ProcessIdentity | null = null;
    const rawRoot = readRegularFile(join(folder, 'root'));
    if (rawRoot !== undefined) {
      if (keeper === null || keeper === 'retired') return null;
      root = parseIdentityLines(platform, rawRoot.split('\n'), token);
      if (root === null) return null;
    }

    let starter: ProcessIdentity | null = null;
    const runFolder = dirname(jobDirectory);
    if (OWN_FOLDER.test(basename(runFolder))) {
      const rawStarter = readRegularFile(join(runFolder, 'starter'));
      if (rawStarter !== undefined) {
        const note = JSON.parse(rawStarter) as Record<string, unknown>;
        if (typeof note !== 'object' || note === null || Object.keys(note).length !== 2)
          return null;
        starter = parseIdentity(platform, note['pid'], note['created']);
        if (starter === null) return null;
      }
    }

    return { token, requestMtimeMs, hasIntent, parent, keeper, root, starter };
  } catch {
    return null;
  }
}

/**
 * Checks Windows supervisor record invariants (`inspectWith` / `confirmed` in windows/index.ts)
 * for `helper-failed`, where `inspectRecorded` may have stopped before `inspectWith` ran.
 */
function windowsRecordsConsistent(folder: string, parsed: ParsedGeneration): boolean {
  try {
    if (parsed.root !== null && !parsed.hasIntent) return false;
    const rawReadError = readRegularFile(join(folder, 'read-error'));
    if (rawReadError !== undefined) {
      const lines = rawReadError.split('\n');
      if (lines.length !== 2 || lines[0] !== parsed.token || !/^[0-9]+$/u.test(lines[1] ?? ''))
        return false;
    }
    const rawEmpty = readRegularFile(join(folder, 'empty'));
    if (rawEmpty !== undefined) {
      const lines = rawEmpty.split('\n');
      if (lines.length !== 2 || lines[0] !== parsed.token || lines[1] !== 'zero-members')
        return false;
    }
    const rawReceipt = readRegularFile(join(folder, 'receipt'));
    if (rawReceipt !== undefined) {
      if (!parsed.hasIntent) return false;
      const lines = rawReceipt.split('\n');
      if (lines[0] !== parsed.token) return false;
      if (lines.length === 2 && lines[1] === 'launch-failed' && parsed.root === null) return true;
      const [, state, pid, born, code, output, lost] = lines;
      if (
        lines.length !== 7 ||
        state !== 'confirmed-end' ||
        parsed.root === null ||
        pid !== String(parsed.root.pid) ||
        born !== parsed.root.created ||
        !/^(?:0|[1-9]\d*)$/u.test(code ?? '') ||
        Number(code) > 0xffffffff ||
        (output !== 'complete' && output !== 'incomplete') ||
        !/^(?:0|[1-9]\d*)$/u.test(lost ?? '') ||
        !Number.isSafeInteger(Number(lost)) ||
        (output === 'complete' && lost !== '0')
      )
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Read-only check of whether a Windows supervisor Job Object is absent or holds zero active processes. */
export function queryWindowsJobObject(token: string): WindowsJobObjectState {
  if (process.platform !== 'win32' || !UUID.test(token)) return 'unknown';
  try {
    const helper = provisionCurrentHelper();
    const result = spawnSync(
      helper.path,
      ['-I', '-S', '-B', '-c', WINDOWS_JOB_QUERY, `Global\\Temrax.Job.${token}`],
      { windowsHide: true, timeout: JOB_QUERY_TIMEOUT_MS, encoding: 'utf8' },
    );
    if (result.error !== undefined) return 'unknown';
    if (result.status === 0) return 'empty';
    if (result.status === 1) return 'active';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function defaultStaleJobProbes(
  platform: NodeJS.Platform,
  identity: IdentityProbe,
): StaleJobProbes {
  let cachedBootId: string | null | undefined;
  let cachedBootTimeMs: number | null | undefined;
  return {
    identityState: (target) => identity.state(target),
    currentBootId() {
      if (cachedBootId !== undefined) return cachedBootId;
      try {
        if (platform === 'linux') {
          const text = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
          return (cachedBootId = UUID.test(text) ? text : null);
        }
        if (platform === 'darwin') {
          const boot = bootIdOf(identity.current().created);
          return (cachedBootId = boot);
        }
      } catch {
        // Unable to read current boot identity; do not claim reboot.
      }
      return (cachedBootId = null);
    },
    windowsBootTimeMs() {
      if (cachedBootTimeMs !== undefined) return cachedBootTimeMs;
      if (platform !== 'win32') return (cachedBootTimeMs = null);
      const seconds = uptime();
      return (cachedBootTimeMs =
        Number.isFinite(seconds) && seconds >= 0 ? Date.now() - seconds * 1000 : null);
    },
    windowsJobObjectState: (token) =>
      platform === 'win32' ? queryWindowsJobObject(token) : 'unknown',
  };
}

/**
 * Proves whether an unconfirmed verify job directory has no processes that can still run.
 * Returns `'rebooted'` or `'process_ended'` only when proven; otherwise `null` (stay blocked).
 */
export function staleVerifyJobProof(
  { jobDirectory, records, report, platform }: StaleVerifyJobInput,
  probes: StaleJobProbes,
): StaleJobProof | null {
  const helperFailedWindows = platform === 'win32' && report.reason === 'helper-failed';
  if (
    report.state !== 'unconfirmed' ||
    report.reason === null ||
    (!STALE_ELIGIBLE_REASONS.has(report.reason) && !helperFailedWindows) ||
    report.generation === null ||
    !Number.isSafeInteger(report.generation) ||
    report.generation < 1
  )
    return null;

  const parsed = readGeneration(records, report.generation, jobDirectory, platform);
  if (parsed === null) return null;

  const processes: ProcessIdentity[] = [parsed.parent];
  if (parsed.keeper !== null && parsed.keeper !== 'retired') processes.push(parsed.keeper);
  if (parsed.root !== null) processes.push(parsed.root);
  if (parsed.starter !== null) processes.push(parsed.starter);

  // Windows `helper-failed` with a known generation: allow only the strict read-only reboot proof
  // (old request time, old process timestamps, all identities independently ended, and an empty or
  // absent Windows Job Object). Never accept a same-boot shortcut here.
  if (helperFailedWindows) {
    if (!windowsRecordsConsistent(join(records, `generation-${report.generation}`), parsed))
      return null;
    const bootTimeMs = probes.windowsBootTimeMs();
    if (bootTimeMs === null || !Number.isFinite(bootTimeMs)) return null;
    const cutoff = bootTimeMs - WINDOWS_BOOT_MARGIN_MS;
    if (!Number.isFinite(parsed.requestMtimeMs) || !(parsed.requestMtimeMs < cutoff)) return null;
    if (report.since !== undefined && report.since !== null) {
      const sinceMs = Date.parse(report.since);
      if (!Number.isFinite(sinceMs) || !(sinceMs < cutoff)) return null;
    }
    if (
      !processes.every((entry) => {
        const ms = windowsFiletimeToMs(entry.created);
        return ms !== null && ms < cutoff;
      })
    )
      return null;
    if (!processes.every((entry) => probes.identityState(entry) === 'ended')) return null;
    if (probes.windowsJobObjectState(parsed.token) !== 'empty') return null;
    return 'rebooted';
  }

  // Proof 1: the computer restarted since the job ran.
  if (platform === 'linux' || platform === 'darwin') {
    const currentBoot = probes.currentBootId();
    if (
      currentBoot !== null &&
      UUID.test(currentBoot) &&
      processes.every((entry) => {
        const boot = bootIdOf(entry.created);
        return boot !== null && boot !== currentBoot;
      })
    )
      return 'rebooted';
  } else if (platform === 'win32') {
    const bootTimeMs = probes.windowsBootTimeMs();
    if (
      bootTimeMs !== null &&
      Number.isFinite(bootTimeMs) &&
      processes.every((entry) => {
        const ms = windowsFiletimeToMs(entry.created);
        return ms !== null && ms < bootTimeMs - WINDOWS_BOOT_MARGIN_MS;
      }) &&
      processes.every((entry) => probes.identityState(entry) === 'ended')
    )
      return 'rebooted';
  }

  // Proof 2: same boot — every recorded process no longer exists and no descendant can remain.
  if (!processes.every((entry) => probes.identityState(entry) === 'ended')) return null;

  if (platform === 'win32')
    return probes.windowsJobObjectState(parsed.token) === 'empty' ? 'process_ended' : null;

  if (platform === 'linux' || platform === 'darwin')
    // On POSIX, once `root` is published the keeper releases the workload gate and descendants may
    // outlive both keeper and root until reboot. Before `root` exists, no workload ever executed.
    return parsed.root === null ? 'process_ended' : null;

  return null;
}

/**
 * Classifies an unconfirmed `jobs.verify` directory whose staleness was not proven:
 * - `'unreadable'`: generation missing or records cannot be parsed (restarting cannot fix it).
 * - `'restart'`: records are readable and every condition required for a reboot proof holds once
 *   the computer restarts (reason eligible, boot identity available, required probes working).
 * - `'blocked'`: records are readable, but restarting alone will not clear this directory today.
 */
export function verifyUnconfirmedAdvice(
  { jobDirectory, records, report, platform }: StaleVerifyJobInput,
  probes: StaleJobProbes,
): VerifyUnconfirmedAdvice {
  if (
    report.generation === null ||
    !Number.isSafeInteger(report.generation) ||
    report.generation < 1 ||
    report.reason === 'record-unreadable'
  )
    return 'unreadable';

  const parsed = readGeneration(records, report.generation, jobDirectory, platform);
  if (parsed === null) return 'unreadable';

  if (!isRebootClearableVerifyReason(report.reason, platform)) return 'blocked';

  if (platform === 'linux' || platform === 'darwin') {
    const currentBoot = probes.currentBootId();
    return currentBoot !== null && UUID.test(currentBoot) ? 'restart' : 'blocked';
  }
  if (platform === 'win32') {
    const bootTimeMs = probes.windowsBootTimeMs();
    if (bootTimeMs === null || !Number.isFinite(bootTimeMs)) return 'blocked';
    const processes: ProcessIdentity[] = [parsed.parent];
    if (parsed.keeper !== null && parsed.keeper !== 'retired') processes.push(parsed.keeper);
    if (parsed.root !== null) processes.push(parsed.root);
    if (parsed.starter !== null) processes.push(parsed.starter);
    if (!processes.every((entry) => probes.identityState(entry) !== 'unknown')) return 'blocked';
    if (report.reason === 'helper-failed') {
      if (!windowsRecordsConsistent(join(records, `generation-${report.generation}`), parsed))
        return 'unreadable';
      if (!Number.isFinite(parsed.requestMtimeMs)) return 'blocked';
      if (
        report.since !== undefined &&
        report.since !== null &&
        !Number.isFinite(Date.parse(report.since))
      )
        return 'blocked';
      if (probes.windowsJobObjectState(parsed.token) === 'unknown') return 'blocked';
    }
    return 'restart';
  }
  return 'blocked';
}

/** Informational operator note for a provably-gone verify job directory. */
export function staleVerifyJobStep(report: JobDirectoryReport, proof: StaleJobProof): string {
  const since = report.since ? ` (since ${report.since})` : '';
  const why =
    proof === 'rebooted'
      ? 'the computer has restarted since, so none of its processes can still run'
      : 'its recorded processes no longer exist';
  return `An old verification job in ${report.jobDirectory}${since} never confirmed its end (${report.reason}), but ${why}. Temrax doctor left the folder untouched and passes; it does not block other checkouts, and you can move it aside if it is no longer needed.`;
}
