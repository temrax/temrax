import type { FailureCase } from '@temrax/schema/verify';
import type { AggregateToken } from './aggregate.ts';
import type { Verification } from './verification.ts';
import { canonicalJson, sha256 } from './canonical.ts';
import { caseKey, identities } from './case-comparison.ts';

export interface FailureProposal {
  readonly base: string;
  readonly failures: readonly FailureCase[];
  readonly evidence: string;
}

/** Derive the exact set from fresh, checked results still in memory, never from a supplied list. */
export function proposeFailures(
  window: AggregateToken,
  verification: Verification,
): FailureProposal | null {
  const { admission, execution, recorded, result } = verification;
  if (
    !recorded ||
    admission?.outcome !== 'admitted' ||
    execution?.outcome !== 'executed' ||
    !execution.exactAggregate ||
    execution.detailUnavailable?.length ||
    recorded !== sha256(canonicalJson(result)) ||
    result.run !== sha256(window.run) ||
    result.candidate !== window.candidate ||
    result.base !== window.since ||
    execution.run !== window.run ||
    admission.binding.head !== window.candidate ||
    admission.binding.base !== window.since ||
    result.verdict === 'blocked' ||
    execution.locked.length ||
    execution.releases.length
  )
    return null;
  const failures: FailureCase[] = [];
  const receipts = [];
  for (const entry of execution.obligations) {
    if (entry.outcome === 'not_run') {
      if (result.verdict !== 'failed') return null;
      continue;
    }
    if (entry.outcome !== 'passed' && entry.outcome !== 'failed') return null;
    if (entry.outcome === 'passed' && entry.reused) return null;
    const record = entry.attempts.at(-1)?.record;
    if (!record) return null;
    if (entry.cases === null) {
      if (entry.outcome === 'failed') return null;
      continue;
    }
    const answer = entry.evidence;
    if (!answer?.reportDigest || !identities(entry.step, answer.files)) return null;
    receipts.push({ record, report: answer.reportDigest, files: answer.files });
    for (const file of answer.files)
      for (const row of file.detail!) {
        if (row.outcome === 'failed')
          failures.push({ step: entry.step, member: file.path, case: row.id });
      }
  }
  const hasFailures = failures.length > 0;
  if (!receipts.length || (result.verdict === 'failed') !== hasFailures) return null;
  failures.sort((a, b) => (caseKey(a) < caseKey(b) ? -1 : caseKey(a) > caseKey(b) ? 1 : 0));
  const base = window.candidate;
  return {
    base,
    failures,
    evidence: sha256(canonicalJson({ base, recorded, receipts, failures })),
  };
}
