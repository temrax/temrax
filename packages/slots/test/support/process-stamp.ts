import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { join } from 'node:path';

/** PowerShell prints the start time in ISO form, then the command line. */
const windowsIdentity = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z \S.*$/u;
/** `ps` prints the start time (`lstart`: weekday, month, day, time, year; the words follow the locale), then the arguments. */
const posixIdentity = /^\S+ \S+ +\d+ \d{2}:\d{2}:\d{2} \d{4} \S.*$/u;

/** A query that hangs fails the test (as a thrown timeout) instead of blocking its event loop. */
const QUERY_LIMIT_MS = 30000;

function query(pid: number): SpawnSyncReturns<string> {
  if (process.platform !== 'win32')
    return spawnSync('ps', ['-o', 'lstart=', '-o', 'args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: QUERY_LIMIT_MS,
    });
  const powershell = join(
    process.env['SystemRoot'] ?? '',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
        `if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') + ' ' + $p.CommandLine }`,
    ],
    { encoding: 'utf8', timeout: QUERY_LIMIT_MS },
  );
}

/**
 * What the operating system says a process is: its start time and its command line, read from the
 * operating system and not from any slot or supervisor record. A PID alone is no identity: the
 * system hands a freed PID to the next new process at once, and under load that happens within
 * the milliseconds between a confirmed end and the check that follows.
 *
 * `marker` is text only the process of this test has in its command line (its own pid file). A
 * process at the PID without it is another process that took the PID over: no stamp, as if no
 * process had it. `null` also when the system reports no process at the PID. A query that did not
 * complete, or an answer that is no complete identity, is no answer and throws.
 */
export function processStamp(pid: number, marker: string): string | null {
  const answer = query(pid);
  const text = answer.stdout.trim();
  const windows = process.platform === 'win32';
  if (answer.error === undefined && answer.signal === null) {
    // PowerShell exits 0 with no output for an unknown PID; `ps` exits 1 with no output.
    if (text === '' && answer.status === (windows ? 0 : 1) && answer.stderr.trim() === '')
      return null;
    if (answer.status === 0 && (windows ? windowsIdentity : posixIdentity).test(text))
      return text.includes(marker) ? text : null;
  }
  throw new Error(
    `the process query failed: ${String(answer.error ?? answer.signal ?? answer.status)}`,
  );
}
