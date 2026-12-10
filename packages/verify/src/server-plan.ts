// The server's plan in the queue run (stage 1b, row M7.6a; the M7.6 design note, section 2): which
// confirmation P uses for a pull request head, and the server's own approval for the group commit
// that V runs under. Both are pure: P reads the published approvals and asks Git for ancestry, and
// G derives the same approval from P's plan and V's case inventory to compare it with V's.
import type { PlanApprovalV2, PlanScaffold } from '@temrax/schema/verify';
import { recordDigest } from './canonical.ts';
import { VerifyRefusal } from './refusal.ts';

/** A stored confirmation with its digest. */
export interface StoredConfirmation {
  readonly digest: string;
  readonly approval: PlanApprovalV2;
}

/**
 * The confirmation for head `head` under contract `contract` on base `base` (decision 7 of the M7.6
 * design): one whose subject base is `base` if there is one (the same base: correspondence),
 * else the newest by `approvedAt` whose subject base is an ancestor of `base` (a moved base:
 * transfer); a confirmation for a base that is not an ancestor is never used. `null` when none
 * fits. Ties are broken by digest, so the choice never depends on the store's order.
 */
export function chooseConfirmation(
  stored: readonly StoredConfirmation[],
  wanted: { readonly base: string; readonly head: string; readonly contract: string },
  isAncestor: (older: string) => boolean,
): StoredConfirmation | null {
  const ofHead = stored
    .filter(
      ({ approval }) =>
        approval.subject.head === wanted.head && approval.binding.contract === wanted.contract,
    )
    .sort((left, right) =>
      left.approval.approvedAt !== right.approval.approvedAt
        ? left.approval.approvedAt < right.approval.approvedAt
          ? 1
          : -1
        : left.digest < right.digest
          ? -1
          : 1,
    );
  const same = ofHead.find(({ approval }) => approval.subject.base === wanted.base);
  if (same !== undefined) return same;
  return (
    ofHead.find(
      ({ approval }) => approval.subject.base !== wanted.base && isAncestor(approval.subject.base),
    ) ?? null
  );
}

/**
 * The server's own approval of `scaffold` (its plan for the group commit, with V's case inventory)
 * under the confirmation `confirmed`: a version-2 plan approval in team mode by the confirmation's
 * approver, with its decisions and growth decision, its subject the run's base, pull request head and
 * tree, and `approvedAt` the time P planned. It is an artifact record, never stored (decision 4);
 * the same inputs give the same record, so G can derive it and compare its digest with V's.
 */
export function serverApproval(
  confirmed: PlanApprovalV2,
  scaffold: PlanScaffold,
  run: { readonly head: string; readonly plannedAt: string },
): PlanApprovalV2 {
  const groups = scaffold.groups.map((group) => group.group).sort();
  const decided = confirmed.decisions.map((decision) => decision.group).sort();
  if (JSON.stringify(groups) !== JSON.stringify(decided)) throw new VerifyRefusal('invalid_plan');
  return {
    schemaVersion: 2,
    kind: 'plan-approval',
    binding: scaffold.binding,
    scaffold: recordDigest(scaffold),
    mode: 'team',
    approver: confirmed.approver,
    decisions: confirmed.decisions,
    growth: confirmed.growth,
    approvedAt: run.plannedAt,
    subject: { base: scaffold.binding.base, head: run.head, tree: scaffold.binding.tree },
  };
}
