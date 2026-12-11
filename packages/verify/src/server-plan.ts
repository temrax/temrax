// The server's plan in the queue run (stage 1b, row M7.6a; the M7.6 design note, section 2): which
// confirmation P uses for a pull request head, and the server's own approval for the group commit
// that V runs under. Both are pure: P reads the published approvals and asks Git for ancestry, and
// G derives the same approval from P's plan and V's case inventory to compare it with V's.
import type {
  BasePlan,
  CaseGrowth,
  PlanApprovalV2,
  PlanBinding,
  PlanScaffold,
} from '@temrax/schema/verify';
import { recordDigest } from './canonical.ts';
import { planScaffold } from './plan.ts';
import type { ServerBasis } from './history.ts';
import { VerifyRefusal } from './refusal.ts';
import {
  correspondence,
  transferConfirmation,
  type Confirmed,
  type TransferCondition,
} from './transfer.ts';

/**
 * An approval time (whole seconds, one to nine fraction digits, `Z`) as a key whose text order is
 * the order of the instants: the seconds, then the fraction filled to nine digits. Compared as
 * written, `12:00:00Z` would sort after `12:00:00.900Z`.
 */
function instantKey(at: string): string {
  return at.slice(0, 19) + (/\.([0-9]+)Z$/u.exec(at)?.[1] ?? '').padEnd(9, '0');
}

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
    .sort((left, right) => {
      const [early, late] = [
        instantKey(left.approval.approvedAt),
        instantKey(right.approval.approvedAt),
      ];
      if (early !== late) return early < late ? 1 : -1;
      return left.digest < right.digest ? -1 : 1;
    });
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
 * under the confirmation `confirmed`: a version-2 plan approval in the confirmation's mode (the
 * base's own operation mode) by its approver, with its decisions and growth decision, its subject
 * the server's base and tree with the pull request head, and `approvedAt` the time P planned. Its
 * growth basis is the server's (`chooseBasis`, row M7.6b): the package's oldest and newest kept
 * entries of the queue run's history; with none (`first`, `missing`, `expired`) the scaffold
 * itself, as for any first run. The confirmation's named `initial` and `previous` are host
 * scaffolds and are not used. It is an artifact record, never stored (decision 4); the same inputs
 * give the same record, so G can derive it and compare its digest with V's.
 */
export function serverApproval(
  confirmed: PlanApprovalV2,
  scaffold: PlanScaffold,
  run: { readonly head: string; readonly plannedAt: string; readonly basis: ServerBasis },
): PlanApprovalV2 {
  const groups = scaffold.groups.map((group) => group.group).sort();
  const decided = confirmed.decisions.map((decision) => decision.group).sort();
  if (JSON.stringify(groups) !== JSON.stringify(decided)) throw new VerifyRefusal('invalid_plan');
  const own = recordDigest(scaffold);
  const { basis } = run;
  const chosen = basis.case === 'found' || basis.case === 'foreign';
  const growth: CaseGrowth = {
    ...confirmed.growth,
    initial: chosen ? basis.initial! : own,
    previous: chosen ? basis.previous : null,
  };
  return {
    schemaVersion: 2,
    kind: 'plan-approval',
    binding: scaffold.binding,
    scaffold: own,
    mode: confirmed.mode,
    approver: confirmed.approver,
    decisions: confirmed.decisions,
    growth,
    approvedAt: run.plannedAt,
    subject: { base: scaffold.binding.base, head: run.head, tree: scaffold.binding.tree },
  };
}

/** What P decides for the run before V starts. */
export type ServerRun =
  | {
      readonly outcome: 'run';
      /** `correspondence`: the confirmed base and tree; `transfer`: the base moved. */
      readonly path: 'correspondence' | 'transfer';
      /** The groups V runs, sorted. */
      readonly groups: readonly string[];
      /** The identities of their steps in the server's base plan, sorted, each once. */
      readonly obligations: readonly string[];
    }
  | {
      readonly outcome: 'confirmation_stale';
      readonly reason: TransferCondition | 'selection_changed' | 'head_changed';
    }
  | { readonly outcome: 'configuration_changed' };

/**
 * P's decision for the group commit (the M7.6 design note, section 2), on a scaffold with no cases
 * counted (V counts them; neither test compares cases): with the confirmed subject's base and tree,
 * the correspondence test decides before V, and V runs the groups the confirmation runs; another
 * selection or pull request head is stale (`selection_changed`, `head_changed`). With another tree
 * the D-7 transfer test decides before V, and V runs every group. G repeats both after V, with V's
 * inventory. `head` is the pull request head H.
 */
export function planServerRun(
  confirmed: Confirmed,
  server: { readonly binding: PlanBinding; readonly basePlan: BasePlan; readonly head: string },
): ServerRun {
  const { approval } = confirmed;
  const sameTree =
    approval.subject.base === server.binding.base && approval.subject.tree === server.binding.tree;
  const stepsOf = (groups: readonly string[]) =>
    [
      ...new Set(
        server.basePlan.groups
          .filter((group) => groups.includes(group.group))
          .flatMap((group) => group.steps),
      ),
    ].sort();
  const scaffold = planScaffold({
    binding: server.binding,
    basePlan: server.basePlan,
    // No cases counted yet (V counts them): zero per group, which neither test compares.
    inventory: {
      total: 0,
      kinds: [],
      groups: server.basePlan.groups.map((group) => ({ group: group.group, cases: 0 })),
    },
  });
  if (sameTree) {
    const answer = correspondence(confirmed, { scaffold, basePlan: server.basePlan }, server.head);
    if (answer.outcome === 'differs')
      return {
        outcome: 'confirmation_stale',
        reason: answer.field === 'head' ? 'head_changed' : 'selection_changed',
      };
    const groups = approval.decisions
      .filter((decision) => decision.decision === 'run')
      .map((decision) => decision.group)
      .sort();
    return { outcome: 'run', path: 'correspondence', groups, obligations: stepsOf(groups) };
  }
  const transfer = transferConfirmation(confirmed, { scaffold, basePlan: server.basePlan });
  if (transfer.outcome === 'configuration_changed') return transfer;
  if (transfer.outcome === 'confirmation_stale')
    return { outcome: 'confirmation_stale', reason: transfer.condition };
  const groups = server.basePlan.groups.map((group) => group.group).sort();
  return { outcome: 'run', path: 'transfer', groups, obligations: stepsOf(groups) };
}
