// Case growth (REQ-VERIFY-016): the executable cases of a plan against the plan approvals it is
// compared with, before the start for runners that list their cases and after the run, on the
// run's own reports and before any green result, for runners that cannot (`not_listable`). Growth
// past `verify.growthApproval` or from zero to positive needs an approver; unapproved growth is
// never green.
import type { StackResult } from '@temrax/core/evidence';
import type {
  BasePlan,
  CaseInventory,
  PlanApproval,
  PlanScaffold,
  StepBody,
} from '@temrax/schema/verify';
import { readStoredRecord, type ApprovalStore } from './approval-store.ts';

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

/** One count of a plan in the dimensions growth is judged in. */
export interface CaseCounts {
  readonly total: number;
  readonly kinds: ReadonlyMap<string, number>;
  readonly groups: ReadonlyMap<string, number>;
}
/** A dimension in which a count grew past its basis. */
export interface Growth {
  readonly dimension: 'total' | 'kind' | 'group';
  /** The test kind or group, `null` for the total. */
  readonly name: string | null;
  readonly basis: number;
  readonly current: number;
}

export function inventoryCounts(inventory: CaseInventory): CaseCounts {
  return {
    total: inventory.total,
    kinds: new Map(inventory.kinds.map((entry) => [entry.testKind, entry.cases])),
    groups: new Map(inventory.groups.map((entry) => [entry.group, entry.cases])),
  };
}

/**
 * Whether `current` grew past `basis` by more than `threshold` percent, or from zero to positive.
 * Exactly at the threshold it did not: the approving architect decides there.
 */
export function grewPast(basis: number, current: number, threshold: number): boolean {
  if (basis === 0) return current > 0;
  return BigInt(current) * 100n > BigInt(basis) * BigInt(100 + threshold);
}

