// Impact selection (REQ-VERIFY-002, REQ-VERIFY-003, REQ-VERIFY-005, claim 4): which of the stack
// adapter's groups and members a change must run. A selection that cannot be made is `UNKNOWN` and
// never narrower than the adapter's answer; a test graph narrows a group only when every changed
// path is a module it knows. Fixed and risk groups, changed tests, criterion tests and tests the
// graphs cannot speak for always run.
import type {
  StackAdapter,
  StackOutputs,
  StackResult,
  StepDraft,
  StepGroup,
  TestGraphSource,
  UnknownPolicy,
} from '@temrax/core/evidence';
import { stepIdentity, type BasePlan, type ContractHead } from '@temrax/schema/verify';
import { graphFor, type GraphCache, type GraphLookup } from './graph-cache.ts';
import { reachOfTests, type TestGraph } from './graph.ts';
import { canonicalJson } from './canonical.ts';
import { basePlan, type AdapterGroup } from './plan.ts';

export type ImpactBlockReason = 'adapter_refused' | 'uncovered' | 'selection_unknown';
export interface ImpactBlocked {
  readonly outcome: 'blocked';
  readonly reason: ImpactBlockReason;
  /** Every changed path (`adapter_refused`), the unknown paths (`selection_unknown`), else none. */
  readonly unknown: readonly string[];
  /** The criterion tests no group holds (`uncovered`), else none. */
  readonly tests: readonly string[];
}
export type ImpactReason = 'unmapped' | 'graph_failed';
export interface ImpactSelected {
  readonly outcome: 'selected';
  readonly selection: 'complete' | 'unknown';
  readonly reason: ImpactReason | null;
  readonly unknown: readonly string[];
  /** The groups to plan with their members, sorted by group; members sorted. */
  readonly groups: readonly StepGroup[];
  /** The groups that lost a member to the selection (a group that lost all is not planned). */
  readonly narrowed: readonly string[];
  /** The groups planned with all their members. */
  readonly whole: readonly string[];
}
export type ImpactSelection = ImpactSelected | ImpactBlocked;

export interface ImpactInput {
  /** Every path changed between base and candidate. */
  readonly changed: readonly string[];
  /** Every path of the bound tree. */
  readonly treePaths: readonly string[];
  /** The stack adapter's `affected` result for `changed`. */
  readonly affected: StackResult<'affected'>;
  /** The test graph lookups of the runners that have a graph source. */
  readonly graphs: readonly GraphLookup[];
  /** The contract head: its criterion tests always run. */
  readonly contract: ContractHead;
  /** The groups that must stay whole (a fixed step, or a risk class the contract names). */
  readonly whole: readonly string[];
  /**
   * The runner of each group's test steps, or `null` when a group has none or several: a graph
   * narrows only the groups of its own runner.
   */
  readonly runners: ReadonlyMap<string, string | null>;
}

const byText = (one: string, other: string) => (one < other ? -1 : one > other ? 1 : 0);
const sortedSet = (values: Iterable<string>) => [...new Set(values)].sort(byText);

function blocked(
  reason: ImpactBlockReason,
  unknown: readonly string[],
  tests: readonly string[],
): ImpactBlocked {
  return { outcome: 'blocked', reason, unknown, tests };
}

/** Whether a test must run: what it reaches meets the change, or the graphs cannot tell. */
function mustRun(
  member: string,
  reach: ReturnType<typeof reachOfTests>,
  changed: ReadonlySet<string>,
  criteria: ReadonlySet<string>,
): boolean {
  if (changed.has(member) || criteria.has(member)) return true;
  const reached = reach.get(member);
  if (reached === undefined || reached.open) return true;
  for (const module of reached.modules) if (changed.has(module)) return true;
  return false;
}

/**
 * The selection of a change. The first rule that applies decides: the adapter could not answer;
 * a criterion test no group holds; unmapped paths; a failed graph; an unknown selection without a
 * group; otherwise the complete selection, narrowed by the graphs found where they know every
 * changed path.
 */
