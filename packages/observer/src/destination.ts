import type { ObservationDestination } from '@temrax/core/observation';
import {
  ObserverEventRefusal,
  readJournalEntry,
  readPrivateJournalEntry,
  type JournalEntry,
  type ObservationStream,
} from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';

/** The destination moved since it was last read or written; nothing was written. */
export class DestinationConflict extends Error {
  readonly code = 'destination_moved';

  constructor() {
    super('destination_moved');
    this.name = 'DestinationConflict';
  }
}

/** The destination is not an append-only line sequence this observer can continue. */
export class DestinationBroken extends Error {
  readonly code = 'destination_broken';
  readonly detail: string;

  constructor(detail: string) {
    super(`destination_broken: ${detail}`);
    this.name = 'DestinationBroken';
    this.detail = detail;
  }
}

/**
 * A journal destination (record 0008 decisions 2 and 8). Writes are compare-and-swap: an append
 * continues the state that the last complete `lines()` read or the last append left, and refuses
 * with `DestinationConflict` when the destination moved in between. There is no update or delete.
 */
export interface JournalDestination extends ObservationDestination {
  readonly stream: ObservationStream;
  /** Ends an interrupted write so that the next line starts on a line of its own. */
  resume(): Promise<{ readonly torn: boolean }>;
  /** Appends the lines in one step; earlier lines stay byte-identical. */
  appendAll(lines: readonly string[]): Promise<void>;
}

/** A line given to a destination is not a valid journal entry of its stream; nothing was written. */
export class JournalLineRefused extends Error {
  readonly code = 'journal_line_refused';

  constructor() {
    super('journal_line_refused');
    this.name = 'JournalLineRefused';
  }
}

/** Validate the stored envelope before exposing the original reading to local analysis. */
export function localEntry(line: string, freeText: boolean, account?: string): JournalEntry {
  if (account === undefined) return readJournalEntry(line, { freeText });
  const { sequence, recordedAt, previous, event } = readPrivateJournalEntry(line, { freeText });
  if (event.context.account.toLowerCase() !== account.toLowerCase())
    throw new ObserverEventRefusal('invalid_document');
  const observation = event.observation;
  return {
    sequence,
    recordedAt,
    previous,
    schemaVersion: observation.schemaVersion,
    event: observation,
  } as JournalEntry;
}

/**
 * Every line a destination writes is a journal entry `readJournalEntry` accepts, of the
 * destination's stream, and the lines of one append continue each other.
 */
export function checkLines(
  lines: readonly string[],
  stream: ObservationStream,
  account?: string,
): void {
  let previous: { readonly sequence: number; readonly hash: string } | null = null;
  for (const line of lines) {
    if (typeof line !== 'string' || line === '' || /[\r\n]/u.test(line))
      throw new JournalLineRefused();
    let entry: JournalEntry;
    try {
      entry = localEntry(line, true, account);
    } catch (error) {
      if (error instanceof ObserverEventRefusal) throw new JournalLineRefused();
      throw error;
    }
    if (
      entry.event.stream !== stream ||
      (previous !== null &&
        (entry.sequence !== previous.sequence + 1 || entry.previous !== previous.hash))
    )
      throw new JournalLineRefused();
    previous = { sequence: entry.sequence, hash: sha256(line) };
  }
}
