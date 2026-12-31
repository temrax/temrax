// The append-only journal (REQ-OBS-002): one `readJournalEntry` line per event, numbered from 0,
// each naming the SHA-256 of the previous accepted entry's exact line. A line that is not a valid
// entry is excluded and counted; a valid entry that does not continue the chain means the journal
// was rewritten or reordered, and nothing after it is accepted.
import type { ObservationDestination } from '@temrax/core/observation';
import {
  ObserverEventRefusal,
  UnknownObserverVersion,
  readJournalEntry,
  type JournalEntry,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import { localEntry } from './destination.ts';
import { sha256 } from './digest.ts';

export interface JournalTip {
  readonly sequence: number;
  /** SHA-256 of the tip entry's exact line. */
  readonly hash: string;
}

export interface JournalRead {
  /** Accepted entries in journal order. */
  readonly entries: readonly JournalEntry[];
  readonly tip: JournalTip | null;
  /** Lines that are not valid journal entries: excluded from measurement and disclosed. */
  readonly invalid: number;
  /** Valid entries after a break in the chain. Greater than zero means the journal is broken. */
  readonly outOfChain: number;
}

/** Reads one journal line as `readJournalEntry` does, a refusal included. */
export type EntryReader = (line: string) => JournalEntry;

/**
 * Reads the lines of one journal for every part of a report, each line once. `seen` holds what this
 * run has read of the journal already and takes the rest. An entry is shared, so nobody may change
 * it: it is frozen.
 */
export function entryReader(
  seen: Map<string, JournalEntry>,
  onNewerVersion?: () => void,
): EntryReader {
  return (line) => {
    const known = seen.get(line);
    // The collector admits a note. A report reads the line by its own rule.
    if (known !== undefined && !Object.hasOwn(known.event.payload, 'note')) return known;
    try {
      const entry = frozen(readJournalEntry(line));
      seen.set(line, entry);
      return entry;
    } catch (error) {
      if (error instanceof UnknownObserverVersion) onNewerVersion?.();
      throw error;
    }
  };
}

function frozen<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  Object.values(value).forEach(frozen);
  return Object.freeze(value);
}

export interface ReadOptions {
  /** Preserve the exact bytes of a validated snapshot for a subsequent report. */
  readonly onLine?: (line: string) => void;
  readonly onNewerVersion?: () => void;
  /**
   * Admit notes. Defaults to true: notes written while free text was on stay readable after the
   * setting changes, so a change never breaks the chain.
   */
  readonly freeText?: boolean;
  readonly account?: string | undefined;
  /** The entries of the lines that this run has validated. A read consults it and adds to it. */
  readonly seen?: Map<string, JournalEntry> | undefined;
}

/** Reads and validates every line of a destination. */
export async function readJournal(
  destination: Pick<ObservationDestination, 'lines'>,
  { freeText = true, account, seen, onNewerVersion, onLine }: ReadOptions = {},
): Promise<JournalRead> {
  const entries: JournalEntry[] = [];
  let tip: JournalTip | null = null;
  let invalid = 0;
  let outOfChain = 0;
  for await (const line of destination.lines()) {
    let entry: JournalEntry;
    try {
      entry = seen?.get(line) ?? frozen(localEntry(line, freeText, account));
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      if (error instanceof UnknownObserverVersion) onNewerVersion?.();
      invalid++;
      continue;
    }
    seen?.set(line, entry);
    const continues =
      outOfChain === 0 &&
      (tip === null
        ? entry.sequence === 0 && entry.previous === null
        : entry.sequence === tip.sequence + 1 && entry.previous === tip.hash);
    if (!continues) {
      outOfChain++;
      continue;
    }
    entries.push(entry);
    onLine?.(line);
    tip = { sequence: entry.sequence, hash: sha256(line) };
  }
  return { entries, tip, invalid, outOfChain };
}

/** Builds the entry lines that continue the tip; each line passes `readJournalEntry` first. */
export function journalLines(
  tip: JournalTip | null,
  events: readonly ObserverEvent[],
  recordedAt: string,
  freeText: boolean,
  account?: string,
): { readonly lines: string[]; readonly refused: number } {
  const lines: string[] = [];
  let refused = 0;
  let sequence = tip === null ? 0 : tip.sequence + 1;
  let previous = tip === null ? null : tip.hash;
  for (const event of events) {
    const wrapper = event.schemaVersion === 5 ? 6 : 4;
    const line = JSON.stringify({
      schemaVersion: account === undefined ? event.schemaVersion : wrapper,
      sequence,
      recordedAt,
      previous,
      event:
        account === undefined
          ? event
          : { schemaVersion: wrapper, context: { account }, observation: event },
    });
    try {
      localEntry(line, freeText, account);
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      refused++;
      continue;
    }
    lines.push(line);
    previous = sha256(line);
    sequence++;
  }
  return { lines, refused };
}
