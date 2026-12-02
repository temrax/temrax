// The `file` destination: one append-only file per stream, `journal.jsonl` below the stream's
// folder. It is opened for appending only and never truncated; an interrupted write is ended with
// a line feed, so the torn fragment stays as a line that readers exclude.
import { closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { checkLines, DestinationConflict, type JournalDestination } from './destination.ts';
import { namespaceFolder, ObservationPathError, type StreamLayout } from './layout.ts';
import { readLines } from './lines.ts';

/** The longest line a reader keeps; `parseJournalEntry` itself accepts at most 64 Ki characters. */
export const lineByteLimit = 4 * 64 * 1024;

export function fileDestination(layout: StreamLayout): JournalDestination {
  // Bytes the last complete read or append left; `undefined` until the journal was read.
  let expected: number | undefined;
  const file = () => join(namespaceFolder(layout, layout.streamLevels, true), 'journal.jsonl');
  const existing = (path: string): boolean => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isFile()) throw new ObservationPathError('link_in_namespace');
    return true;
  };
  const write = (path: string, data: Buffer, check: (size: number) => void) => {
    const descriptor = openSync(path, 'a', 0o600);
    try {
      check(fstatSync(descriptor).size);
      for (let written = 0; written < data.length;)
        written += writeSync(descriptor, data, written, data.length - written);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  };
  const destination: JournalDestination = {
    kind: 'file',
    namespace: layout.namespace,
    stream: layout.stream,
    async *lines() {
      expected = undefined;
      const path = file();
      let end = 0;
      if (existing(path))
        for (const line of readLines(path, lineByteLimit)) {
          if (!line.complete) break;
          end = line.end;
          yield line.text ?? '';
        }
      expected = end;
    },
    async resume() {
      expected = undefined;
      const path = file();
      if (!existing(path)) return { torn: false };
      const descriptor = openSync(path, 'r');
      let last: number | undefined;
      try {
        const size = fstatSync(descriptor).size;
        if (size > 0) {
          const byte = Buffer.alloc(1);
          readSync(descriptor, byte, 0, 1, size - 1);
          last = byte[0];
        }
      } finally {
        closeSync(descriptor);
      }
      if (last === undefined || last === 0x0a) return { torn: false };
      write(path, Buffer.from('\n'), () => {});
      return { torn: true };
    },
    async appendAll(lines) {
      checkLines(lines, layout.stream);
      if (lines.length === 0) return;
      if (expected === undefined) throw new DestinationConflict();
      const path = file();
      existing(path);
      const data = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const base = expected;
      write(path, data, (size) => {
        if (size !== base) throw new DestinationConflict();
      });
      expected = base + data.length;
    },
    async append(line) {
      await destination.appendAll([line]);
    },
  };
  return destination;
}
