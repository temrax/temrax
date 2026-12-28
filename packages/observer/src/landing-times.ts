// A fast-forward keeps the pull request's commit. Its local decision is an estimate
// until the platform records that exact landing. Never date another pull by this event.
import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge } from './deliveries.ts';
import { sha256 } from './digest.ts';
import { readEvents } from './event-content.ts';
import type { EntryReader } from './journal.ts';

export function landingClock(events: readonly ObserverEvent[]) {
  const arrivals = new Map(
    events
      .filter((event) => event.source.adapter === 'github-pull' && event.kind === 'merge')
      .map((event) => [event.eventId, event]),
  );
  return (merge: DeliveryMerge): DeliveryMerge => {
    const { delivery, pullRequest, commit } = merge;
    if (merge.decision?.head !== commit) return merge;
    const digest = sha256(`${pullRequest}\n${commit}`);
    const record = arrivals.get(sha256(['github-pull', digest, 'merge', 'landing'].join('\n')));
    if (
      record?.kind === 'merge' &&
      record.context.delivery === delivery &&
      record.payload.delivery === delivery &&
      record.payload.commit === commit &&
      record.occurredAt
    )
      return { ...merge, decisionAt: merge.mergedAt, mergedAt: record.occurredAt };
    return { ...merge, estimated: true };
  };
}

/** Reopen a journal offline using the same landing times as the collector. */
export function journalLandingClock(lines: readonly string[], readEntry: EntryReader) {
  return landingClock(readEvents(lines, undefined, undefined, readEntry).events);
}
