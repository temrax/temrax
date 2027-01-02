// Free, zero-token live model discovery for installed coding clients (Antigravity, Codex,
// Claude Code). Never sends a user prompt, never runs during `temrax deliver`, never passes API
// keys to client subprocesses, runs every client inside its own empty temporary folder without
// project settings or hooks, enforces a single 10-second budget per client, kills the whole
// process tree on completion/timeout/failure, and gates every query on active client sign-in so
// stale signed-out fallback catalogs are never mistaken for live account model lists.
import { execFile, spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkProvenance, VerifyRefusal } from '@temrax/verify';
import { clientPlaces } from '../clients.ts';
import type { ReviewClient } from '../clients.ts';
import { installedProgram } from '../deliver.ts';
import type { Host } from '../host.ts';
import { programOnPath } from '../init.ts';
import { realHome } from '../places.ts';
import {
  CLIENT_MODEL_SOURCES,
  deleteModelSnapshot,
  isSnapshotStale,
  MODEL_LIST_STALE_MS,
  readModelSnapshot,
  writeModelSnapshot,
} from './model-store.ts';
import type {
  ClientModelSource,
  ModelListSnapshot,
  QueriedProgram,
  StoredModel,
} from './model-store.ts';

export type ClientLookupFailureReason =
  | 'not_installed'
  | 'not_signed_in'
  | 'timeout'
  | 'unavailable'
  | 'malformed'
  | 'partial_page'
  | 'store_failed';

export interface ClientDiscoveredModel extends StoredModel {
  readonly displayName?: string;
  /** Exact client slugs when the client selects effort by slug (for example Antigravity). */
  readonly slugs?: readonly string[];
  readonly defaultEffort?: string;
  readonly primary?: boolean;
}

export type ClientLookupResult =
  | {
      readonly status: 'ok';
      readonly models: readonly ClientDiscoveredModel[];
      readonly version?: string | null;
      readonly program?: QueriedProgram;
    }
  | { readonly status: ClientLookupFailureReason; readonly detail?: string };

export type ClientRefreshOutcome =
  | {
      readonly state: 'fresh_cached';
      readonly snapshot: ModelListSnapshot;
      readonly ageDays: number;
    }
  | { readonly state: 'refreshed'; readonly snapshot: ModelListSnapshot }
  | {
      readonly state: 'preserved';
      readonly reason: ClientLookupFailureReason;
      readonly detail?: string;
      readonly snapshot: ModelListSnapshot;
      readonly ageDays: number;
    }
  | {
      readonly state: 'unavailable';
      readonly reason: ClientLookupFailureReason;
      readonly detail?: string;
    };

export interface ClientRefreshEntry {
  readonly source: ClientModelSource;
  readonly status: 'updated' | 'fresh' | ClientLookupFailureReason;
  readonly fetchedAt: string | null;
  readonly keptPrevious: boolean;
  readonly count: number | null;
  readonly detail?: string;
}

export interface ClientCall {
  readonly executable: string;
  readonly args: readonly string[];
  /** Empty isolated folder created per lookup so no project settings or hooks are ever loaded. */
  readonly cwd: string;
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}

export interface ClientCallResult {
  readonly started: boolean;
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated?: boolean;
}

export interface ClientProtocolStep {
  readonly send?: string;
  readonly done?: boolean;
}

/**
 * Seam for spawning client lookup processes so unit tests drive recorded fixtures deterministically
 * without network access or real binaries.
 */
export interface ClientLookupRunner {
  run(call: ClientCall): Promise<ClientCallResult>;
  runProtocol(
    call: ClientCall,
    initialMessage: string,
    onLine: (line: string) => ClientProtocolStep | void,
  ): Promise<ClientCallResult>;
}

/** Single per-client wall-clock budget covering sign-in check plus model lookup (V1.373 #7). */
export const DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS = 10_000;

const STOP_GRACE_MS = 3_000;
const EXIT_PIPE_DRAIN_MS = 120;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_CODEX_PAGES = 20;
const AGY_EFFORT_SUFFIX = /^(?<base>.+)-(?<effort>none|low|medium|high|xhigh|max)$/u;
const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u;
const SAFE_EFFORT = /^[a-z][a-z0-9_-]{0,31}$/u;

// Strict allow-list of environment variables a client lookup needs to start, locate its own
// sign-in store, and honor system language/proxy settings. Everything else (vendor API keys,
// custom TEMRAX_* credentials, *_BASE_URL overrides, NODE_OPTIONS, BASH_ENV, LD_PRELOAD,
// calling-session markers, etc.) is never forwarded.
const ALLOWED_LOOKUP_ENV = new Set([
  'PATH',
  'PATHEXT',
  'COMSPEC',
  'SHELL',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'HOME',
  'USER',
  'LOGNAME',
  'USERNAME',
  'USERDOMAIN',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'KEYRING_BACKEND',
  'GNOME_KEYRING_CONTROL',
  'SSH_AUTH_SOCK',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'NODE_EXTRA_CA_CERTS',
]);

const EXPLICIT_SIGNED_OUT =
  /\b(?:not\s+logged\s+in|not\s+signed\s+in|logged\s+out|signed\s+out|no\s+active\s+(?:login|session|account)|please\s+(?:log|sign)\s+in)\b/iu;

// Complete positive sign-in lines actually observed from the CLIs (`codex login status` prints
// "Logged in using ChatGPT"; `agy login --status` prints "Signed in as <account> ...") plus the
// bare positive sentences ("Logged in" / "Signed in"). Incomplete prefixes ("Logged in using",
// "Signed in as") and any other exit-0 output are ambiguous and must never trigger a model lookup.
const EXPLICIT_SIGNED_IN: Readonly<Record<'agy' | 'codex', RegExp>> = {
  codex:
    /^[ \t]*logged[ \t]+in(?:[ \t]+using[ \t]+(?!(?:false|no|none|nothing|nobody|null|unknown|n\/a)\b)[\p{L}\p{N}][^\r\n?]*|[ \t]*[.!]?)[ \t]*\r?$/imu,
  agy: /^[ \t]*signed[ \t]+in(?:[ \t]+as[ \t]+(?!(?:false|no|none|nothing|nobody|null|unknown|n\/a)\b)[\p{L}\p{N}][^\r\n?]*|[ \t]*[.!]?)[ \t]*\r?$/imu,
};

