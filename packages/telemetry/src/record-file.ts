import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import type { TelemetryRecord } from '@temrax/core/observation';
import { TelemetryRecordRefusal } from './record.ts';

/**
 * Reads one source file as a telemetry record, only from inside the declared source location
 * (REQ-OBS-005; a transcript or rollout folder the configuration names). The operating system
 * resolves the root and the file with their links; the file must lie below the root, be a regular
 * file with one name (no symbolic or hard link to a file elsewhere) and stay within the bound.
 * Anything else is a `TelemetryRecordRefusal`, which the caller reports as a gap.
 */
export function readRecordFile(root: string, file: string, maximumBytes: number): TelemetryRecord {
  try {
    const realRoot = realpathSync.native(root);
    const entry = lstatSync(file);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > maximumBytes)
      throw new TelemetryRecordRefusal();
    const real = realpathSync.native(file);
    const below = relative(realRoot, real);
    if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
      throw new TelemetryRecordRefusal();
    const bytes = readFileSync(real);
    if (bytes.byteLength > maximumBytes) throw new TelemetryRecordRefusal();
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
  } catch (error) {
    if (error instanceof TelemetryRecordRefusal) throw error;
    throw new TelemetryRecordRefusal();
  }
}
