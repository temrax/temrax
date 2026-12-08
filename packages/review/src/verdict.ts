// The review's outcome as a lasting fact (REQ-REVIEW-005): the verdict record, bound to everything
// the review saw, written into the verdict store and read back exactly. The checks run in a fixed
// order and the first that fails decides; each failure is a refusal with a structured reason
// (REQ-CORE-012), and nothing is written on any. `docs/design/verdict-record.md` is the note.
import { createHash } from 'node:crypto';
import type { EffectiveConfig, EffectiveConfigV5 } from '@temrax/core/config';
import {
  GovernanceStoreRefusal,
  type GovernanceStore,
  type StoredGovernanceRecord,
} from '@temrax/core/governance-store';
import { resultText } from '@temrax/router';
import type { ViewBinding } from '@temrax/router';
import {
  canonicalGovernanceText,
  collidingGovernanceRefs,
  governanceRecordDigest,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type Verdict,
} from '@temrax/schema/governance';
import type { Result } from '@temrax/schema';
import type { Assigned } from './types.ts';
import { checkUsedProfile } from './used-profile.ts';
import type {
  ReviewedPullRequest,
  VerdictInput,
  VerdictRead,
  VerdictRefused,
  VerdictRefusalCode,
  VerdictWrite,
} from './verdict-types.ts';

type FinishedReview = Extract<Result, { status: 'finished'; operation: 'review' }>;

function refused<C extends string>(
  code: C,
  detail: Readonly<Record<string, unknown>> = {},
): VerdictRefused<C> {
  return { status: 'refused', reason: { code, detail } };
}

// A refusal of the store's admit step, carried out of the store unchanged.
class RoundTaken extends Error {
  readonly digest: string;

  constructor(digest: string) {
    super('round_taken');
    this.digest = digest;
  }
}

const storeDetail = (error: GovernanceStoreRefusal) => ({
  reason: error.reason,
  digest: error.digest,
  refusal: error.refusal,
});

/** One verdict per repository, pull request, role and round. */
const sameRound = (left: Verdict, right: Verdict) =>
  left.binding.repository === right.binding.repository &&
  left.binding.pullRequest === right.binding.pullRequest &&
  left.binding.assignment.role === right.binding.assignment.role &&
  left.binding.assignment.round === right.binding.assignment.round;

const byItem = (a: { item: string }, b: { item: string }) =>
  a.item < b.item ? -1 : a.item > b.item ? 1 : 0;

// The refs a governance ref must not meet: the configured evidence refs and the observation
// namespace's ref root.
function collisions(config: EffectiveConfigV5) {
  const { approvalRef, markerRef, contractRef } = config.evidence.git;
  const refs = [approvalRef, markerRef, `refs/temrax/${config.observation.namespace}`];
  if (contractRef !== undefined) refs.push(contractRef);
  return collidingGovernanceRefs(refs);
}

const sameList = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

// The field on which the request binding, the assignment and the result's binding disagree.
function mismatch(assigned: Assigned, request: ViewBinding, result: FinishedReview): string | null {
  const bound = result.binding;
  const omissions = (list: ViewBinding['omissions']) =>
    list.map(
      (omission) => `${omission.item}\0${omission.reason}\0${omission.requiredForOperation}`,
    );
  const checks: readonly (readonly [string, boolean])[] = [
    ['base', request.base === assigned.base && bound.base === assigned.base],
    [
      'candidate',
      request.candidate === assigned.candidate && bound.candidate === assigned.candidate,
    ],
    [
      'view',
      request.viewSha256 === assigned.view.sha256 && bound.viewSha256 === assigned.view.sha256,
    ],
    ['request', bound.requestSha256 === request.requestSha256],
    ['diff', bound.diffSha256 === assigned.diff],
    ['attachments', sameList(bound.attachments, request.attachments)],
    ['omissions', sameList(omissions(bound.omissions), omissions(request.omissions))],
  ];
  return checks.find(([, holds]) => !holds)?.[0] ?? null;
}

function verdictOf(
  input: VerdictInput,
  result: FinishedReview,
  used: Verdict['profile']['used'],
): Verdict {
  const { assigned, request, chain } = input;
  return {
    schemaVersion: 1,
    kind: 'verdict',
    binding: {
      repository: input.repository,
      pullRequest: input.pullRequest,
      base: assigned.base,
      head: assigned.candidate,
      view: { sha256: assigned.view.sha256, paths: [...assigned.view.paths] },
      diff: assigned.diff,
      request: request.requestSha256,
      attachments: [...request.attachments],
      omissions: request.omissions
        .map((omission) => ({ item: omission.item, reason: omission.reason }))
        .sort(byItem),
      authors: assigned.authors.map(({ kind, family, model }) => ({ kind, family, model })),
      assignment: { role: assigned.role, round: input.round },
    },
    profile: {
      requested: chain.requested,
      used: { ...used },
      switches: chain.switches.map(({ kind, reason, from, to }) => ({
        kind,
        reason: reason as Verdict['profile']['switches'][number]['reason'],
        from: { profile: from.profile, billing: from.billing },
        to: { profile: to.profile, billing: to.billing },
      })),
    },
    job: {
      id: result.job,
      result: createHash('sha256').update(resultText(result), 'utf8').digest('hex'),
    },
    readProfile: input.readProfile,
    team: null,
    familyMode: assigned.familyMode,
    verdictLine: result.verdictLine,
    findings: {
      blocker: result.findings.blocker,
      major: result.findings.major,
      minor: result.findings.minor,
    },
  };
}

