// What a written record answers: the outcome of a verdict under the fix levels (REQ-REVIEW-008,
// -009), whether a record counts under its read profile (REQ-REVIEW-013), and the domain answer of
// the command under the effect level (REQ-REVIEW-010). Pure; `docs/design/review-command.md` is the
// note.
import type { FindingLevel, MergeGovernanceSettings } from '@temrax/core/config';
import type { ReadProfile, RoleResult, Verdict } from '@temrax/schema/governance';

export type VerdictOutcome = 'approve' | 'changes';

/** Whether the verdict's recorded outcome binds (`mergeGovernance.verdict.effectLevel`). */
export type EffectLevel = MergeGovernanceSettings['verdict']['effectLevel'];

/**
 * `approve` exactly when the verdict line approves and no finding has a severity in `fixLevels`;
 * `fix` counts the findings of those severities.
 */
export function verdictOutcome(
  verdict: Pick<Verdict, 'verdictLine' | 'findings'>,
  fixLevels: readonly FindingLevel[],
): { readonly outcome: VerdictOutcome; readonly fix: number } {
  const levels = new Set(fixLevels);
  const fix = (['blocker', 'major', 'minor'] as const)
    .filter((level) => levels.has(level))
    .reduce((sum, level) => sum + verdict.findings[level], 0);
  const outcome = verdict.verdictLine === 'VERDICT: APPROVE' && fix === 0 ? 'approve' : 'changes';
  return { outcome, fix };
}

export type ReadProfileStanding =
  | { readonly counts: true; readonly disclosure: 'non-strict-read-review' | null }
  | { readonly counts: false; readonly reason: 'non_strict_unaccepted' };

/**
 * Whether a verdict or role result counts for a required assignment under the read confinement its
 * job ran under; the one rule of the command and the gate. A `strict` job counts. A `non-strict` one
 * counts only where the base configuration allows it (`review.acceptNonStrict`), and then discloses
 * the weaker guarantee. Anything else does not count.
 */
export function readProfileStanding(
  readProfile: ReadProfile,
  settings: { readonly acceptNonStrict: boolean },
): ReadProfileStanding {
  if (readProfile === 'strict') return { counts: true, disclosure: null };
  if (readProfile === 'non-strict' && settings.acceptNonStrict === true)
    return { counts: true, disclosure: 'non-strict-read-review' };
  return { counts: false, reason: 'non_strict_unaccepted' };
}

/** Why the answer of a record, or of a round that cannot run, blocks. */
export type DomainBlockCode =
  | 'changes_required'
  | 'state_owner_needed'
  | 'state_blocked'
  | 'non_strict_unaccepted'
  | 'rounds_exhausted';

export interface DomainAnswer {
  /** Sorted; empty when the answer passes. */
  readonly reasons: readonly DomainBlockCode[];
  readonly effectLevel: EffectLevel;
  /** Whether the answer ends the command as blocked: never under `observing`. */
  readonly blocks: boolean;
  /** Under `observing`: whether the answer would have blocked. */
  readonly wouldBlock: boolean;
}

/** The domain answer of a reason list under the verdict's effect level. */
export function domainAnswer(
  reasons: readonly DomainBlockCode[],
  effectLevel: EffectLevel,
): DomainAnswer {
  const sorted = [...new Set(reasons)].sort();
  const blocking = sorted.length > 0;
  // Only an explicit `observing` lifts the block.
  const observing = effectLevel === 'observing';
  return {
    reasons: sorted,
    effectLevel: observing ? 'observing' : 'required',
    blocks: !observing && blocking,
    wouldBlock: observing && blocking,
  };
}

/** The reasons a written record blocks for: its outcome or state, and its read profile. */
export function recordReasons(
  record: Verdict | RoleResult,
  settings: { readonly fixLevels: readonly FindingLevel[]; readonly acceptNonStrict: boolean },
): DomainBlockCode[] {
  const reasons: DomainBlockCode[] = [];
  if (record.kind === 'verdict') {
    if (verdictOutcome(record, settings.fixLevels).outcome !== 'approve')
      reasons.push('changes_required');
  } else if (record.state !== 'finished')
    reasons.push(record.state === 'owner_needed' ? 'state_owner_needed' : 'state_blocked');
  const standing = readProfileStanding(record.readProfile, settings);
  if (!standing.counts) reasons.push(standing.reason);
  return reasons;
}
