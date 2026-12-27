// What a collection remembers beside the journal. Such a file is no record: whatever it holds can be
// asked for again or is only missing from the next view.
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface MemoryFile {
  /** What the file holds, or `undefined` when it is not there or no JSON. */
  read(): unknown;
  /** Replaces what is remembered. */
  keep(value: object): void;
}

export function memoryFile(folder: string, name: string): MemoryFile {
  const file = join(folder, name);
  return {
    read() {
      try {
        return JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        return undefined;
      }
    },
    keep(value) {
      const draft = join(folder, `${name}.${randomUUID()}.tmp`);
      try {
        writeFileSync(draft, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(draft, file);
      } catch {
        // A folder that cannot be written costs the next collection a question, and nothing else.
        rmSync(draft, { force: true });
      }
    },
  };
}
