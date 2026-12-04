// The binding of a verification plan (REQ-VERIFY-004): head, tree, base, package, contract head
// (which carries the scope), environment profile and base plan. Digests name canonical bytes.
import type { BasePlan, ContractHead, PlanBinding } from '@temrax/schema/verify';
import { recordDigest } from './canonical.ts';
import { VerifyRefusal } from './refusal.ts';

export interface BindingInput {
  readonly head: string;
  readonly tree: string;
  readonly base: string;
  readonly contract: ContractHead;
  /** SHA-256 of the environment profile the evidence is bound to. */
  readonly profile: string;
  readonly basePlan: BasePlan;
}

export const bindingFields: readonly (keyof PlanBinding)[] = Object.freeze([
  'head',
  'tree',
  'base',
  'package',
  'contract',
  'profile',
  'basePlan',
]);

/** The binding of a plan; the package ID is the contract head's, and the plan must be of this base. */
export function planBinding(input: BindingInput): PlanBinding {
  if (input.basePlan.base !== input.base) throw new VerifyRefusal('invalid_plan');
  return {
    head: input.head,
    tree: input.tree,
    base: input.base,
    package: input.contract.package,
    contract: recordDigest(input.contract),
    profile: input.profile,
    basePlan: recordDigest(input.basePlan),
  };
}

/** The fields in which two bindings differ, in the order of `bindingFields`. */
export function bindingDifferences(
  approved: PlanBinding,
  current: PlanBinding,
): (keyof PlanBinding)[] {
  return bindingFields.filter((field) => approved[field] !== current[field]);
}
