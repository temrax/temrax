import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import {
  governanceRecordDigest,
  GovernanceRecordRefusal,
  parseGovernanceRecord,
  type GateDecision,
  type Verdict,
  type VerdictLists,
  type RoleResult,
} from '@temrax/schema/governance';
import type { GateDecisionPayload, GateReasonPayload } from '@temrax/schema/observer-event';
import { eventId, eventLine, pseudonym, type RecordFrame } from './event-line.ts';
import { checkRecord, numberedVersion, recordLimit, recordSource } from './record-source.ts';
import { recordText } from './record.ts';

// A version 4 verdict adds a content key and the tool's revision. The frozen observation stores
// neither, so it reads that verdict as version 1.
const verdictVersion = (record: TelemetryRecord) => {
  const version = numberedVersion(record);
  return version === '4' ? '1' : version;
};

function reviewSource(kind: 'verdict' | 'role-result') {
  return recordSource(
    kind === 'verdict' ? 'review-verdict' : kind,
    '1',
    (record, frame) => {
      const review = parseGovernanceRecord(recordText(record, recordLimit), kind);
      return reviewLines(review, frame);
    },
    kind === 'verdict' ? verdictVersion : numberedVersion,
  );
}

// The frozen observation stores the version 1 review fields. Retain the digest
// of the complete, validated team record, including its account.
export function teamReviewLines(
  text: string,
  kind: 'verdict' | 'role-result',
  telemetry: TelemetryContext,
) {
  const review = parseGovernanceRecord(text, kind);
  checkRecord(review.team !== null);
  return reviewLines(review, {
    adapter: kind === 'verdict' ? 'review-verdict' : kind,
    schemaVersion: 2,
    adapterVersion: 1,
    formatVersion: '1',
    recordDigest: governanceRecordDigest(review),
    telemetry,
  });
}

function reviewLines(review: Verdict | RoleResult, frame: RecordFrame) {
  const { repository, pullRequest, base, head, assignment } = review.binding;
  checkRecord(assignment.role === frame.telemetry.context.role);
  const digest = governanceRecordDigest(review);
  const shared = {
    status: 'finished' as const,
    result: review.job.result,
    record: digest,
    binding: { repository: pseudonym('repository', repository), pullRequest, base, head },
    round: assignment.round,
    profile: review.profile.used,
  };
  return [
    eventLine(
      { ...frame, recordDigest: digest },
      'review_outcome',
      'outcome',
      review.kind === 'verdict'
        ? {
            ...shared,
            operation: 'review',
            verdict: review.verdictLine === 'VERDICT: APPROVE' ? 'approve' : 'request_changes',
            findings: review.findings,
            roleState: null,
          }
        : {
            ...shared,
            operation: review.operation,
            verdict: null,
            findings: null,
            roleState: review.state,
          },
    ),
  ];
}

/** Compact verdicts require a validated list in this same store read. The
 * standalone source continues to refuse any unresolved reference. */
export function storedVerdictSource(lists: VerdictLists) {
  return recordSource(
    'review-verdict',
    '1',
    (record, frame) => {
      const resolve = lists.read(recordText(record, recordLimit));
      checkRecord(resolve !== null);
      return reviewLines(resolve(), frame);
    },
    (record) => {
      const version = numberedVersion(record);
      return version === '5' ? '1' : version;
    },
  );
}

export const verdictSource = reviewSource('verdict');
export const roleResultSource = reviewSource('role-result');

export function decisionOf(record: TelemetryRecord) {
  const decision = parseGovernanceRecord(recordText(record, recordLimit), 'gate-decision');
  // Queue reports and their event payloads are specific to pull requests.
  if (decision.schemaVersion !== 1) throw new GovernanceRecordRefusal('unsupported_version');
  return decision;
}

/** A queue rerun can give the very same canonical decision. Its reasons belong to that run. */
export function gateLines(
  frame: RecordFrame,
  record: GateDecision,
  queue?: { group: string; attempt: number; run: string },
) {
  const digest = governanceRecordDigest(record);
  const parent = { ...frame, recordDigest: digest };
  const place = queue ? [queue.group, queue.run, queue.attempt].join('\n') : 'decision';
  const decisionId = eventId(parent, 'gate_decision', place);
  const { subject, effectLevel, decision, reasons } = record;
  const origin = queue
    ? { origin: 'queue', group: queue.group, attempt: queue.attempt }
    : { origin: 'local', group: null, attempt: null };
  // The governance reader checks the decision and effect together. The event reader further
  // restricts reason codes, so an unknown code leaves a gap at exactly that child position.
  const header = eventLine(parent, 'gate_decision', place, {
    ...origin,
    subject: { ...subject, repository: pseudonym('repository', subject.repository) },
    digest,
    effectLevel,
    decision,
    reasonCount: reasons.length,
  } as GateDecisionPayload);
  return [
    header,
    ...reasons.map((reason, index) =>
      eventLine(parent, 'gate_reason', decisionId + '\n' + (index + 1), {
        ...reason,
        code: reason.code as GateReasonPayload['code'],
        decisionId,
        position: index + 1,
      }),
    ),
  ];
}

export const localGateSource = recordSource('gate-local', '1', (record, frame) => {
  const decision = parseGovernanceRecord(recordText(record, recordLimit), 'gate-decision');
  // Observation reads confirmed direct deliveries from the store. No PR event or URL is emitted.
  return decision.schemaVersion === 2 ? [] : gateLines(frame, decision);
});