export function selectImpact(input: ImpactInput): ImpactSelection {
  const changed = sortedSet(input.changed);
  const read = affectedGroups(input.affected);
  if (read === null) return blocked('adapter_refused', changed, []);
  const answer = read.answer;
  const groups = read.groups;
  const held = new Set(groups.flatMap((group) => group.members));
  const criteria = sortedSet(input.contract.criteria.flatMap((criterion) => criterion.tests));
  const uncovered = criteria.filter((test) => !held.has(test));
  if (uncovered.length > 0) return blocked('uncovered', [], uncovered);

  let reason: ImpactReason | null = null;
  let unknown: readonly string[] = [];
  if (answer.unknown.length > 0) [reason, unknown] = ['unmapped', sortedSet(answer.unknown)];
  else if (changed.length > 0 && input.graphs.some((lookup) => lookup.outcome === 'failed'))
    [reason, unknown] = ['graph_failed', changed];
  const names = groups.map((group) => group.group);
  if (reason !== null) {
    if (groups.length === 0) return blocked('selection_unknown', unknown, []);
    return {
      outcome: 'selected',
      selection: 'unknown',
      reason,
      unknown,
      groups,
      narrowed: [],
      whole: names,
    };
  }

  const found: TestGraph[] = input.graphs.flatMap((lookup) =>
    lookup.outcome === 'found' ? [lookup.graph] : [],
  );
  const tree = new Set(input.treePaths);
  const changedSet = new Set(changed);
  const criteriaSet = new Set(criteria);
  const keepWhole = new Set(input.whole);
  const views = new Map<string, RunnerView | null>();
  const viewOf = (runner: string): RunnerView | null => {
    if (!views.has(runner)) views.set(runner, runnerView(runner, found, tree, changed));
    return views.get(runner)!;
  };
  const planned: StepGroup[] = [];
  const narrowed: string[] = [];
  const whole: string[] = [];
  for (const group of groups) {
    const runner = input.runners.get(group.group) ?? null;
    const view = keepWhole.has(group.group) || runner === null ? null : viewOf(runner);
    const members =
      view === null
        ? group.members
        : group.members.filter((member) => mustRun(member, view.reach, changedSet, criteriaSet));
    if (members.length < group.members.length) narrowed.push(group.group);
    else whole.push(group.group);
    // Only a group narrowing emptied is left out; a whole group is planned with its steps.
    if (members.length > 0 || members.length === group.members.length)
      planned.push({ group: group.group, members });
  }
  return {
    outcome: 'selected',
    selection: 'complete',
    reason: null,
    unknown: [],
    groups: planned,
    narrowed,
    whole,
  };
}

/**
 * The groups of an `affected` result, sorted with sorted members, or `null` when it is no answer
 * or names an affected test no group holds (it would plan without that test).
 */
function affectedGroups(
  result: StackResult<'affected'>,
): { readonly answer: StackOutputs['affected']; readonly groups: StepGroup[] } | null {
  if (result.outcome !== 'answered') return null;
  const groups = result.output.groups
    .map(({ group, members }) => ({ group, members: sortedSet(members) }))
    .sort((one, other) => byText(one.group, other.group));
  const held = new Set(groups.flatMap((group) => group.members));
  if (result.output.tests.some((test) => !held.has(test.path))) return null;
  return { answer: result.output, groups };
}

interface RunnerView {
  readonly reach: ReturnType<typeof reachOfTests>;
}

/**
 * What the graphs of one runner say about a change, or `null` when they cannot narrow: no graph of
 * that runner, no changed path, a changed path among the paths that configure the runner, or a
 * changed path that no test of these graphs reaches (no module of theirs, or one no test loads,
 * which a test could still read at run time).
 */
function runnerView(
  runner: string,
  found: readonly TestGraph[],
  tree: ReadonlySet<string>,
  changed: readonly string[],
): RunnerView | null {
  const graphs = found.filter((graph) => graph.runner === runner);
  if (graphs.length === 0 || changed.length === 0) return null;
  const configuration = new Set(graphs.flatMap((graph) => graph.configuration));
  if (changed.some((path) => configuration.has(path))) return null;
  const reach = reachOfTests(graphs, (path) => tree.has(path));
  const reached = new Set([...reach.values()].flatMap((one) => [...one.modules]));
  if (!changed.every((path) => reached.has(path))) return null;
  return { reach };
}

