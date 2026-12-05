import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** A query that hangs fails the test (as a thrown timeout) instead of blocking its event loop. */
const QUERY_LIMIT_MS = 30000;

/** What the operating system says about when a process started: digits only, never text. */
export interface ProcessStart {
  /** The start time as the operating system counts it; equal for the same process only. */
  readonly id: string;
  /** The start time as milliseconds since the epoch, where the system gives it that way. */
  readonly wallClockMs: number | undefined;
}

function windowsStart(pid: number): ProcessStart | null {
  const powershell = join(
    process.env['SystemRoot'] ?? '',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const answer = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
        'if ($p) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() }',
    ],
    { encoding: 'utf8', timeout: QUERY_LIMIT_MS },
  );
  const text = answer.stdout.trim();
  if (answer.error === undefined && answer.signal === null && answer.status === 0) {
    // No output and no error output: the system knows no process with this PID.
    if (text === '' && answer.stderr.trim() === '') return null;
    if (/^\d{12,16}$/u.test(text)) return { id: text, wallClockMs: Number(text) };
  }
  throw new Error(`the process query failed: ${String(answer.error ?? answer.signal ?? text)}`);
}

function linuxStart(pid: number): ProcessStart | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // Field 22 of `stat`, in clock ticks since boot; the name in field 2 may hold spaces and
  // brackets, so the fields are counted from its closing bracket (field 3 is the first after it).
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = fields[19];
  if (ticks === undefined || !/^\d+$/u.test(ticks))
    throw new Error('the process query failed: no start time in /proc/<pid>/stat');
  return { id: ticks, wallClockMs: undefined };
}

/**
 * When the process with `pid` started, from the operating system and not from any slot or
 * supervisor record; `null` when the system knows no process with that PID. A PID alone is no
 * identity: the system hands a freed PID to the next new process at once, and under load that
 * happens within the milliseconds between a confirmed end and the check that follows. The PID with
 * its start time is one process only. A query that did not complete is no answer and throws.
 */
export function processStart(pid: number): ProcessStart | null {
  if (process.platform === 'win32') return windowsStart(pid);
  if (process.platform === 'linux') return linuxStart(pid);
  throw new Error(`no process query on ${process.platform}`);
}

/**
 * The identity of the process that wrote `pidFile` as its own PID: its start time, or `null` when
 * no such process is known at the PID. Where the system gives wall-clock start times, a process
 * that started after the file was written is another one that took the PID over (the writer lived
 * at least until it wrote), so it gives `null` as well.
 */
export function writerStamp(pid: number, pidFile: string): string | null {
  const start = processStart(pid);
  if (start === null) return null;
  if (start.wallClockMs !== undefined && start.wallClockMs > statSync(pidFile).mtimeMs) return null;
  return start.id;
}
