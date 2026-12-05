import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A query that hangs fails the test (as a thrown timeout) instead of blocking its event loop. */
const QUERY_LIMIT_MS = 15000;

function windowsStart(pid: number): string | null {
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
      // One snapshot of the process table: a process that ends meanwhile is simply missing, while
      // the .NET process class fails on it in a way no answer tells from a real failure.
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
        'if ($p) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() }',
    ],
    { encoding: 'utf8', timeout: QUERY_LIMIT_MS },
  );
  const text = answer.stdout.trim();
  if (answer.error === undefined && answer.signal === null && answer.status === 0) {
    // No output and no error output: the system knows no process with this PID.
    if (text === '' && answer.stderr.trim() === '') return null;
    if (/^\d{12,16}$/u.test(text)) return text;
  }
  throw new Error(
    `the process query failed: ${String(answer.error ?? answer.signal ?? answer.status)} ${text} ${answer.stderr.trim()}`,
  );
}

function linuxStart(pid: number): string | null {
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  // Field 22 of `stat`, in clock ticks since boot; the name in field 2 may hold spaces and
  // brackets, so the fields are counted from its closing bracket (field 3 is the first after it).
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (ticks === undefined || !/^\d+$/u.test(ticks))
    throw new Error('the process query failed: no start time in /proc/<pid>/stat');
  return ticks;
}

/**
 * When the process with `pid` started, as the operating system counts it (digits only; equal for
 * the same process only), read from the operating system and not from any slot or supervisor
 * record; `null` when the system knows no process with that PID. A PID alone is no identity: the
 * system hands a freed PID to the next new process at once, and under load that happens within
 * the milliseconds between a confirmed end and the check that follows. The PID with its start time
 * is one process only. A query that did not complete is no answer and throws.
 */
export function processStart(pid: number): string | null {
  if (process.platform === 'win32') return windowsStart(pid);
  if (process.platform === 'linux') return linuxStart(pid);
  throw new Error(`no process query on ${process.platform}`);
}