// Claim 8 at the writing side: nothing is stored that the record reader would refuse.
function readerRefusal(record: Verdict): string | null {
  try {
    parseGovernanceRecord(canonicalGovernanceText(record), 'verdict');
    return null;
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) return error.code;
    // No JSON value, such as a round that is no safe integer: no text the reader could read.
    if (error instanceof TypeError) return 'invalid_document';
    throw error;
  }
}

/**
 * Writes the verdict of a finished review job into the verdict store, or refuses with a structured
 * reason and writes nothing. The same verdict again is idempotent; another verdict in a round that is
 * taken is refused.
 */
export async function writeVerdict(
  store: GovernanceStore<'verdict'>,
  input: VerdictInput,
  config: EffectiveConfig,
): Promise<VerdictWrite> {
  if (config.schemaVersion !== 5) return refused('review_unconfigured');
  const kinds = collisions(config);
  if (kinds.length > 0) return refused('ref_collision', { kinds });
  const result = input.job.result;
  if (result.status !== 'finished' || result.operation !== 'review')
    return refused('job_not_finished', {
      status: result.status,
      operation: result.operation,
      cause: result.status === 'blocked' ? result.cause : null,
    });
  const field = mismatch(input.assigned, input.request, result);
  if (field !== null) return refused('binding_mismatch', { field });
  const used = checkUsedProfile(input.assigned, input.chain);
  if (used.status === 'blocked')
    return refused(used.reason.code as VerdictRefusalCode, used.reason.detail);
  const record = verdictOf(input, result, used.used);
  const refusal = readerRefusal(record);
  if (refusal !== null) return refused('invalid_record', { refusal });
  const digest = governanceRecordDigest(record);
  try {
    const added = await store.add(record, (stored) => {
      // Any other verdict in the round refuses, also beside this one (the store's digest order
      // decides nothing).
      const taken = stored.find(
        (entry) => entry.digest !== digest && sameRound(entry.record, record),
      );
      if (taken !== undefined) throw new RoundTaken(taken.digest);
    });
    return { status: 'written', digest: added.digest, record, repeated: added.repeated };
  } catch (error) {
    if (error instanceof RoundTaken) return refused('round_taken', { digest: error.digest });
    if (error instanceof GovernanceStoreRefusal)
      return refused('store_refused', storeDetail(error));
    throw error;
  }
}

const byRoleAndRound = (
  a: StoredGovernanceRecord<'verdict'>,
  b: StoredGovernanceRecord<'verdict'>,
) => {
  const left = a.record.binding.assignment;
  const right = b.record.binding.assignment;
  if (left.role !== right.role) return left.role < right.role ? -1 : 1;
  return left.round - right.round;
};

/**
 * The verdicts of one pull request, read exactly, sorted by role and round. A store that holds a
 * record it did not write refuses the whole read; no record is skipped.
 */
export async function readVerdicts(
  store: GovernanceStore<'verdict'>,
  subject: ReviewedPullRequest,
): Promise<VerdictRead> {
  let stored: readonly StoredGovernanceRecord<'verdict'>[];
  try {
    stored = await store.list();
  } catch (error) {
    if (error instanceof GovernanceStoreRefusal)
      return refused('store_refused', storeDetail(error));
    throw error;
  }
  const verdicts = stored
    .filter(
      ({ record }) =>
        record.binding.repository === subject.repository &&
        record.binding.pullRequest === subject.pullRequest,
    )
    .sort(byRoleAndRound);
  // The writer stores one verdict per role and round; two were not both written by it.
  const conflict = verdicts.findIndex(
    (entry, index) => index > 0 && sameRound(verdicts[index - 1]!.record, entry.record),
  );
  if (conflict > 0)
    return refused('round_conflict', {
      role: verdicts[conflict]!.record.binding.assignment.role,
      round: verdicts[conflict]!.record.binding.assignment.round,
      digests: [verdicts[conflict - 1]!.digest, verdicts[conflict]!.digest],
    });
  return { status: 'read', verdicts };
}
