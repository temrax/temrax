import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const fixture = fileURLToPath(new URL('./fixture.ts', import.meta.url));
export const systemTool = (name: string) => join(process.env.SystemRoot!, 'System32', name);

export interface Identity {
  pid: number;
  parent: number;
  created: string;
}

export function observe(run: string): Map<string, Identity> {
  const query = fileURLToPath(new URL('./process-table.js', import.meta.url));
  const rows = execFileSync(systemTool('cscript.exe'), ['//nologo', '//E:JScript', query, run], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  }).trim();
  const processes = new Map<string, Identity>();
  for (const line of rows ? rows.split(/\r?\n/) : []) {
    const fields = /^(\w+) (\d+) (\d+) (\d{14}\.\d{6}[+-]\d{3})$/.exec(line);
    if (!fields || processes.has(fields[1]!)) throw new Error('Ambiguous process table');
    processes.set(fields[1]!, {
      pid: Number(fields[2]),
      parent: Number(fields[3]),
      created: fields[4]!,
    });
  }
  return processes;
}

export function sameProcess(left: Identity, right?: Identity): boolean {
  return left.pid === right?.pid && left.created === right.created;
}