function classifyTextSignInStatus(
  result: ClientCallResult,
  tag: 'agy' | 'codex',
): 'signed_in' | ClientLookupResult {
  if (result.timedOut) return { status: 'timeout', detail: `${tag}_login_status` };
  if (!result.started) return { status: 'unavailable', detail: `${tag}_not_started` };
  if (result.truncated === true) return { status: 'malformed', detail: `${tag}_login_truncated` };
  if (result.exitCode === null)
    return { status: 'unavailable', detail: `${tag}_login_interrupted` };
  const combined = `${result.stdout}\n${result.stderr}`;
  if (EXPLICIT_SIGNED_OUT.test(combined)) return { status: 'not_signed_in' };
  if (result.exitCode === 0) {
    if (combined.trim() === '') return { status: 'unavailable', detail: `${tag}_login_empty` };
    if (EXPLICIT_SIGNED_IN[tag].test(combined)) return 'signed_in';
    return { status: 'unavailable', detail: `${tag}_login_ambiguous` };
  }
  return { status: 'unavailable', detail: `${tag}_login_unavailable` };
}

function classifyClaudeAuthStatus(result: ClientCallResult): 'signed_in' | ClientLookupResult {
  if (result.timedOut) return { status: 'timeout', detail: 'claude_auth_status' };
  if (!result.started) return { status: 'unavailable', detail: 'claude_not_started' };
  if (result.truncated === true) return { status: 'malformed', detail: 'claude_auth_truncated' };
  if (result.exitCode === null) return { status: 'unavailable', detail: 'claude_auth_interrupted' };
  let parsed: unknown;
  let validJson = false;
  try {
    parsed = JSON.parse(result.stdout);
    validJson = true;
  } catch {
    validJson = false;
  }
  if (validJson && isRecord(parsed)) {
    if (parsed.loggedIn === true && parsed.apiProvider === 'firstParty') return 'signed_in';
    if (
      parsed.loggedIn === false ||
      (parsed.loggedIn === true &&
        typeof parsed.apiProvider === 'string' &&
        parsed.apiProvider !== 'firstParty')
    )
      return { status: 'not_signed_in' };
    return { status: 'malformed', detail: 'claude_auth_shape' };
  }
  if (result.exitCode === 0) return { status: 'malformed', detail: 'claude_auth_json' };
  const combined = `${result.stdout}\n${result.stderr}`;
  if (result.exitCode === 1 && EXPLICIT_SIGNED_OUT.test(combined))
    return { status: 'not_signed_in' };
  return { status: 'unavailable', detail: 'claude_auth_unavailable' };
}

const CLIENT_PROGRAMS: Readonly<Record<ClientModelSource, ReviewClient>> = {
  'claude-code': 'claude',
  codex: 'codex',
  antigravity: 'agy',
};

const CLIENT_LABELS: Readonly<Record<ClientModelSource, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const VERSION_TOKEN = /([0-9]+\.[0-9]+(?:\.[0-9A-Za-z.+-]*)?)/u;

/** Replaces the user's home prefix with `~` so stored locations never embed personal usernames. */
export function abbreviateProgramLocation(home: string, executable: string): string {
  const normExe = executable.replace(/\\/gu, '/');
  for (const candidate of [home, realHome(home)]) {
    const normHome = candidate.replace(/\\/gu, '/').replace(/\/+$/u, '');
    if (normHome === '') continue;
    const prefix = `${normHome}/`;
    const matches =
      process.platform === 'win32'
        ? normExe.toLowerCase().startsWith(prefix.toLowerCase())
        : normExe.startsWith(prefix);
    if (matches) return `~/${normExe.slice(prefix.length)}`;
  }
  return normExe;
}

function buildProgramDescriptor(
  home: string,
  source: ClientModelSource,
  executable: string,
  version: string | null,
): QueriedProgram {
  const base = CLIENT_LABELS[source];
  const path = abbreviateProgramLocation(home, executable);
  return {
    label: version ? `${base} ${version}` : base,
    ...(version ? { version } : {}),
    path,
  };
}

function extractVersion(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = VERSION_TOKEN.exec(raw.trim());
  return match?.[1] ?? null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isValidModelName = (value: string): boolean =>
  SAFE_MODEL_NAME.test(value) && !value.includes('..');

/** Keeps only allow-listed startup, profile, locale, and proxy variables for client lookups. */
export function sanitizedLookupEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value !== undefined && ALLOWED_LOOKUP_ENV.has(key.toUpperCase())) clean[key] = value;
  }
  return clean;
}

/** Strips display-only metadata and returns deduplicated, sorted `StoredModel` entries. */
export function toStoredModels(models: readonly ClientDiscoveredModel[]): readonly StoredModel[] {
  const byName = new Map<string, StoredModel>();
  for (const { name, efforts, effortBasis } of models) {
    if (!byName.has(name)) byName.set(name, { name, efforts, effortBasis });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Resolves a client executable only from known installer locations (never raw PATH). */
export function resolveClientExecutable(
  host: Pick<Host, 'home' | 'platform' | 'programFolders'>,
  source: ClientModelSource,
  override?: string,
  repository?: string,
): string | null {
  return locateClientExecutable(host, source, override, repository).executable;
}

function locationProblem(repository: string | undefined, location: string) {
  if (repository === undefined) return;
  try {
    checkProvenance(repository, [{ role: 'adapter', location }]);
  } catch (error) {
    return error instanceof VerifyRefusal && error.code === 'candidate_source'
      ? 'inside_checkout'
      : 'unverified';
  }
}

function locateClientExecutable(
  host: Pick<Host, 'home' | 'platform' | 'programFolders'>,
  source: ClientModelSource,
  override?: string,
  repository?: string,
) {
  const candidates =
    override !== undefined ? [override] : clientPlaces(host, CLIENT_PROGRAMS[source]);
  let reason: ReturnType<typeof locationProblem>;
  for (const candidate of candidates) {
    const location = installedProgram([candidate]);
    if (location === undefined) continue;
    const problem = locationProblem(repository, location);
    if (!problem) return { executable: location };
    if (!reason || problem === 'inside_checkout') reason = problem;
  }
  return { executable: null, reason } as const;
}

const activeCleanups = new Set<() => void>();
let signalHandlersAttached = false;

function runAllActiveCleanups(): void {
  // Run cleanups in reverse registration order (LIFO) so active child process trees are terminated
  // before their isolated temporary working folder is removed (avoids Windows CWD lock leaks).
  const fns = [...activeCleanups].reverse();
  activeCleanups.clear();
  for (const fn of fns) {
    try {
      fn();
    } catch {
      // Best-effort process and temp-dir cleanup during process termination.
    }
  }
}

function handleProcessExit(): void {
  runAllActiveCleanups();
}

function handleInterruptSignal(signal: NodeJS.Signals): void {
  detachInterruptHandlers();
  runAllActiveCleanups();
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(signal === 'SIGINT' ? 130 : signal === 'SIGHUP' ? 129 : 143);
  }
}

function onSigInt(): void {
  handleInterruptSignal('SIGINT');
}

function onSigTerm(): void {
  handleInterruptSignal('SIGTERM');
}

function onSigHup(): void {
  handleInterruptSignal('SIGHUP');
}

function attachInterruptHandlers(): void {
  if (signalHandlersAttached) return;
  signalHandlersAttached = true;
  process.on('exit', handleProcessExit);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('SIGHUP', onSigHup);
}

function detachInterruptHandlers(): void {
  if (!signalHandlersAttached) return;
  signalHandlersAttached = false;
  process.off('exit', handleProcessExit);
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  process.off('SIGHUP', onSigHup);
}

function registerActiveCleanup(fn: () => void): () => void {
  activeCleanups.add(fn);
  attachInterruptHandlers();
  return () => {
    activeCleanups.delete(fn);
    if (activeCleanups.size === 0) detachInterruptHandlers();
  };
}

async function withIsolatedCwd<T>(fn: (cwd: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-model-lookup-'));
  const removeDir = () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of empty temporary working folder.
    }
  };
  const unregister = registerActiveCleanup(removeDir);
  try {
    return await fn(dir);
  } finally {
    unregister();
    removeDir();
  }
}

