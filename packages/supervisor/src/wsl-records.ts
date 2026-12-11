import { decodeNativePath } from '@temrax/core';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The file reads the walk makes; a seam for tests. */
export interface RecordFiles {
  readonly lstat: (
    path: string,
  ) => Promise<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>;
  readonly readdir: (folder: string, options: { encoding: 'buffer' }) => Promise<Buffer[]>;
  readonly readFile: (path: string, options: { signal: AbortSignal }) => Promise<Buffer>;
}
const FILES: RecordFiles = { lstat, readdir, readFile };

/**
 * The session records below a folder whose names end in the suffix, in walk order. The walk reads
 * asynchronously: a cancel stops it at its next step (between entries, and inside a file read),
 * with the signal's abort error. A linked entry or a folder that is none fails the walk.
 */
export async function readRecords(
  directory: string,
  suffix: string,
  signal: AbortSignal,
  files: RecordFiles = FILES,
): Promise<string[]> {
  const records: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    signal.throwIfAborted();
    if (!(await files.lstat(folder)).isDirectory()) throw new Error('invalid-record-directory');
    for (const bytes of await files.readdir(folder, { encoding: 'buffer' })) {
      signal.throwIfAborted();
      const name = decodeNativePath(bytes);
      const path = join(folder, name),
        entry = await files.lstat(path);
      signal.throwIfAborted();
      if (entry.isSymbolicLink()) throw new Error('linked-record');
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && name.endsWith(suffix))
        records.push(decodeNativePath(await files.readFile(path, { signal })));
    }
  };
  await walk(directory);
  return records;
}
