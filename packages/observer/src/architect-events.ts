import type {
  DeliveryAction,
  ObservationStream,
  ObserverEvent,
  ObserverEventV5,
} from '@temrax/schema/observer-event';
import { sha256 } from './digest.ts';
import { instant } from './event-content.ts';

export const ARCHITECT_SOURCE = 'architect-window';
type Clock = { readonly stream: ObservationStream; readonly observedAt: string };
const source = {
  adapter: ARCHITECT_SOURCE,
  adapterVersion: 1,
  formatVersion: '1',
  clientVersion: null,
} as const;
const id = (...parts: string[]) => sha256([ARCHITECT_SOURCE, ...parts].join('\n'));

export function activityGap(
  clock: Clock,
  identity: string,
  reason: 'missing_time' | 'missing_source' | 'invalid_record' | 'unknown_format_version',
): ObserverEvent {
  const dimension =
    reason === 'missing_time' ? 'time' : reason === 'missing_source' ? 'attribution' : 'source';
  return {
    schemaVersion: 2,
    stream: clock.stream,
    observedAt: clock.observedAt,
    kind: 'gap',
    eventId: id('gap', identity, reason),
    occurredAt: null,
    source,
    context: {},
    payload: { dimension, reason, records: 1 },
  };
}

export function deliveryActivity(
  clock: Clock,
  action: DeliveryAction,
  record: string,
  delivery: string | undefined,
  occurredAt: string | undefined,
): ObserverEvent {
  const eventId = id('delivery_activity', action, record);
  if (!delivery) return activityGap(clock, eventId, 'missing_source');
  if (!occurredAt) return activityGap(clock, eventId, 'missing_time');
  return {
    schemaVersion: 5,
    kind: 'delivery_activity',
    eventId,
    occurredAt,
    observedAt: clock.observedAt,
    stream: clock.stream,
    source,
    context: { delivery },
    payload: { action, record },
  };
}

// File and hook events have already passed the inbox. Keep their stored pseudonym.
export function sessionPlace(
  event: ObserverEvent,
  primary: boolean | null,
  observedAt: string,
): Extract<ObserverEventV5, { kind: 'session_place' }> | null {
  const session = event.context.session;
  if (!session || !event.occurredAt) return null;
  return {
    schemaVersion: 5,
    kind: 'session_place',
    eventId: id('session_place', event.eventId),
    occurredAt: event.occurredAt,
    observedAt,
    stream: event.stream,
    source,
    context: { session },
    payload: { observation: event.eventId, primary },
  };
}

export function activityReadings(events: readonly ObserverEvent[]) {
  const byId = new Map(events.map((event) => [event.eventId, event]));
  const places = new Map<string, boolean | null>();
  const resolved = new Set<string>();
  const points: Extract<ObserverEventV5, { kind: 'delivery_activity' }>[] = [];
  const gaps: ObserverEvent[] = [];
  for (const event of events) {
    if (event.kind === 'delivery_activity') {
      const { action, record } = event.payload;
      if (event.eventId !== id('delivery_activity', action, record)) {
        gaps.push(activityGap(event, event.eventId, 'invalid_record'));
        continue;
      }
      points.push(event);
      for (const reason of ['missing_time', 'missing_source'])
        resolved.add(id('gap', event.eventId, reason));
    }
    if (event.kind !== 'session_place') continue;
    const { observation, primary } = event.payload;
    const original = byId.get(observation);
    if (
      !original ||
      event.eventId !== id('session_place', observation) ||
      original.context.session !== event.context.session ||
      original.stream !== event.stream ||
      !original.occurredAt ||
      instant(original.occurredAt) !== instant(event.occurredAt)
    ) {
      gaps.push(activityGap(event, event.eventId, 'missing_source'));
      continue;
    }
    const conflict = byId.get(id('gap', event.eventId, 'missing_source'));
    places.set(
      observation,
      conflict?.kind === 'gap' && conflict.source.adapter === ARCHITECT_SOURCE ? null : primary,
    );
  }
  return { places, points, resolved, gaps };
}