function remainingBudgetMs(deadline: number): number {
  return deadline - Date.now();
}

function collectBounded(
  chunks: Buffer[],
  chunk: Buffer,
  total: { bytes: number; truncated: boolean },
): void {
  if (total.bytes >= MAX_OUTPUT_BYTES) {
    if (chunk.length > 0) total.truncated = true;
    return;
  }
  const remaining = MAX_OUTPUT_BYTES - total.bytes;
  if (chunk.length > remaining) {
    chunks.push(chunk.subarray(0, remaining));
    total.bytes += remaining;
    total.truncated = true;
    return;
  }
  chunks.push(chunk);
  total.bytes += chunk.length;
}

function terminateProcessTreeSync(
  pid: number,
  environment: Readonly<Record<string, string | undefined>>,
): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Process group already ended.
    }
    return;
  }
  const systemRoot = windowsRoot(environment);
  try {
    spawnSync(join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: STOP_GRACE_MS,
      env: { SystemRoot: systemRoot },
      stdio: 'ignore',
    });
  } catch {
    // Process tree already ended.
  }
}

function windowsRoot(environment: Readonly<Record<string, string | undefined>>): string {
  return (
    environment.SystemRoot ?? environment.SYSTEMROOT ?? process.env.SystemRoot ?? 'C:\\Windows'
  );
}

/**
 * Terminates a child process together with its whole process tree (Windows `taskkill /T /F` plus
 * orphaned-child cleanup when the direct parent already exited; POSIX process-group `SIGKILL`).
 */
function terminateProcessTree(
  child: ChildProcessWithoutNullStreams,
  parentExited: boolean,
  environment: Readonly<Record<string, string | undefined>>,
  done: () => void,
): void {
  const pid = child.pid;
  if (pid === undefined) {
    done();
    return;
  }
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Process group already ended.
      }
    }
    done();
    return;
  }

  const systemRoot = windowsRoot(environment);
  const env = { SystemRoot: systemRoot };
  const killOrphanedChildren = () => {
    // When the direct parent already exited while a grandchild held stdio pipes open,
    // `taskkill /PID <parent> /T /F` cannot see the dead parent; stop direct descendants by PPID.
    const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = `$p=${pid}; Get-CimInstance Win32_Process -Filter "ParentProcessId=$p" | ForEach-Object { & '${join(systemRoot, 'System32', 'taskkill.exe')}' /PID $_.ProcessId /T /F 2>$null | Out-Null }`;
    const cleaner = execFile(
      ps,
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: STOP_GRACE_MS, env },
      () => done(),
    );
    cleaner.unref();
  };

  if (parentExited) {
    killOrphanedChildren();
    return;
  }

  const killer = execFile(
    join(systemRoot, 'System32', 'taskkill.exe'),
    ['/PID', String(pid), '/T', '/F'],
    { windowsHide: true, timeout: STOP_GRACE_MS, env },
    (error) => {
      if (error !== null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process ended while taskkill was failing.
        }
        killOrphanedChildren();
        return;
      }
      done();
    },
  );
  killer.unref();
}

function destroyPipes(child: ChildProcessWithoutNullStreams): void {
  try {
    child.stdin.destroy();
  } catch {
    // Ignore already destroyed stream.
  }
  try {
    child.stdout.destroy();
  } catch {
    // Ignore already destroyed stream.
  }
  try {
    child.stderr.destroy();
  } catch {
    // Ignore already destroyed stream.
  }
}

