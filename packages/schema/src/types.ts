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

interface AttemptFacts {
  readonly sentViewSha256: string;
  readonly requestSha256: string;
  readonly model: string;
  readonly effort: string;
  readonly outcome:
    | 'completed'
    | 'unavailable'
    | 'credit_exhausted'
    | 'spending_limit'
    | 'model_refused'
    | 'limit_exceeded'
    | 'interrupted'
    | 'invalid_response';
  readonly priceCatalog: string | null;
  readonly apiEquivalentCostUsd: number | null;
}

interface TokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

interface Attempt extends AttemptFacts {
  readonly channel: 'openai-agents-api' | 'codex-cli' | 'claude-cli';
  readonly usage: TokenCounts | null;
  readonly amountPaidUsd: number | null;
}

interface CachedUsage extends TokenCounts {
  readonly cachedInputTokens: number;
}

interface GoogleAttempt extends AttemptFacts {
  readonly channel: 'gemini-api';
  readonly usage: CachedUsage | null;
  readonly billableUsage: CachedUsage;
  readonly costCoverage: 'whole' | 'partial';
  readonly amountPaidUsd: 0 | null;
}

interface Envelope {
  readonly job: string;
  readonly route: 'api-first' | 'subscription-only';
}

type Completed = { readonly status: 'finished' } & (Review | Report);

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

type Bound<A> = { readonly binding: Binding; readonly attempts: readonly [A, ...A[]] };

export type Result = Envelope &
  (
    | ({ readonly schemaVersion: 1 } & ((Bound<Attempt> & Completed) | (Refusal & RefusalEvidence)))
    | ({ readonly schemaVersion: 3; readonly route: 'api-first' } & Bound<GoogleAttempt> &
        (Completed | Refusal))
  );
