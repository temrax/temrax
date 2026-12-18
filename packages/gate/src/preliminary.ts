// The preliminary judgement's classification and answer (row M7.7a; `docs/design/gate.md`, "The
// preliminary judgement"), and the queue gate's stage read from the base configuration. Pure: no
// read, no write. The answer is an output line, never a record: it decides nothing and counts for
// nothing.
import type { EffectiveConfig } from '@temrax/core/config';
import type { PreliminaryJudged } from './compose.ts';
import type { GateReason, ReasonCode } from './types.ts';

/** `pending`: evidence the queue run makes is outstanding; `stop`: the delivery stops locally. */
export type ReasonClass = 'pending' | 'stop';

/**
 * The class of every reason code of the gate. Only the missing or observing green record is
 * outstanding evidence; every other code stops the delivery, a stale or mismatched green record
 * included. A code this table does not name stops too.
 */
export const reasonClasses: Readonly<Record<ReasonCode, ReasonClass>> = Object.freeze({
  acceptance_missing: 'stop',
  acceptance_stale: 'stop',
  acceptance_unlisted: 'stop',
  assignment_missing: 'stop',
  binding_mismatch: 'stop',
  changes_requested: 'stop',
  content_omitted: 'stop',
  contract_unauthorized: 'stop',
  contract_unknown: 'stop',
  family_ineligible: 'stop',
  first_review_missing: 'stop',
  gate_unconfigured: 'stop',
  image_changed: 'stop',
  kinds_mixed: 'stop',
  non_strict_review: 'stop',
  qa_order_unreadable: 'stop',
  record_stale: 'stop',
  result_blocked: 'stop',
  result_owner_needed: 'stop',
  role_unconfigured: 'stop',
  round_conflict: 'stop',
  state_unknown: 'stop',
  validity_unknown: 'stop',
  verify_contract_mismatch: 'stop',
  verify_missing: 'pending',
  verify_observing: 'pending',
  verify_stale: 'stop',
});

/** The class of a code; a code outside the table stops (closed by default). */
export function reasonClass(code: string): ReasonClass {
  return Object.hasOwn(reasonClasses, code) ? reasonClasses[code as ReasonCode] : 'stop';
}

/** The preliminary reason for changed paths outside the contract's scope; never a gate code. */
export interface ScopeExceeded {
  readonly code: 'scope_exceeded';
  /** Sorted, unique. */
  readonly paths: readonly string[];
}

export type PreliminaryReason = GateReason | ScopeExceeded;

/** The preliminary answer: its state, the reasons that stop, and the evidence still outstanding. */
export type PreliminaryAnswer =
  | {
      readonly state: 'evidence_pending';
      readonly reasons: readonly [];
      readonly pending: readonly GateReason[];
    }
  | {
      readonly state: 'stopped';
      readonly reasons: readonly PreliminaryReason[];
      readonly pending: readonly GateReason[];
    }
  | {
      readonly state: 'refused';
      readonly refusal: {
        readonly code: string;
        readonly detail: Readonly<Record<string, unknown>>;
      };
    };

/** A judgement that could not be made: the composition's refusal or the merge that failed. */
export interface PreliminaryRefusal {
  readonly status: 'refused';
  readonly reason: { readonly code: string; readonly detail: Readonly<Record<string, unknown>> };
}

/**
 * The preliminary answer from the judgement and the changed paths outside the contract's scope:
 * `evidence_pending` when every reason is `pending` and no path is outside; `stopped` with the
 * reasons of class `stop` in the gate's order, then `scope_exceeded` with the sorted paths;
 * `refused` with the refusal when nothing was judged.
 */
export function preliminaryAnswer(
  judged: PreliminaryJudged | PreliminaryRefusal,
  outside: readonly string[],
): PreliminaryAnswer {
  if (judged.status === 'refused')
    return {
      state: 'refused',
      refusal: { code: judged.reason.code, detail: judged.reason.detail },
    };
  const reasons = judged.judgement.reasons;
  const stops: PreliminaryReason[] = reasons.filter(
    (reason) => reasonClass(reason.code) === 'stop',
  );
  const pending = reasons.filter((reason) => reasonClass(reason.code) === 'pending');
  const paths = [...new Set(outside)].sort();
  if (paths.length > 0) stops.push({ code: 'scope_exceeded', paths });
  if (stops.length === 0) return { state: 'evidence_pending', reasons: [], pending };
  return { state: 'stopped', reasons: stops, pending };
}

/** The queue gate's stage at a base, or the stage value that is not one of the three. */
export type QueueGateStage =
  | { readonly status: 'read'; readonly stage: 'absent' | 'observing' | 'required' }
  | { readonly status: 'refused'; readonly stage: string };

/** The component of the stage plan that selects the queue gate. */
export const QUEUE_GATE_COMPONENT = 'queue-gate';

/**
 * The queue gate's stage in a base configuration: the last `queue-gate` record of the stage plan,
 * `absent` when there is none. Only `observing` and `required` are stages of the queue gate; any
 * other stage refuses. The queue gate's wrapper (`scripts/queue-gate/`) keeps its own reader of the
 * same record, since it imports only its own folder: a change of this reader changes both.
 */
export function queueGateStage(config: EffectiveConfig): QueueGateStage {
  const record = (config.delivery?.stages ?? [])
    .filter((entry) => entry.component === QUEUE_GATE_COMPONENT)
    .at(-1);
  if (record === undefined) return { status: 'read', stage: 'absent' };
  if (record.stage === 'observing' || record.stage === 'required')
    return { status: 'read', stage: record.stage };
  return { status: 'refused', stage: record.stage };
}
