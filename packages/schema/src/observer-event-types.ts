export type ObserverEventKind = ObserverEvent['kind'];
export type ObservationStream = 'operational' | 'evaluation';
export type Edge = 'start' | 'end';

export interface EventSource {
  /** Fixed adapter identifier, for example `router-result`. */
  readonly adapter: string;
  readonly adapterVersion: number;
  /** The exact external format version the adapter observed; `null` only on a gap. */
  readonly formatVersion: string | null;
}
export interface KnownEventSource extends EventSource {
  readonly formatVersion: string;
}
export interface EventContext {
  readonly delivery?: string;
  readonly cut?: string;
  readonly run?: string;
  readonly role?: string;
  readonly client?: string;
  /** A 64-digit hex pseudonym, never the client's own session identifier. */
  readonly session?: string;
}
interface Envelope<K extends string, S extends EventSource, P> {
  readonly schemaVersion: 1;
  readonly kind: K;
  /** SHA-256 of the emitter's stable source identity; the same record keeps the same id. */
  readonly eventId: string;
  /** `null` when the source has no time for the record. */
  readonly occurredAt: string | null;
  readonly observedAt: string;
  readonly stream: ObservationStream;
  readonly source: S;
  readonly context: EventContext;
  readonly payload: P;
}
type Count = number | null;
export interface UsagePayload {
  readonly provider: string;
  readonly model: string;
  readonly billing: 'api' | 'subscription' | null;
  /** `null` means not reported; at least one count is present. */
  readonly tokens: {
    readonly input: Count;
    readonly cachedInput: Count;
    readonly cacheWrite: Count;
    readonly output: Count;
    readonly reasoning: Count;
  };
}
export interface CostPayload {
  readonly basis: 'api_equivalent' | 'amount_paid';
  readonly amountUsd: number;
  readonly priceCatalog: string | null;
}
export type WaitReason = 'owner' | 'review' | 'ci' | 'slot' | 'host' | 'capacity' | 'unknown';
export type TimeSpanPayload = {
  readonly span: string;
  readonly edge: Edge;
  readonly phase: string;
} & (
  | { readonly activity: 'work'; readonly waitReason: null }
  | { readonly activity: 'wait'; readonly waitReason: WaitReason }
);
export type InterventionClass =
  'approval' | 'clarification' | 'correction' | 'scope_change' | 'unblock' | 'stop' | 'unknown';
export interface InterventionPayload {
  readonly class: InterventionClass;
  readonly count: number;
  /** Free text; present only where the configuration switches free text on. */
  readonly note?: string;
}
export type ReviewOutcomePayload = { readonly result: string } & (
  | {
      readonly operation: 'review';
      readonly status: 'finished';
      readonly verdict: 'approve' | 'request_changes';
      readonly findings: {
        readonly blocker: number;
        readonly major: number;
        readonly minor: number;
      };
    }
  | {
      readonly operation: 'qa' | 'role';
      readonly status: 'finished';
      readonly verdict: null;
      readonly findings: null;
    }
  | {
      readonly operation: 'review' | 'qa' | 'role';
      readonly status: 'blocked';
      readonly verdict: null;
      readonly findings: null;
    }
);
export interface VerificationOutcomePayload {
  readonly run: string;
  readonly status: 'passed' | 'failed' | 'blocked';
  readonly complete: boolean;
  readonly gateValid: boolean | null;
  readonly candidate: string;
}
export interface MergePayload {
  readonly delivery: string;
  readonly commit: string;
}
export interface SpecRunPayload {
  readonly cut: string;
  readonly edge: Edge;
}
export type DeliveryCutPayload = { readonly delivery: string } & (
  { readonly link: 'cut'; readonly cut: string } | { readonly link: 'no_spec'; readonly cut: null }
);
export interface AmendmentPayload {
  readonly cut: string;
  readonly subject: 'amendment' | 'late_question';
  readonly class: 'avoidable' | 'unavoidable' | 'unknown';
  readonly note?: string;
}
export type GapReason =
  | 'unknown_format_version'
  | 'invalid_record'
  | 'missing_usage'
  | 'missing_cost'
  | 'missing_price'
  | 'missing_time'
  | 'missing_source'
  | 'missing_cut';
export interface GapPayload {
  readonly dimension: 'usage' | 'cost' | 'time' | 'attribution' | 'source';
  readonly reason: GapReason;
  readonly records: number;
}

export type ObserverEvent =
  | Envelope<'usage', KnownEventSource, UsagePayload>
  | Envelope<'cost', KnownEventSource, CostPayload>
  | Envelope<'time_span', KnownEventSource, TimeSpanPayload>
  | Envelope<'intervention', KnownEventSource, InterventionPayload>
  | Envelope<'review_outcome', KnownEventSource, ReviewOutcomePayload>
  | Envelope<'verification_outcome', KnownEventSource, VerificationOutcomePayload>
  | Envelope<'merge', KnownEventSource, MergePayload>
  | Envelope<'spec_run', KnownEventSource, SpecRunPayload>
  | Envelope<'delivery_cut', KnownEventSource, DeliveryCutPayload>
  | Envelope<'amendment', KnownEventSource, AmendmentPayload>
  | Envelope<'gap', EventSource, GapPayload>;

export interface JournalEntry {
  readonly schemaVersion: 1;
  /** Position in the append-only journal, starting at 0. */
  readonly sequence: number;
  readonly recordedAt: string;
  /** SHA-256 of the previous entry's exact line; `null` only at sequence 0. */
  readonly previous: string | null;
  readonly event: ObserverEvent;
}

export interface ObserverEventOptions {
  /** Admit the free-text `note` fields. Off unless the observation settings switch it on. */
  readonly freeText?: boolean;
}
export type ObserverEventRefusalCode =
  | 'invalid_json'
  | 'invalid_document'
  | 'unsupported_version'
  | 'secret_value'
  | 'free_text_refused';

export class ObserverEventRefusal extends Error {
  readonly code: ObserverEventRefusalCode;

  constructor(code: ObserverEventRefusalCode) {
    super(code);
    this.name = 'ObserverEventRefusal';
    this.code = code;
  }
}
