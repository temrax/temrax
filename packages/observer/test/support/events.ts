// Invented observer events and journal lines for analysis and predicate tests, each read back with
// the schema's own reader so a test never builds an event the journal would refuse.
import { createHash } from 'node:crypto';
import {
  parseObserverEvent,
  type EventContext,
  type ObserverEvent,
} from '@temrax/schema/observer-event';

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
let serial = 0;

interface Options {
  readonly adapter?: string;
  readonly at?: string | null;
  readonly context?: EventContext;
  readonly eventId?: string;
}

/** One event of the given kind and payload, valid under `parseObserverEvent`. */
export function event<K extends ObserverEvent['kind']>(
  kind: K,
  payload: Extract<ObserverEvent, { kind: K }>['payload'],
  options: Options = {},
): Extract<ObserverEvent, { kind: K }> {
  const line = JSON.stringify({
    schemaVersion: 1,
    kind,
    eventId: options.eventId ?? sha256(`toy-event-${++serial}`),
    occurredAt: options.at === undefined ? null : options.at,
    observedAt: '2026-02-01T00:00:00Z',
    stream: 'operational',
    source: { adapter: options.adapter ?? 'toy-adapter', adapterVersion: 1, formatVersion: '1' },
    context: options.context ?? {},
    payload,
  });
  return parseObserverEvent(line) as Extract<ObserverEvent, { kind: K }>;
}

/** Journal lines for events, chained as the journal chains them. */
export function journal(events: readonly ObserverEvent[]): string[] {
  const lines: string[] = [];
  let previous: string | null = null;
  for (const [sequence, item] of events.entries()) {
    const line: string = JSON.stringify({
      schemaVersion: item.schemaVersion,
      sequence,
      recordedAt: '2026-02-01T00:00:01Z',
      previous,
      event: item,
    });
    lines.push(line);
    previous = sha256(line);
  }
  return lines;
}

export const tokens = (input: number, output: number) => ({
  input,
  cachedInput: 0,
  cacheWrite: 0,
  output,
  reasoning: null,
});

/**
 * The events the router-result adapter gives for one result: the outcome and, per attempt, its
 * usage and recorded API-equivalent amount, with the adapter's event ids (SHA-256 of adapter,
 * record digest, kind and place). An attempt's `billing` is `api` unless given; a given
 * `paidUsd` adds its amount-paid cost, and `null` the gap version 2 of the adapter gives for an
 * unknown amount paid.
 */
export function routerResult(
  name: string,
  outcome: Extract<ObserverEvent, { kind: 'review_outcome' }>['payload'] extends infer P
    ? Omit<P, 'result'>
    : never,
  attempts: readonly {
    readonly model: string;
    readonly input: number;
    readonly output: number;
    readonly recordedUsd: number | null;
    readonly billing?: 'api' | 'subscription' | null;
    readonly paidUsd?: number | null;
  }[],
  context: EventContext,
): ObserverEvent[] {
  const digest = sha256(`toy-result-${name}`);
  const id = (kind: string, place: string) =>
    sha256(['router-result', digest, kind, place].join('\n'));
  const options = (kind: string, place: string) => ({
    adapter: 'router-result',
    context: { ...context, client: 'router' },
    eventId: id(kind, place),
  });
  return [
    event(
      'review_outcome',
      { ...outcome, result: digest } as Extract<
        ObserverEvent,
        { kind: 'review_outcome' }
      >['payload'],
      options('review_outcome', 'outcome'),
    ),
    ...attempts.flatMap((attempt, index) => [
      event(
        'usage',
        {
          provider: 'openai',
          model: attempt.model,
          billing: attempt.billing === undefined ? 'api' : attempt.billing,
          tokens: {
            input: attempt.input,
            cachedInput: null,
            cacheWrite: null,
            output: attempt.output,
            reasoning: null,
          },
        },
        options('usage', `attempt-${index}`),
      ),
      ...(attempt.recordedUsd === null
        ? []
        : [
            event(
              'cost',
              {
                basis: 'api_equivalent',
                amountUsd: attempt.recordedUsd,
                priceCatalog: 'toy-catalog',
              },
              options('cost', `attempt-${index}-api-equivalent`),
            ),
          ]),
      ...(attempt.paidUsd === undefined
        ? []
        : attempt.paidUsd === null
          ? [
              event(
                'gap',
                { dimension: 'cost', reason: 'missing_cost', records: 1 },
                options('gap', `attempt-${index}-cost`),
              ),
            ]
          : [
              event(
                'cost',
                { basis: 'amount_paid', amountUsd: attempt.paidUsd, priceCatalog: null },
                options('cost', `attempt-${index}-amount-paid`),
              ),
            ]),
    ]),
  ];
}

export function reviewRound(
  round: number,
  delivery: string,
  observedAt: string,
  base: string,
  head: string,
): Extract<ObserverEvent, { kind: 'review_outcome' }>[] {
  const outcome = {
    operation: 'review' as const,
    status: 'finished' as const,
    result: sha256(`result-${round}`),
    verdict: round === 1 ? ('request_changes' as const) : ('approve' as const),
    findings: round === 1 ? { blocker: 1, major: 2, minor: 1 } : { blocker: 0, major: 0, minor: 3 },
  };
  return [
    event('review_outcome', outcome, {
      adapter: 'router-result',
      context: { delivery, client: 'router' },
    }),
    {
      schemaVersion: 2,
      kind: 'review_outcome',
      source: {
        adapter: 'review-verdict',
        adapterVersion: 1,
        formatVersion: '1',
        clientVersion: null,
      },
      stream: 'operational',
      context: { delivery, role: 'reviewer' },
      eventId: sha256(`verdict-${round}`),
      payload: {
        ...outcome,
        round,
        roleState: null,
        record: sha256(`record-${round}`),
        binding: { repository: sha256('repo'), pullRequest: 7, base, head },
        profile: {
          id: 'toy',
          family: 'toy',
          provider: 'example',
          model: 'toy-reviewer',
          effort: 'high',
        },
      },
      occurredAt: null,
      observedAt,
    },
  ];
}
