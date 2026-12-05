import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

/**
 * What the operating system says a process is: its start time and its command line, read from the
 * operating system and not from any slot or supervisor record. A PID alone is no identity: the
 * system hands a freed PID to the next new process at once, and under load that happens within
 * the milliseconds between a confirmed end and the check that follows. `null` when no process has
 * the PID. A query that fails is no answer and throws.
 */
export function processStamp(pid: number): string | null {
  const answer =
    process.platform === 'win32'
      ? spawnSync(
          join(
            process.env['SystemRoot'] ?? '',
            'System32',
            'WindowsPowerShell',
            'v1.0',
            'powershell.exe',
          ),
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
              `if ($p) { $p.CreationDate.ToUniversalTime().ToString('o') + ' ' + $p.CommandLine }`,
          ],
          { encoding: 'utf8' },
        )
      : spawnSync('ps', ['-o', 'lstart=', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8' });
  const text = typeof answer.stdout === 'string' ? answer.stdout.trim() : '';
  if (text !== '') return text;
  // `ps` exits 1 for an unknown PID and PowerShell exits 0 with no output; anything else failed.
  const none = process.platform === 'win32' ? answer.status === 0 : answer.status === 1;
  if (none && String(answer.stderr).trim() === '') return null;
  throw new Error(`the process query failed: ${String(answer.error ?? answer.stderr)}`);
}
