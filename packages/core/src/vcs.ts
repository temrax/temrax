// The VCS and CI contracts of the shared kernel (record 0012 decisions 2 and 7, record 0002
// decision 14): domain packages take these as parameters and never import an adapter; the entry
// layer builds the adapter and passes it in. `docs/design/vcs-contracts.md` describes the binding.
import type { ReviewAttestation } from '@temrax/schema/governance';
import type { OperationMode } from './config.ts';
import type { MarkerStore } from './evidence.ts';

export interface AggregateJob {
  readonly repository: string;
  readonly target: string;
  readonly candidate: string;
  readonly job: string;
  readonly attempt: number;
}

/** The job and the publisher are separate platform identities. The marker is remote. */
export interface AggregateVcs {
  currentJob(): Promise<AggregateJob | null>;
  publisher(publication: {
    readonly commit: string;
    readonly parent: string;
    readonly digest: string;
  }): Promise<string | null>;
  readonly markers: MarkerStore;
}

export type RevisionPair = Readonly<{ id: number; base: string; head: string }>;
/** `queued`: the request waits in a merge queue; `main` has not moved yet. */
export type PullState = 'draft' | 'ready' | 'queued' | 'merged';
export type PullRequest = RevisionPair & Readonly<{ version: 1; state: PullState }>;

/**
 * The states a merge decision was taken on: the request's base and head commits and the tree the
 * merge publishes, each a 40-character lowercase object ID.
 */
export type MergeRequest = RevisionPair & Readonly<{ tree: string }>;
/** `merged`: the bound head landed. `enqueued`: it waits in the platform's merge queue. */
export type MergeOutcome = 'merged' | 'enqueued';
export type MergeResult = Readonly<{ outcome: MergeOutcome; pull: PullRequest }>;
export type MergeMethod = 'squash' | 'merge' | 'rebase';
/**
 * One thing that a branch asks before a change lands: a word of the adapter, or the platform's own name
 * of a rule that the adapter does not know. `checks` are the names of the required checks.
 */
export type BranchDemand = Readonly<{ name: string; checks?: readonly string[] }>;
/** The commits of a change as they would land: how many, and whether one of them is a merge. */
export type CommitShape = Readonly<{ commits: number; hasMerge: boolean }>;
/**
 * `verified`: the landing is left to the platform. Nothing was sent, and `methods` are the ways to merge
 * that are allowed, the preferred one first. The reason is what the branch asks, or, when `asks` is
 * empty, either the project reserves the merge for its owner or the repository needs a different shape.
 */
export type HandOver = Readonly<{
  outcome: 'verified';
  pull: PullRequest;
  target: string;
  methods: readonly MergeMethod[];
  asks: readonly BranchDemand[];
  shape: CommitShape;
}>;

// Platform support at the target (record 0012, decisions 4–7). A named substitute
// describes the local bench. Actual protection settings are a separate check.
type Capability = 'available' | 'blocked';
export interface VcsCapabilities {
  readonly queue: Capability | 'local-queue' | 'serialized-merge';
  readonly requiredCheck: Capability | 'local-gate';
  readonly checkStatusWithSha: Capability | 'local-ci';
  readonly draftStatus: Capability;
  readonly codeOwnerApproval: Capability;
  readonly soleWriter: Capability | 'single-user-repository';
  readonly conditionalUpdate: Capability;
}

export type PullTarget = Readonly<{
  pull: PullRequest;
  capabilities: VcsCapabilities;
  /** Branch and actual landing when the platform can attest them. */
  branch?: string;
  landedCommit?: string;
  /** The pull request's reported base, which can differ from the last commit's parent. */
  pullBase?: string;
}>;

export function teamMergePath(target: VcsCapabilities): 'queue' | 'serialized' | 'blocked' {
  if (target.queue === 'available' || target.queue === 'local-queue') return 'queue';
  if (
    target.queue === 'serialized-merge' &&
    (target.soleWriter === 'available' || target.soleWriter === 'single-user-repository') &&
    target.conditionalUpdate === 'available'
  )
    return 'serialized';
  return 'blocked';
}

