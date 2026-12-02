import type { ObservationDestination } from '@temrax/core/observation';
import type { ObservationStream } from '@temrax/schema/observer-event';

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

export function checkLines(lines: readonly string[]): void {
  for (const line of lines)
    if (typeof line !== 'string' || line === '' || /[\r\n]/u.test(line))
      throw new TypeError('A journal line is one non-empty line of text');
}