export interface ChangePlanInput {
  /** The stack adapter, bound to the candidate's tree. */
  readonly adapter: StackAdapter;
  /** The base commit's object ID. */
  readonly base: string;
  /** The bound tree's object ID. */
  readonly tree: string;
  /** Every path of the bound tree. */
  readonly treePaths: readonly string[];
  /** Every path changed between base and candidate. */
  readonly changed: readonly string[];
  readonly configuration: { readonly digest: string; readonly unknownPolicy: UnknownPolicy };
  /** The environment profile digest. */
  readonly profile: string;
  readonly contract: ContractHead;
  readonly graphs: {
    readonly sources: readonly TestGraphSource[];
    readonly cache: GraphCache | null;
  };
}
export type ChangePlan =
  | { readonly outcome: 'planned'; readonly basePlan: BasePlan; readonly selection: ImpactSelected }
  | ImpactBlocked;

/**
 * The step drafts per requested group, or `null` when the adapter refused or its answer does not
 * plan every requested member: a step for a group not asked for, a group without a step, a member no
 * test step of its group holds, or, for a group whose runner `runners` names, a test step of
 * another runner (the graph of that runner is what narrowed the group).
 */
async function stepsOf(
  adapter: StackAdapter,
  groups: readonly StepGroup[],
  runners: ReadonlyMap<string, string | null> = new Map(),
): Promise<ReadonlyMap<string, readonly StepDraft[]> | null> {
  const answer = await adapter.steps(groups);
  if (answer.outcome !== 'answered') return null;
  const requested = new Map(groups.map((group) => [group.group, group.members]));
  const steps = new Map<string, StepDraft[]>();
  for (const { group, step } of answer.output.steps) {
    if (!requested.has(group)) return null;
    steps.set(group, [...(steps.get(group) ?? []), step]);
  }
  for (const [group, members] of requested) {
    const drafts = steps.get(group);
    if (drafts === undefined) return null;
    const planned = new Set(
      drafts.filter((step) => step.class === 'test').flatMap((step) => step.members),
    );
    if (members.some((member) => !planned.has(member))) return null;
    const runner = runners.get(group);
    if (
      typeof runner === 'string' &&
      drafts.some((step) => step.class === 'test' && step.runner !== runner)
    )
      return null;
  }
  return steps;
}

/**
 * The base plan of a change, from the stack adapter's answers and the test graphs: `describe`,
 * `affected`, the whole groups' `steps`, the graphs (only when a path changed and none is unmapped),
 * the selection; on an unknown selection the broad run (`affected` over every path of the tree and
 * its `steps`); else `steps` of the narrowed groups (kept whole when the adapter cannot plan them
 * narrower); and the base plan with the fixed steps as the group `fixed`.
 */
