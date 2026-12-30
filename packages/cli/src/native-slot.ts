import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SlotOccupation } from '@temrax/supervisor/execution';
import * as posixSupervisor from '@temrax/supervisor/posix';
import * as windowsSupervisor from '@temrax/supervisor/windows';

// Every native CLI job of the host, from any installation or version, shares one job directory of
// the supervisor, and the supervisor's start refuses a second job there as `occupied` while the
// first is live. Before a job that may start a native CLI, `route` waits for that job directory with
// a bound instead of failing. The supervisor stays the only authority: the wait reads the same
// record and makes the same inspection its start makes first, and when the record cannot be read,
// the job starts and the supervisor decides as before.

/** What a wait for the native job directory needs; tests replace the clock and the inspection. */
export interface NativeSlotSeams {
  // Whether the last job of the job directory is live: reserved, running, asked to stop, or still
  // starting. Every other state, an unused job directory and an unreadable record count as not live.
  readonly occupied: (jobDirectory: string) => boolean;
  // Structured occupation details for a live holder, inspected once per poll when provided.
  readonly occupation?: (jobDirectory: string) => SlotOccupation | null;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export type NativeSlotWait =
  | { readonly outcome: 'free'; readonly waitedMs: number }
  | {
      readonly outcome: 'occupied';
      readonly waitedMs: number;
      readonly occupation?: SlotOccupation;
    };

/** How often an occupied job directory is inspected again; on Windows each inspection runs the keeper. */
export const NATIVE_SLOT_POLL_MS = 5000;

/** Whether the supervisor still works on a job in this state. */
export const live = (state: {
  readonly state: windowsSupervisor.State['state'] | posixSupervisor.State['state'] | 'unused';
  readonly reason?: string | null;
}): boolean =>
  state.state === 'reserved' ||
  state.state === 'running' ||
  state.state === 'stop-requested' ||
  (state.state === 'unconfirmed' &&
    (state.reason === 'starting' || state.reason === 'writer-outstanding'));

/** Structured occupation details when the last job of a native job directory is live, else null. */
export function nativeSlotOccupation(
  jobDirectory: string,
  platform: NodeJS.Platform,
): SlotOccupation | null {
  if (!existsSync(jobDirectory)) return null;
  try {
    if (platform === 'win32') {
      const diagnosed = windowsSupervisor.diagnose(jobDirectory);
      if (diagnosed.state === 'unused' || diagnosed.generation === null || !live(diagnosed))
        return null;
      return {
        slot: jobDirectory,
        generation: diagnosed.generation,
        since: diagnosed.since,
        state: diagnosed.state,
        reason: diagnosed.state === 'unconfirmed' ? diagnosed.reason : null,
      };
    }
    const ticket = posixSupervisor.recover(jobDirectory);
    if (ticket === undefined) return null;
    const state = posixSupervisor.inspect(ticket);
    if (!live(state)) return null;
    return {
      slot: jobDirectory,
      generation: ticket.generation,
      since: posixSupervisor.generationSince(join(jobDirectory, `generation-${ticket.generation}`)),
      state: state.state,
      reason: state.state === 'unconfirmed' ? state.reason : null,
    };
  } catch {
    return null;
  }
}

/** Whether the last job of a native job directory of this host is live. */
export function nativeSlotOccupied(jobDirectory: string, platform: NodeJS.Platform): boolean {
  return nativeSlotOccupation(jobDirectory, platform) !== null;
}

export function nativeSlotSeams(platform: NodeJS.Platform): NativeSlotSeams {
  return {
    occupied: (jobDirectory) => nativeSlotOccupied(jobDirectory, platform),
    occupation: (jobDirectory) => nativeSlotOccupation(jobDirectory, platform),
    now: Date.now,
    sleep: (ms) => delay(ms),
  };
}

const seconds = (ms: number) => Math.ceil(ms / 1000);

/**
 * Waits until the native job directory holds no live job, at most `boundMs`. An inspection's
 * answer counts only when the inspection ended within the bound; one that ends after it stops the
 * wait as occupied, whatever it found. Each step is reported through `notify`: the wait begins, the
 * job directory is free, or it is not found free within the bound.
 */
export async function waitForNativeSlot(
  jobDirectory: string,
  boundMs: number,
  seams: NativeSlotSeams,
  notify: (line: string) => void,
): Promise<NativeSlotWait> {
  const started = seams.now();
  let lastOccupation: SlotOccupation | null = null;
  for (let first = true; ; first = false) {
    const current = seams.occupation ? seams.occupation(jobDirectory) : null;
    const occupied = seams.occupation ? current !== null : seams.occupied(jobDirectory);
    if (current !== null) lastOccupation = current;
    const waitedMs = seams.now() - started;
    if (waitedMs > boundMs || (occupied && waitedMs >= boundMs)) {
      notify(
        `temrax route: the native job slot was not found free within ${seconds(boundMs)} s; the job does not start`,
      );
      return lastOccupation === null
        ? { outcome: 'occupied', waitedMs }
        : { outcome: 'occupied', waitedMs, occupation: lastOccupation };
    }
    if (!occupied) {
      if (!first)
        notify(
          `temrax route: the native job slot is free after ${seconds(waitedMs)} s; the job starts`,
        );
      return { outcome: 'free', waitedMs };
    }
    if (first)
      notify(
        `temrax route: the native job slot is occupied by another job; waiting up to ${seconds(boundMs)} s for it to end`,
      );
    await seams.sleep(Math.min(NATIVE_SLOT_POLL_MS, boundMs - waitedMs));
  }
}
