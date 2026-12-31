// The collector owns the journal of one stream (record 0008 decision 2). It takes the lock,
// ends an interrupted write, reads and validates the journal, reads the inbox, validates
// and filters every record again, leaves out what the journal already holds, writes the rest in
// one compare-and-swap append and only then removes the inbox files it consumed. A crash at any
// point leaves either the inbox files or the journal entries, never neither; the next run takes
// up where this one stopped without a second entry.
import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { removeEntry } from '@temrax/core';
import type { ObservationDestinationKind } from '@temrax/core/observation';
import {
  ObserverEventRefusal,
  readObserverEvent,
  type GapReason,
  type JournalEntry,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import {
  DestinationBroken,
  DestinationConflict,
  JournalLineRefused,
  type JournalDestination,
} from './destination.ts';
import { pseudonym, sha256 } from './digest.ts';
import { comparableContent } from './event-content.ts';
import { fileDestination, lineByteLimit } from './file-destination.ts';
import { filterEvent, filterStored } from './filter.ts';
import { GitFailure, gitRefDestination } from './git-ref-destination.ts';
import { inboxFilePattern, type InboxSettings } from './inbox.ts';
import { readJournal, journalLines, type JournalRead } from './journal.ts';
import {
  ignoreAll,
  inboxLevels,
  namespaceFolder,
  ObservationPathError,
  streamLayout,
  type StreamLayout,
} from './layout.ts';
import type { DeliveryMerge } from './deliveries.ts';
import { confirmedLanding, landingClock } from './landing-times.ts';
import { acquireLock, LockLost, type LockOutcome } from './lock.ts';
import { isOperationSpan, OPERATION_SOURCE } from './operation.ts';
import {
  markWindows,
  readMarkedSessions,
  sessionStarts,
  untilFirstMark,
  type MarkInput,
  type PlacedMark,
} from './mark-windows.ts';
import { compareReading, newReading, storedReading, type Reading } from './readings.ts';
import { closuresAtMarks, instant, priorClosures, sessionVisits } from './visits.ts';
import { readOutcomeWindows, type LandedLine } from './outcome-windows.ts';
import {
  refusedWindows,
  updateAttempts,
  type AttemptUpdate,
  type RefusedInput,
} from './refused.ts';
import { squashMemory, type SquashMemory } from './squash-memory.ts';
import { readWorkWindows, type WorkWindowInput } from './work-windows.ts';
import { validProcessEvent } from './process-events.ts';
import { ARCHITECT_SOURCE, activityGap, sessionPlace } from './architect-events.ts';
import { readLaterNotes, workGapLinks } from './work-gaps.ts';
import { previousCosts, type FormerNames } from './previous-costs.ts';

export type CollectStatus =
  'collected' | 'busy' | 'lock_unreadable' | 'lock_lost' | 'journal_broken' | 'conflict' | 'failed';

export interface CollectResult {
  /** The completed journal can supply this report without reading the destination again. */
  readonly reused?: { readonly lines: readonly string[]; readonly journal: JournalRead };
  /** What belongs to the refused changes, as lines of a journal. The journal does not hold them. */
  readonly refusedLines?: readonly string[];
  readonly sessions?: { readonly placed: number; readonly unplaced: number };
  readonly status: CollectStatus;
  /** Entries written: accepted events and the gaps that disclose refused records. */
  readonly appended: number;
  /** Inbox records the journal already held. */
  readonly duplicates: number;
  /** Inbox records refused by the reader, the filter or the journal; each is disclosed as a `gap`. */
  readonly refused: number;
  /**
   * Of the refused records, those whose id the journal or this run already holds with other
   * content apart from the observation time and the version attributes: the older reading is kept.
   */
  readonly olderReadingKept: number;
  /** Inbox files left for a collector that knows their newer version. */
  readonly pending: number;
  /** Journal lines excluded on read. */
  readonly invalidLines: number;
  /** An interrupted write was ended before this run. */
  readonly torn: boolean;
  /** A stale lock was retired. */
  readonly recovered: boolean;
}

export interface CollectOptions {
  readonly project?: string | undefined;
  /** Only a foreground caller waits for a live collector of this project. */
  readonly waitMs?: number;
  readonly requested?: DeliveryMerge | undefined;
  /** Open attempts on single-user projects, updated only on successful collection. */
  readonly attempts?: AttemptUpdate;
  /** Absolute path of the repository root that holds the namespace. */
  readonly root: string;
  readonly settings: InboxSettings;
  readonly stream: ObservationStream;
  readonly destination: JournalDestination;
  /** Additional roles for operation spans, from the project's router assignments. */
  readonly assignmentRoles?: readonly string[];
  /** The work results read this turn, keyed by the SHA-256 of the file bytes. */
  readonly workResults?: ReadonlyMap<string, string>;
  /** The ids of the gaps that an older reader would have left for what was read this turn. */
  readonly readable?: ReadonlySet<string>;
  /** Git evidence for the session markers of this stream, including earlier collections. */
  readonly placement?: Omit<WorkWindowInput, 'stream' | 'observedAt'> & {
    readonly repository: string;
    readonly primary?: string | undefined;
    readonly formerNames?: FormerNames | undefined;
    /** The merges whose commits the main line holds itself (`readLandedLines`). */
    readonly landed?: readonly LandedLine[];
    /** What the commands noted about their calling sessions, for every project of this host. */
    readonly marks?: readonly PlacedMark[];
    /** Heads that a record names for a landed delivery, for the marks below them. */
    readonly heads?: MarkInput['heads'];
    readonly line?: MarkInput['line'];
    readonly filePlaces?: readonly {
      observation: string;
      session: string;
      worktree: string | null;
    }[];
    readonly roots: ReadonlyMap<string, string | null>;
    /** The changes whose delivery was refused, their commits, and what else was read for them. */
    readonly refused?: Pick<RefusedInput, 'refused' | 'commits'> & {
      readonly lines: readonly string[];
    };
    /** Timestamps of shared-session usages left out of the journal, for pre-branch doubt checks. */
    readonly excludedUsages?: ReadonlyMap<string, readonly string[]>;
  };
  readonly clock?: () => Date;
  readonly staleLockAfterMs?: number;
  /** The journal's lines that this run has validated already, each with its entry. */
  readonly seen?: Map<string, JournalEntry>;
  /** Called for each file of the inbox, while a long collection goes on. */
  readonly working?: () => void;
}

/** The destination the settings name, for one stream's layout. */
export function openDestination(
  layout: StreamLayout,
  kind: ObservationDestinationKind,
): JournalDestination {
  if (kind === 'file') return fileDestination(layout);
  if (kind === 'git-ref') return gitRefDestination(layout);
  throw new TypeError('Unknown observation destination');
}

const temporaryPattern = /^\.\d{16}-\d{1,10}-\d{6,}-[0-9a-f]{16}\.json\.tmp$/u;
const temporaryAge = 60 * 60 * 1000;
const decoder = new TextDecoder('utf-8', { fatal: true });

interface InboxRead {
  readonly ofRefused: ObserverEvent[];
  sessions?: NonNullable<CollectResult['sessions']>;
  readonly events: ObserverEvent[];
  readonly consumed: string[];
  duplicates: number;
  refused: number;
  olderReadingKept: number;
  pending: number;
}

// One inbox file holds exactly one line of valid UTF-8 ending in a line feed.
function recordText(bytes: Uint8Array): string | null {
  try {
    const text = decoder.decode(bytes);
    return text.indexOf('\n') === text.length - 1 ? text.slice(0, -1) : null;
  } catch {
    return null;
  }
}

const fileGap = (name: string, bytes: Uint8Array) =>
  pseudonym('inbox-gap', `${name}\n${sha256(bytes)}`);
const conflictGap = (event: ObserverEvent) =>
  pseudonym('inbox-conflict', `${event.eventId}\n${sha256(comparableContent(event))}`);

function markerPosition(event: ObserverEvent) {
  if (event.schemaVersion !== 3 || event.context.worktree === null) return null;
  const { session, worktree } = event.context;
  return { key: `${session}\n${worktree}`, at: instant(event.occurredAt) };
}

/** The format gap is retryable, a malformed line of a supported version is final. */
export function readInboxEvent(
  text: string,
  reader: typeof readObserverEvent = readObserverEvent,
): ObserverEvent | 'unknown_format_version' | 'invalid_record' {
  try {
    return reader(text, { freeText: true });
  } catch (error) {
    if (!(error instanceof ObserverEventRefusal)) throw error;
    return error.code === 'unsupported_version' ? 'unknown_format_version' : 'invalid_record';
  }
}

async function readInbox(
  folder: string,
  options: CollectOptions,
  journal: JournalRead,
  observedAt: string,
  squashes: SquashMemory,
): Promise<InboxRead> {
  const { settings, stream } = options;
  const known = new Map<string, Reading[]>();
  const formerNames = options.placement?.formerNames;
  const resolve = formerNames?.size ? previousCosts(journal.entries, formerNames) : undefined;
  const journalTimes = new Map<string, string>();
  const workIds = options.workResults?.size
    ? workGapLinks(
        journal.entries.map(({ event }) => event),
        options.workResults,
      )
    : undefined;
  for (const { event } of journal.entries) {
    const marker = event.stream === stream ? markerPosition(event) : null;
    if (marker && marker.at > (journalTimes.get(marker.key) ?? ''))
      journalTimes.set(marker.key, marker.at);
    const prior = known.get(event.eventId);
    const reading = storedReading(event, settings);
    if (prior) prior.push(reading);
    else known.set(event.eventId, [reading]);
  }
  const read: InboxRead = {
    events: [],
    ofRefused: [],
    consumed: [],
    duplicates: 0,
    refused: 0,
    olderReadingKept: 0,
    pending: 0,
  };
  // False when the journal or this batch holds the same event identity with other content.
  const add = (event: ObserverEvent): boolean => {
    const prior = known.get(event.eventId);
    if (prior === undefined) {
      read.events.push(event);
      known.set(event.eventId, [newReading(event)]);
    } else {
      let answer = compareReading(prior, event);
      if (answer === 'different' && resolve && event.context.delivery !== undefined) {
        // Compare again only when the same event now names the number of its landing.
        // All the other fields still have to match under the ordinary comparison.
        const named = prior.map((reading) => {
          const old = reading.event;
          const delivery = resolve(old);
          if (delivery !== event.context.delivery) return reading;
          return storedReading(
            readObserverEvent(JSON.stringify({ ...old, context: { ...old.context, delivery } })),
            settings,
          );
        });
        answer = compareReading(named, event);
      }
      if (answer === 'different') return false;
      // A fuller reading is appended once. The report then uses it in place of the earlier one.
      if (answer === 'fuller') {
        read.events.push(event);
        prior.push(newReading(event));
        return true;
      }
      // Remember each richer reading for this batch without backfilling the journal.
      if (!prior.some((reading) => reading.event.schemaVersion >= event.schemaVersion))
        prior.push(newReading(event));
      read.duplicates++;
    }
    return true;
  };
  // Each refused record is disclosed once as a gap. A record refused by the reader or the filter
  // takes the gap's identity from its file; one refused because its id names other content takes
  // it from the event id and the compared content, since every run writes its inbox files anew.
  const disclose = (
    identity: string,
    reason: GapReason | 'late_marker',
    event?: ObserverEvent,
  ): void => {
    read.refused++;
    if (event?.source.adapter === ARCHITECT_SOURCE) {
      const gap = activityGap({ observedAt, stream }, identity, 'invalid_record');
      if (!known.has(gap.eventId)) add(gap);
      return;
    }
    const gap = filterEvent(
      {
        schemaVersion: 2,
        kind: 'gap',
        eventId: identity,
        occurredAt: null,
        observedAt,
        stream,
        source: {
          adapter: reason === 'late_marker' ? 'late-marker' : 'observer-inbox',
          adapterVersion: 2,
          formatVersion: null,
          clientVersion: null,
        },
        context: {},
        payload:
          reason === 'late_marker'
            ? { dimension: 'time', reason: 'missing_time', records: 1 }
            : { dimension: 'source', reason, records: 1 },
      },
      settings,
    );
    if (gap.status === 'kept' && !known.has(gap.event.eventId)) add(gap.event);
  };
  const admit = (name: string, bytes: Uint8Array, text: string, consumePath: string | null) => {
    const event = readInboxEvent(text);
    if (typeof event === 'string') {
      disclose(fileGap(name, bytes), event);
      if (event === 'unknown_format_version') read.pending++;
      else if (consumePath !== null) read.consumed.push(consumePath);
      return;
    }
    const filtered = filterStored(event, settings);
    if (consumePath !== null) read.consumed.push(consumePath);
    if (
      filtered.status !== 'kept' ||
      filtered.event.stream !== stream ||
      !validProcessEvent(filtered.event) ||
      (event.source.adapter === OPERATION_SOURCE &&
        event.kind === 'time_span' &&
        !isOperationSpan(event.context.role, event.payload.phase, options.assignmentRoles))
    ) {
      disclose(fileGap(name, bytes), 'invalid_record', event);
      return;
    }
    // Test only new identities against the journal tip. Replaying an older accepted
    // marker is a duplicate. A new backdated position must never reach either the
    // file window's end or the next visit's start.
    const marker = markerPosition(filtered.event);
    if (marker && !known.has(event.eventId) && marker.at < (journalTimes.get(marker.key) ?? '')) {
      disclose(sha256('late-marker\n' + event.eventId), 'late_marker');
      return;
    }
    // The same event identity with other content: the first record stands.
    const links =
      event.kind === 'gap' && event.source.adapter === 'router-work-result'
        ? workIds?.get(event.eventId)
        : undefined;
    const accepted = links
      ? [...links].every((eventId) => add({ ...filtered.event, eventId }))
      : add(filtered.event);
    if (!accepted) {
      read.olderReadingKept++;
      disclose(conflictGap(filtered.event), 'invalid_record', filtered.event);
    }
  };
  const names = readdirSync(folder)
    .filter((name) => inboxFilePattern.test(name))
    .sort();
  for (const name of names) {
    options.working?.();
    const path = join(folder, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) continue;
    // A link or an oversized file is never read; it is removed and disclosed.
    const bytes = stat.isFile() && stat.size <= lineByteLimit + 1 ? readFileSync(path) : null;
    const text = bytes === null ? null : recordText(bytes);
    if (bytes === null || text === null) {
      disclose(fileGap(name, bytes ?? new Uint8Array()), 'invalid_record');
      read.consumed.push(path);
      continue;
    }
    admit(name, bytes, text, path);
  }
  if (options.readable?.size) {
    const own = journal.entries
      .map(({ event }) => event)
      .filter((event) => event.stream === stream);
    for (const note of readLaterNotes(own, options.readable, observedAt))
      if (!known.has(note.eventId)) add(note);
  }
  // Only admitted markers participate. Compute the intersections against this exact
  // journal tip, so a replay and a compare-and-swap retry see the same evidence.
  if (options.placement) {
    const stored = journal.entries
      .map((entry) => entry.event)
      .filter((event) => event.stream === stream);
    const dateMerge = landingClock([...stored, ...read.events]);
    const placement = { ...options.placement, merges: options.placement.merges.map(dateMerge) };
    if (placement.primary) {
      const all = [...stored, ...read.events];
      const byId = new Map(all.map((event) => [event.eventId, event]));
      const remember = (event: ObserverEvent, folder: string | null | undefined) => {
        const place = sessionPlace(event, folder ? folder === placement.primary : null, observedAt);
        if (!place) return;
        const prior = known.get(place.eventId)?.[0]?.event;
        if (prior) {
          if (prior.kind === 'session_place' && prior.payload.primary !== place.payload.primary) {
            const gap = activityGap(place, place.eventId, 'missing_source');
            if (!known.has(gap.eventId)) add(gap);
          }
          return;
        }
        const filtered = filterStored(place, settings);
        if (filtered.status === 'kept') add(filtered.event);
        else disclose(conflictGap(place), 'invalid_record', place);
      };
      for (const file of placement.filePlaces ?? []) {
        const event = byId.get(file.observation);
        if (event && event.context.session === pseudonym('session', file.session))
          remember(event, file.worktree);
      }
      for (const event of all)
        if (event.schemaVersion === 3)
          remember(event, event.context.worktree && placement.roots.get(event.context.worktree));
    }
    const marked = await readMarkedSessions(placement.repository, {
      ...placement,
      marks: placement.marks ?? [],
      starts: sessionStarts([...stored, ...read.events]),
      squashes,
    });
    const found = sessionVisits(
      placement.sessions,
      placement.roots,
      [...stored, ...read.events],
      stream,
    );
    const { unplaced, switches } = found;
    const visits = untilFirstMark(found.visits, marked);
    const windows = await readWorkWindows(placement.repository, {
      ...placement,
      stream,
      observedAt,
      sessions: visits,
    });
    const landed = await readOutcomeWindows(placement.repository, {
      landed: placement.landed ?? [],
      visits,
      events: [...stored, ...read.events],
      stream,
      observedAt,
    });
    const edges: ObserverEvent[] = [];
    const place = (lines: readonly string[]) => {
      for (const edge of lines.map((line) => readObserverEvent(line))) {
        edges.push(edge);
        // Hook sessions have passed the inbox filter already. Hash file sessions once too.
        const filtered =
          edge.context.client === 'claude-code'
            ? filterStored(edge, settings)
            : filterEvent(edge, settings);
        if (filtered.status === 'refused') disclose(conflictGap(edge), 'invalid_record');
        else if (!add(filtered.event)) {
          read.olderReadingKept++;
          disclose(conflictGap(filtered.event), 'invalid_record');
        }
      }
    };
    place([...windows.lines, ...landed]);
    const byMarks = markWindows(marked, {
      merges: placement.merges,
      visits: found.visits,
      events: [...stored, ...read.events],
      stream,
      observedAt,
      ...(placement.excludedUsages ? { excludedUsages: placement.excludedUsages } : {}),
    });
    place(byMarks.lines);
    // A change without some of its work says so, until the head of the other landing is known.
    for (const gap of byMarks.doubts) if (!known.has(gap.eventId)) add(gap);
    for (const note of readLaterNotes(stored, byMarks.settled, observedAt))
      if (!known.has(note.eventId)) add(note);
    if (placement.refused) {
      const { refused, commits, lines } = placement.refused;
      const more = await refusedWindows(placement.repository, marked, {
        ...{ refused, commits, merges: placement.merges, visits: found.visits },
        ...{ events: [...stored, ...read.events], stream, observedAt },
      });
      for (const line of [...lines, ...more]) {
        const filtered = filterEvent(readObserverEvent(line), settings);
        if (filtered.status === 'kept') read.ofRefused.push(filtered.event);
      }
    }
    read.sessions = { placed: placedSessions(edges), unplaced: windows.unplaced + unplaced };
    const all = [...stored, ...read.events];
    for (const edge of [
      ...priorClosures(all, switches, observedAt),
      ...closuresAtMarks(all, byMarks.since, observedAt),
    ]) {
      const filtered = filterStored(edge, settings);
      if (filtered.status === 'kept') add(filtered.event);
    }
  }
  return read;
}

// A hook session is stored under its pseudonym already.
const placedSessions = (edges: readonly ObserverEvent[]) =>
  new Set(
    edges
      .filter(({ context }) => context.delivery !== undefined)
      .map(({ context: { client, session } }) =>
        client === 'claude-code' ? session! : pseudonym('session', session!),
      ),
  ).size;

function removeStaleTemporaries(folder: string, now: Date): void {
  for (const name of readdirSync(folder)) {
    if (!temporaryPattern.test(name)) continue;
    const path = join(folder, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && now.getTime() - stat.mtimeMs > temporaryAge)
      rmSync(path, { force: true });
  }
}

const empty = {
  appended: 0,
  duplicates: 0,
  refused: 0,
  olderReadingKept: 0,
  pending: 0,
  invalidLines: 0,
  torn: false,
  recovered: false,
};

const POLL_MS = 100;
const MAX_WAIT_MS = 60_000;

/** Moves the stream's inbox into its journal. By default a busy stream returns immediately. */
export async function collect(options: CollectOptions): Promise<CollectResult> {
  const { settings, stream, destination } = options;
  const clock = options.clock ?? (() => new Date());
  const freeText = settings.freeText === true;
  const layout = streamLayout(options.root, settings, stream);
  if (destination.stream !== stream || destination.namespace.name !== layout.namespace.name)
    throw new TypeError('The destination belongs to another stream or namespace');
  let streamFolder: string;
  let inboxFolder: string;
  let locked: LockOutcome;
  let waited = false;
  const deadline = performance.now() + Math.min(options.waitMs ?? 0, MAX_WAIT_MS);
  try {
    ignoreAll(namespaceFolder(layout, layout.namespaceLevels, true));
    for (;;) {
      // Check the paths and owner again after each sleep. A successor may be another project.
      streamFolder = namespaceFolder(layout, layout.streamLevels, true);
      inboxFolder = namespaceFolder(layout, inboxLevels(layout), true);
      const retired = namespaceFolder(layout, [...layout.streamLevels, 'retired-locks'], true);
      locked = acquireLock(streamFolder, {
        retired,
        project: options.project,
        now: clock(),
        ...(options.staleLockAfterMs === undefined
          ? {}
          : { staleAfterMs: options.staleLockAfterMs }),
      });
      if (locked.status !== 'busy' || !locked.sameProject) break;
      const left = deadline - performance.now();
      if (!(left > 0)) break;
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, POLL_MS)));
    }
  } catch (error) {
    if (error instanceof ObservationPathError) return { status: 'failed', ...empty };
    throw error;
  }
  if (locked.status !== 'acquired')
    return { status: locked.status === 'busy' ? 'busy' : 'lock_unreadable', ...empty };
  const { lease } = locked;
  const recovered = lease.recovered !== null;
  let torn = false;
  let invalidLines = 0;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      torn = (await destination.resume()).torn || torn;
      const requested = waited && !recovered && !torn ? options.requested : undefined;
      const snapshot: string[] = [];
      const journal = await readJournal(destination, {
        account: settings.privateAccount,
        seen: options.seen,
        ...(requested && !settings.privateAccount
          ? { onLine: (line: string) => snapshot.push(line) }
          : {}),
      });
      invalidLines = journal.invalid;
      if (journal.outOfChain > 0)
        return { status: 'journal_broken', ...empty, invalidLines, torn, recovered };
      const now = clock();
      const squashes = squashMemory(streamFolder);
      const inbox = await readInbox(inboxFolder, options, journal, now.toISOString(), squashes);
      // Reports appear after unlock. Check the actual landing and all input (including derived
      // events) against the locked journal. A fuller reading still needs its own append.
      const reuse =
        requested?.pullRequest &&
        !invalidLines &&
        !inbox.pending &&
        !inbox.refused &&
        inbox.events.length === 0 &&
        confirmedLanding(
          journal.entries.map(({ event }) => event).filter((event) => event.stream === stream),
        )(requested);
      const { lines, refused } = journalLines(
        journal.tip,
        inbox.events,
        now.toISOString(),
        freeText,
        settings.privateAccount,
      );
      if (settings.privateAccount && (refused || journal.invalid))
        return { status: 'journal_broken', ...empty, invalidLines, torn, recovered };
      lease.guard();
      try {
        if (!reuse) await destination.appendAll(lines);
      } catch (error) {
        if (error instanceof DestinationConflict) continue;
        throw error;
      }
      lease.guard();
      for (const path of inbox.consumed) {
        options.working?.();
        removeEntry(path);
      }
      removeStaleTemporaries(inboxFolder, now);
      const result: CollectResult = {
        status: 'collected',
        ...(reuse ? { reused: { lines: snapshot, journal } } : {}),
        ...(inbox.sessions ? { sessions: inbox.sessions } : {}),
        refusedLines: journalLines(null, inbox.ofRefused, now.toISOString(), freeText).lines,
        appended: lines.length,
        duplicates: inbox.duplicates,
        refused: inbox.refused,
        olderReadingKept: inbox.olderReadingKept,
        pending: inbox.pending,
        invalidLines,
        torn,
        recovered,
      };
      if (options.attempts) {
        lease.guard();
        const landed = new Set(
          options.placement?.merges.flatMap((merge) => merge.pullRequest ?? []),
        );
        updateAttempts(layout, options.attempts, landed);
      }
      return result;
    }
    return { status: 'conflict', ...empty, invalidLines, torn, recovered };
  } catch (error) {
    if (error instanceof LockLost) return { status: 'lock_lost', ...empty, torn, recovered };
    if (error instanceof DestinationBroken)
      return { status: 'journal_broken', ...empty, torn, recovered };
    if (
      error instanceof ObservationPathError ||
      error instanceof GitFailure ||
      error instanceof JournalLineRefused
    )
      return { status: 'failed', ...empty, torn, recovered };
    throw error;
  } finally {
    lease.release();
  }
}
