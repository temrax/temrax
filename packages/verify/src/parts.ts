// Only the execution plan changes. The confirmation and original selection stay intact.
import type { CiVerifyPart, CiVerifyPlanV2 } from '@temrax/schema/ci';
import type { BasePlan, StepBody } from '@temrax/schema/verify';
import { canonicalJson, checkedRecord, recordDigest, sha256 } from './canonical.ts';
import { VerifyRefusal } from './refusal.ts';

/** The installed runner and tool policy. No functions or commands come from the candidate. */
export interface PartRules {
  step(source: StepBody, members: readonly string[], index: number): StepBody | null;
  tools(files: readonly string[]): Pick<CiVerifyPart, 'host' | 'tools'>;
}
export interface ExecutionParts {
  readonly execution: BasePlan;
  readonly parts: readonly CiVerifyPart[];
}

export function partRunId(manifest: string, run: { id: string; attempt: number }): string {
  return sha256(canonicalJson([manifest, run.id, run.attempt])).slice(0, 32);
}

const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const tests = (steps: readonly StepBody[]) => steps.filter((step) => step.class === 'test');
export function partMembers(steps: readonly StepBody[]): string[] {
  return [...new Set(tests(steps).flatMap((step) => step.members))].sort();
}

/** Expand the one selected test in every group holding it. Static checks run once. */
export function executionParts(
  original: BasePlan,
  obligations: readonly string[],
  lists: readonly (readonly string[])[],
  rules: PartRules,
): ExecutionParts | null {
  const selected = original.steps.filter((step) => obligations.includes(step.id));
  if (selected.length !== obligations.length || lists.length === 0 || lists.length > 8) return null;
  function entry(index: number, steps: readonly StepBody[]): CiVerifyPart {
    const files = partMembers(steps);
    return {
      index,
      files: sha256(canonicalJson(files)),
      obligations: steps.map((step) => step.id).sort(),
      ...rules.tools(files),
    };
  }
  if (lists.length === 1) return { execution: original, parts: [entry(1, selected)] };
  const [source] = tests(selected);
  if (!source || tests(original.steps).length !== 1 || !same(lists.flat().sort(), source.members))
    return null;
  const fixed = selected.filter((step) => step !== source);
  if (fixed.some((step) => !step.fixed)) return null;
  const replacements: StepBody[] = [];
  const parts: CiVerifyPart[] = [];
  for (const [at, members] of lists.entries()) {
    if (members.length === 0) return null;
    const step = rules.step(source, members, at + 1);
    if (!step || !same(step.members, members) || step.class !== 'test') return null;
    replacements.push(step);
    parts.push(entry(at + 1, at === 0 ? [...fixed, step] : [step]));
  }
  const ids = replacements.map((step) => step.id);
  const steps = original.steps
    .flatMap((step) => (step === source ? replacements : [step]))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const groups = original.groups.map((group) =>
    group.steps.includes(source.id)
      ? { ...group, steps: group.steps.flatMap((id) => (id === source.id ? ids : [id])).sort() }
      : group,
  );
  try {
    const execution = checkedRecord({ ...original, steps, groups }, 'base-plan');
    return { execution, parts };
  } catch (error) {
    if (error instanceof VerifyRefusal) return null;
    throw error;
  }
}

/** Rebuild from the actual step memberships, without trusting the part digests or the weights. */
export function matchesParts(
  plan: CiVerifyPlanV2,
  original: BasePlan,
  execution: BasePlan,
  rules: PartRules,
): boolean {
  const lists = plan.parts.map((part) =>
    partMembers(execution.steps.filter((step) => part.obligations.includes(step.id))),
  );
  const rebuilt = executionParts(original, plan.obligations, lists, rules);
  return (
    rebuilt !== null &&
    recordDigest(original) === plan.binding.basePlan &&
    recordDigest(execution) === plan.executionPlan &&
    same(rebuilt.execution, execution) &&
    same(rebuilt.parts, plan.parts)
  );
}
