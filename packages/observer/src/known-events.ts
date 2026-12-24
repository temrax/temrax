// A collection reads every source again, and the journal holds almost all of it already. What the
// collector would only leave out again does not have to go through the inbox as a file of its own.
// Everything else goes there as before: what is new, what says something else than the journal,
// what the filter refuses, and whatever another writer puts into the inbox.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalEntry, ObservationStream, ObserverEvent } from '@temrax/schema/observer-event';
import { ARCHITECT_SOURCE } from './architect-events.ts';
import type { JournalDestination } from './destination.ts';
import { pseudonym } from './digest.ts';
import { lineByteLimit } from './file-destination.ts';
import { filterEvent, staysAsItIs } from './filter.ts';
import { inboxFilePattern, type InboxSettings } from './inbox.ts';
import { readJournal } from './journal.ts';
import { inboxLevels, namespaceFolder, streamLayout } from './layout.ts';
import { OPERATION_SOURCE } from './operation.ts';
import { validProcessEvent } from './process-events.ts';
import { compareReading, storedReading, type Reading } from './readings.ts';

export interface KnownOptions {
  readonly root: string;
  readonly settings: InboxSettings;
  readonly stream: ObservationStream;
  readonly destination: JournalDestination;
  /** The time that every event of this run carries. */
  readonly observedAt: string;
  /** Takes the entries read here, so that the collector does not validate them again. */
  readonly seen: Map<string, JournalEntry>;
}

type Candidate = ObserverEvent & { readonly eventId: string };

/**
 * Splits the events of one run, as they are before the filter. `rest` is for the inbox, in the same
 * order. `known` counts the others: with them, too, the collector would append nothing.
 */
export async function leaveOutKnown(
  candidates: readonly unknown[],
  options: KnownOptions,
): Promise<{ readonly rest: readonly unknown[]; readonly known: number }> {
  try {
    const isKnown = await readKnown(candidates, options);
    const rest = candidates.filter((candidate) => !isKnown(candidate as Candidate));
    return { rest, known: candidates.length - rest.length };
  } catch {
    // The collector says what is wrong with the journal. The events wait for it in the inbox.
    return { rest: candidates, known: 0 };
  }
}

async function readKnown(candidates: readonly unknown[], options: KnownOptions) {
  const { settings, destination, observedAt, seen } = options;
  const journal = await readJournal(destination, { account: settings.privateAccount, seen });
  const stored = new Map<string, Reading[]>();
  if (journal.outOfChain === 0)
    for (const { event } of journal.entries) {
      const reading = storedReading(event, settings);
      const prior = stored.get(event.eventId);
      if (prior) prior.push(reading);
      else stored.set(event.eventId, [reading]);
    }
  // Two events with one id are compared with each other as well. That is the collector's work.
  const once = new Set<unknown>();
  const others = waitingIds(options);
  for (const candidate of candidates) {
    const id = (candidate as Partial<Candidate> | null)?.eventId;
    if (once.has(id)) others.add(id);
    once.add(id);
  }

  const clean = new Set<string>();
  return (candidate: Candidate): boolean => {
    const id = candidate?.eventId;
    const prior = stored.get(id);
    if (prior === undefined || others.has(id)) return false;
    const event = filtered(candidate, prior);
    return (
      event !== null &&
      event.source.adapter !== OPERATION_SOURCE &&
      validProcessEvent(event) &&
      // One id of a work result can stand for several gaps of an older reader.
      !(event.kind === 'gap' && event.source.adapter === 'router-work-result') &&
      // The collector forms events of this source itself and compares them with a newer reading.
      (event.source.adapter !== ARCHITECT_SOURCE ||
        prior.some((reading) => reading.event.schemaVersion >= event.schemaVersion)) &&
      compareReading(prior, event) === 'same'
    );
  };

  /** The event as it would reach the journal, or `null` where the filter changes or refuses it. */
  function filtered(candidate: Candidate, prior: readonly Reading[]): ObserverEvent | null {
    const session = candidate.context?.session;
    const context =
      session === undefined
        ? candidate.context
        : { ...candidate.context, session: pseudonym('session', session) };
    const event = { ...candidate, context, observedAt } as ObserverEvent;
    // The journal's reader has just accepted the same text, so only the filter's own rules are left.
    const text = JSON.stringify(event);
    if (
      candidate.observedAt === observedAt &&
      prior.some((reading) => JSON.stringify({ ...reading.event, observedAt }) === text)
    )
      return staysAsItIs(event, clean) ? event : null;
    const outcome = filterEvent(candidate, settings);
    return outcome.status === 'kept' &&
      outcome.changes.note === 'absent' &&
      outcome.changes.identifiers === 0
      ? outcome.event
      : null;
  }
}

/** The ids of what lies in the inbox already, such as the rest of a collection that was stopped. */
function waitingIds({ root, settings, stream }: KnownOptions): Set<unknown> {
  const layout = streamLayout(root, settings, stream);
  const folder = namespaceFolder(layout, inboxLevels(layout), true);
  const ids = new Set<unknown>();
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (!inboxFilePattern.test(name)) continue;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > lineByteLimit + 1) continue;
    try {
      ids.add(JSON.parse(readFileSync(path, 'utf8')).eventId);
    } catch {
      // A file that is no event names none.
    }
  }
  return ids;
}