function runManagedProcess(
  call: ClientCall,
  initialStdin: string | undefined,
  onLine?: (line: string) => ClientProtocolStep | void,
): Promise<ClientCallResult> {
  return new Promise((resolve) => {
    if (call.signal?.aborted) {
      resolve({
        started: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      });
      return;
    }
    if (call.timeoutMs <= 0) {
      resolve({
        started: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: true,
        truncated: false,
      });
      return;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(call.executable, [...call.args], {
        cwd: call.cwd,
        env: call.environment as NodeJS.ProcessEnv,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group on POSIX so the entire tree can be killed cleanly.
        detached: process.platform !== 'win32',
      });
    } catch {
      resolve({
        started: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        truncated: false,
      });
      return;
    }

    // Prevent asynchronous EPIPE / EOF on child pipes from terminating the caller process.
    child.stdin.on('error', () => {
      // Ignore closed stdin when child exits before reading initialization or pagination writes.
    });
    child.stdout.on('error', () => {
      // Ignore broken stdout pipe during teardown.
    });
    child.stderr.on('error', () => {
      // Ignore broken stderr pipe during teardown.
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const outSize = { bytes: 0, truncated: false };
    const errSize = { bytes: 0, truncated: false };
    let buffer = '';
    let settled = false;
    let stopping = false;
    let timedOut = false;
    let aborted = false;
    let protocolDone = false;
    let childExited = false;
    let childClosed = false;
    let exitCode: number | null = null;
    let stopDone = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;

    const unregisterExitCleanup =
      child.pid === undefined
        ? () => {}
        : registerActiveCleanup(() => terminateProcessTreeSync(child.pid!, call.environment));

    const onAbort = () => {
      aborted = true;
      initiateTreeStop();
    };
    call.signal?.addEventListener('abort', onAbort, { once: true });

    const finalize = (started: boolean, code: number | null) => {
      if (settled) return;
      settled = true;
      unregisterExitCleanup();
      call.signal?.removeEventListener('abort', onAbort);
      clearTimeout(timeoutTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      resolve({
        started,
        exitCode: aborted ? null : code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        timedOut,
        truncated: outSize.truncated,
      });
    };

    const tryCompleteStop = () => {
      if (stopDone && (childClosed || childExited)) {
        destroyPipes(child);
        finalize(true, protocolDone && !aborted && !outSize.truncated ? 0 : exitCode);
      }
    };

    const initiateTreeStop = () => {
      if (stopping || settled) return;
      stopping = true;
      clearTimeout(timeoutTimer);
      if (drainTimer !== undefined) clearTimeout(drainTimer);
      try {
        child.stdin.end();
      } catch {
        // Ignore closed stdin.
      }
      child.unref();
      graceTimer = setTimeout(() => {
        destroyPipes(child);
        finalize(true, protocolDone && !aborted && !outSize.truncated ? 0 : exitCode);
      }, STOP_GRACE_MS);
      terminateProcessTree(child, childExited, call.environment, () => {
        stopDone = true;
        destroyPipes(child);
        tryCompleteStop();
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      initiateTreeStop();
    }, call.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      collectBounded(out, chunk, outSize);
      if (outSize.truncated) {
        if (onLine !== undefined && !stopping && !settled) initiateTreeStop();
        return;
      }
      if (onLine === undefined || stopping || settled) return;
      buffer += chunk.toString('utf8');
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line !== '' && !stopping && !settled) {
          const step = onLine(line);
          if (step?.send !== undefined) {
            try {
              child.stdin.write(step.send);
            } catch {
              // Process closed stdin.
            }
          }
          if (step?.done) {
            protocolDone = true;
            initiateTreeStop();
            return;
          }
        }
        newline = buffer.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk: Buffer) => collectBounded(err, chunk, errSize));

    child.on('error', () => {
      childExited = true;
      childClosed = true;
      destroyPipes(child);
      finalize(false, null);
    });

    child.on('exit', (code) => {
      childExited = true;
      exitCode = code;
      if (stopping) {
        tryCompleteStop();
        return;
      }
      // If a lingering grandchild keeps stdio pipes open after the parent exits, allow brief
      // buffered stdout drain and then terminate the remaining process tree instead of hanging.
      drainTimer = setTimeout(() => {
        if (!childClosed && !settled) initiateTreeStop();
      }, EXIT_PIPE_DRAIN_MS);
    });

    child.on('close', (code) => {
      childClosed = true;
      if (exitCode === null) exitCode = code;
      if (stopping) {
        tryCompleteStop();
        return;
      }
      const effectiveCode = exitCode ?? code;
      // On any abnormal exit (non-zero status or signal) or truncated stream, stop the whole
      // process group / tree even when pipes already closed so helpers with ignored stdio cannot survive.
      if (effectiveCode !== 0 || outSize.truncated) {
        initiateTreeStop();
        return;
      }
      finalize(true, code);
    });

    try {
      if (initialStdin !== undefined) child.stdin.write(initialStdin);
      if (onLine === undefined) child.stdin.end();
    } catch {
      // Ignore EPIPE when child exits before reading stdin.
    }
  });
}

/** Default subprocess runner with isolated cwd, whole-tree cleanup, and bounded buffers. */
export const defaultClientLookupRunner: ClientLookupRunner = {
  run(call) {
    return runManagedProcess(call, call.stdin);
  },
  runProtocol(call, initialMessage, onLine) {
    return runManagedProcess(call, initialMessage, onLine);
  },
};

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\r\n\0]+/gu, ' ').trim();
  return trimmed === '' ? undefined : trimmed.slice(0, 160);
}

function parseEffortList(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const efforts: string[] = [];
  for (const item of raw) {
    const token =
      typeof item === 'string'
        ? item
        : isRecord(item)
          ? (item.reasoningEffort ?? item.effort)
          : null;
    if (typeof token !== 'string' || !SAFE_EFFORT.test(token)) return null;
    if (!seen.has(token)) {
      seen.add(token);
      efforts.push(token);
    }
  }
  return efforts;
}

// ---------------------------------------------------------------------------
// 1. Antigravity (`agy models`: `<slug>\t<Display Name>` on stdout)
// ---------------------------------------------------------------------------

/**
 * Parses `agy models` stdout. Groups effort-suffixed slugs (`gemini-4-neon-high` with display
 * `Gemini Neon (High)`) into one base model entry with confirmed effort levels and preserves
 * standalone slugs (`gemini-pro-orchestrator`) with `efforts: []`.
 */
export function parseAgyModels(stdout: string): ClientLookupResult {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (lines.length === 0) return { status: 'ok', models: [] };

  const order: string[] = [];
  const grouped = new Map<string, { displayName?: string; efforts: string[]; slugs: string[] }>();

  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab <= 0) return { status: 'malformed', detail: 'agy_line_missing_tab' };
    const slug = line.slice(0, tab).trim();
    const label = cleanDisplayName(line.slice(tab + 1));
    if (!isValidModelName(slug) || label === undefined)
      return { status: 'malformed', detail: 'agy_invalid_entry' };

    const suffix = AGY_EFFORT_SUFFIX.exec(slug);
    const parenthetical = /\(([^()]+)\)$/u.exec(label);
    const matchedEffort =
      suffix !== null &&
      parenthetical !== null &&
      parenthetical[1]!.trim().toLowerCase() === suffix.groups!.effort!.toLowerCase();

    const baseName = matchedEffort ? suffix.groups!.base! : slug;
    const baseLabel = matchedEffort ? label.slice(0, parenthetical.index).trim() || label : label;
    if (!isValidModelName(baseName)) return { status: 'malformed', detail: 'agy_invalid_base' };

    let entry = grouped.get(baseName);
    if (entry === undefined) {
      entry = { displayName: baseLabel, efforts: [], slugs: [] };
      grouped.set(baseName, entry);
      order.push(baseName);
    }
    if (!entry.slugs.includes(slug)) entry.slugs.push(slug);
    if (matchedEffort) {
      const effort = suffix.groups!.effort!.toLowerCase();
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
    }
  }

  const models: ClientDiscoveredModel[] = order.map((name) => {
    const entry = grouped.get(name)!;
    return {
      name,
      ...(entry.displayName === undefined ? {} : { displayName: entry.displayName }),
      efforts: entry.efforts,
      effortBasis: 'source',
      slugs: entry.slugs,
    };
  });
  return { status: 'ok', models };
}

