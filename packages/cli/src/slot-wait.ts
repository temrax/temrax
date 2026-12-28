// Visible feedback when a command waits behind occupied slots: after a short delay, one stderr
// line names who holds the place, since when, and that nothing is wrong. Uses the existing
// `options.queued` callback of `@temrax/slots` without touching slot admission.
import type { HoldView, QueuedWait, SlotStatus, Slots } from '@temrax/slots';

/** Delay before showing a slot-wait notice, so brief handoffs stay quiet. */
export const SLOT_WAIT_NOTICE_MS = 3_000;

const SHOWN_HOLDERS = 4;
const ISO_UTC = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.\d+)?Z$/u;
const REASSURANCE = 'Nothing is wrong; this run starts automatically when a slot is free.';

export interface SlotWaitSeam {
  readonly delayMs?: number;
  readonly schedule?: (callback: () => void, ms: number) => () => void;
}

const singleLine = (value: string) => value.replaceAll(/\p{Cc}/gu, '?');

function formatHeldSince(acquiredAt: string): string {
  const match = ISO_UTC.exec(acquiredAt);
  return match === null ? singleLine(acquiredAt) : `${match[1]} ${match[2]} UTC`;
}

function orderedHolds(holds: SlotStatus['holds']): readonly HoldView[] {
  return [...holds].sort(
    (a, b) =>
      a.acquiredAt.localeCompare(b.acquiredAt) ||
      a.entry.localeCompare(b.entry) ||
      (a.slots[0] ?? 0) - (b.slots[0] ?? 0) ||
      a.acquisition.localeCompare(b.acquisition),
  );
}

function earlierWaiters(
  waiting: SlotStatus['waiting'],
  acquisition: string,
): SlotStatus['waiting'] {
  const index = waiting.findIndex((entry) => entry.acquisition === acquisition);
  return index > 0 ? waiting.slice(0, index) : [];
}

function formatHold(hold: HoldView): string {
  return `${singleLine(hold.label)} pid ${hold.holder.pid} since ${formatHeldSince(hold.acquiredAt)}`;
}

/** One single-line status notice naming current slot holders, since when, and reassurance. */
export function formatSlotWaitNotice(status: SlotStatus | null, wait: QueuedWait): string {
  const exclusive = wait.window || (status?.holds.some((hold) => hold.entry === 'window') ?? false);
  const target = exclusive ? 'the exclusive slot' : 'a free slot';
  if (status === null) return `Waiting for ${target}. ${REASSURANCE}`;

  const ahead = earlierWaiters(status.waiting, wait.acquisition);
  const queueNote = ahead.length > 0 ? `; ${ahead.length} ahead in queue` : '';

  if (status.holds.length > 0) {
    const holds = orderedHolds(status.holds);
    const listed = holds.slice(0, SHOWN_HOLDERS).map(formatHold).join(', ');
    const extra = holds.length > SHOWN_HOLDERS ? ` and ${holds.length - SHOWN_HOLDERS} more` : '';
    if (holds.every((hold) => hold.holderState === 'ended'))
      return `Waiting for ${target} (held by ${listed}${extra}, holder ended${queueNote}). Check "temrax slot status" if it does not clear.`;
    return `Waiting for ${target} (held by ${listed}${extra}${queueNote}). ${REASSURANCE}`;
  }

  if (ahead.length > 0) {
    const names = ahead
      .slice(0, SHOWN_HOLDERS)
      .map((entry) => singleLine(entry.label))
      .join(', ');
    const extra = ahead.length > SHOWN_HOLDERS ? ` and ${ahead.length - SHOWN_HOLDERS} more` : '';
    return `Waiting for ${target} (${ahead.length} ahead in queue: ${names}${extra}). ${REASSURANCE}`;
  }

  return `Waiting for ${target}. ${REASSURANCE}`;
}

function defaultSchedule(callback: () => void, ms: number): () => void {
  const timer = setTimeout(callback, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

function isStillQueued(status: SlotStatus, acquisition: string): boolean {
  return (
    !status.holds.some((hold) => hold.acquisition === acquisition) &&
    status.waiting.some((entry) => entry.acquisition === acquisition)
  );
}

async function readStatus(slots: Pick<Slots, 'status'>): Promise<SlotStatus | null> {
  try {
    return await slots.status();
  } catch {
    return null;
  }
}

/**
 * Wraps `slots` so a queued `acquire` prints one notice through `show` if it is still waiting
 * after `delayMs`. Uncontested or brief waits stay silent, and notice failures never fail a run.
 */
export function withSlotWaitNotice(
  slots: Slots,
  show: (line: string) => void,
  seam: SlotWaitSeam = {},
): Slots {
  const delayMs = seam.delayMs ?? SLOT_WAIT_NOTICE_MS;
  const schedule = seam.schedule ?? defaultSchedule;
  return {
    ...slots,
    async acquire(request, options) {
      let settled = false;
      let cancelTimer: (() => void) | null = null;
      const stop = () => {
        settled = true;
        cancelTimer?.();
        cancelTimer = null;
      };
      const emit = async (wait: QueuedWait) => {
        if (settled) return;
        const status = await readStatus(slots);
        if (settled) return;
        // Admission is recorded in holds before resource leases complete, so status can already
        // show this acquisition held (or dequeued) while acquire() has not settled yet.
        if (status !== null && !isStillQueued(status, wait.acquisition)) return;
        try {
          show(formatSlotWaitNotice(status, wait));
        } catch {
          // A progress notice never fails or alters the wait.
        }
      };
      const startNotice = (wait: QueuedWait) => {
        if (settled || cancelTimer !== null) return;
        cancelTimer = schedule(() => {
          cancelTimer = null;
          void emit(wait);
        }, delayMs);
      };
      const { signal } = options;
      if (signal?.aborted) settled = true;
      else signal?.addEventListener('abort', stop, { once: true });
      try {
        return await slots.acquire(request, {
          ...options,
          queued(wait) {
            try {
              options.queued?.(wait);
            } finally {
              startNotice(wait);
            }
          },
        });
      } finally {
        stop();
        signal?.removeEventListener('abort', stop);
      }
    },
  };
}
