// The base plan and the plan scaffold (REQ-VERIFY-001, REQ-VERIFY-005, REQ-NFR-003): pure
// functions of their inputs. No file, process or clock is read here; identical inputs give
// byte-identical records, whatever the order in which the adapter listed them.
import type { UnknownPolicy } from '@temrax/core/evidence';
import {
  stepIdentity,
  type BasePlan,
  type CaseInventory,
  type ContractHead,
  type PlanBinding,
  type PlanGroup,
  type PlanScaffold,
  type ScaffoldGroup,
  type StepBody,
} from '@temrax/schema/verify';
import { canonicalJson, checkedRecord, recordDigest } from './canonical.ts';
import { VerifyRefusal } from './refusal.ts';

/** A step as the stack adapter describes it; the core computes its identity. */
export type StepDraft = Omit<StepBody, 'id'>;
export interface AdapterGroup {
  readonly group: string;
  readonly steps: readonly StepDraft[];
}
export interface BasePlanInput {
  /** The base commit's object ID. */
  readonly base: string;
  /** The digest of the base's configuration text and the unknown policy read from it. */
  readonly configuration: { readonly digest: string; readonly unknownPolicy: UnknownPolicy };
  readonly adapter: { readonly name: string; readonly version: number };
  /** Every path changed between base and candidate. */
  readonly changed: readonly string[];
  /** The changed paths the adapter could not map. */
  readonly unknown: readonly string[];
  readonly groups: readonly AdapterGroup[];
}

function refuseUnless(condition: boolean): void {
  if (!condition) throw new VerifyRefusal('invalid_plan');
}
const byText = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0);
function sortedWithoutDuplicates(values: readonly string[]): string[] {
  const sorted = [...values].sort(byText);
  refuseUnless(sorted.every((value, index) => index === 0 || sorted[index - 1] !== value));
  return sorted;
}

function identified(draft: StepDraft): StepBody {
  // The identity is computed here, whatever the draft carries.
  return { ...draft, id: stepIdentity(draft) };
}

/**
 * The base plan of a change. A group is fixed exactly when it holds a fixed step, so a fixed
 * obligation always lands in a group no approval may exclude; any unmapped change makes the
 * selection `unknown`. Two drafts with one identity must agree in every field.
 */
export function basePlan(input: BasePlanInput): BasePlan {
  const changed = sortedWithoutDuplicates(input.changed);
  const unknown = sortedWithoutDuplicates(input.unknown);
  const changedSet = new Set(changed);
  refuseUnless(unknown.every((path) => changedSet.has(path)));
  const steps = new Map<string, StepBody>();
  const groups: PlanGroup[] = [];
  for (const { group, steps: drafts } of input.groups) {
    const members = drafts.map(identified);
    for (const step of members) {
      const known = steps.get(step.id);
      refuseUnless(known === undefined || canonicalJson(known) === canonicalJson(step));
      steps.set(step.id, step);
    }
    groups.push({
      group,
      steps: sortedWithoutDuplicates(members.map((step) => step.id)),
      fixed: members.some((step) => step.fixed),
    });
  }
  groups.sort((one, other) => byText(one.group, other.group));
  refuseUnless(
    groups.every((group, index) => index === 0 || groups[index - 1]!.group !== group.group),
  );
  const plan: BasePlan = {
    schemaVersion: 1,
    kind: 'base-plan',
    base: input.base,
    configuration: input.configuration.digest,
    adapter: { name: input.adapter.name, version: input.adapter.version },
    changed,
    unknown,
    selection: unknown.length > 0 ? 'unknown' : 'complete',
    unknownPolicy: input.configuration.unknownPolicy,
    groups,
    steps: [...steps.values()].sort((one, other) => byText(one.id, other.id)),
  };
  return checkedRecord(plan, 'base-plan');
}

export interface ScaffoldInput {
  readonly binding: PlanBinding;
  readonly basePlan: BasePlan;
  /** The executable cases the adapter counted before any dispatch (REQ-VERIFY-016). */
  readonly inventory: CaseInventory;
}

/**
 * The scaffold presented for a planning decision: the base plan's groups with their members (the
 * union of their steps' members) and fixed flags, bound to the plan binding, with the inventory.
 */
export function planScaffold(input: ScaffoldInput): PlanScaffold {
  const { binding, basePlan: plan, inventory } = input;
  refuseUnless(binding.basePlan === recordDigest(plan) && binding.base === plan.base);
  const steps = new Map(plan.steps.map((step) => [step.id, step]));
  const groups: ScaffoldGroup[] = plan.groups.map((group) => ({
    group: group.group,
    members: [...new Set(group.steps.flatMap((id) => steps.get(id)!.members))].sort(byText),
    fixed: group.fixed,
    steps: group.steps,
  }));
  const scaffold: PlanScaffold = {
    schemaVersion: 1,
    kind: 'plan-scaffold',
    binding,
    groups,
    inventory: {
      total: inventory.total,
      kinds: [...inventory.kinds].sort((one, other) => byText(one.testKind, other.testKind)),
      groups: [...inventory.groups].sort((one, other) => byText(one.group, other.group)),
    },
  };
  return checkedRecord(scaffold, 'plan-scaffold');
}

/** Why a group must run whatever the approval says (REQ-VERIFY-005, claim 2). */
export type MandatoryReason = 'fixed' | 'risk' | 'unknown';

/**
 * The groups no approval may exclude: a fixed group; a group with a step that covers a risk class
 * the contract head names; and, while the selection is `unknown`, every group (the broad run).
 */
export function mandatoryGroups(
  plan: BasePlan,
  contract: ContractHead,
): ReadonlyMap<string, MandatoryReason> {
  const risks = new Set(contract.risks);
  const steps = new Map(plan.steps.map((step) => [step.id, step]));
  const mandatory = new Map<string, MandatoryReason>();
  for (const group of plan.groups) {
    const coversRisk = group.steps.some((id) =>
      steps.get(id)!.risks.some((risk) => risks.has(risk)),
    );
    if (group.fixed) mandatory.set(group.group, 'fixed');
    else if (coversRisk) mandatory.set(group.group, 'risk');
    else if (plan.selection === 'unknown') mandatory.set(group.group, 'unknown');
  }
  return mandatory;
}
