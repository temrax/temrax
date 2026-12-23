import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { TelemetryFile, TelemetryRecord } from '@temrax/core/observation';
import { TelemetryRecordRefusal } from './record.ts';

/** Any failure to read is a refusal, which the caller reports as a gap. */
function refusing<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof TelemetryRecordRefusal) throw error;
    throw new TelemetryRecordRefusal();
  }
}

/** The real path of a regular file with one name below the root. */
function checkedPath(root: string, file: string, maximumBytes: number): string {
  const realRoot = realpathSync.native(root);
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maximumBytes)
    throw new TelemetryRecordRefusal();
  const real = realpathSync.native(file);
  const below = relative(realRoot, real);
  if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
    throw new TelemetryRecordRefusal();
  return real;
}

/**
 * Reads one source file as a telemetry record, only from inside the declared source location
 * (REQ-OBS-005; a transcript or rollout folder the configuration names). The operating system
 * resolves the root and the file with their links; the file must lie below the root, be a regular
 * file with one name (no symbolic or hard link to a file elsewhere) and stay within the bound.
 * Anything else is a `TelemetryRecordRefusal`, which the caller reports as a gap.
 */
export function readRecordFile(root: string, file: string, maximumBytes: number): TelemetryRecord {
  return refusing(() => {
    const bytes = readFileSync(checkedPath(root, file, maximumBytes));
    if (bytes.byteLength > maximumBytes) throw new TelemetryRecordRefusal();
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  });
}

const PIECE_BYTES = 1024 * 1024;

/**
 * Opens one session file under the same rules, for a reading in pieces and so without a bound. What
 * the client writes after this moment belongs to the next reading. The caller closes the file.
 */
export function openRecordFile(root: string, file: string): TelemetryFile & { close(): void } {
  const handle = refusing(() => openSync(checkedPath(root, file, Infinity), 'r'));
  const close = () => closeSync(handle);
  let size: number;
  try {
    size = refusing(() => fstatSync(handle).size);
  } catch (error) {
    close();
    throw error;
  }
  function* pieces() {
    for (let at = 0; at < size;) {
      const piece = Buffer.allocUnsafeSlow(Math.min(PIECE_BYTES, size - at));
      const read = refusing(() => readSync(handle, piece, 0, piece.length, at));
      if (read === 0) return;
      yield piece.subarray(0, read);
      at += read;
    }
  }
  return { pieces, close };
}
