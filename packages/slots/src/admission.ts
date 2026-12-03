// Pure rules of the slot-state record: what a request may take, who waited earlier, and the
// next record of each change. Every change raises the revision by one, the clock of arrival order.
import type {
  Contender,
  LoadHold,
  ReapedEntry,
  SlotState,
  WindowHold,
} from '@temrax/schema/slot-state';

export type SlotRequest =
  { readonly request: 'load'; readonly lanes: number } | { readonly request: 'exclusive' };
export type Entry = 'load' | 'window';
export interface FoundHold {
  readonly hold: LoadHold | WindowHold;
  readonly entry: Entry;
}

export const emptyState: SlotState = {
  schemaVersion: 1,
  revision: 0,
  load: [],
  window: null,
  waiting: [],
  reaped: [],
};
/** The record keeps the latest releases after a crash up to the schema's bound. */
export const reapedLimit = 256;
export const waitingLimit = 4096;

/** Load slot numbers from 1 to `load` that no hold takes, ascending. */
export function freeSlots(state: SlotState, load: number): number[] {
  const held = new Set(state.load.flatMap((hold) => hold.slots));
  const free: number[] = [];
  for (let slot = 1; slot <= load; slot++) if (!held.has(slot)) free.push(slot);
  return free;
}

/**
 * What the request may take now, queue aside: load slot numbers, the window, or `null`. A load
 * request needs no window and room for its lanes within its own N, counting every held load slot;
 * the window needs no hold at all. So load slots and the window exclude each other whichever came
 * first.
 */
export function capacityFor(
  state: SlotState,
  request: SlotRequest,
  load: number,
): readonly number[] | 'window' | null {
  if (state.window !== null) return null;
  if (request.request === 'exclusive') return state.load.length === 0 ? 'window' : null;
  const held = state.load.reduce((count, hold) => count + hold.slots.length, 0);
  const free = freeSlots(state, load);
  if (held + request.lanes > load || free.length < request.lanes) return null;
  return free.slice(0, request.lanes);
}

/** Contenders that arrived before `acquisition`; all of them when it is not waiting. */
export function earlierThan(state: SlotState, acquisition: string): readonly Contender[] {
  const index = state.waiting.findIndex((contender) => contender.acquisition === acquisition);
  return index < 0 ? state.waiting : state.waiting.slice(0, index);
}

export function findHold(state: SlotState, acquisition: string): FoundHold | undefined {
  const load = state.load.find((hold) => hold.acquisition === acquisition);
  if (load) return { hold: load, entry: 'load' };
  if (state.window?.acquisition === acquisition) return { hold: state.window, entry: 'window' };
  return undefined;
}

export function holdsOf(state: SlotState): FoundHold[] {
  return [
    ...state.load.map((hold) => ({ hold, entry: 'load' as const })),
    ...(state.window === null ? [] : [{ hold: state.window, entry: 'window' as const }]),
  ];
}

const next = (state: SlotState, change: Partial<SlotState>): SlotState => ({
  ...state,
  ...change,
  revision: state.revision + 1,
});
const withoutWaiting = (state: SlotState, acquisition: string) =>
  state.waiting.filter((contender) => contender.acquisition !== acquisition);

/** Admits a hold and drops its contender entry, if it waited. */
export function admit(state: SlotState, hold: LoadHold | WindowHold, entry: Entry): SlotState {
  const waiting = withoutWaiting(state, hold.acquisition);
  return entry === 'window'
    ? next(state, { window: hold, waiting })
    : next(state, { load: [...state.load, hold as LoadHold], waiting });
}

/** Queues a contender; its arrival is the revision this write creates. */
export function enqueue(state: SlotState, contender: Omit<Contender, 'arrival'>): SlotState {
  const arrival = state.revision + 1;
  return next(state, { waiting: [...state.waiting, { ...contender, arrival } as Contender] });
}

export function dequeue(state: SlotState, acquisition: string): SlotState | null {
  if (!state.waiting.some((contender) => contender.acquisition === acquisition)) return null;
  return next(state, { waiting: withoutWaiting(state, acquisition) });
}

/** Replaces the hold of `acquisition`; `null` when it is no longer held. */
export function replaceHold(
  state: SlotState,
  acquisition: string,
  change: (hold: LoadHold | WindowHold) => LoadHold | WindowHold,
): SlotState | null {
  const found = findHold(state, acquisition);
  if (!found) return null;
  if (found.entry === 'window') return next(state, { window: change(found.hold) });
  return next(state, {
    load: state.load.map((hold) =>
      hold.acquisition === acquisition ? (change(hold) as LoadHold) : hold,
    ),
  });
}

export function removeHold(state: SlotState, acquisition: string): SlotState | null {
  const found = findHold(state, acquisition);
  if (!found) return null;
  return found.entry === 'window'
    ? next(state, { window: null })
    : next(state, { load: state.load.filter((hold) => hold.acquisition !== acquisition) });
}

const sameHolder = (a: ReapedEntry['holder'], b: ReapedEntry['holder']) =>
  a.pid === b.pid && a.created === b.created;

/**
 * Removes reaped holds and contenders that are still present with the same holder and records
 * them; `null` when none is left to remove.
 */
export function reapEntries(state: SlotState, entries: readonly ReapedEntry[]): SlotState | null {
  const present = entries.filter((entry) => {
    if (entry.entry === 'waiting')
      return state.waiting.some(
        (contender) =>
          contender.acquisition === entry.acquisition && sameHolder(contender.holder, entry.holder),
      );
    const found = findHold(state, entry.acquisition);
    return found !== undefined && sameHolder(found.hold.holder, entry.holder);
  });
  if (present.length === 0) return null;
  const gone = new Set(present.map((entry) => entry.acquisition));
  return next(state, {
    load: state.load.filter((hold) => !gone.has(hold.acquisition)),
    window: state.window !== null && gone.has(state.window.acquisition) ? null : state.window,
    waiting: state.waiting.filter((contender) => !gone.has(contender.acquisition)),
    reaped: [...state.reaped, ...present].slice(-reapedLimit),
  });
}
