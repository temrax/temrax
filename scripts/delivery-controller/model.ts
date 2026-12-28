// The words of the delivery controller: what is handed over, what is observed, what is decided.
// Types and constants only, so that the policy, the journal and every adapter share one vocabulary.

/** The one admission policy: a submission waits for the green audit of the current base commit. */
export const POLICY_VERSION = 'audit-first-1';
/** How many handoffs of one target are in preparation at the same time. */
export const PREPARATION_LIMIT = 3;
/** An effect that a read-back does not find is done once more, never a third time. */
export const EFFECT_TRIES = 2;

/** A refusal with a code that a caller can act on. */
export class ControllerRefusal extends Error {
  override readonly name = 'ControllerRefusal';
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface Target {
  readonly repositoryId: number;
  readonly ref: string;
}

export function targetKey(target: Target): string {
  return `${target.repositoryId}:${target.ref}`;
}

export interface Handoff {
  readonly target: Target;
  readonly pullRequest: number;
  readonly head: string;
  readonly observedBase: string;
  readonly policyVersion: string;
  readonly pinVersion: string;
  readonly evidence: readonly string[];
  /** Pull requests of the same target whose landed commit must be audited first. */
  readonly dependencies: readonly number[];
  /** A higher value goes first; it counts only with the name of who authorised it. */
  readonly priority: { readonly value: number; readonly authorisedBy: string } | null;
  readonly owner: string;
  readonly attempt: string;
  /** Free text for people. The policy never reads it, whatever it claims. */
  readonly note?: string;
}

/**
 * Only `green` authorises anything. `ambiguous`: one attempt gave two different ends. `unreadable`:
 * this one answer could not be read, the next may be. `not_observed`: this reader cannot see it.
 */
export type Result =
  'green' | 'red' | 'pending' | 'skipped' | 'missing' | 'ambiguous' | 'unreadable' | 'not_observed';

export type Fact = 'ci' | 'queue_gate' | 'review' | 'preliminary' | 'audit';

export interface Evidence {
  readonly fact: Fact;
  /** Null for the audit, which belongs to a commit of the target. */
  readonly pullRequest: number | null;
  /** What the evidence is about: a head, a head on a base, or a landed commit. */
  readonly subject: string;
  /** Null when no run stands behind it; otherwise a later run and attempt win over earlier ones. */
  readonly run: number | null;
  readonly attempt: number;
  readonly result: Result;
}

export function preliminarySubject(head: string, base: string): string {
  return `${head}@${base}`;
}

export interface Pull {
  readonly pullRequest: number;
  readonly state: 'open' | 'closed' | 'merged' | 'other_target';
  readonly draft: boolean;
  readonly head: string;
  readonly queued: boolean;
  /** The commit it landed as; null while it has not landed or nobody can name the commit. */
  readonly landed: string | null;
  /** Why the queue dropped it, when the reader knows. */
  readonly dropReason?: string;
}

export type EffectName = 'publish_records' | 'enqueue';
export type ReadBack = 'present' | 'absent' | 'unknown';

export type EventBody =
  | { readonly type: 'handoff'; readonly handoff: Handoff }
  | { readonly type: 'pull'; readonly pull: Pull }
  | { readonly type: 'evidence'; readonly evidence: Evidence }
  | { readonly type: 'tip'; readonly commit: string }
  | {
      readonly type: 'queue';
      readonly entries: readonly { readonly pullRequest: number; readonly entry: string }[];
    }
  /** The attempts for which a record is published. */
  | { readonly type: 'records'; readonly attempts: readonly string[] }
  | {
      readonly type: 'intent';
      readonly effect: EffectName;
      readonly attempt: string;
      readonly base: string;
    }
  | {
      readonly type: 'result';
      readonly effect: EffectName;
      readonly attempt: string;
      readonly outcome: ReadBack;
    }
  | { readonly type: 'reconciled'; readonly by: string; readonly note: string };

export type ControllerEvent = EventBody & { readonly id: string; readonly target: Target };

/** Who can supply what is missing. */
export type Responsible = 'machine' | 'reviewer' | 'package_owner' | 'repository_owner';

export interface Missing {
  readonly reason: string;
  readonly owner: Responsible;
  readonly detail?: string;
}

interface AboutAttempt {
  readonly target: string;
  readonly attempt: string;
  readonly pullRequest: number;
}

export interface SubmitDecision extends AboutAttempt {
  readonly kind: 'submit';
  readonly effect: EffectName;
  readonly head: string;
  readonly base: string;
}

export interface AskDecision extends AboutAttempt {
  readonly kind: 'ask_preliminary';
  readonly head: string;
  readonly base: string;
}

export interface ReadBackDecision extends AboutAttempt {
  readonly kind: 'read_back';
  readonly effect: EffectName;
  readonly head: string;
  readonly base: string;
}

export type Decision =
  | { readonly kind: 'hold'; readonly target: string; readonly missing: readonly Missing[] }
  | SubmitDecision
  | AskDecision
  | ReadBackDecision
  | (AboutAttempt & {
      readonly kind: 'wait';
      readonly stock: 'handed_over' | 'in_preparation' | 'ready';
      readonly packageOwner: string;
      readonly missing: readonly Missing[];
    })
  | (AboutAttempt & {
      readonly kind: 'returned';
      readonly packageOwner: string;
      readonly reason: string;
    })
  | (AboutAttempt & {
      readonly kind: 'delivery';
      readonly landed: string | null;
      readonly counted: boolean;
      readonly missing: readonly Missing[];
    });
