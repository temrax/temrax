// The `file` destination: the journal is a folder of segment files below the stream's folder,
// `journal/<16-digit index>.jsonl`, one per append, numbered from 0 without gaps. An append writes
// its lines to a temporary file, syncs it and publishes it under the next index with a hard link,
// which the operating system refuses when that index exists. The compare-and-swap and the write
// are therefore one operation: a writer that read an older state, paused or lost its lock can
// never publish a second segment at the same place, and a published segment is always complete.
// Segments are never changed, truncated or removed.
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  checkLines,
  DestinationBroken,
  DestinationConflict,
  type JournalDestination,
} from './destination.ts';
import { namespaceFolder, ObservationPathError, type StreamLayout } from './layout.ts';
import { readLines } from './lines.ts';

/** The longest line a reader keeps; `readJournalEntry` itself accepts at most 64 Ki characters. */
export const lineByteLimit = 4 * 64 * 1024;

const segmentPattern = /^(\d{16})\.jsonl$/u;
const temporaryPattern = /^\.[0-9a-f]{32}\.tmp$/u;
const temporaryAge = 60 * 60 * 1000;
const segmentName = (index: number) => `${String(index).padStart(16, '0')}.jsonl`;

export function fileDestination(layout: StreamLayout): JournalDestination {
  // Segments the last complete read or append left; `undefined` until the journal was read.
  let expected: number | undefined;
  const folder = () => namespaceFolder(layout, [...layout.streamLevels, 'journal'], true);
  const segments = (path: string): string[] => {
    const names = readdirSync(path).filter((name) => segmentPattern.test(name));
    names.sort();
    names.forEach((name, index) => {
      if (name !== segmentName(index)) throw new DestinationBroken('segment_missing');
      const stat = lstatSync(join(path, name));
      if (!stat.isFile()) throw new ObservationPathError('link_in_namespace');
    });
    return names;
  };
  const destination: JournalDestination = {
    kind: 'file',
    namespace: layout.namespace,
    stream: layout.stream,
    async *lines() {
      expected = undefined;
      const path = folder();
      const names = segments(path);
      for (const name of names)
        for (const line of readLines(join(path, name), lineByteLimit))
          // A segment is published complete; a last line without a line feed was not written
          // by a destination and counts as one excluded line.
          yield line.complete ? (line.text ?? '') : '';
      expected = names.length;
    },
    async resume() {
      // Nothing can be torn: a segment appears only complete. Temporary files of a writer that
      // stopped before publishing are removed once they are old.
      expected = undefined;
      const path = folder();
      const now = Date.now();
      for (const name of readdirSync(path)) {
        if (!temporaryPattern.test(name)) continue;
        const stat = lstatSync(join(path, name), { throwIfNoEntry: false });
        if (stat?.isFile() && now - stat.mtimeMs > temporaryAge)
          rmSync(join(path, name), { force: true });
      }
      return { torn: false };
    },
    async appendAll(lines) {
      checkLines(lines, layout.stream, layout.privateAccount);
      if (lines.length === 0) return;
      if (expected === undefined) throw new DestinationConflict();
      const path = folder();
      const data = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const temporary = join(path, `.${randomBytes(16).toString('hex')}.tmp`);
      const descriptor = openSync(temporary, 'wx', 0o600);
      try {
        try {
          for (let written = 0; written < data.length;)
            written += writeSync(descriptor, data, written, data.length - written);
          fsyncSync(descriptor);
        } finally {
          closeSync(descriptor);
        }
        try {
          linkSync(temporary, join(path, segmentName(expected)));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DestinationConflict();
          throw error;
        }
      } finally {
        rmSync(temporary, { force: true });
      }
      expected += 1;
    },
    async append(line) {
      await destination.appendAll([line]);
    },
  };
  return destination;
}
