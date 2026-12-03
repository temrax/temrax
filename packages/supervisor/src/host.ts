// The supervisor of the running host and process identity as the supervisor reads it (record 0007
// decisions 2, 6 and 8). Packages above the supervisor (slots) use this entry and never branch on
// the platform themselves.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import * as windows from './windows/index.ts';
import * as posix from './posix/index.ts';
import { prepare } from './windows/compiler.ts';
import { processIdentity, requirePlatform } from './posix/state.ts';
import type { Command, State, Ticket } from './windows/index.ts';

export type { Command, State, Ticket };

/** A process as the supervisor identifies it: process ID and the OS start identity. */
export interface ProcessIdentity {
  readonly pid: number;
  /** Windows: creation time as 17 or 18 decimal digits; Linux: `<boot id>:<start ticks>`. */
  readonly created: string;
}
/** `ended` only when the operating system proves it; anything not proven is `unknown`. */
export type IdentityState = 'living' | 'ended' | 'unknown';
export interface IdentityProbe {
  /** The calling process; throws `identity-unavailable` when the OS gives no identity. */
  current(): ProcessIdentity;
  state(identity: ProcessIdentity): IdentityState;
}
export interface HostSupervisor {
  start(jobDirectory: string, command: Command, requestId?: string): Promise<Ticket>;
  inspect(ticket: Ticket): State;
  cancel(ticket: Ticket): State;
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

function windowsProbe(helperDirectory: string): IdentityProbe {
  let helper: string | undefined;
  const run = (args: readonly string[]) => {
    if (helper === undefined) {
      mkdirSync(helperDirectory, { recursive: true, mode: 0o700 });
      helper = prepare(helperDirectory);
    }
    return spawnSync(helper, args, { windowsHide: true, timeout: 5000, encoding: 'utf8' });
  };
  return {
    current() {
      const answer = run(['birth', String(process.pid)]);
      if (answer.status !== 0 || !windowsCreated.test(answer.stdout))
        throw new Error('identity-unavailable');
      return { pid: process.pid, created: answer.stdout };
    },
    state(identity) {
      if (!validPid(identity.pid) || !windowsCreated.test(identity.created)) return 'unknown';
      try {
        // The helper answers 0 for the same living process, 3 for a free PID, another creation
        // time or an exited process, and anything else when the OS query failed.
        const status = run(['identity', String(identity.pid), identity.created]).status;
        return status === 0 ? 'living' : status === 3 ? 'ended' : 'unknown';
      } catch {
        return 'unknown';
      }
    },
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

/**
 * The identity probe of this host. On Windows the supervisor's native helper is built once into
 * `helperDirectory` (an absolute folder the user owns, apart from every job directory); Linux reads
 * procfs.
 */
export function identityProbe(helperDirectory: string): IdentityProbe {
  return process.platform === 'win32' ? windowsProbe(helperDirectory) : linuxProbe;
}

const environmentName = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Windows compares environment names without regard to case; Linux compares them exactly.
const nameKey = (name: string) => (process.platform === 'win32' ? name.toUpperCase() : name);
/**
 * A job's own values over the caller's environment, one entry per name as this platform compares
 * names; inherited entries a supervised command cannot receive are left out.
 */
export function runEnvironment(extra: Readonly<Record<string, string>>): Record<string, string> {
  const environment: Record<string, string> = { ...extra };
  const seen = new Set(Object.keys(extra).map(nameKey));
  for (const [name, value] of Object.entries(process.env)) {
    const key = nameKey(name);
    if (
      value === undefined ||
      !environmentName.test(name) ||
      seen.has(key) ||
      !value.isWellFormed() ||
      value.includes('\0')
    )
      continue;
    seen.add(key);
    environment[name] = value;
  }
  return environment;
}

/** The supervisor implementation of this host: Windows, or Linux including WSL 2. */
export const hostSupervisor: HostSupervisor =
  process.platform === 'win32'
    ? {
        start(jobDirectory, command, requestId) {
          mkdirSync(jobDirectory, { recursive: true, mode: 0o700 });
          return windows.start(jobDirectory, command, requestId);
        },
        inspect: windows.inspect,
        cancel: windows.cancel,
        recover: windows.recover,
      }
    : {
        start: posix.start,
        inspect: posix.inspect,
        cancel: posix.cancel,
        recover: posix.recover,
      };