/** The branch must contain the target in either case (REQ-GATE-017). */
export type MergeStrategy = 'fast-forward' | 'merge-commit';
export type MergeCandidate = MergeRequest & Readonly<{ commit: string }>;

/**
 * The gate judges this commit under the target lock. Only a decision made in this call may
 * publish, once, and only for the same request, base, head and tree. Leaving the call without
 * publishing releases the lock. A lost lock or changed binding needs a new call and judgement.
 */
export interface LockedMerge {
  readonly candidate: MergeCandidate;
  publish(decision: MergeRequest): Promise<MergeResult>;
}

export type WithMergeLock = <T>(
  request: RevisionPair,
  strategy: MergeStrategy,
  run: (locked: LockedMerge) => Promise<T>,
) => Promise<T>;

/**
 * A review report for a request (REQ-REVIEW-007): the head it was written for, the digest of the
 * record it reports, and its text. A reader sees the text; records alone decide, never a report.
 */
export type ReviewReport = Readonly<{ head: string; record: string; body: string }>;
/** `repeated`: the record was reported before; the first text stays. */
export type ReportReceipt = Readonly<{ repeated: boolean }>;

/**
 * Where an adapter keeps the reports of a request it does not hold itself (single-user mode on a
 * platform, where reports stay local). The adapter checks the request's head before it stores.
 */
export interface ReportStore {
  add(id: number, report: ReviewReport): Promise<ReportReceipt>;
}

/** The largest report text, in bytes of UTF-8. */
export const REPORT_BYTES = 1 << 20;
const objectId = /^[0-9a-f]{40}$/u;
const recordDigest = /^[0-9a-f]{64}$/u;

/**
 * Whether `value` is a report every adapter takes: a full commit ID as head, a record digest, and a
 * non-empty, well-formed text of at most `REPORT_BYTES`.
 */
export function isReviewReport(value: unknown): value is ReviewReport {
  if (!value || typeof value !== 'object') return false;
  const { head, record, body } = value as Record<string, unknown>;
  return (
    typeof head === 'string' &&
    objectId.test(head) &&
    typeof record === 'string' &&
    recordDigest.test(record) &&
    typeof body === 'string' &&
    body !== '' &&
    body.isWellFormed() &&
    Buffer.byteLength(body, 'utf8') <= REPORT_BYTES
  );
}

const appSlugForm = '[a-z0-9][a-z0-9-]{0,94}';
const appSlug = new RegExp(`^${appSlugForm}$`, 'u');
const appLogin = new RegExp(`^(${appSlugForm})\\[bot\\]$`, 'u');

export function isAppSlug(value: unknown): value is string {
  return typeof value === 'string' && appSlug.test(value);
}

/** An installation may attest only under the bot login belonging to its own platform slug. */
export function isAppAccount(value: unknown, slug?: string): value is string {
  if (typeof value !== 'string') return false;
  const match = appLogin.exec(value);
  return match !== null && (slug === undefined || match[1] === slug);
}

/** Validate the exact login before comparing it or writing it into a record. */
export function vcsAccountKind(value: unknown): 'person' | 'bot' | null {
  if (typeof value !== 'string') return null;
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(value)) return 'person';
  return isAppAccount(value) ? 'bot' : null;
}

/** The personal account form shared with mergeGovernance.approvers. */
export function isVcsAccount(value: unknown): value is string {
  return vcsAccountKind(value) === 'person';
}

export function sameVcsAccount(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const kind = vcsAccountKind(left);
  return (
    kind !== null && kind === vcsAccountKind(right) && left.toLowerCase() === right.toLowerCase()
  );
}

export function isListedPerson(account: string, approvers: readonly string[]): boolean {
  return isVcsAccount(account) && approvers.some((name) => sameVcsAccount(name, account));
}

