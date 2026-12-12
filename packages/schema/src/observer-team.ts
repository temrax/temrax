import journal from '../observer-team-ref-v1.schema.json' with { type: 'json' };
import report from '../observer-team-report-v1.schema.json' with { type: 'json' };
import { compileResultSchema } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  ObserverEventRefusal,
  type GapPayload,
  type ObservationStream,
  type TimeSpanPayload,
  type UsagePayload,
  type VerificationOutcomePayload,
} from './observer-event-types.ts';

export interface TeamContext {
  readonly account: string;
  readonly delivery: string | null;
  readonly role: string | null;
  readonly client: string | null;
  readonly session: string | null;
}

export interface TeamReview {
  readonly origin: 'router' | 'store';
  readonly result: string;
  readonly assignment: string | null;
  readonly round: number | null;
  readonly approved: boolean;
}

export interface TeamUsage {
  readonly tokens: UsagePayload['tokens'];
  readonly method: 'exact' | 'interval' | 'upper' | null;
  readonly minNano: string | null;
  readonly maxNano: string | null;
  readonly superseded: boolean;
}

type Payloads = {
  usage: TeamUsage;
  time_span: TimeSpanPayload;
  review_outcome: TeamReview;
  verification_outcome: Pick<VerificationOutcomePayload, 'status' | 'complete' | 'gateValid'>;
  gap: GapPayload;
};

export type TeamEvent = {
  readonly eventId: string;
  readonly stream: ObservationStream;
  readonly occurredAt: string | null;
  readonly context: TeamContext;
} & { [K in keyof Payloads]: { readonly kind: K; readonly payload: Payloads[K] } }[keyof Payloads];

export interface TeamEntry {
  readonly schemaVersion: 1;
  readonly recordedAt: string;
  readonly sequence: number;
  readonly previous: string | null;
  readonly event: TeamEvent;
}

interface Bounds {
  readonly minUsd: string | null;
  readonly maxUsd: string;
}

export interface TeamFigure {
  readonly state: 'unknown' | 'known' | 'partial';
  readonly deliveries: number;
  readonly total: Bounds | null;
  readonly perDelivery: Bounds | null;
}

export interface TeamReport {
  readonly schemaVersion: 1;
  readonly stream: ObservationStream;
  readonly observedAt: string;
  readonly team: TeamFigure;
  readonly people: readonly {
    readonly account: string;
    readonly figure: TeamFigure;
    readonly gaps: readonly GapPayload[];
  }[];
  readonly gaps: readonly GapPayload[];
}

const entryMatches = compileResultSchema(journal);
const reportMatches = compileResultSchema(report);
const accountPattern = new RegExp(journal.$defs.context.properties.account.pattern, 'u');
const refuse = (code: ObserverEventRefusal['code']) => new ObserverEventRefusal(code);
function requireFact(ok: boolean): void {
  if (!ok) throw refuse('invalid_document');
}

export function teamAccount(value: unknown): value is string {
  if (typeof value !== 'string' || !accountPattern.test(value)) return false;
  try {
    decodeJsonText(JSON.stringify(value), 128, refuse);
    return true;
  } catch {
    return false;
  }
}

function checkUsage({ tokens, method, minNano, maxNano, superseded }: TeamUsage) {
  requireFact(Object.values(tokens).some((count) => count !== null));
  if (method === null) return requireFact(minNano === null && maxNano === null);
  requireFact(!superseded && maxNano !== null);
  if (method === 'upper') return requireFact(minNano === null);
  requireFact(minNano !== null && maxNano !== null && BigInt(minNano) <= BigInt(maxNano));
  if (method === 'exact') requireFact(minNano === maxNano);
}

export function readTeamEntry(text: string): TeamEntry {
  const decoded = decodeJsonText(text, 65536, refuse);
  readSchemaVersion(decoded, [1], refuse);
  requireFact(entryMatches(decoded));
  const entry: TeamEntry = JSON.parse(text);
  requireFact(
    isUtcTimestamp(entry.recordedAt) && (entry.sequence === 0) === (entry.previous === null),
  );
  const { event } = entry;
  requireFact(event.occurredAt === null || isUtcTimestamp(event.occurredAt));
  switch (event.kind) {
    case 'usage':
      checkUsage(event.payload);
      break;
    case 'time_span':
      requireFact((event.payload.activity === 'work') === (event.payload.waitReason === null));
      break;
    case 'review_outcome': {
      const { origin, assignment, round } = event.payload;
      requireFact(
        origin === 'router'
          ? assignment === null && round === null
          : assignment !== null && round !== null && event.context.role !== null,
      );
      break;
    }
  }
  return entry;
}

const nano = (usd: string) => BigInt(usd.replace('.', ''));

function checkFigure({ state, deliveries, total, perDelivery }: TeamFigure): void {
  if (state === 'unknown')
    return requireFact(deliveries === 0 && total === null && perDelivery === null);
  if (!deliveries || !total || !perDelivery) throw refuse('invalid_document');
  const by = BigInt(deliveries);
  requireFact(nano(perDelivery.maxUsd) === (nano(total.maxUsd) + by - 1n) / by);
  if (total.minUsd === null) return requireFact(perDelivery.minUsd === null);
  requireFact(
    nano(total.minUsd) <= nano(total.maxUsd) &&
      perDelivery.minUsd !== null &&
      nano(perDelivery.minUsd) === nano(total.minUsd) / by,
  );
}

export function readTeamReport(text: string): TeamReport {
  const decoded = decodeJsonText(text, 8 * 1024 * 1024, refuse);
  readSchemaVersion(decoded, [1], refuse);
  requireFact(reportMatches(decoded));
  const value: TeamReport = JSON.parse(text);
  requireFact(isUtcTimestamp(value.observedAt));
  checkFigure(value.team);
  const seen = new Set<string>();
  let max = 0n;
  let min: bigint | null = 0n;
  let contributions = 0;
  for (const { account, figure, gaps } of value.people) {
    const key = account.toLowerCase();
    requireFact(!seen.has(key));
    seen.add(key);
    checkFigure(figure);
    requireFact(figure.deliveries <= value.team.deliveries);
    contributions += figure.deliveries;
    if (figure.total) {
      max += nano(figure.total.maxUsd);
      min = min === null || figure.total.minUsd === null ? null : min + nano(figure.total.minUsd);
    }
    requireFact((gaps.length === 0) === (figure.state === 'known'));
  }
  requireFact(value.team.deliveries <= contributions);
  if (value.team.total) {
    requireFact(nano(value.team.total.maxUsd) === max);
    requireFact(
      value.team.total.minUsd === null ? min === null : nano(value.team.total.minUsd) === min,
    );
  }
  requireFact(
    (value.team.state === 'known') ===
      (value.gaps.length === 0 &&
        value.people.length > 0 &&
        value.people.every((person) => person.figure.state === 'known')),
  );
  return value;
}
