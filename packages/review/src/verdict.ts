// The review's outcome as a lasting fact (REQ-REVIEW-005, -013): the verdict record of a review job
// and the role result of a QA or role job, each bound to everything the job saw, written into its
// store and read back exactly. The checks run in a fixed order and the first that fails decides;
// each failure is a refusal with a structured reason (REQ-CORE-012), and nothing is written on any.
// `docs/design/verdict-record.md` and `docs/design/review-command.md` are the notes.
import { actingAccount } from '@temrax/core/vcs';
import { fromVersion5, operationSettings } from '@temrax/core/config';
import { createHash } from 'node:crypto';
import type { EffectiveConfig, EffectiveConfigFromV5 } from '@temrax/core/config';
import {
  GovernanceStoreRefusal,
  type GovernanceStore,
  type StoredGovernanceRecord,
} from '@temrax/core/governance-store';
import { findPackageJSON } from 'node:module';
import { readFileSync } from 'node:fs';
import { contentKey } from './content.ts';
import { resultText } from '@temrax/router';
import type { ViewBinding } from '@temrax/router';
import {
  canonicalGovernanceText,
  collidingGovernanceRefs,
  governanceRecordDigest,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type GovernanceRecords,
  type RoleResult,
  type ReviewAttestation as Attestation,
  type Verdict,
} from '@temrax/schema/governance';
import type { Result } from '@temrax/schema';
import type { Assigned } from './types.ts';
import { checkUsedProfile } from './used-profile.ts';
import type {
  ReviewedPullRequest,
  RoleResultInput,
  RoleResultRead,
  RoleResultWrite,
  VerdictInput,
  VerdictRead,
  VerdictReadRefusalCode,
  VerdictRefused,
  VerdictRefusalCode,
  VerdictWrite,
} from './verdict-types.ts';

/** The two records a review job writes: a verdict, or the result of a QA or role job. */
type ReviewKind = 'verdict' | 'role-result';
type ReviewRecord = GovernanceRecords[ReviewKind];
type FinishedJob = Extract<Result, { status: 'finished' }>;
type FinishedReview = Extract<FinishedJob, { operation: 'review' }>;
type FinishedReport = Extract<FinishedJob, { operation: 'qa' | 'role' }>;
/** The parts a verdict and a role result share. */
type ReviewAttestation = Exclude<Attestation, { schemaVersion: 4 | 5 }>;
type ReviewParts = ReviewAttestation & Pick<Verdict, 'binding' | 'profile' | 'job' | 'readProfile'>;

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

/** One record of a kind per repository, pull request, role and round. */
const sameRound = (left: ReviewRecord, right: ReviewRecord) =>
  (left.kind !== 'role-result' ||
    right.kind !== 'role-result' ||
    left.operation === right.operation) &&
  left.binding.repository === right.binding.repository &&
  left.binding.pullRequest === right.binding.pullRequest &&
  left.binding.assignment.role === right.binding.assignment.role &&
  left.binding.assignment.round === right.binding.assignment.round;

const byItem = (a: { item: string }, b: { item: string }) =>
  a.item < b.item ? -1 : a.item > b.item ? 1 : 0;

// The refs a governance ref must not meet: the configured evidence refs and the observation
// namespace's ref root.
function collisions(config: EffectiveConfigFromV5) {
  const { approvalRef, markerRef, contractRef } = config.evidence.git;
  const refs = [approvalRef, markerRef, `refs/temrax/${config.observation.namespace}`];
  if (contractRef !== undefined) refs.push(contractRef);
  return collidingGovernanceRefs(refs);
}

const sameList = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

// The field on which the request binding, the assignment and the result's binding disagree.
function mismatch(assigned: Assigned, request: ViewBinding, result: FinishedJob): string | null {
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

function reviewParts(
  input: VerdictInput | RoleResultInput,
  result: FinishedJob,
  used: Verdict['profile']['used'],
  attestation: ReviewAttestation,
): ReviewParts {
  const { assigned, request, chain } = input;
  return {
    ...attestation,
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
  };
}

function verdictOf(
  input: VerdictInput,
  result: FinishedReview,
  used: Verdict['profile']['used'],
  attestation: ReviewAttestation,
): Verdict {
  return {
    ...reviewParts(input, result, used, attestation),
    schemaVersion: 4,
    contentKey: contentKey(input.content, used),
    toolRevision: JSON.parse(readFileSync(findPackageJSON(import.meta.url)!, 'utf8')).version,
    kind: 'verdict',
    familyMode: input.assigned.familyMode,
    verdictLine: result.verdictLine,
    findings: {
      blocker: result.findings.blocker,
      major: result.findings.major,
      minor: result.findings.minor,
    },
  };
}

function roleResultOf(
  input: RoleResultInput,
  result: FinishedReport,
  used: Verdict['profile']['used'],
  attestation: ReviewAttestation,
): RoleResult {
  const parts = reviewParts(input, result, used, attestation);
  const kind = 'role-result';
  const state = result.reportState;
  if (input.operation === 'role')
    return {
      ...parts,
      schemaVersion: 4,
      kind,
      operation: 'role',
      state,
      contentKey: contentKey(input.content, used),
    };
  return { ...parts, kind, operation: input.operation, state };
}

// Claim 8 at the writing side: nothing is stored that the record reader would refuse.
function readerRefusal(record: ReviewRecord): string | null {
  try {
    parseGovernanceRecord(canonicalGovernanceText(record), record.kind);
    return null;
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) return error.code;
    // No JSON value, such as a round that is no safe integer: no text the reader could read.
    if (error instanceof TypeError) return 'invalid_document';
    throw error;
  }
}

