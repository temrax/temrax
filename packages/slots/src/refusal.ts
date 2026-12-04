import { HelperFailure } from '@temrax/supervisor/host';
import type { HelperFailureRecord } from '@temrax/supervisor/host';

/** Fixed English reasons of every refusal of the slot API (REQ-CORE-012). */
export type SlotRefusalCode =
  /** The acquisition deadline passed while the contender waited. */
  | 'deadline_passed'
  /** The caller's signal aborted the wait. */
  | 'cancelled'
  /** The configuration does not offer the exclusive window. */
  | 'window_not_offered'
  /** Lanes, label or resource names outside what the configuration allows. */
  | 'invalid_request'
  /** The slot-state record or a lock file cannot be read exactly; nothing is written. */
  | 'state_unreadable'
  /** The state lock stayed taken by a living or unprovable owner. */
  | 'state_busy'
  /** The record changed in a way only a foreign writer can cause. */
  | 'state_conflict'
  /** The operating system gave no process identity for the caller. */
  | 'identity_unavailable'
  /** The supervisor's helper did not start or gave no usable answer; nothing was started. */
  | 'helper_start_failed'
  /** The operating system recorded that its application-control policy refused the helper. */
  | 'policy_blocked'
  /** No hold with this acquisition exists. */
  | 'not_held'
  /** Only the holding process may run in or release its hold. */
  | 'not_holder'
  /** The hold's protected run has not reached a confirmed end. */
  | 'run_active'
  /** A cancellation was requested; the hold starts no new run. */
  | 'cancel_requested'
  /** A resource adapter refused the lease. */
  | 'resource_refused'
  /** A resource or run end could not be confirmed; the hold stays. */
  | 'end_unconfirmed';

export class SlotRefusal extends Error {
  readonly code: SlotRefusalCode;
  /** The helper failure behind the refusal, its cause unchanged; `null` when none was. */
  readonly helper: HelperFailureRecord | null;

  constructor(code: SlotRefusalCode, helper: HelperFailureRecord | null = null) {
    super(code);
    this.name = 'SlotRefusal';
    this.code = code;
    this.helper = helper;
  }
}

/** The refusal for a caller whose identity could not be read: the helper's class, if it failed. */
export function identityRefusal(error: unknown): SlotRefusal {
  return error instanceof HelperFailure
    ? new SlotRefusal(error.record.outcome, error.record)
    : new SlotRefusal('identity_unavailable');
}
