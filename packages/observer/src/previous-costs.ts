// Cost names are a view of validated journal entries. The stored text, event IDs, time bounds,
// decisions and evidence of a landing are never rewritten.
import {
  ObserverEventRefusal,
  type JournalEntry,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';

export type FormerNames = ReadonlyMap<string, string | null>;

/** The old client readers left their version on each response. A current project can also
 * choose names, so a word alone is not evidence of an upgrade. */
export function previousCosts(entries: readonly (JournalEntry | null)[], names: FormerNames) {
  const sessions = new Set<string>();
  const batches = new Set<string>();
  for (const entry of entries) {
    if (!entry) continue;
    const { event } = entry;
    if (event.kind !== 'usage') continue;
    const { adapter, adapterVersion } = event.source;
    if (!(
      (adapterVersion === 2 && (adapter === 'claude-transcript' || adapter === 'codex-rollout')) ||
      (adapterVersion === 1 && adapter === 'antigravity-transcript')
    ))
      continue;
    if (event.context.session) sessions.add(event.context.session);
    batches.add(event.observedAt);
  }
  return (event: ObserverEvent): string | null | undefined => {
    const { session, delivery } = event.context;
    if (delivery === undefined) return undefined;
    const window =
      event.kind === 'time_span' &&
      event.source.adapter === 'git-work-window' &&
      event.source.adapterVersion === 1 &&
      session !== undefined &&
      sessions.has(session);
    // A router call can carry its own delivery instead of inheriting the session window.
    const direct =
      (event.kind === 'usage' || event.kind === 'cost') && batches.has(event.observedAt);
    return window || direct ? names.get(delivery) : undefined;
  };
}

export function currentCostNames(
  lines: readonly string[],
  readEntry: EntryReader,
  names: FormerNames,
) {
  if (names.size === 0) return { lines, unresolved: false };
  const entries = lines.map((line) => {
    try {
      return readEntry(line);
    } catch (error) {
      // Analysis counts a refused line. It supplies no name or version.
      if (!(error instanceof ObserverEventRefusal)) throw error;
      return null;
    }
  });
  const resolve = previousCosts(entries, names);
  let unresolved = false;
  const current = lines.map((line, index) => {
    const entry = entries[index];
    if (!entry) return line;
    const { event } = entry;
    const delivery = resolve(event);
    if (delivery === undefined || delivery === event.context.delivery) return line;
    if (delivery === null) {
      unresolved = true;
      // An undecidable word can remain open under its own name. A number would
      // silently charge the unrelated pull request with that number.
      if (!/^[1-9][0-9]*$/u.test(event.context.delivery!)) return line;
    }
    return JSON.stringify({
      ...entry,
      event: { ...event, context: { ...event.context, delivery: delivery ?? undefined } },
    });
  });
  return { lines: current, unresolved };
}