export async function lookupAntigravityModels(
  executable: string,
  environment: Readonly<Record<string, string | undefined>>,
  runner: ClientLookupRunner = defaultClientLookupRunner,
  timeoutMs = DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ClientLookupResult> {
  const cleanEnv = sanitizedLookupEnvironment(environment);
  const deadline = Date.now() + timeoutMs;

  return withIsolatedCwd(async (cwd) => {
    const status = await runner.run({
      executable,
      args: ['login', '--status'],
      cwd,
      timeoutMs: remainingBudgetMs(deadline),
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    });
    const signIn = classifyTextSignInStatus(status, 'agy');
    if (signIn !== 'signed_in') return signIn;

    const left = remainingBudgetMs(deadline);
    if (left <= 0) return { status: 'timeout', detail: 'agy_budget_exhausted' };

    const listed = await runner.run({
      executable,
      args: ['models'],
      cwd,
      timeoutMs: left,
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    });
    if (listed.timedOut) return { status: 'timeout', detail: 'agy_models' };
    if (listed.truncated === true) return { status: 'malformed', detail: 'agy_models_truncated' };
    if (!listed.started || listed.exitCode !== 0)
      return { status: 'unavailable', detail: 'agy_models_failed' };
    const parsed = parseAgyModels(listed.stdout);
    if (parsed.status !== 'ok') return parsed;

    let version: string | null = null;
    const leftVersion = remainingBudgetMs(deadline);
    if (leftVersion > 200) {
      const ver = await runner.run({
        executable,
        args: ['--version'],
        cwd,
        timeoutMs: Math.min(leftVersion, 2_000),
        environment: cleanEnv,
        ...(signal === undefined ? {} : { signal }),
      });
      if (ver.started && !ver.timedOut && !ver.truncated && ver.exitCode === 0)
        version = extractVersion(ver.stdout);
    }
    return { ...parsed, version };
  });
}

// ---------------------------------------------------------------------------
// 2. Codex (`codex app-server --disable hooks --stdio` `model/list`, fallback `debug models`)
// ---------------------------------------------------------------------------

/** Parses one `codex app-server` `model/list` result object (`{ data, nextCursor }`). */
export function parseCodexAppServerPage(result: unknown):
  | {
      readonly ok: true;
      readonly models: readonly ClientDiscoveredModel[];
      readonly nextCursor: string | null;
    }
  | { readonly ok: false; readonly detail: string } {
  if (!isRecord(result) || !Array.isArray(result.data))
    return { ok: false, detail: 'codex_page_missing_data' };
  const nextRaw = result.nextCursor;
  if (nextRaw !== undefined && nextRaw !== null && typeof nextRaw !== 'string')
    return { ok: false, detail: 'codex_invalid_cursor' };
  const nextCursor = typeof nextRaw === 'string' && nextRaw !== '' ? nextRaw : null;

  const models: ClientDiscoveredModel[] = [];
  for (const item of result.data) {
    if (!isRecord(item)) return { ok: false, detail: 'codex_invalid_entry' };
    if (item.hidden === true) continue;
    const name = typeof item.model === 'string' ? item.model : item.id;
    if (typeof name !== 'string' || !isValidModelName(name))
      return { ok: false, detail: 'codex_invalid_id' };
    const efforts = parseEffortList(item.supportedReasoningEfforts);
    if (efforts === null) return { ok: false, detail: 'codex_invalid_efforts' };
    const displayName = cleanDisplayName(item.displayName);
    const defaultEffort =
      typeof item.defaultReasoningEffort === 'string' &&
      SAFE_EFFORT.test(item.defaultReasoningEffort)
        ? item.defaultReasoningEffort
        : undefined;
    models.push({
      name,
      ...(displayName === undefined ? {} : { displayName }),
      efforts,
      effortBasis: 'source',
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
      ...(item.isDefault === true ? { primary: true } : {}),
    });
  }
  return { ok: true, models, nextCursor };
}

/** Parses `codex debug models` JSON output, keeping only `visibility === 'list'` models. */
export function parseCodexDebugModels(stdout: string): ClientLookupResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: 'malformed', detail: 'codex_debug_json' };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.models))
    return { status: 'malformed', detail: 'codex_debug_missing_models' };

  const seen = new Set<string>();
  const models: ClientDiscoveredModel[] = [];
  for (const item of parsed.models) {
    if (!isRecord(item)) return { status: 'malformed', detail: 'codex_debug_entry' };
    if (item.visibility !== undefined && item.visibility !== 'list') continue;
    const name = typeof item.slug === 'string' ? item.slug : item.id;
    if (typeof name !== 'string' || !isValidModelName(name))
      return { status: 'malformed', detail: 'codex_debug_id' };
    if (seen.has(name)) continue;
    seen.add(name);
    const efforts = parseEffortList(item.supported_reasoning_levels);
    if (efforts === null) return { status: 'malformed', detail: 'codex_debug_efforts' };
    const displayName = cleanDisplayName(item.display_name);
    const defaultEffort =
      typeof item.default_reasoning_level === 'string' &&
      SAFE_EFFORT.test(item.default_reasoning_level)
        ? item.default_reasoning_level
        : undefined;
    models.push({
      name,
      ...(displayName === undefined ? {} : { displayName }),
      efforts,
      effortBasis: 'source',
      ...(defaultEffort === undefined ? {} : { defaultEffort }),
    });
  }
  return { status: 'ok', models };
}

async function queryCodexAppServer(
  executable: string,
  cwd: string,
  cleanEnv: Record<string, string>,
  runner: ClientLookupRunner,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ClientLookupResult> {
  const collected: ClientDiscoveredModel[] = [];
  const seenNames = new Set<string>();
  const seenCursors = new Set<string>();
  let expectedId = 1;
  let pages = 0;
  let complete = false;
  let version: string | null = null;
  let failure: ClientLookupResult | null = null;

  const initRequest =
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'temrax', version: '1.0' }, capabilities: {} },
    }) + '\n';

  const result = await runner.runProtocol(
    {
      executable,
      args: ['app-server', '--disable', 'hooks', '--stdio'],
      cwd,
      timeoutMs,
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    },
    initRequest,
    (line) => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!isRecord(msg) || msg.id !== expectedId) return;
      if (msg.error !== undefined && msg.error !== null) {
        failure = {
          status: pages > 0 ? 'partial_page' : 'unavailable',
          detail: 'codex_rpc_error',
        };
        return { done: true };
      }
      if (expectedId === 1) {
        if (isRecord(msg.result)) version = extractVersion(msg.result.userAgent);
        expectedId = 2;
        const initialized = JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} });
        const firstPage = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'model/list',
          params: {},
        });
        return { send: `${initialized}\n${firstPage}\n` };
      }

      const page = parseCodexAppServerPage(msg.result);
      if (!page.ok) {
        failure = {
          status: pages > 0 ? 'partial_page' : 'malformed',
          detail: page.detail,
        };
        return { done: true };
      }
      pages += 1;
      for (const model of page.models) {
        if (!seenNames.has(model.name)) {
          seenNames.add(model.name);
          collected.push(model);
        }
      }
      if (page.nextCursor === null) {
        complete = true;
        return { done: true };
      }
      if (pages >= MAX_CODEX_PAGES || seenCursors.has(page.nextCursor)) {
        failure = { status: 'partial_page', detail: 'codex_cursor_limit_or_cycle' };
        return { done: true };
      }
      seenCursors.add(page.nextCursor);
      expectedId += 1;
      const nextReq = JSON.stringify({
        jsonrpc: '2.0',
        id: expectedId,
        method: 'model/list',
        params: { cursor: page.nextCursor },
      });
      return { send: `${nextReq}\n` };
    },
  );

  if (result.truncated === true)
    return { status: pages > 0 ? 'partial_page' : 'malformed', detail: 'codex_output_truncated' };
  if (failure !== null) return failure;
  if (complete) return { status: 'ok', models: collected, version };
  if (result.timedOut)
    return { status: pages > 0 ? 'partial_page' : 'timeout', detail: 'codex_app_server_timeout' };
  if (!result.started) return { status: 'unavailable', detail: 'codex_not_started' };
  return {
    status: pages > 0 ? 'partial_page' : 'unavailable',
    detail: 'codex_app_server_incomplete',
  };
}

