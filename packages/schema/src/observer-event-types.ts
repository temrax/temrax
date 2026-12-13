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
export interface Envelope<K extends string, S extends EventSource, P, V extends 1 | 2 | 3 | 5 = 1> {
  readonly schemaVersion: V;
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

export type ObserverEventV1 =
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

export interface UsagePayloadV2 extends UsagePayload {
  readonly effort: string | null;
  readonly contextWindow: Count;
  readonly contextTokens: Count;
  readonly cacheWriteTiers: { readonly fiveMinutes: number; readonly oneHour: number } | null;
}

export interface ReviewBinding {
  readonly repository: string;
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
}

export type ReviewOutcomePayloadV2 = ReviewOutcomePayload & {
  readonly record: string | null;
  readonly binding: ReviewBinding | null;
  readonly round: number | null;
  readonly profile: {
    readonly id: string;
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  } | null;
  readonly roleState: 'finished' | 'owner_needed' | 'blocked' | null;
};

export interface VerificationOutcomePayloadV2 extends VerificationOutcomePayload {
  readonly mode: 'required' | 'observing' | null;
  readonly base: string | null;
  readonly tree: string | null;
}

export type VerificationStepPayload = {
  readonly run: string;
  readonly candidate: string;
  readonly step: string;
  readonly record: string;
  readonly class: 'build' | 'static' | 'test';
  readonly attempt: 1 | 2;
} & (
  | { readonly origin: 'fresh'; readonly outcome: 'passed' | 'failed'; readonly original: null }
  | { readonly origin: 'reused'; readonly outcome: 'passed'; readonly original: string }
);

export interface MergePayloadV2 extends MergePayload {
  readonly repository: string | null;
  readonly pullRequest: number;
  readonly base: string | null;
  readonly tree: string;
}

export type GateDecisionPayload = {
  readonly subject: ReviewBinding & { readonly tree: string };
  readonly digest: string;
  readonly reasonCount: number;
} & (
  | { readonly origin: 'local'; readonly group: null; readonly attempt: null }
  | { readonly origin: 'queue'; readonly group: string; readonly attempt: number }
) &
  (
    | { readonly effectLevel: 'observing'; readonly decision: 'would-merge' | 'would-block' }
    | { readonly effectLevel: 'required'; readonly decision: 'merge' | 'block' }
  );

export interface GateReasonPayload {
  readonly decisionId: string;
  readonly position: number;
  readonly code:
    | 'acceptance_missing'
    | 'acceptance_stale'
    | 'acceptance_unlisted'
    | 'assignment_missing'
    | 'binding_mismatch'
    | 'changes_requested'
    | 'content_omitted'
    | 'contract_unauthorized'
    | 'contract_unknown'
    | 'family_ineligible'
    | 'first_review_missing'
    | 'gate_unconfigured'
    | 'image_changed'
    | 'kinds_mixed'
    | 'non_strict_review'
    | 'record_stale'
    | 'result_blocked'
    | 'result_owner_needed'
    | 'role_unconfigured'
    | 'round_conflict'
    | 'state_unknown'
    | 'validity_unknown'
    | 'verify_contract_mismatch'
    | 'verify_missing'
    | 'verify_observing'
    | 'verify_stale';
  readonly role: string | null;
  readonly surface: string | null;
  readonly record: string | null;
}

type Billing = 'api' | 'subscription';

export type RouterStepPayload = {
  readonly result: string | null;
  readonly position: number;
} & (
  | {
      readonly step: 'probe_outcome';
      readonly channel: string;
      readonly billing: Billing;
      readonly passed: boolean;
      /** One of the closed probe outcome classes in the job record. */
      readonly outcome: string | null;
      readonly qualification: 'remembered' | 'qualified' | 'probed' | 'failed' | null;
    }
  | {
      readonly step: 'billing_switch';
      readonly from: Billing;
      readonly to: Billing;
      readonly reason: 'unavailable' | 'credit_exhausted' | 'spending_limit';
    }
);

type EventV2<K extends string, P> = Envelope<
  K,
  (K extends 'gap' ? EventSource : KnownEventSource) & { readonly clientVersion: string | null },
  P,
  2
>;

export type ObserverEventV2 =
  | EventV2<'usage', UsagePayloadV2>
  | EventV2<'cost', CostPayload>
  | EventV2<'time_span', TimeSpanPayload>
  | EventV2<'intervention', InterventionPayload>
  | EventV2<'review_outcome', ReviewOutcomePayloadV2>
  | EventV2<'verification_outcome', VerificationOutcomePayloadV2>
  | EventV2<'verification_step', VerificationStepPayload>
  | EventV2<'gate_decision', GateDecisionPayload>
  | EventV2<'gate_reason', GateReasonPayload>
  | EventV2<'router_step', RouterStepPayload>
  | EventV2<'merge', MergePayloadV2>
  | EventV2<'spec_run', SpecRunPayload>
  | EventV2<'delivery_cut', DeliveryCutPayload>
  | EventV2<'amendment', AmendmentPayload>
  | EventV2<'gap', GapPayload>;

export interface HookRecordV2 {
  readonly schemaVersion: 2;
  readonly client: 'claude-code';
  readonly event:
    'SessionStart' | 'SessionEnd' | 'UserPromptSubmit' | 'Stop' | 'SubagentStart' | 'SubagentStop';
  readonly at: string;
  readonly session: string;
  readonly turn: string | null;
  readonly agent: string | null;
  readonly worktree: string | null;
  readonly clientVersion: string | null;
}

export type ObserverEventV3 = Envelope<
  'time_span',
  KnownEventSource & {
    readonly adapter: 'claude-hook';
    readonly formatVersion: '2';
    readonly clientVersion: string | null;
  },
  TimeSpanPayload & { readonly phase: 'session' | 'turn' | 'subagent'; readonly activity: 'work' },
  3
> & {
  readonly occurredAt: string;
  readonly context: EventContext & {
    readonly client: 'claude-code';
    readonly session: string;
    readonly worktree: string | null;
  };
};

export type DeliveryAction = 'contract' | 'review' | 'submit' | 'confirmation';
type Point<K extends string, C, P> = Envelope<
  K,
  {
    readonly adapter: 'architect-window';
    readonly adapterVersion: 1;
    readonly formatVersion: '1';
    readonly clientVersion: null;
  },
  P,
  5
> & { readonly occurredAt: string; readonly context: C };
export type ObserverEventV5 =
  | Point<
      'delivery_activity',
      { readonly delivery: string },
      { readonly action: DeliveryAction; readonly record: string }
    >
  | Point<
      'session_place',
      { readonly session: string },
      { readonly observation: string; readonly primary: boolean | null }
    >;

export type ObserverEvent = ObserverEventV1 | ObserverEventV2 | ObserverEventV3 | ObserverEventV5;

export type JournalEntry = (
  | { readonly schemaVersion: 1; readonly event: ObserverEventV1 }
  | { readonly schemaVersion: 2; readonly event: ObserverEventV2 }
  | { readonly schemaVersion: 3; readonly event: ObserverEventV3 }
  | { readonly schemaVersion: 5; readonly event: ObserverEventV5 }
) & {
  /** Position in the append-only journal, starting at 0. */
  readonly sequence: number;
  readonly recordedAt: string;
  /** SHA-256 of the previous entry's exact line; `null` only at sequence 0. */
  readonly previous: string | null;
};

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