export async function planChange(input: ChangePlanInput): Promise<ChangePlan> {
  const { adapter, contract } = input;
  const changed = sortedSet(input.changed);
  const refused = blocked('adapter_refused', changed, []);
  const described = await adapter.describe();
  if (described.outcome !== 'answered') return refused;
  const affected = await adapter.affected(changed);
  if (affected.outcome !== 'answered') return refused;
  const answered = affected.output.groups;
  const wholeSteps: ReadonlyMap<string, readonly StepDraft[]> | null =
    answered.length === 0 ? new Map() : await stepsOf(adapter, answered);
  if (wholeSteps === null) return refused;
  const risks = new Set(contract.risks);
  // Groups that must stay whole: a fixed step, a step with a contract risk class, or a step that
  // is no test step (a build or static check no graph speaks for).
  const whole = [...wholeSteps]
    .filter(([, steps]) =>
      steps.some(
        (step) => step.fixed || step.class !== 'test' || step.risks.some((risk) => risks.has(risk)),
      ),
    )
    .map(([group]) => group);

  const graphs: GraphLookup[] = [];
  const describedRunners = new Map(
    described.output.runners.map(({ runner, runnerVersion }) => [runner, runnerVersion]),
  );
  if (affected.output.unknown.length === 0 && changed.length > 0)
    for (const source of input.graphs.sources) {
      // A source for a runner the adapter does not run has no group to narrow; one for another
      // version of a runner it runs is foreign, never asked.
      const version = describedRunners.get(source.runner);
      if (version === undefined) continue;
      if (version !== source.runnerVersion) {
        graphs.push({ outcome: 'failed', reason: 'foreign_graph' });
        continue;
      }
      graphs.push(
        await graphFor({
          key: {
            tree: input.tree,
            runner: { runner: source.runner, runnerVersion: source.runnerVersion },
            adapter: { name: described.output.adapter, version: described.output.adapterVersion },
            configuration: input.configuration.digest,
            profile: input.profile,
          },
          source,
          cache: input.graphs.cache,
        }),
      );
    }
  // The runner of each group's test steps: a graph narrows only the groups of its own runner.
  const runners = new Map(
    [...wholeSteps].map(([group, steps]) => {
      const named = new Set(
        steps.filter((step) => step.class === 'test').map((step) => step.runner),
      );
      return [group, named.size === 1 ? ([...named][0] ?? null) : null] as const;
    }),
  );
  const selected = selectImpact({
    changed,
    treePaths: input.treePaths,
    affected,
    graphs,
    contract,
    whole,
    runners,
  });
  if (selected.outcome === 'blocked') return selected;
  let selection: ImpactSelected = selected;
  let planSteps = wholeSteps;
  if (selected.selection === 'unknown') {
    // The broad run is the adapter's answer for every path of the tree: every test is changed
    // there, so every test is affected. It must hold every member the change's answer named.
    const broad = affectedGroups(await adapter.affected(sortedSet(input.treePaths)));
    if (broad === null) return refused;
    const universe = broad.groups;
    if (universe.length === 0) return blocked('selection_unknown', selected.unknown, []);
    const held = new Set(universe.flatMap((group) => group.members));
    if (selected.groups.some((group) => group.members.some((member) => !held.has(member))))
      return refused;
    const broadSteps = await stepsOf(adapter, universe);
    if (broadSteps === null) return refused;
    // The broad run plans both answers: every group and step of the change's whole answer stays,
    // so no fixed, risk or other step it named is lost to a broad answer that left it out.
    const union = new Map<string, Map<string, StepDraft>>();
    const members = new Map<string, Set<string>>();
    for (const [source, groups] of [
      [wholeSteps, selected.groups],
      [broadSteps, universe],
    ] as const)
      for (const group of groups) {
        const steps = union.get(group.group) ?? new Map<string, StepDraft>();
        for (const step of source.get(group.group) ?? []) {
          // Two answers that give one step identity two drafts differing beyond the display label
          // (a flag, risk, criterion or need dropped) cannot plan: one would silently win. Equal
          // drafts are one step; the broad answer's label is kept.
          const identity = stepIdentity(step);
          const known = steps.get(identity);
          if (
            known !== undefined &&
            canonicalJson({ ...known, label: '' }) !== canonicalJson({ ...step, label: '' })
          )
            return refused;
          steps.set(identity, step);
        }
        union.set(group.group, steps);
        members.set(group.group, new Set([...(members.get(group.group) ?? []), ...group.members]));
      }
    const names = sortedSet(union.keys());
    selection = {
      ...selected,
      groups: names.map((group) => ({ group, members: sortedSet(members.get(group)!) })),
      whole: names,
    };
    planSteps = new Map(names.map((group) => [group, [...union.get(group)!.values()]]));
  }

  const narrowed = selected.groups.filter((group) => selected.narrowed.includes(group.group));
  const narrowSteps: ReadonlyMap<string, readonly StepDraft[]> | null =
    narrowed.length === 0 ? new Map() : await stepsOf(adapter, narrowed, runners);
  if (narrowSteps === null) {
    // The adapter cannot plan the narrower groups: they run whole, never less.
    const reverted = new Set(narrowed.map((group) => group.group));
    const byName = new Map(answered.map((group) => [group.group, sortedSet(group.members)]));
    selection = {
      ...selection,
      groups: selection.groups.map((group) =>
        reverted.has(group.group)
          ? { group: group.group, members: byName.get(group.group)! }
          : group,
      ),
      narrowed: selection.narrowed.filter((name) => !reverted.has(name)),
      whole: sortedSet([...selection.whole, ...reverted]),
    };
  }
  const groups: AdapterGroup[] = [];
  if (described.output.fixed.length > 0)
    groups.push({
      group: 'fixed',
      steps: described.output.fixed.map((step) => ({ ...step, fixed: true })),
    });
  for (const group of selection.groups)
    groups.push({
      group: group.group,
      steps: narrowSteps?.get(group.group) ?? planSteps.get(group.group)!,
    });
  const plan = basePlan({
    base: input.base,
    configuration: input.configuration,
    adapter: { name: described.output.adapter, version: described.output.adapterVersion },
    changed,
    unknown: selection.unknown,
    groups,
  });
  return { outcome: 'planned', basePlan: plan, selection };
}
