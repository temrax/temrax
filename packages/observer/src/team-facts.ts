import {
  type GapPayload,
  type ObservationStream,
  type ObserverEvent,
  type TeamEvent,
  type TeamUsage,
  readTeamEntry,
  ObserverEventRefusal,
} from '@temrax/schema/observer-event';
import type { EntryReader } from './journal.ts';
import { analysisEvents, type UsageMeasurement } from './analysis.ts';
import { ARCHITECT_SOURCE } from './architect-events.ts';
import { sha256 } from './digest.ts';
import { timingFacts, workflowExpectation } from './timing.ts';
import { reviewFact } from './predicates.ts';

export const teamDigest = (field: string, value: unknown) =>
  sha256(JSON.stringify(['team', field, value]));

export function gap(
  dimension: GapPayload['dimension'],
  reason: GapPayload['reason'],
  records = 1,
): GapPayload {
  return { dimension, reason, records };
}

export function refusal(
  account: string,
  stream: ObservationStream,
  identity: string,
  payload: GapPayload,
): TeamEvent {
  return {
    eventId: teamDigest('gap', [identity, payload]),
    stream,
    occurredAt: null,
    kind: 'gap',
    context: { account, delivery: null, role: null, client: null, session: null },
    payload,
  };
}

export function failure(error: unknown): GapPayload {
  return gap(
    'source',
    error instanceof ObserverEventRefusal && error.code === 'unsupported_version'
      ? 'unknown_format_version'
      : 'invalid_record',
  );
}

function charge(tokens: TeamUsage['tokens'], measurement?: UsageMeasurement): TeamUsage {
  const value = measurement?.valuation;
  // Team events have no lower-only amount. Preserve the gap instead of claiming a ceiling.
  if (!value || value === 'superseded' || value.status === 'gap' || value.method === 'lower')
    return {
      tokens,
      method: null,
      minNano: null,
      maxNano: null,
      superseded: value === 'superseded',
    };
  return {
    tokens,
    method: value.method,
    minNano: value.method === 'upper' ? null : String(value.minNano),
    maxNano: String(value.maxNano),
    superseded: false,
  };
}

const masked = (field: string, value?: string) =>
  value === undefined ? null : teamDigest(field, value);

// Input is a validated, account-bound private reading. Construct each allowed fact
// directly. In particular the source, model and review binding have no spread path.
function project(
  account: string,
  event: ObserverEvent,
  measurement?: UsageMeasurement,
): TeamEvent | null {
  const { kind, context, stream, occurredAt } = event;
  const base = {
    eventId: teamDigest(kind, event.eventId),
    stream,
    occurredAt,
    context: {
      account,
      delivery: masked('delivery', measurement?.delivery ?? context.delivery),
      role: masked('role', context.role ?? measurement?.role),
      client: masked('client', context.client),
      session: context.session ?? null,
    },
  };
  switch (event.kind) {
    case 'usage':
      return { ...base, kind: event.kind, payload: charge(event.payload.tokens, measurement) };
    case 'verification_outcome': {
      const { status, complete, gateValid } = event.payload;
      return { ...base, kind: event.kind, payload: { status, complete, gateValid } };
    }
    case 'review_outcome': {
      if (event.payload.operation !== 'review') return null;
      if (
        event.source.adapter !== 'router-result' &&
        (event.schemaVersion !== 2 || event.source.adapter !== 'review-verdict')
      )
        return refusal(account, stream, event.eventId, gap('source', 'invalid_record'));
      const review = reviewFact(event);
      const assignment =
        review.assignment === null ? null : teamDigest('assignment', JSON.parse(review.assignment));
      return { ...base, kind: event.kind, payload: { ...review, assignment } };
    }
    case 'time_span': {
      const { span, phase, edge, activity, waitReason } = event.payload;
      return {
        ...base,
        kind: event.kind,
        payload: {
          span: teamDigest('span', span),
          phase: teamDigest('phase', phase),
          edge,
          activity,
          waitReason,
        } as typeof event.payload,
      };
    }
    case 'gap':
      // Project a known attempt once, with its identity. A generic team gap
      // would outlive a later completion because it has no run to match.
      if (workflowExpectation(event)) return null;
      return { ...base, kind: event.kind, payload: event.payload };
    // These are inputs to local analysis only. An unsupported event cannot be
    // made suitable for a team ref by removing a note.
    case 'intervention':
    case 'amendment':
      return refusal(account, stream, event.eventId, gap('source', 'invalid_record'));
    default:
      return null;
  }
}

export function teamFacts(
  account: string,
  stream: ObservationStream,
  lines: readonly string[],
  measurements: ReadonlyMap<string, UsageMeasurement>,
  readEntry?: EntryReader,
): TeamEvent[] {
  // Exclude private points and their stored gaps before counting conflicts or deriving
  // further gaps. Only the usage measurements carry their attribution into this ref.
  const { events, refused, conflicting } = analysisEvents(
    lines,
    ARCHITECT_SOURCE,
    undefined,
    readEntry,
  );
  const facts: TeamEvent[] = [];
  const byDelivery = new Map<string, ObserverEvent[]>();
  for (const event of events) {
    const delivery = event.context.delivery;
    if (!delivery || event.stream !== stream) continue;
    const group = byDelivery.get(delivery) ?? [];
    group.push(event);
    byDelivery.set(delivery, group);
  }
  for (const [delivery, group] of byDelivery) {
    for (const payload of timingFacts(group)) {
      const id =
        'gap' in payload
          ? [payload.gap]
          : 'expected' in payload
            ? ['expected', payload.expected, payload.id]
            : [payload.phase, payload.id, payload.estimated];
      facts.push({
        kind: 'timing',
        stream,
        occurredAt: 'start' in payload ? payload.start : null,
        eventId: teamDigest('timing', [delivery, ...id]),
        context: {
          account,
          delivery: teamDigest('delivery', delivery),
          role: null,
          client: null,
          session: null,
        },
        payload,
      });
    }
  }
  for (const event of events) {
    const fact = project(account, event, measurements.get(event.eventId));
    if (fact === null) continue;
    facts.push(fact);
    if (fact.kind === 'usage' && !fact.payload.superseded && fact.payload.method === null)
      facts.push(refusal(account, stream, event.eventId, gap('cost', 'missing_cost')));
  }
  if (refused + conflicting)
    facts.push(
      refusal(account, stream, 'private', gap('source', 'invalid_record', refused + conflicting)),
    );
  return facts;
}

// Accept only complete JSON candidates. Never copy a subset of a refused event,
// even for diagnostics. The journal will validate the complete entry a second time.
export function admitFact(
  text: string,
  account: string,
  stream: ObservationStream,
  at: string,
): TeamEvent {
  try {
    if (text.length > 65536) throw new ObserverEventRefusal('invalid_document');
    const { event } = readTeamEntry(
      '{"schemaVersion":' +
        (JSON.parse(text)?.kind === 'timing' ? 2 : 1) +
        ',"sequence":0,"previous":null,"recordedAt":' +
        JSON.stringify(at) +
        ',"event":' +
        text +
        '}',
    );
    if (event.context.account !== account || event.stream !== stream)
      throw new ObserverEventRefusal('invalid_document');
    return event;
  } catch (error) {
    return refusal(account, stream, sha256(text), failure(error));
  }
}
