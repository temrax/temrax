// A host for putting a new folder in place whose rename is refused as a test says, and whose pause
// and clock are the test's: no test waits, each counts pauses and renames.
import assert from 'node:assert/strict';
import { existsSync, renameSync } from 'node:fs';
import type { PublishHost } from '../../src/artifact.ts';

const HELD = ['EPERM', 'EACCES', 'EBUSY'];
const sleeper = new Int32Array(new SharedArrayBuffer(4));

const refused = (code: string): NodeJS.ErrnoException =>
  Object.assign(new Error(code + ': planted refusal'), { code });

// The real rename of a planted row. A scanner of the test computer that really holds a new file
// for a moment must not add a pause to the counts, so such a hold is waited out here; a name that
// is taken is refused as the system refuses it.
function renameThroughRealHolds(from: string, to: string): void {
  for (let tries = 0; ; tries++)
    try {
      return renameSync(from, to);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (tries === 200 || !HELD.includes(code) || existsSync(to)) throw error;
      Atomics.wait(sleeper, 0, 0, 50);
    }
}

/**
 * The rename is refused with `refusals[attempt - 1]` and is the real one where the list names none
 * (`always` refuses every rename with that code). The clock moves only while the host pauses.
 */
export function plantedHost(
  refusals: readonly string[] | { readonly always: string },
  whilePausing: (pause: number) => void | Promise<void> = () => {},
) {
  const seen = { renames: 0, pauses: [] as number[] };
  let clock = 0;
  const host: PublishHost = {
    platform: 'win32',
    rename(from, to) {
      seen.renames++;
      const code = Array.isArray(refusals)
        ? (refusals as readonly string[])[seen.renames - 1]
        : (refusals as { always: string }).always;
      if (code !== undefined) throw refused(code);
      renameThroughRealHolds(from, to);
    },
    pause(milliseconds) {
      // A wait without an end fails here instead of running on.
      assert.ok(seen.pauses.length < 60, 'the wait has no end');
      seen.pauses.push(milliseconds);
      clock += milliseconds;
      void whilePausing(seen.pauses.length);
    },
    now: () => clock,
  };
  return { host, seen };
}