type Written<R> = { status: 'written'; digest: string; record: R; repeated: boolean };

// The checks and the write both kinds share; `build` makes the record of a finished job of
// `operation`.
async function writeRecord<K extends ReviewKind>(
  store: GovernanceStore<K>,
  input: VerdictInput | RoleResultInput,
  config: EffectiveConfig,
  operation: FinishedJob['operation'],
  build: (
    result: FinishedJob,
    used: Verdict['profile']['used'],
    attestation: ReviewAttestation,
  ) => GovernanceRecords[K],
): Promise<Written<GovernanceRecords[K]> | VerdictRefused> {
  if (!fromVersion5(config)) return refused('review_unconfigured');
  const kinds = collisions(config);
  if (kinds.length > 0) return refused('ref_collision', { kinds });
  const result = input.job.result;
  if (result.status !== 'finished' || result.operation !== operation)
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
  let attestation: ReviewAttestation = { schemaVersion: 1, team: null };
  if (operationSettings(config).mode === 'team') {
    const account = await actingAccount(input.vcs);
    if (account === null) return refused('account_unavailable');
    attestation = { schemaVersion: 3, team: { account } };
  }
  const record = build(result, used.used, attestation);
  const refusal = readerRefusal(record);
  if (refusal !== null) return refused('invalid_record', { refusal });
  const digest = governanceRecordDigest(record);
  try {
    const added = await store.add(record, (stored) => {
      // Any other record in the round refuses, also beside this one (the store's digest order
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

/**
 * Writes the verdict of a finished review job into the verdict store, or refuses with a structured
 * reason and writes nothing. The same verdict again is idempotent; another verdict in a round that is
 * taken is refused.
 */
export async function writeVerdict(
  store: GovernanceStore<'verdict'>,
  input: VerdictInput | RoleResultInput,
  config: EffectiveConfig,
): Promise<VerdictWrite> {
  if ('operation' in input) return refused('job_not_finished');
  return writeRecord(store, input, config, 'review', (result, used, attestation) =>
    verdictOf(input, result as FinishedReview, used, attestation),
  );
}

/**
 * Writes the result of a finished QA or role job into the store of role results, with the same
 * checks, codes and round rule as a verdict; its state is the report state the router read.
 */
export async function writeRoleResult(
  store: GovernanceStore<'role-result'>,
  input: RoleResultInput,
  config: EffectiveConfig,
): Promise<RoleResultWrite> {
  if (input.operation === 'role' && !input.content)
    return refused('invalid_record', { refusal: 'invalid_document' });
  return writeRecord(store, input, config, input.operation, (result, used, attestation) =>
    roleResultOf(input, result as FinishedReport, used, attestation),
  );
}

const byRoleAndRound = (
  a: StoredGovernanceRecord<ReviewKind>,
  b: StoredGovernanceRecord<ReviewKind>,
) => {
  const left = a.record.binding.assignment;
  const right = b.record.binding.assignment;
  if (left.role !== right.role) return left.role < right.role ? -1 : 1;
  if (
    a.record.kind === 'role-result' &&
    b.record.kind === 'role-result' &&
    a.record.operation !== b.record.operation
  )
    return a.record.operation === 'qa' ? -1 : 1;
  return left.round - right.round;
};

// The records of one pull request, read exactly, sorted by role and round.
async function readRecords<K extends ReviewKind>(
  store: GovernanceStore<K>,
  subject: ReviewedPullRequest,
): Promise<
  { status: 'read'; records: StoredGovernanceRecord<K>[] } | VerdictRefused<VerdictReadRefusalCode>
> {
  let stored: readonly StoredGovernanceRecord<K>[];
  try {
    stored = await store.list();
  } catch (error) {
    if (error instanceof GovernanceStoreRefusal)
      return refused('store_refused', storeDetail(error));
    throw error;
  }
  return recordsForPull(stored, subject);
}

export function recordsForPull<K extends ReviewKind>(
  stored: readonly StoredGovernanceRecord<K>[],
  subject: ReviewedPullRequest,
):
  | { status: 'read'; records: StoredGovernanceRecord<K>[] }
  | VerdictRefused<VerdictReadRefusalCode> {
  const records = stored
    .filter(
      ({ record }) =>
        record.binding.repository === subject.repository &&
        record.binding.pullRequest === subject.pullRequest,
    )
    .sort(byRoleAndRound);
  // The writer stores one record per role and round; two were not both written by it.
  const conflict = records.findIndex(
    (entry, index) => index > 0 && sameRound(records[index - 1]!.record, entry.record),
  );
  if (conflict > 0)
    return refused('round_conflict', {
      role: records[conflict]!.record.binding.assignment.role,
      round: records[conflict]!.record.binding.assignment.round,
      digests: [records[conflict - 1]!.digest, records[conflict]!.digest],
    });
  return { status: 'read', records };
}

/**
 * The verdicts of one pull request, read exactly, sorted by role and round. A store that holds a
 * record it did not write refuses the whole read; no record is skipped.
 */
export async function readVerdicts(
  store: GovernanceStore<'verdict'>,
  subject: ReviewedPullRequest,
): Promise<VerdictRead> {
  const read = await readRecords(store, subject);
  return read.status === 'read' ? { status: 'read', verdicts: read.records } : read;
}

/** The role results of one pull request, read as the verdicts are. */
export async function readRoleResults(
  store: GovernanceStore<'role-result'>,
  subject: ReviewedPullRequest,
): Promise<RoleResultRead> {
  const read = await readRecords(store, subject);
  return read.status === 'read' ? { status: 'read', results: read.records } : read;
}
