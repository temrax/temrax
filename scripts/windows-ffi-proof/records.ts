// The keeper's file channel: one line per field, the ticket first, each record published atomically.
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export type RecordName =
  'keeper' | 'intent' | 'root' | 'empty' | 'receipt' | 'read-error' | 'error';

export function publish(
  generation: string,
  name: RecordName,
  fields: readonly (string | number | bigint)[],
): void {
  const target = join(generation, name);
  const temporary = target + '.' + randomUUID() + '.tmp';
  const file = openSync(temporary, 'wx');
  try {
    writeSync(file, fields.join('\n'));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, target);
}

/** The record's fields after the ticket, or undefined when it is absent or names another ticket. */
export function readRecord(
  generation: string,
  name: RecordName,
  ticket: string,
): string[] | undefined {
  const file = join(generation, name);
  if (!existsSync(file)) return undefined;
  const [owner, ...fields] = readFileSync(file, 'utf8').split('\n');
  return owner === ticket ? fields : undefined;
}

export const cancellationMarker = (generation: string, ticket: string): string =>
  join(generation, 'cancel-' + ticket);