export interface Vcs {
  /** The credential in use now. This cannot identify a previous writer. */
  currentAccount(): Promise<string>;
  openDraft(pair: RevisionPair): Promise<PullRequest>;
  read(id: number): Promise<PullRequest>;
  /** Read the request and its target's capabilities together. */
  readTarget(id: number): Promise<PullTarget>;
  ready(id: number): Promise<PullRequest>;
  /**
   * Merges or enqueues exactly the bound states. Checks the binding first, then the state, then
   * the target; a refusal changes neither the target branch nor the request.
   */
  merge(request: MergeRequest): Promise<MergeResult>;
  /**
   * A single-user gate may advance a branch only from the exact verified base, and only where no rule
   * stands against that. Everywhere else it hands over and changes nothing.
   */
  readonly fastForward?: (request: MergeRequest) => Promise<MergeResult | HandOver>;
  /** Check the same landing for the owner without updating or enqueueing it. */
  readonly handOver?: (request: MergeRequest) => Promise<HandOver>;
  /** Available for serialization without a platform queue. A missing operation cannot authorize a direct merge. */
  readonly withMergeLock?: WithMergeLock;
  /**
   * Publishes a review report on the request. Refuses an unknown request, a report for another head
   * than the request's head now and a malformed report; a record reported before changes nothing.
   */
  report(id: number, report: ReviewReport): Promise<ReportReceipt>;
}

export type AccountReader = Pick<Vcs, 'currentAccount'>;

/** A failed lookup supplies no identity. Never expose platform diagnostics in a refusal. */
export async function actingAccount(vcs: AccountReader | undefined): Promise<string | null> {
  try {
    const account = await vcs?.currentAccount();
    return account !== undefined && vcsAccountKind(account) !== null ? account : null;
  } catch {
    return null;
  }
}

/** A personal attestation from v2 still counts. Versions 3 through 5 can also name an app. */
export function reviewAccount(record: ReviewAttestation): string | null {
  const account = record.team?.account;
  if (!account) return null;
  const kind = vcsAccountKind(account);
  if (record.schemaVersion === 2 && kind === 'person') return account;
  return (record.schemaVersion === 3 || record.schemaVersion === 4 || record.schemaVersion === 5) &&
    kind !== null
    ? account
    : null;
}

export async function matchesReviewAccount(vcs: AccountReader, record: ReviewAttestation) {
  return sameVcsAccount(reviewAccount(record), await actingAccount(vcs));
}

/** Re-read the acting account at publication, even after a successful write or reuse check. */
export async function reportReview(
  vcs: Pick<Vcs, 'currentAccount' | 'report'>,
  mode: OperationMode,
  pull: Pick<PullRequest, 'id' | 'head'>,
  stored: { readonly digest: string; readonly record: ReviewAttestation },
  body: string,
): Promise<ReportReceipt> {
  if (mode === 'team' && !(await matchesReviewAccount(vcs, stored.record)))
    throw new AdapterRefusal('account_mismatch');
  return vcs.report(pull.id, { head: pull.head, record: stored.digest, body });
}

export type RefusalReason =
  | 'account_mismatch'
  | 'invalid_input'
  | 'invalid_repository'
  | 'invalid_record'
  | 'missing_pr'
  /** The platform shows this account no repository of this name. */
  | 'missing_repository'
  | 'unknown_state'
  | 'duplicate_id'
  | 'wrong_state'
  | 'base_mismatch'
  | 'head_mismatch'
  | 'tree_mismatch'
  | 'stale_base'
  | 'non_fast_forward'
  | 'concurrent_edit'
  /** An update was attempted. Check the remote branch and PR before proceeding. */
  | 'update_unconfirmed'
  | 'lock_held'
  | 'lock_lost'
  /** The request targets another branch than the adapter's target branch. */
  | 'wrong_target'
  /** The requested landing requires a queue. */
  | 'queue_required'
  /** The adapter does not offer this operation. */
  | 'unsupported';

export class AdapterRefusal extends Error {
  readonly reason: RefusalReason;

  constructor(reason: RefusalReason) {
    super(reason);
    this.name = 'AdapterRefusal';
    this.reason = reason;
  }
}

export type CiStatus = 'pending' | 'passed' | 'failed';

export interface Ci {
  status(head: string): Promise<CiStatus | 'disabled'>;
}

export interface Adapters {
  readonly vcs: Vcs;
  readonly ci: Ci;
}

export const disabledCi: Ci = { status: async () => 'disabled' };

export function localCi(status: (head: string) => Promise<CiStatus>): Ci {
  return { status };
}
