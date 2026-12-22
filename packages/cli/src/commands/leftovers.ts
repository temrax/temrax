// Names the processes a test command left running. A step ends only when every process it started
// has ended, so a compiler or build daemon holds it until the runtime limit; the user has to see
// which one. Asked only while a step waits, so a normal run costs nothing.
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { ReportIndex } from './judge.ts';

export interface ListedProcess {
  readonly pid: number;
  readonly parent: number;
  readonly name: string;
  /** When it started, in milliseconds; `null` where the platform's listing does not say. */
  readonly startedAt: number | null;
}

/** The file a process runs. A program may give itself a title that says nothing to the user. */
function programOf(pid: string, title: string): string {
  try {
    return basename(readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/u, ''));
  } catch {
    return title;
  }
}

function linuxProcesses(): ListedProcess[] {
  return readdirSync('/proc').flatMap((entry) => {
    if (!/^[0-9]+$/u.test(entry)) return [];
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      const [state, parent] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (state === 'Z') return [];
      const title = stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')'));
      return [
        {
          pid: Number(entry),
          parent: Number(parent),
          name: programOf(entry, title),
          startedAt: null,
        },
      ];
    } catch {
      return [];
    }
  });
}

const WINDOWS_QUERY =
  'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "$($_.ProcessId) $($_.ParentProcessId) $(([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()) $($_.Name)" } }';

function output(file: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      { env, windowsHide: true, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => resolve(error ? '' : stdout),
    );
  });
}

/** The processes of this machine; empty when they cannot be listed. */
export async function listProcesses(): Promise<readonly ListedProcess[]> {
  if (process.platform === 'linux') return linuxProcesses();
  const windows = process.platform === 'win32';
  const root = process.env['SystemRoot'] ?? 'C:\\Windows';
  const text = windows
    ? await output(
        join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY],
        process.env,
      )
    : await output('/bin/ps', ['-x', '-o', 'pid=,ppid=,lstart=,comm='], {
        ...process.env,
        LC_ALL: 'C',
      });
  const line = windows
    ? /^\s*(\d+) (\d+) (\d+) (.+?)\s*$/u
    : /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.+?)\s*$/u;
  return text.split('\n').flatMap((row) => {
    const [, pid, parent, started, name] = line.exec(row) ?? [];
    if (name === undefined) return [];
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        name: name.slice(name.lastIndexOf('/') + 1),
        startedAt: windows ? Number(started) : Date.parse(started!),
      },
    ];
  });
}

/**
 * The processes of `all` that the command of `index` started and that outlived it. Linux hands an
 * orphan to the runner's own parent, the supervisor's helper, so everything below that helper
 * belongs to the command. Elsewhere an orphan has lost its parent; one that started while the
 * command ran counts.
 */
export function leftoversOf(
  index: ReportIndex,
  all: readonly ListedProcess[],
  platform: NodeJS.Platform = process.platform,
): readonly ListedProcess[] {
  const { runner, parent, command, startedAt, endedAt } = index.process;
  const alive = new Set(all.map((entry) => entry.pid));
  // The clock of a process listing is only as fine as a second on macOS.
  const during = (entry: ListedProcess) =>
    entry.startedAt !== null &&
    entry.startedAt >= startedAt - 1000 &&
    entry.startedAt <= endedAt + 1000;
  const own = new Set(
    platform === 'linux'
      ? [parent]
      : [
          runner,
          ...(command === null ? [] : [command]),
          ...all
            .filter((entry) => (!alive.has(entry.parent) || entry.parent === 1) && during(entry))
            .map((entry) => entry.pid),
        ],
  );
  for (let size = -1; size !== own.size;) {
    size = own.size;
    for (const entry of all) if (own.has(entry.parent)) own.add(entry.pid);
  }
  return all.filter(
    (entry) =>
      own.has(entry.pid) &&
      entry.pid !== runner &&
      !(platform === 'linux' && entry.pid === parent) &&
      // A number the system gave to a new process after the command had ended.
      (platform === 'linux' || during(entry)),
  );
}
