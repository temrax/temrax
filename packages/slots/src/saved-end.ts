// A supervisor may confirm a job's end before its holder dies. Keep that answer outside
// the generation's records so later damage need not strand an otherwise idle slot.
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ticket } from '@temrax/supervisor/host';

type Job = Pick<Ticket, 'generation' | 'token'>;
const evidence = (acquisition: string, job: Job) =>
  Buffer.from([acquisition, job.generation, job.token].join('\n'));

export function saveEnd(directory: string, acquisition: string, job: Job): void {
  try {
    writeFileSync(join(directory, 'ended-' + job.generation), evidence(acquisition, job), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
  } catch {
    // Both run and cancel can see the same end. A missing or partial copy grants nothing.
  }
}

/** Only for recovery after the holder has been proven dead. */
export function savedEnd(directory: string, acquisition: string, job: Job): boolean {
  try {
    if (!lstatSync(directory).isDirectory()) return false;
    const file = join(directory, 'ended-' + job.generation);
    const stat = lstatSync(file);
    const expected = evidence(acquisition, job);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size !== expected.length ||
      !readFileSync(file).equals(expected)
    )
      return false;
    // Both supervisors publish generation-N before launching. A newer start may not yet
    // be in the slot record. Require the complete sequence, with no links or extra names.
    const names = readdirSync(directory).filter((name) => name.startsWith('generation-'));
    if (names.length !== job.generation) return false;
    for (let number = 1; number <= job.generation; number++)
      if (!lstatSync(join(directory, 'generation-' + number)).isDirectory()) return false;
    return true;
  } catch {
    return false;
  }
}