/** Every dimension of `current` that grew past `basis`: the total, each kind, each group. */
export function growthOf(basis: CaseCounts, current: CaseCounts, threshold: number): Growth[] {
  const found: Growth[] = [];
  if (grewPast(basis.total, current.total, threshold))
    found.push({ dimension: 'total', name: null, basis: basis.total, current: current.total });
  for (const [dimension, one, other] of [
    ['kind', basis.kinds, current.kinds],
    ['group', basis.groups, current.groups],
  ] as const) {
    const names = [...new Set([...one.keys(), ...other.keys()])].sort(byText);
    for (const name of names) {
      const before = one.get(name) ?? 0;
      const now = other.get(name) ?? 0;
      if (grewPast(before, now, threshold))
        found.push({ dimension, name, basis: before, current: now });
    }
  }
  return found;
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

/**
 * Reads the basis scaffolds an approval names from the approval store, exactly. A basis equal to the
 * plan's own scaffold is no growth and is left out; a missing one is `missing`, one of another
 * package `foreign`.
 */
export async function growthBasis(
  approvals: ApprovalStore,
  approval: PlanApproval,
): Promise<GrowthBasis> {
  const digests = [
    ...new Set(
      [approval.growth.initial, approval.growth.previous].filter(
        (digest): digest is string => digest !== null && digest !== approval.scaffold,
      ),
    ),
  ];
  const scaffolds: { digest: string; scaffold: PlanScaffold }[] = [];
  const missing: string[] = [];
  const foreign: string[] = [];
  for (const digest of digests) {
    const scaffold = await readStoredRecord(approvals, digest, 'plan-scaffold');
    if (scaffold === null) missing.push(digest);
    else if (scaffold.binding.package !== approval.binding.package) foreign.push(digest);
    else scaffolds.push({ digest, scaffold });
  }
  if (missing.length > 0) return { outcome: 'missing', digests: missing };
  if (foreign.length > 0) return { outcome: 'foreign', digests: foreign };
  return { outcome: 'found', scaffolds };
}

/** Growth judged at one moment: passed, or why not (the verify result's reasons). */
export type GrowthCheck =
  | { readonly outcome: 'passed'; readonly growth: readonly Growth[] }
  | {
      readonly outcome: 'blocked';
      readonly reason: 'inventory_missing' | 'growth_unapproved';
      readonly growth: readonly Growth[];
    };

/**
 * Growth before the start: the scaffold's inventory (listed cases) against each basis scaffold's.
 * An approval whose growth decision is `approved` names its approver and passes; `within` must hold.
 */
export function growthBeforeStart(
  approval: PlanApproval,
  scaffold: PlanScaffold,
  basis: GrowthBasis,
  threshold: number,
): GrowthCheck {
  if (approval.growth.decision === 'approved') return { outcome: 'passed', growth: [] };
  if (basis.outcome === 'missing')
    return { outcome: 'blocked', reason: 'inventory_missing', growth: [] };
  if (basis.outcome === 'foreign')
    return { outcome: 'blocked', reason: 'growth_unapproved', growth: [] };
  const current = inventoryCounts(scaffold.inventory);
  const growth = basis.scaffolds.flatMap((entry) =>
    growthOf(inventoryCounts(entry.scaffold.inventory), current, threshold),
  );
  return growth.length === 0
    ? { outcome: 'passed', growth }
    : { outcome: 'blocked', reason: 'growth_unapproved', growth };
}

/** The cases a run's reports showed per test step, by step identity. */
export type RunCases = ReadonlyMap<string, number>;

/**
 * The counts of a run in the dimensions that hold a step of `steps` (the steps without a list
 * mode): every test step of such a dimension counts with the cases its report showed.
 */
export function runCounts(plan: BasePlan, cases: RunCases, steps: readonly string[]): CaseCounts {
  const unlisted = new Set(steps);
  const tests = inventorySteps(plan);
  const kinds = new Set(
    tests.filter((step) => unlisted.has(step.id)).map((step) => step.testKind!),
  );
  const groups = plan.groups.filter((group) => group.steps.some((step) => unlisted.has(step)));
  const count = (step: string) => cases.get(step) ?? 0;
  return {
    total: tests.reduce((sum, step) => sum + count(step.id), 0),
    kinds: new Map(
      [...kinds].map((kind) => [
        kind,
        tests
          .filter((step) => step.testKind === kind)
          .reduce((sum, step) => sum + count(step.id), 0),
      ]),
    ),
    groups: new Map(
      groups.map((group) => [
        group.group,
        group.steps.reduce(
          (sum, step) => sum + (tests.some((test) => test.id === step) ? count(step) : 0),
          0,
        ),
      ]),
    ),
  };
}

/** A basis plan's run: its base plan and the cases its green run's reports showed. */
export interface BasisRun {
  readonly plan: BasePlan;
  readonly cases: RunCases;
}

/**
 * Growth after the run, before any green result, for a plan with steps whose runner has no list
 * mode: in each dimension holding such a step, the run's own case counts against the newest green
 * run of each basis plan (`null` when that plan has none, which is `inventory_missing`). Only the
 * dimensions present in the current run are compared on the basis side as well.
 */
export function growthAfterRun(
  approval: PlanApproval,
  plan: BasePlan,
  notListable: readonly string[],
  cases: RunCases,
  basis: readonly (BasisRun | null)[],
  threshold: number,
): GrowthCheck {
  if (notListable.length === 0 || approval.growth.decision === 'approved')
    return { outcome: 'passed', growth: [] };
  if (basis.some((entry) => entry === null))
    return { outcome: 'blocked', reason: 'inventory_missing', growth: [] };
  const current = runCounts(plan, cases, notListable);
  const growth = (basis as readonly BasisRun[]).flatMap((entry) => {
    const whole = runCounts(
      entry.plan,
      entry.cases,
      inventorySteps(entry.plan).map((step) => step.id),
    );
    const before: CaseCounts = {
      total: whole.total,
      kinds: new Map([...current.kinds.keys()].map((kind) => [kind, whole.kinds.get(kind) ?? 0])),
      groups: new Map(
        [...current.groups.keys()].map((group) => [group, whole.groups.get(group) ?? 0]),
      ),
    };
    return growthOf(before, current, threshold);
  });
  return growth.length === 0
    ? { outcome: 'passed', growth }
    : { outcome: 'blocked', reason: 'growth_unapproved', growth };
}
