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

  constructor(code: SlotRefusalCode) {
    super(code);
    this.name = 'SlotRefusal';
    this.code = code;
  }
}
