// The one way a verification plan starts (REQ-VERIFY-004, claim 2): the plan is bound again to the
// candidate as it is now and checked against the stored approval. A stale or unbound plan, an
// invalid approval or an unknown selection under the `block` policy starts nothing.
import type {
  BasePlan,
  CaseInventory,
  ContractHead,
  PlanBinding,
  StepBody,
} from '@temrax/schema/verify';
import { checkApproval, type ApprovalVerdict } from './approval.ts';
import { readApproval, type ApprovalStore } from './approval-store.ts';
import { planBinding } from './binding.ts';
import { recordDigest } from './canonical.ts';
import {
  hasLine,
  isAncestor,
  isWorkingTreeClean,
  resolveCommit,
  treeOf,
  type GitRepository,
} from './git.ts';
import { planScaffold } from './plan.ts';

export interface AdmissionInput {
  /** The candidate's working tree. */
  readonly candidate: GitRepository;
  /** The approval store of the same repository. */
  readonly store: ApprovalStore;
  /** The digest of the approval the caller names, or `null` without one. */
  readonly approval: string | null;
  /** The expected base commit. */
  readonly base: string;
  readonly contract: ContractHead;
  readonly profile: string;
  /** The base plan computed for this candidate and base. */
  readonly basePlan: BasePlan;
  /** The case inventory counted for this base plan. */
  readonly inventory: CaseInventory;
}

type Invalid = Extract<ApprovalVerdict, { valid: false }>;
type Refused<R> = { readonly outcome: 'refused'; readonly reason: R };
export type Admission =
  | {
      readonly outcome: 'admitted';
      readonly binding: PlanBinding;
      readonly scaffold: string;
      readonly approval: string;
      /** The obligations of the groups the approval runs, sorted by identity. */
      readonly steps: readonly StepBody[];
    }
  | Refused<'dirty_tree' | 'base_not_ancestor' | 'selection_unknown' | 'unbound_plan'>
  | (Refused<Invalid['reason']> & Omit<Invalid, 'valid'>);

export async function admitPlan(input: AdmissionInput): Promise<Admission> {
  const { candidate, basePlan } = input;
  const head = await resolveCommit(candidate, 'HEAD');
  const base = await resolveCommit(candidate, input.base);
  if (head === null || base !== input.base) return { outcome: 'refused', reason: 'unbound_plan' };
  if (!(await isWorkingTreeClean(candidate))) return { outcome: 'refused', reason: 'dirty_tree' };
  if (!(await isAncestor(candidate, base, head)))
    return { outcome: 'refused', reason: 'base_not_ancestor' };
  // An unmapped change under `block` stops before any approval is read (REQ-VERIFY-003).
  if (basePlan.selection === 'unknown' && basePlan.unknownPolicy === 'block')
    return { outcome: 'refused', reason: 'selection_unknown' };
  const binding = planBinding({
    head,
    tree: await treeOf(candidate, head),
    base,
    contract: input.contract,
    profile: input.profile,
    basePlan,
  });
  const scaffold = planScaffold({ binding, basePlan, inventory: input.inventory });
  const approval = input.approval === null ? null : await readApproval(input.store, input.approval);
  if (approval === null) return { outcome: 'refused', reason: 'unbound_plan' };
  const verdict = await checkApproval(approval, {
    binding,
    scaffold,
    basePlan,
    contract: input.contract,
    evidenceLine: (path, line) => hasLine(candidate, head, path, line),
  });
  if (!verdict.valid) {
    const { valid: _valid, ...refusal } = verdict;
    return { outcome: 'refused', ...refusal };
  }
  const run = new Set(verdict.run);
  const selected = new Set(
    basePlan.groups.filter((group) => run.has(group.group)).flatMap((group) => group.steps),
  );
  return {
    outcome: 'admitted',
    binding,
    scaffold: recordDigest(scaffold),
    approval: input.approval!,
    steps: basePlan.steps.filter((step) => selected.has(step.id)),
  };
}
