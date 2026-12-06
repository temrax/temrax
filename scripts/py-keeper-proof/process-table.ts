import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { systemTool } from '../windows-proof/process-table.ts';
import type { Identity } from '../windows-proof/process-table.ts';

/** The run's node.exe and python.exe workload processes by role, as WMI lists them. */
export function observe(run: string): Map<string, Identity> {
  const query = fileURLToPath(new URL('./process-table.js', import.meta.url));
  const rows = execFileSync(systemTool('cscript.exe'), ['//nologo', '//E:JScript', query, run], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20000,
  }).trim();
  const processes = new Map<string, Identity>();
  for (const line of rows ? rows.split(/\r?\n/) : []) {
    const fields = /^([a-z-]+) (\d+) (\d+) (\d{14}\.\d{6}[+-]\d{3})$/.exec(line);
    if (!fields || processes.has(fields[1]!)) throw new Error('Ambiguous process table');
    processes.set(fields[1]!, {
      pid: Number(fields[2]),
      parent: Number(fields[3]),
      created: fields[4]!,
    });
  }
  return processes;
}