export async function lookupCodexModels(
  executable: string,
  environment: Readonly<Record<string, string | undefined>>,
  runner: ClientLookupRunner = defaultClientLookupRunner,
  timeoutMs = DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ClientLookupResult> {
  const cleanEnv = sanitizedLookupEnvironment(environment);
  const deadline = Date.now() + timeoutMs;

  return withIsolatedCwd(async (cwd) => {
    // Must gate on login status: signed-out Codex exits 0 with a stale bundled catalog.
    const login = await runner.run({
      executable,
      args: ['login', 'status'],
      cwd,
      timeoutMs: remainingBudgetMs(deadline),
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    });
    const signIn = classifyTextSignInStatus(login, 'codex');
    if (signIn !== 'signed_in') return signIn;

    const leftPrimary = remainingBudgetMs(deadline);
    if (leftPrimary <= 0) return { status: 'timeout', detail: 'codex_budget_exhausted' };

    const primary = await queryCodexAppServer(
      executable,
      cwd,
      cleanEnv,
      runner,
      leftPrimary,
      signal,
    );
    if (
      primary.status === 'ok' ||
      primary.status === 'partial_page' ||
      primary.status === 'timeout' ||
      primary.status === 'malformed'
    )
      return primary;

    const leftFallback = remainingBudgetMs(deadline);
    if (leftFallback <= 0) return { status: 'timeout', detail: 'codex_budget_exhausted' };

    // Fallback to one-shot `codex debug models` only if `app-server` was unavailable/unsupported.
    const fallback = await runner.run({
      executable,
      args: ['debug', 'models', '--disable', 'hooks'],
      cwd,
      timeoutMs: leftFallback,
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    });
    if (fallback.timedOut) return { status: 'timeout', detail: 'codex_debug_timeout' };
    if (fallback.truncated === true)
      return { status: 'malformed', detail: 'codex_debug_truncated' };
    if (!fallback.started || fallback.exitCode !== 0) return primary;
    return parseCodexDebugModels(fallback.stdout);
  });
}

// ---------------------------------------------------------------------------
// 3. Claude Code (`claude --print --safe-mode --setting-sources "" ...` + `initialize`)
// ---------------------------------------------------------------------------

/** Checks `claude auth status` JSON without retaining any email, org ID or account metadata. */
export function isClaudeSignedIn(stdout: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return false;
  }
  return isRecord(parsed) && parsed.loggedIn === true && parsed.apiProvider === 'firstParty';
}

/**
 * Parses `control_response.response.models` from Claude Code `initialize`. Always uses
 * `resolvedModel` (never ambiguous aliases like `default` or `opus`), deduplicates aliases, and
 * records exact per-model `supportedEffortLevels`.
 */
export function parseClaudeInitializeResponse(controlResponse: unknown): ClientLookupResult {
  if (!isRecord(controlResponse) || controlResponse.type !== 'control_response')
    return { status: 'malformed', detail: 'claude_not_control_response' };
  const outer = controlResponse.response;
  if (!isRecord(outer) || outer.subtype !== 'success')
    return { status: 'unavailable', detail: 'claude_initialize_not_success' };
  const inner = outer.response;
  if (!isRecord(inner) || !Array.isArray(inner.models))
    return { status: 'malformed', detail: 'claude_missing_models' };

  const order: string[] = [];
  const byName = new Map<string, ClientDiscoveredModel>();

  for (const item of inner.models) {
    if (!isRecord(item)) return { status: 'malformed', detail: 'claude_invalid_entry' };
    if (typeof item.resolvedModel !== 'string' || item.resolvedModel.trim() === '')
      return { status: 'malformed', detail: 'claude_missing_resolved_model' };
    const resolved = item.resolvedModel.trim();
    if (!isValidModelName(resolved)) return { status: 'malformed', detail: 'claude_invalid_id' };

    let efforts: readonly string[];
    if (item.supportsEffort === true) {
      const parsedEfforts = parseEffortList(item.supportedEffortLevels);
      if (parsedEfforts === null) return { status: 'malformed', detail: 'claude_invalid_efforts' };
      efforts = parsedEfforts;
    } else {
      efforts = [];
    }

    const primary = item.overflow !== true;
    const isDefaultAlias = item.value === 'default';
    const rawName = cleanDisplayName(item.displayName);
    const displayName = isDefaultAlias ? undefined : rawName;

    const existing = byName.get(resolved);
    if (existing === undefined) {
      order.push(resolved);
      byName.set(resolved, {
        name: resolved,
        ...(displayName === undefined ? {} : { displayName }),
        efforts,
        effortBasis: 'source',
        primary,
      });
    } else {
      byName.set(resolved, {
        ...existing,
        ...(existing.displayName === undefined && displayName !== undefined ? { displayName } : {}),
        primary: existing.primary === true || primary,
      });
    }
  }

  return {
    status: 'ok',
    models: order.map((name) => byName.get(name)!),
    version: extractVersion(inner.claude_code_version),
  };
}

