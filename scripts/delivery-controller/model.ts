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
  /** A wish that `status` shows. It has no effect: only the command `put_first` changes the order. */
  readonly priority: { readonly value: number; readonly authorisedBy: string } | null;
  readonly owner: string;
  readonly attempt: string;
  /** Free text for people. The policy never reads it, whatever it claims. */
  readonly note?: string;
}

/**
 * Only `green` authorises anything. `ambiguous`: one attempt gave two different ends. `superseded`: a
 * newer attempt, or evidence about something newer, is known. `unreadable`: this one answer could not
 * be read, the next may be. `not_observed`: this reader cannot see it.
 */
export type Result =
  | 'green'
  | 'red'
  | 'pending'
  | 'skipped'
  | 'missing'
  | 'superseded'
  | 'ambiguous'
  | 'unreadable'
  | 'not_observed';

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
  /** What the list of runs said about that run when its job gave this end; only audits carry it. */
  readonly listed?: string;
  readonly result: Result;
}

/** The preliminary decision holds for one head on one base, judged by one version of the pin. */
export function preliminarySubject(head: string, base: string, pin: string): string {
  return `${head}@${base} by ${pin}`;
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

export type CommandKind =
  'put_first' | 'gate' | 'hold' | 'set_preparation_limit' | 'reassign' | 'withdraw';

/** What the owner lets a role do, from `temrax.steering.json` at the base commit. */
export interface RoleLimits {
  readonly commands: readonly CommandKind[];
  readonly first: { readonly max: number };
  readonly preparation: { readonly min: number; readonly max: number };
  readonly owners: readonly string[];
  /** The longest time a command may run. */
  readonly hours: number;
}
export type Limits = { readonly version: 1; readonly roles: Readonly<Record<string, RoleLimits>> };

interface CommandHead {
  readonly version: 1;
  readonly target: Target;
  readonly id: string;
  readonly session: string;
  /** The steering revision that the session had seen. */
  readonly basedOn: number;
  readonly reason: string;
}

/** A command that runs until it is withdrawn, and at the latest until its end time. */
export type LastingCommand = CommandHead & { readonly expiresAt: string } & (
    | { readonly kind: 'put_first'; readonly pullRequests: readonly number[] }
    | { readonly kind: 'gate'; readonly through: readonly number[] }
    | { readonly kind: 'hold'; readonly pullRequest: number }
    | { readonly kind: 'set_preparation_limit'; readonly value: number }
    | {
        readonly kind: 'reassign';
        readonly pullRequest: number;
        readonly from: string;
        readonly to: string;
      }
  );

export type Command =
  LastingCommand | (CommandHead & { readonly kind: 'withdraw'; readonly command: string });

export type EffectName = 'publish_records' | 'enqueue';
export type ReadBack = 'present' | 'absent' | 'unknown';

interface EventHead {
  readonly id: string;
  readonly target: Target;
}

/** One complete look at the outside. What it does not name is not there. */
export interface Reading extends EventHead {
  readonly type: 'reading';
  /** How many events the target had when the reading began. */
  readonly basedOn: number;
  readonly tip: string;
  /** From the limits file at the tip; null when there is none that can be read. */
  readonly limits: Limits | null;
  /** The merge groups in the queue. */
  readonly queue: readonly { readonly pullRequest: number; readonly entry: string }[];
  /** Every published record: its attempt and the tip it has now. */
  readonly records: readonly { readonly attempt: string; readonly tip: string }[];
  readonly pulls: readonly Pull[];
  readonly evidence: readonly Evidence[];
}

/** What was said to the controller or done by it. */
export type OwnBody =
  | { readonly type: 'handoff'; readonly handoff: Handoff }
  | {
      readonly type: 'intent';
      readonly effect: EffectName;
      readonly attempt: string;
      readonly base: string;
      /** The tip that the record will have; null for the queue entry. */
      readonly tip: string | null;
    }
  | {
      readonly type: 'result';
      readonly effect: EffectName;
      readonly attempt: string;
      readonly outcome: ReadBack;
      /** The record that was written or found; null when there is none. */
      readonly tip: string | null;
    }
  | { readonly type: 'reconciled'; readonly by: string; readonly note: string }
  | {
      readonly type: 'session_authorised';
      readonly session: string;
      readonly role: string;
      readonly by: string;
    }
  | { readonly type: 'session_revoked'; readonly session: string; readonly by: string }
  | { readonly type: 'command'; readonly command: Command; readonly receivedAt: string }
  | { readonly type: 'command_ended'; readonly command: string };

export type ControllerEvent = Reading | (EventHead & OwnBody);

/** Who can supply what is missing. */
export type Responsible =
  'machine' | 'reviewer' | 'package_owner' | 'repository_owner' | 'architect';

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
  readonly pin: string;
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
