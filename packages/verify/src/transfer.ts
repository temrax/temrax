// The server's reading of a stage-1b confirmation (REQ-VERIFY-020, REQ-VERIFY-024; the design note
// of row M7.5, sections 5 and 6): whether the architect's confirmation of a pull request's
// predicted merge carries over to the scaffold the server plans for the group commit. Two pure
// functions over records that their readers have already read exactly; neither reads Git or a store.
//
// The confirmation binds the selection, and the server binds its own environment (owner decision
// 2026-12-10, variant C): neither function compares an environment profile or a case inventory.
//
// - `correspondence`: the same base and tree as the confirmed subject, and the same selection.
// - `transferConfirmation` (decision D-7): another tree, because the base moved. The confirmation
//   transfers only when it excludes no group and the groups, their members, the fixed obligations
//   and the contract are the same; a moved selection rule or stack adapter is
//   `configuration_changed`.
import type { BasePlan, PlanApprovalV2, PlanScaffold, PlanSubject } from '@temrax/schema/verify';
import { canonicalJson, recordDigest } from './canonical.ts';
import { VerifyRefusal } from './refusal.ts';

/** A confirmation as stored: the version-2 approval with the scaffold and base plan it names. */
export interface Confirmed {
  readonly approval: PlanApprovalV2;
  readonly scaffold: PlanScaffold;
  readonly basePlan: BasePlan;
}

/** The server's plan for the group commit: its scaffold and the base plan the scaffold names. */
export interface ServerPlan {
  readonly scaffold: PlanScaffold;
  readonly basePlan: BasePlan;
}

/** The first condition of D-7 that does not hold, in the order of the design note. */
export type TransferCondition =
  'group_excluded' | 'groups_changed' | 'members_changed' | 'fixed_changed' | 'contract_changed';

export type Transfer =
  | { readonly outcome: 'transfers' }
  | { readonly outcome: 'confirmation_stale'; readonly condition: TransferCondition }
  | { readonly outcome: 'configuration_changed' };

/** Why the server's scaffold does not correspond, in the order checked. */
export type CorrespondenceField = 'base' | 'tree' | 'head' | 'selection';

export type Correspondence =
  | { readonly outcome: 'corresponds' }
  | { readonly outcome: 'differs'; readonly field: CorrespondenceField };

/** The confirmation's records belong together: the approval names its scaffold and base plan. */
function checkConfirmed(confirmed: Confirmed): void {
  const { approval, scaffold, basePlan } = confirmed;
  if (
    approval.scaffold !== recordDigest(scaffold) ||
    approval.binding.basePlan !== recordDigest(basePlan) ||
    canonicalJson(approval.binding) !== canonicalJson(scaffold.binding)
  )
    throw new VerifyRefusal('invalid_plan');
}

/** The server's scaffold names the base plan given with it. */
function checkServer(server: ServerPlan): void {
  if (server.scaffold.binding.basePlan !== recordDigest(server.basePlan))
    throw new VerifyRefusal('invalid_plan');
}

/**
 * The selection a scaffold makes, as canonical text: what correspondence compares. The scaffold
 * without the merge commit its binding names, the environment profile and the case inventory; so
 * the base, tree, package, contract and base plan of the binding, and the groups with their steps,
 * fixed flags and members. The base plan stays whole: it is computed from Git's objects and the
 * configuration at the base alone, its commands name tools and repository-relative folders and no
 * tool path or host value, so the same base and tree give the same base plan on every platform.
 */
function selectionOf(scaffold: PlanScaffold): string {
  const { head: _head, profile: _profile, ...binding } = scaffold.binding;
  return canonicalJson({
    schemaVersion: scaffold.schemaVersion,
    kind: scaffold.kind,
    binding,
    groups: scaffold.groups,
  });
}

/**
 * Whether the server's scaffold for the group commit corresponds to the confirmed one: the server
 * plans the confirmed base and tree for the same pull request head (`head`), with the same
 * selection (`selectionOf`). The decisions are the confirmation's own, which the server approval
 * carries unchanged (`serverApproval`), so with the same groups they are equal too. The merge
 * commit, the environment profile and the case inventory may differ: the server binds its own.
 */
export function correspondence(
  confirmed: Confirmed,
  server: ServerPlan,
  head: string,
): Correspondence {
  checkConfirmed(confirmed);
  checkServer(server);
  const subject: PlanSubject = confirmed.approval.subject;
  const binding = server.scaffold.binding;
  if (binding.base !== subject.base) return { outcome: 'differs', field: 'base' };
  if (binding.tree !== subject.tree) return { outcome: 'differs', field: 'tree' };
  if (head !== subject.head) return { outcome: 'differs', field: 'head' };
  if (selectionOf(server.scaffold) !== selectionOf(confirmed.scaffold))
    return { outcome: 'differs', field: 'selection' };
  return { outcome: 'corresponds' };
}

/** The members of each group, by group, as canonical text. */
function membersByGroup(scaffold: PlanScaffold): string {
  return canonicalJson(
    Object.fromEntries(scaffold.groups.map((group) => [group.group, [...group.members].sort()])),
  );
}

/** The identities of the fixed steps, sorted. */
function fixedSteps(plan: BasePlan): string {
  return canonicalJson(
    plan.steps
      .filter((step) => step.fixed)
      .map((step) => step.id)
      .sort(),
  );
}

/** The group identities, sorted. */
function groupIds(scaffold: PlanScaffold): string {
  return canonicalJson(scaffold.groups.map((group) => group.group).sort());
}

/**
 * Decision D-7: whether a confirmation transfers to the server's scaffold for another tree (the
 * base moved). A moved selection rule or stack adapter, read from the base plans' configuration
 * digest and adapter, is `configuration_changed`; otherwise the first condition that does not hold
 * is named, in the order: no group excluded, the same groups, the same members per group, the same
 * fixed obligations, the same contract. The server binds its own environment profile, which is no
 * condition. The confirmation decides what is selected, not how a step runs: a non-fixed step whose command changed but whose members are
 * the same transfers (a command moved by a selection rule or the adapter is `configuration_changed`).
 */
export function transferConfirmation(confirmed: Confirmed, server: ServerPlan): Transfer {
  checkConfirmed(confirmed);
  checkServer(server);
  const stale = (condition: TransferCondition): Transfer => ({
    outcome: 'confirmation_stale',
    condition,
  });
  if (
    server.basePlan.configuration !== confirmed.basePlan.configuration ||
    server.basePlan.adapter.name !== confirmed.basePlan.adapter.name ||
    server.basePlan.adapter.version !== confirmed.basePlan.adapter.version
  )
    return { outcome: 'configuration_changed' };
  if (confirmed.approval.decisions.some((decision) => decision.decision !== 'run'))
    return stale('group_excluded');
  if (groupIds(server.scaffold) !== groupIds(confirmed.scaffold)) return stale('groups_changed');
  if (membersByGroup(server.scaffold) !== membersByGroup(confirmed.scaffold))
    return stale('members_changed');
  if (fixedSteps(server.basePlan) !== fixedSteps(confirmed.basePlan)) return stale('fixed_changed');
  if (server.scaffold.binding.contract !== confirmed.scaffold.binding.contract)
    return stale('contract_changed');
  return { outcome: 'transfers' };
}