export async function lookupClaudeModels(
  executable: string,
  environment: Readonly<Record<string, string | undefined>>,
  runner: ClientLookupRunner = defaultClientLookupRunner,
  timeoutMs = DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ClientLookupResult> {
  const cleanEnv = sanitizedLookupEnvironment(environment);
  const deadline = Date.now() + timeoutMs;

  return withIsolatedCwd(async (cwd) => {
    // Must gate on auth status: signed-out Claude `initialize` returns 5 fallback aliases as success.
    const auth = await runner.run({
      executable,
      args: ['auth', 'status'],
      cwd,
      timeoutMs: remainingBudgetMs(deadline),
      environment: cleanEnv,
      ...(signal === undefined ? {} : { signal }),
    });
    const signIn = classifyClaudeAuthStatus(auth);
    if (signIn !== 'signed_in') return signIn;

    const left = remainingBudgetMs(deadline);
    if (left <= 0) return { status: 'timeout', detail: 'claude_budget_exhausted' };

    const requestId = 'temrax-models-1';
    const initLine =
      JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'initialize' },
      }) + '\n';

    let parsedResult: ClientLookupResult | null = null;
    const runResult = await runner.runProtocol(
      {
        executable,
        args: [
          '--print',
          '--safe-mode',
          '--setting-sources',
          '',
          '--verbose',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--no-session-persistence',
        ],
        cwd,
        timeoutMs: left,
        environment: cleanEnv,
        ...(signal === undefined ? {} : { signal }),
      },
      initLine,
      (line) => {
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (!isRecord(msg) || msg.type !== 'control_response') return;
        if (
          isRecord(msg.response) &&
          msg.response.request_id !== undefined &&
          msg.response.request_id !== requestId
        )
          return;
        parsedResult = parseClaudeInitializeResponse(msg);
        return { done: true };
      },
    );

    if (runResult.truncated === true)
      return { status: 'malformed', detail: 'claude_output_truncated' };
    if (parsedResult !== null) return parsedResult;
    if (runResult.timedOut) return { status: 'timeout', detail: 'claude_initialize_timeout' };
    if (!runResult.started) return { status: 'unavailable', detail: 'claude_not_started' };
    return { status: 'unavailable', detail: 'claude_no_control_response' };
  });
}

// ---------------------------------------------------------------------------
// Unified entrypoints: lookup one client, refresh & persist via `model-store.ts`
// ---------------------------------------------------------------------------

