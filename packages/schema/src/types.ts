export type Operation = 'review' | 'qa' | 'role';
export type ReportState = 'finished' | 'owner_needed' | 'blocked';

interface Binding {
  readonly format: 'evidence-bytes-v1';
  readonly base: string;
  readonly candidate: string;
  readonly diffSha256: string;
  readonly viewSha256: string;
  readonly requestSha256: string;
  readonly attachments: readonly string[];
  readonly omissions: readonly {
    readonly item: string;
    readonly reason: 'excluded' | 'redacted' | 'unreadable';
    readonly requiredForOperation: boolean;
  }[];
}

interface Attempt {
  readonly sentViewSha256: string;
  readonly requestSha256: string;
  readonly model: string;
  readonly effort: string;
  readonly channel: 'openai-agents-api' | 'codex-cli' | 'claude-cli';
  readonly outcome:
    | 'completed'
    | 'unavailable'
    | 'credit_exhausted'
    | 'spending_limit'
    | 'model_refused'
    | 'limit_exceeded'
    | 'interrupted'
    | 'invalid_response';
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly priceCatalog: string | null;
  readonly apiEquivalentCostUsd: number | null;
  readonly amountPaidUsd: number | null;
}

interface Envelope {
  readonly schemaVersion: 1;
  readonly job: string;
  readonly route: 'api-first' | 'subscription-only';
}

interface Completed {
  readonly status: 'finished';
  readonly binding: Binding;
  readonly attempts: readonly [Attempt, ...Attempt[]];
}

interface Review {
  readonly operation: 'review';
  readonly verdictLine: 'VERDICT: APPROVE' | 'VERDICT: REQUEST_CHANGES';
  readonly findings: { readonly blocker: number; readonly major: number; readonly minor: number };
}

interface Report {
  readonly operation: 'qa' | 'role';
  readonly reportState: ReportState;
}

interface Refusal {
  readonly operation: Operation;
  readonly status: 'blocked';
  readonly cause: string;
}

type RefusalEvidence =
  | { readonly binding: null; readonly attempts: readonly [] }
  | { readonly binding: Binding; readonly attempts: readonly Attempt[] };

export type Result = Envelope & ((Completed & (Review | Report)) | (Refusal & RefusalEvidence));
