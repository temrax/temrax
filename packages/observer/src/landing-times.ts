import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge } from './deliveries.ts';
import { sha256 } from './digest.ts';
import { readEvents } from './event-content.ts';
import type { EntryReader } from './journal.ts';

/** Only a record for this pull request, delivery and merge commit can date its landing. */
export function confirmedLanding(events: readonly ObserverEvent[]) {
  const arrivals = new Map(
    events
      .filter((event) => event.source.adapter === 'github-pull' && event.kind === 'merge')
      .map((event) => [event.eventId, event]),
  );
  return (merge: DeliveryMerge): string | undefined => {
    const { delivery, pullRequest, commit } = merge;
    const digest = sha256(`${pullRequest}\n${commit}`);
    const record = arrivals.get(sha256(['github-pull', digest, 'merge', 'landing'].join('\n')));
    if (
      record?.kind === 'merge' &&
      record.context.delivery === delivery &&
      record.payload.delivery === delivery &&
      record.payload.commit === commit &&
      record.occurredAt
    )
      return record.occurredAt;
    return undefined;
  };
}

// Only a fast-forward uses the platform clock for attribution. Until then the gate time is an estimate.
export function landingClock(events: readonly ObserverEvent[]) {
  const confirmed = confirmedLanding(events);
  return (merge: DeliveryMerge): DeliveryMerge => {
    if (merge.decision?.head !== merge.commit) return merge;
    const at = confirmed(merge);
    if (at) return { ...merge, decisionAt: merge.mergedAt, mergedAt: at };
    return { ...merge, estimated: true };
  };
}

/** Reopen a journal offline using the same landing times as the collector. */
export function journalLandingClock(lines: readonly string[], readEntry: EntryReader) {
  return landingClock(readEvents(lines, undefined, undefined, readEntry).events);
}