export interface ClientLookupOptions {
  readonly repository?: string;
  readonly executables?: Partial<Readonly<Record<ClientModelSource, string>>>;
  readonly runner?: ClientLookupRunner;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function formatFailureStep(status: ClientLookupFailureReason, detail: string | undefined): string {
  if (status === 'not_signed_in') return 'is not signed in';
  if (status === 'store_failed') return 'could not save its model list in the local store';
  if (detail !== undefined) {
    if (detail.includes('not_started')) return 'could not be started';
    if (detail.includes('login_empty')) return 'returned an empty sign-in status';
    if (detail.includes('login_ambiguous')) return 'could not confirm whether you are signed in';
    if (detail.includes('login_status') || detail.includes('auth_status'))
      return 'timed out while checking sign-in status';
    if (detail.includes('login_truncated') || detail.includes('auth_truncated'))
      return 'returned truncated sign-in output over the size limit';
    if (detail.includes('auth_json') || detail.includes('auth_shape'))
      return 'returned an unreadable sign-in status';
    if (detail.includes('login_') || detail.includes('auth_'))
      return 'did not answer the sign-in status check';
    if (detail.includes('truncated')) return 'returned truncated model output over the size limit';
    if (detail.includes('cursor') || status === 'partial_page')
      return 'returned only part of its model list';
    if (status === 'timeout') return 'timed out while answering the question for its models';
    if (status === 'malformed')
      return 'returned an unreadable answer to the question for its models';
  }
  if (status === 'timeout') return 'timed out while answering the question for its models';
  if (status === 'malformed') return 'returned an unreadable answer to the question for its models';
  if (status === 'partial_page') return 'returned only part of its model list';
  return 'did not answer the question for its models';
}

function noTrustedFolder(source: ClientModelSource): string {
  return `Temrax has no trusted installation folder for ${CLIENT_LABELS[source]} on this system.`;
}

function pathDiscovery(
  host: Pick<Host, 'environment' | 'platform'>,
  program: ReviewClient,
  repository: string | undefined,
) {
  const path = programOnPath(host, program);
  return path ? (locationProblem(repository, path) ?? 'path_only') : 'missing';
}

/** A saved list may have come from a different system. Never start a client to check a hint. */
export function clientRefreshProblem(host: Host, source: ClientModelSource, repository: string) {
  const program = CLIENT_PROGRAMS[source];
  if (!clientPlaces(host, program).length) return noTrustedFolder(source);
  const location = locateClientExecutable(host, source, undefined, repository);
  if (location.executable) return;
  const reason = location.reason ?? pathDiscovery(host, program, repository);
  if (reason === 'missing') return `${CLIENT_LABELS[source]} is not installed.`;
  if (reason === 'path_only')
    return `${CLIENT_LABELS[source]} was found only on PATH. Temrax cannot ask it for models there.`;
  return reason === 'inside_checkout'
    ? `${CLIENT_LABELS[source]} is inside the checkout. Temrax never starts clients there.`
    : `Temrax could not verify that ${CLIENT_LABELS[source]} is outside the checkout.`;
}

/** Shared with the live page. Only print installer defaults, never a path from the host. */
function describeMissingExecutable(
  host: Pick<Host, 'home' | 'platform' | 'environment' | 'programFolders'>,
  source: ClientModelSource,
  options: ClientLookupOptions,
  rejection: ReturnType<typeof locationProblem>,
): string {
  const label = CLIENT_LABELS[source];
  const program = CLIENT_PROGRAMS[source];
  const { repository } = options;
  if (options.executables?.[source] !== undefined && !rejection) {
    const installed = locateClientExecutable(host, source, undefined, repository);
    if (installed.executable)
      return `${label} found. Temrax could not read its model list because the specified executable is missing. Use the installed copy instead.`;
    rejection = installed.reason;
  }
  const reason = rejection ?? pathDiscovery(host, program, repository);
  const manual = `Enter a custom model name in Agents or run temrax agents set --agent <name> --client ${source} --models <model>:<effort>.`;
  if (reason === 'inside_checkout')
    return `${label} found inside the checkout. Temrax could not read its model list because it never starts clients there. ${manual}`;
  if (reason === 'unverified')
    return `${label} found. Temrax could not read its model list because it could not verify the installation is outside the checkout. ${manual}`;
  if (reason === 'missing') return `${label} is not installed.`;
  const folders = clientPlaces({ home: '~', platform: host.platform }, program).map((file) =>
    dirname(file).replaceAll('\\', '/'),
  );
  const found = `${label} found on PATH. Temrax could not read its model list.`;
  if (!folders.length) return `${found} ${noTrustedFolder(source)} ${manual}`;
  return (
    `${found} Temrax only asks clients in known installation folders outside the project. ` +
    `Install ${label} in ${folders.join(' or ')} and try again.`
  );
}

function describeClientFailure(
  home: string,
  source: ClientModelSource,
  executable: string,
  status: ClientLookupFailureReason,
  detail: string | undefined,
  knownVersion: string | null = null,
): string {
  const program = buildProgramDescriptor(home, source, executable, knownVersion);
  return `${program.label} (${program.path}) ${formatFailureStep(status, detail)}.`;
}

/** Runs one free, zero-token live model lookup for `source` without writing to disk. */
export async function lookupClientModels(
  host: Pick<Host, 'home' | 'platform' | 'environment' | 'programFolders'>,
  source: ClientModelSource,
  options: ClientLookupOptions = {},
): Promise<ClientLookupResult> {
  const location = locateClientExecutable(
    host,
    source,
    options.executables?.[source],
    options.repository,
  );
  if (location.executable === null) {
    return {
      status: 'not_installed',
      detail: describeMissingExecutable(host, source, options, location.reason),
    };
  }
  const executable = location.executable;
  const runner = options.runner ?? defaultClientLookupRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLIENT_LOOKUP_TIMEOUT_MS;
  const answer =
    source === 'antigravity'
      ? await lookupAntigravityModels(
          executable,
          host.environment,
          runner,
          timeoutMs,
          options.signal,
        )
      : source === 'codex'
        ? await lookupCodexModels(executable, host.environment, runner, timeoutMs, options.signal)
        : await lookupClaudeModels(executable, host.environment, runner, timeoutMs, options.signal);
  if (answer.status !== 'ok') {
    return {
      status: answer.status,
      detail: describeClientFailure(host.home, source, executable, answer.status, answer.detail),
    };
  }
  const version = answer.version ?? null;
  return {
    ...answer,
    version,
    program: buildProgramDescriptor(host.home, source, executable, version),
  };
}

export interface RefreshClientOptions extends ClientLookupOptions {
  readonly clients?: readonly ClientModelSource[];
  readonly force?: boolean;
  readonly now?: Date;
  readonly staleMs?: number;
}

/**
 * Ensures a client's stored model list is fresh (`<= 7 days`) or refreshes it on demand via the
 * shared `model-store.ts`. Confirmed `not_signed_in` or `not_installed` removes any stale
 * account-derived snapshot; interrupted, unreadable, timed-out, or unavailable lookups leave the
 * previous complete snapshot untouched on disk with its original age.
 */
export async function ensureClientModels(
  host: Pick<Host, 'home' | 'platform' | 'environment' | 'programFolders' | 'now'>,
  source: ClientModelSource,
  options: RefreshClientOptions = {},
): Promise<ClientRefreshOutcome> {
  const now = options.now ?? host.now?.() ?? new Date();
  const nowMs = now.getTime();
  const staleMs = options.staleMs ?? MODEL_LIST_STALE_MS;
  const stored = readModelSnapshot(host, source);
  const storedAgeMs = stored === null ? null : nowMs - Date.parse(stored.fetchedAt);
  const validStored = stored !== null && storedAgeMs !== null && storedAgeMs >= 0 ? stored : null;
  const storedAgeDays = validStored === null ? null : storedAgeMs! / DAY_MS;

  const stale =
    validStored === null
      ? true
      : options.staleMs === undefined
        ? isSnapshotStale(validStored, nowMs)
        : storedAgeMs! > staleMs;
  if (options.force !== true && validStored !== null && !stale)
    return { state: 'fresh_cached', snapshot: validStored, ageDays: storedAgeDays! };

  const live = await lookupClientModels(host, source, options);
  if (live.status === 'ok') {
    const snapshot: ModelListSnapshot = {
      schemaVersion: 1,
      source,
      fetchedAt: now.toISOString(),
      models: toStoredModels(live.models),
      ...(live.program === undefined ? {} : { program: live.program }),
    };
    try {
      writeModelSnapshot(host, snapshot);
      return { state: 'refreshed', snapshot };
    } catch {
      const detail = `Could not save the model list for ${CLIENT_LABELS[source]} in the local store (~/.temrax/state/models).`;
      if (validStored !== null) {
        return {
          state: 'preserved',
          reason: 'store_failed',
          detail,
          snapshot: validStored,
          ageDays: storedAgeDays!,
        };
      }
      return { state: 'unavailable', reason: 'store_failed', detail };
    }
  }

  let detail = live.detail;
  if (
    detail !== undefined &&
    validStored?.program?.version !== undefined &&
    detail.startsWith(`${CLIENT_LABELS[source]} (${validStored.program.path}) `)
  ) {
    detail =
      `${CLIENT_LABELS[source]} ${validStored.program.version} (${validStored.program.path}) ` +
      detail.slice(`${CLIENT_LABELS[source]} (${validStored.program.path}) `.length);
  }

  // Confirmed signed-out or uninstalled invalidates any older account-derived snapshot so
  // reopening the page falls back cleanly without leftover account data. Transient failures
  // (timeout, unavailable, malformed, partial_page) preserve the last complete snapshot.
  if (live.status === 'not_signed_in' || live.status === 'not_installed') {
    try {
      deleteModelSnapshot(host, source);
    } catch {
      // Best-effort cleanup of local store when entry is unwritable or replaced by a folder.
    }
    return {
      state: 'unavailable',
      reason: live.status,
      ...(detail === undefined ? {} : { detail }),
    };
  }

  if (validStored !== null) {
    return {
      state: 'preserved',
      reason: live.status,
      ...(detail === undefined ? {} : { detail }),
      snapshot: validStored,
      ageDays: storedAgeDays!,
    };
  }
  return {
    state: 'unavailable',
    reason: live.status,
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * Refreshes a subset (or all three) of client model lists matching `refreshVendorModels`'s summary
 * shape. Never called during `deliver`, `review`, `gate`, `init`, or page open.
 * `status: 'not_signed_in'` is distinct from refresh failures (`timeout`, `unavailable`, etc.),
 * and `keptPrevious: true` indicates an older snapshot was preserved on disk.
 */
export async function refreshClientModels(
  host: Pick<Host, 'home' | 'platform' | 'environment' | 'programFolders' | 'now'>,
  options: RefreshClientOptions = {},
): Promise<readonly ClientRefreshEntry[]> {
  const clients = options.clients ?? CLIENT_MODEL_SOURCES;
  const entries = await Promise.all(
    clients.map(async (source): Promise<ClientRefreshEntry> => {
      const outcome = await ensureClientModels(host, source, options);
      if (outcome.state === 'fresh_cached') {
        return {
          source,
          status: 'fresh',
          fetchedAt: outcome.snapshot.fetchedAt,
          keptPrevious: true,
          count: outcome.snapshot.models.length,
        };
      }
      if (outcome.state === 'refreshed') {
        return {
          source,
          status: 'updated',
          fetchedAt: outcome.snapshot.fetchedAt,
          keptPrevious: false,
          count: outcome.snapshot.models.length,
        };
      }
      if (outcome.state === 'preserved') {
        return {
          source,
          status: outcome.reason,
          fetchedAt: outcome.snapshot.fetchedAt,
          keptPrevious: true,
          count: outcome.snapshot.models.length,
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
        };
      }
      return {
        source,
        status: outcome.reason,
        fetchedAt: null,
        keptPrevious: false,
        count: null,
        ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
      };
    }),
  );
  return entries;
}
