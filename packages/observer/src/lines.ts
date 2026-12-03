// Bounded line reading: a file is read in 64 KiB chunks and no line beyond the limit is kept in
// memory. A line that is too long or not valid UTF-8 comes back without text.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

export interface Line {
  /** One-based line number. */
  readonly index: number;
  /** The line without its line feed; `null` when it is too long or not valid UTF-8. */
  readonly text: string | null;
  /** False only for a last line that has no line feed. */
  readonly complete: boolean;
  /** Byte offset just after this line. */
  readonly end: number;
}

const chunk = 64 * 1024;

export function* readLines(file: string, limit: number): Generator<Line> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const descriptor = openSync(file, 'r');
  const buffer = Buffer.alloc(chunk);
  let parts: Buffer[] = [];
  let size = 0;
  let index = 0;
  let offset = 0;
  const add = (part: Buffer) => {
    size += part.length;
    if (size <= limit) parts.push(Buffer.from(part));
    else parts = [];
  };
  const finish = (complete: boolean, end: number): Line => {
    let text: string | null = null;
    if (size <= limit)
      try {
        text = decoder.decode(Buffer.concat(parts));
      } catch {
        text = null;
      }
    parts = [];
    size = 0;
    return { index: ++index, text, complete, end };
  };
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error('Not a regular file');
    for (;;) {
      const length = readSync(descriptor, buffer, 0, chunk, offset);
      if (length === 0) break;
      const base = offset;
      offset += length;
      let begin = 0;
      for (let at = 0; at < length; at++)
        if (buffer[at] === 0x0a) {
          add(buffer.subarray(begin, at));
          yield finish(true, base + at + 1);
          begin = at + 1;
        }
      if (begin < length) add(buffer.subarray(begin, length));
    }
    if (size > 0) yield finish(false, offset);
  } finally {
    closeSync(descriptor);
  }
}
