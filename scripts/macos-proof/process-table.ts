// The independent observer: the system's `ps`, read by a per-run marker in the command line. It
// shares no code with the helper or the keeper under test. A fixture process is a Node process whose
// arguments start with the fixture: the keeper's own arguments end with the same words and are not
// a fixture process.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const fixture = fileURLToPath(new URL('./fixture.ts', import.meta.url));

export interface Observed {
  readonly pid: number;
  readonly parent: number;
  readonly group: number;
  /** Start time as `ps` prints it in the C locale, to the second. */
  readonly started: string;
}

/** The living fixture processes of one run, by role; zombies carry no command line and drop out. */
export function observe(run: string): Map<string, Observed> {
  const rows = execFileSync('/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,command='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    timeout: 10000,
  });
  const processes = new Map<string, Observed>();
  const prefix = process.execPath + ' ' + fixture + ' ';
  const suffix = new RegExp(' ' + run + ' ([a-z-]+)$');
  for (const line of rows.split('\n')) {
    const fields =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line);
    const role = fields?.[5]!.startsWith(prefix) && suffix.exec(fields[5]!)?.[1];
    if (!fields || !role) continue;
    if (processes.has(role)) throw new Error('Ambiguous process table');
    processes.set(role, {
      pid: Number(fields[1]),
      parent: Number(fields[2]),
      group: Number(fields[3]),
      started: fields[4]!,
    });
  }
  return processes;
}

export function sameProcess(left: Observed, right?: Observed): boolean {
  return left.pid === right?.pid && left.started === right.started;
}
