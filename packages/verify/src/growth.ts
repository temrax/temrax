// Case inventories for the current verification (REQ-VERIFY-016).
import type { StackResult } from '@temrax/core/evidence';
import type { BasePlan, CaseInventory, PlanScaffold, StepBody } from '@temrax/schema/verify';

/** The test steps of a plan, in the order an inventory request names them. */
export function inventorySteps(plan: BasePlan): StepBody[] {
  return plan.steps.filter((step) => step.class === 'test');
}

/**
 * The plan's cases before any dispatch: `counted` with the scaffold's inventory (listed cases only)
 * and the steps whose runner has no list mode, or `missing` with the steps whose inventory is
 * missing (a failed listing, a refused or unreadable answer, an answer for other steps).
 */
export type CaseCount =
  | {
      readonly outcome: 'counted';
      readonly inventory: CaseInventory;
      readonly notListable: readonly string[];
    }
  | { readonly outcome: 'missing'; readonly steps: readonly string[] };

const byText = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0);

function inventoryOf(plan: BasePlan, cases: ReadonlyMap<string, number>): CaseInventory {
  const tests = inventorySteps(plan);
  const kinds = new Map<string, number>();
  let total = 0;
  for (const step of tests) {
    const count = cases.get(step.id) ?? 0;
    total += count;
    kinds.set(step.testKind!, (kinds.get(step.testKind!) ?? 0) + count);
  }
  const testCases = new Map(tests.map((step) => [step.id, cases.get(step.id) ?? 0]));
  return {
    total,
    kinds: [...kinds]
      .map(([testKind, count]) => ({ testKind, cases: count }))
      .sort((one, other) => byText(one.testKind, other.testKind)),
    groups: plan.groups
      .map((group) => ({
        group: group.group,
        cases: group.steps.reduce((sum, step) => sum + (testCases.get(step) ?? 0), 0),
      }))
      .sort((one, other) => byText(one.group, other.group)),
  };
}

/** The inventory when every test step has no list mode. */
export function unlistedInventory(plan: BasePlan): CaseInventory {
  return inventoryOf(plan, new Map());
}

/** Counts the cases of every test step of `plan` from the stack adapter's inventory answer. */
export function countCases(plan: BasePlan, answer: StackResult<'inventory'>): CaseCount {
  const tests = inventorySteps(plan);
  const ids = tests.map((step) => step.id);
  if (answer.outcome !== 'answered') return { outcome: 'missing', steps: ids };
  const entries = answer.output.steps;
  // The answer must name exactly the plan's test steps, in the order they were asked.
  if (entries.length !== ids.length || entries.some((entry, index) => entry.step !== ids[index]))
    return { outcome: 'missing', steps: ids };
  const missing = entries.filter((entry) => entry.outcome === 'failed').map((entry) => entry.step);
  if (missing.length > 0) return { outcome: 'missing', steps: missing };
  const cases = new Map<string, number>();
  for (const entry of entries)
    if (entry.outcome === 'listed')
      cases.set(
        entry.step,
        entry.files.reduce((sum, file) => sum + file.cases, 0),
      );
  return {
    outcome: 'counted',
    inventory: inventoryOf(plan, cases),
    notListable: entries
      .filter((entry) => entry.outcome === 'not_listable')
      .map((entry) => entry.step),
  };
}

/** The plans an approval is compared with: its initial plan and its last comparable approval. */
export type GrowthBasis =
  | {
      readonly outcome: 'found';
      /** The basis scaffolds other than the plan's own, each once. */
      readonly scaffolds: readonly { readonly digest: string; readonly scaffold: PlanScaffold }[];
    }
  | { readonly outcome: 'missing'; readonly digests: readonly string[] }
  | { readonly outcome: 'foreign'; readonly digests: readonly string[] };

/** The cases a run's reports showed per test step, by step identity. */
export type RunCases = ReadonlyMap<string, number>;

/** A basis plan's run: its base plan and the cases its green run's reports showed. */
export interface BasisRun {
  readonly plan: BasePlan;
  readonly cases: RunCases;
}
