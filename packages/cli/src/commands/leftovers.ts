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
  /** Its process group on macOS. */
  readonly group?: number;
}

/** A step of the plan at its work. */
export interface RunningStep {
  /** Its first process: the runner of the command. */
  readonly root: number;
  /** Every process it holds, or `null` where the platform does not list them. */
  readonly processes: () => readonly number[] | null;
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
      return [{ pid: Number(entry), parent: Number(parent), name: programOf(entry, title) }];
    } catch {
      return [];
    }
  });
}

const WINDOWS_QUERY =
  'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) 0 $($_.Name)" }';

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
    : await output('/bin/ps', ['-x', '-o', 'pid=,ppid=,pgid=,comm='], {
        ...process.env,
        LC_ALL: 'C',
      });
  const line = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u;
  return text.split('\n').flatMap((row) => {
    const [, pid, parent, group, name] = line.exec(row) ?? [];
    if (name === undefined) return [];
    return [
      {
        pid: Number(pid),
        parent: Number(parent),
        name: name.slice(name.lastIndexOf('/') + 1),
        ...(windows ? {} : { group: Number(group) }),
      },
    ];
  });
}

/**
 * The processes of `all` that belong to a step and are not its runner. Windows knows them by the job
 * object. Linux hands an orphan to the supervisor's helper, so everything below that helper belongs
 * to the step. macOS hands it to the system. It keeps the group of the runner there, unless it left
 * that on purpose: then nobody can tell whose it is, and it is not named.
 */
export function leftoversOf(
  { runner, parent }: Pick<ReportIndex['process'], 'runner' | 'parent'>,
  step: RunningStep,
  all: readonly ListedProcess[],
  platform: NodeJS.Platform = process.platform,
): readonly ListedProcess[] {
  const held = step.processes();
  const own = new Set(held ?? []);
  if (platform === 'linux') own.add(parent);
  else if (held === null) for (const { pid, group } of all) if (group === runner) own.add(pid);
  if (platform === 'linux')
    for (let size = -1; size !== own.size;) {
      size = own.size;
      for (const entry of all) if (own.has(entry.parent)) own.add(entry.pid);
    }
  return all.filter(
    ({ pid }) => own.has(pid) && pid !== runner && !(platform === 'linux' && pid === parent),
  );
}
