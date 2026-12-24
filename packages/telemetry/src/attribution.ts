import {
  ObserverEventRefusal,
  readJournalEntry,
  type EventContext,
  type JournalEntry,
  type ObserverEvent,
} from '@temrax/schema/observer-event';

/** The work unit a usage is attributed to: what its window names. */
export interface WorkUnit {
  readonly delivery?: string;
  readonly cut?: string;
  readonly role?: string;
  readonly run?: string;
}
export interface Attribution {
  readonly eventId: string;
  readonly unit: WorkUnit;
}
export interface AttributionResult {
  /** Usage events of a session that exactly one work unit's window holds. */
  readonly attributed: readonly Attribution[];
  /** Usage events of a session without time or without any window that holds them. */
  readonly unattributed: readonly string[];
  /** Usage events that windows of different work units hold at once. */
  readonly ambiguous: readonly string[];
  /** Journal lines `readJournalEntry` refused; they attribute nothing. */
  readonly refusedEntries: number;
}

interface Window {
  readonly adapter: string;
  readonly session: string;
  readonly start: string;
  readonly end: string | null;
  readonly unit: WorkUnit;
}

const unitKeys = ['delivery', 'cut', 'role', 'run'] as const;
const unitOf = (context: EventContext): WorkUnit =>
  Object.fromEntries(
    unitKeys.flatMap((key) => (context[key] === undefined ? [] : [[key, context[key]]])),
  );
// A context that names any part of a work unit is attributed already; its attribution is kept.
// A role alone names nobody's change: a helper or an advisor works for the change of its session.
const namesUnit = ({ delivery, cut, run }: EventContext) =>
  [delivery, cut, run].some((part) => part !== undefined);
const sameUnit = (a: WorkUnit, b: WorkUnit) => unitKeys.every((key) => a[key] === b[key]);

// Timestamps of schema version 1 compare by instant; the fraction has up to nine digits.
const instant = (at: string) =>
  at.replace(/(?:\.(\d+))?Z$/u, (_, fraction = '') => `.${fraction.padEnd(9, '0')}Z`);

// Edges pair by session and span first, whatever their context: an end closes the open window of
// its span even when it names no or another work unit, so a window never outlives its span. Only
// a window whose start names a work unit attributes; it keeps the start's unit.
function windowsOf(events: readonly ObserverEvent[]): Window[] {
  const open = new Map<string, Window>();
  const windows: Window[] = [];
  const edges = events
    .filter(
      (event) =>
        event.kind === 'time_span' &&
        event.occurredAt !== null &&
        event.context.session !== undefined,
    )
    .toSorted((a, b) => instant(a.occurredAt!).localeCompare(instant(b.occurredAt!)));
  for (const event of edges) {
    if (event.kind !== 'time_span') continue;
    const key = JSON.stringify([event.context.session, event.payload.span]);
    const started = open.get(key);
    if (event.payload.edge === 'start') {
      if (!started)
        open.set(key, {
          adapter: event.source.adapter,
          session: event.context.session!,
          start: event.occurredAt!,
          end: null,
          unit: unitOf(event.context),
        });
    } else if (started) {
      windows.push({ ...started, end: event.occurredAt });
      open.delete(key);
    }
  }
  return [...windows, ...open.values()].filter(
    (window) =>
      Object.keys(window.unit).length > 0 &&
      (window.adapter !== 'router-work-result' || window.end !== null),
  );
}

// A job refines the Git window of the same delivery. A second job or a different
// delivery still makes the response ambiguous.
function holdingUnit(windows: readonly Window[]): WorkUnit | null {
  const job = windows.find((window) => window.adapter === 'router-work-result');
  const unit = (job ?? windows[0])!.unit;
  return windows.every(
    (window) =>
      sameUnit(window.unit, unit) ||
      (job &&
        window.adapter === 'git-work-window' &&
        sameUnit(window.unit, { delivery: unit.delivery })),
  )
    ? unit
    : null;
}

/**
 * Attributes usage events that name only a session to the work unit (delivery, cut, role, run) of
 * the one window of that session holding their time (REQ-SPEC-013). Windows are
 * the time spans of the session whose context names a work unit; a window without its end stays
 * open. A usage without time, without a holding window, or held by windows of different work units
 * is never guessed. Reads journal lines through `readJournalEntry` only, or through a reader that
 * keeps its answers.
 */
export function attributeUsage(
  journalLines: readonly string[],
  readEntry: (line: string) => JournalEntry = readJournalEntry,
): AttributionResult {
  const events: ObserverEvent[] = [];
  let refusedEntries = 0;
  for (const line of journalLines)
    try {
      events.push(readEntry(line).event);
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      refusedEntries++;
    }
  const windows = windowsOf(events);
  const attributed: Attribution[] = [];
  const unattributed: string[] = [];
  const ambiguous: string[] = [];
  // A fuller reading of a usage can stand behind the first one, with the same session and time.
  const seen = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'usage' || event.context.session === undefined || namesUnit(event.context))
      continue;
    if (seen.has(event.eventId)) continue;
    seen.add(event.eventId);
    const at = event.occurredAt === null ? null : instant(event.occurredAt);
    const holding =
      at === null
        ? []
        : windows.filter(
            (window) =>
              window.session === event.context.session &&
              instant(window.start) <= at &&
              (window.end === null ||
                (window.adapter === 'git-work-window'
                  ? at < instant(window.end)
                  : at <= instant(window.end))),
          );
    if (holding.length === 0) unattributed.push(event.eventId);
    else {
      const unit = holdingUnit(holding);
      if (unit) attributed.push({ eventId: event.eventId, unit });
      else ambiguous.push(event.eventId);
    }
  }
  return { attributed, unattributed, ambiguous, refusedEntries };
}
