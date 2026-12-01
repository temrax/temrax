// Independent acceptance observer, specified before the adapter implementation.
// It reads workload-written procfs records and the current OS, never adapter records.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface Witness {
  pid: number;
  stat: string;
  pipe: string;
}
export function witness(folder: string, role: string): Witness {
  return JSON.parse(readFileSync(join(folder, role + '.json'), 'utf8')) as Witness;
}
export function nativeFields(stat: string): string[] {
  const match = /^\d+ \(.*\) (.*)$/s.exec(stat.trim());
  if (!match) throw new Error('invalid-test-observation');
  return match[1]!.split(' ');
}
export function survives(observed: Witness): boolean {
  let current: string;
  try {
    current = readFileSync('/proc/' + observed.pid + '/stat', 'utf8');
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  const before = nativeFields(observed.stat),
    after = nativeFields(current);
  return after[19] === before[19] && after[0] !== 'Z' && after[0] !== 'X';
}
export function cleanup(observed: Witness): void {
  if (survives(observed)) process.kill(observed.pid, 'SIGKILL');
}

export function holdsOutput(observed: Witness): boolean {
  if (!survives(observed)) return false;
  const directory = '/proc/' + observed.pid + '/fd';
  return readdirSync(directory).some((name) => {
    try {
      return readlinkSync(join(directory, name)) === observed.pipe;
    } catch (error) {
      if (['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  });
}
