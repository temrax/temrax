// The CI seam (REQ-VCS-008, record 0012 decision 2): a CI adapter dispatches verify obligations to
// a CI run and collects the run's result and artifacts as evidence. The entry layer supplies the
// adapter; callers depend on this interface only, never on a provider package.
import type { CiDispatchRecord, CiObligationOutcome, CiProvider } from '@temrax/schema/ci';
import type { EvidenceStore } from './evidence.ts';
import type { Ci } from './vcs.ts';

export type {
  CiDispatchRecord,
  CiObligationOutcome,
  CiProvider,
  CiShardObligation,
  CiShardResult,
} from '@temrax/schema/ci';

/**
 * Why the collection blocked an obligation: the run ended in a conclusion that yields no results,
 * its shard's artifact is missing, or the shard itself reported it blocked.
 */
export type CiBlockedReason =
  | 'run_cancelled'
  | 'run_skipped'
  | 'run_timed_out'
  | 'run_stale'
  | 'run_startup_failure'
  | 'run_action_required'
  | 'run_neutral'
  | 'artifact_missing'
  | 'reported_blocked';
export interface CiObligation {
  readonly step: string;
  readonly outcome: CiObligationOutcome;
  /** `null` exactly when the outcome is `passed` or `failed`. */
  readonly reason: CiBlockedReason | null;
  /** Digests of the evidence written to the caller's store for this step. */
  readonly evidence: readonly string[];
}
/**
 * One observation of a dispatched run. `pending` while no run of the dispatch is found (`run`
 * `null`) or it has not ended; the caller's deadline turns a run that never ends into blocked
 * obligations. `completed` lists every dispatched obligation once, in step order; it is `green`
 * only for a run that concluded with success and whose every obligation passed with evidence.
 */
export type CiCollection =
  | { readonly state: 'pending'; readonly run: string | null }
  | {
      readonly state: 'completed';
      readonly run: string;
      readonly conclusion: string;
      readonly green: boolean;
      readonly obligations: readonly CiObligation[];
    };
/**
 * A CI adapter bound by trusted configuration to one repository, workflow and branch.
 * `dispatch` starts one run for the verify step IDs `obligations` at the commit `head` and
 * returns the dispatch record the caller keeps; `collect` observes that run once and, when it has
 * ended, writes the evidence it accepted into `store`. A refused call throws `CiRefusal` and
 * stores nothing.
 */
export interface CiAdapter {
  // Only a real provider can appear in a dispatch record.
  readonly provider: CiProvider | 'none';
  dispatch(head: string, obligations: readonly string[]): Promise<CiDispatchRecord>;
  collect(dispatch: CiDispatchRecord, store: EvidenceStore): Promise<CiCollection>;
}

export type CiRefusalCode =
  | 'ci_unavailable'
  | 'invalid_request'
  | 'unbound_dispatch'
  | 'ref_moved'
  | 'request_too_large'
  | 'call_failed'
  | 'invalid_response'
  | 'too_many_entries'
  | 'run_ambiguous'
  | 'run_rerun'
  | 'artifact_ambiguous'
  | 'artifact_foreign'
  | 'artifact_unexpected'
  | 'artifact_too_large'
  | 'archive_invalid'
  | 'result_invalid'
  | 'result_mismatch'
  | 'evidence_mismatch'
  | 'evidence_unnamed'
  | 'secret_in_artifact';
/** A CI call that gave no usable answer. The code is fixed text; it never quotes the platform. */
export class CiRefusal extends Error {
  readonly code: CiRefusalCode;
  constructor(code: CiRefusalCode) {
    super(code);
    this.name = 'CiRefusal';
    this.code = code;
  }
}

async function unavailable(): Promise<never> {
  throw new CiRefusal('ci_unavailable');
}

/** No dispatch, result, artifact or commit status exists to consult. */
export const noneCi = Object.freeze<CiAdapter & Ci & { provider: 'none' }>({
  provider: 'none',
  dispatch: unavailable,
  collect: unavailable,
  status: unavailable,
});
