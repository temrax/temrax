import type { ObserverEvent } from '@temrax/schema/observer-event';
import type { DeliveryMerge } from './deliveries.ts';
import { sha256 } from './digest.ts';
import { readEvents } from './event-content.ts';
import type { EntryReader } from './journal.ts';

const pullDigest = ({ pullRequest, commit }: DeliveryMerge) => sha256(`${pullRequest}\n${commit}`);

/** Only a closed queue stay for this commit that ended in a merge counts. */
export function mergedFromQueue(
  events: readonly ObserverEvent[],
  merge: DeliveryMerge,
  at: string,
) {
  const digest = pullDigest(merge);
  const entered = new Map<string, number>();
  const landed = new Set<string>();
  for (const event of events) {
    if (
      event.source.adapter !== 'github-pull' ||
      event.kind !== 'time_span' ||
      event.context.delivery !== merge.delivery ||
      !event.occurredAt
    )
      continue;
    const { span, phase, edge, activity, waitReason } = event.payload;
    if (
      phase !== 'queue' ||
      activity !== 'wait' ||
      waitReason !== 'ci' ||
      !span.startsWith(`pr-${merge.pullRequest}-`) ||
      !/^pr-[1-9][0-9]*-queue-[1-9][0-9]*-merge$/u.test(span)
    )
      continue;
    if (
      event.eventId !== sha256(['github-pull', digest, 'time_span', `${span}-${edge}`].join('\n'))
    )
      continue;
    if (edge === 'start') entered.set(span, Date.parse(event.occurredAt));
    else if (event.occurredAt === at) landed.add(span);
  }
  return [...landed].some((span) => (entered.get(span) ?? Infinity) <= Date.parse(at));
}

/** Only a record for this pull request, delivery and merge commit can date its landing. */
export function confirmedLanding(events: readonly ObserverEvent[]) {
  const arrivals = new Map(
    events
      .filter((event) => event.source.adapter === 'github-pull' && event.kind === 'merge')
      .map((event) => [event.eventId, event]),
  );
  return (merge: DeliveryMerge): string | undefined => {
    const { delivery, commit } = merge;
    const digest = pullDigest(merge);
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
