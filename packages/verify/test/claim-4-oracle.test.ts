// Counter-test of impact selection, claim 4, with claim 8 at the test-graph boundary and the graph
// cache. Every expected value below was written by hand from the requirements (REQ-VERIFY-002,
// -003, -005), records 0004, 0005 and 0011, the design notes and the contract text of this
// package's README ("Planning a change", "Test graph", "Graph cache"), never from the
// implementation. Types are derived from the exported signatures only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  canonicalJson,
  graphCacheEntryName,
  graphFor,
  mandatoryGroups,
  planChange,
  readTestGraph,
  selectImpact,
  TestGraphRefusal,
  testGraphText,
  VerifyRefusal,
} from '../src/index.ts';

type ChangePlanInput = Parameters<typeof planChange>[0];
type ChangePlan = Awaited<ReturnType<typeof planChange>>;
type ImpactInput = Parameters<typeof selectImpact>[0];
type GraphRequest = Parameters<typeof graphFor>[0];
type GraphLookup = Awaited<ReturnType<typeof graphFor>>;
type GraphKey = GraphRequest['key'];
type GraphCache = NonNullable<GraphRequest['cache']>;
type Source = GraphRequest['source'];
type Graph = ReturnType<typeof readTestGraph>;
type GraphModule = Graph['modules'][number];
type Contract = Extract<ImpactInput['contract'], { schemaVersion: 1 }>;
type Adapter = ChangePlanInput['adapter'];
type Policy = ChangePlanInput['configuration']['unknownPolicy'];
type DescribeResult = Awaited<ReturnType<Adapter['describe']>>;
type AffectedResult = ImpactInput['affected'];
type StepsResult = Awaited<ReturnType<Adapter['steps']>>;
type StepsRequest = Parameters<Adapter['steps']>[0];
type StepDraft = Extract<DescribeResult, { outcome: 'answered' }>['output']['fixed'][number];
type StepEntry = Extract<StepsResult, { outcome: 'answered' }>['output']['steps'][number];
type BasePlan = Extract<ChangePlan, { outcome: 'planned' }>['basePlan'];
type GroupList = readonly { readonly group: string; readonly members: readonly string[] }[];

// ---------------------------------------------------------------------------------------------
// Independent helpers: canonical text as the README defines it (keys sorted by UTF-16 code units,
// arrays in order, no white space, strings as JSON.stringify writes them).
// ---------------------------------------------------------------------------------------------
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canon(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const sha256 = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;
const byPath = (a: GraphModule, b: GraphModule) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const BASE = 'c'.repeat(40);
const TREE = 'a'.repeat(40);
const OTHER_TREE = 'd'.repeat(40);
const CONFIG = '4'.repeat(64);
const PROFILE = '5'.repeat(64);

// ---------------------------------------------------------------------------------------------
// The invented project. `build/gen.js` is a built file: a module of the graph, not a tree path.
// ---------------------------------------------------------------------------------------------
const SHARED = 'src/shared.ts';
const T = {
  a: 'test/a.test.ts',
  b: 'test/b.test.ts',
  c: 'test/c.test.ts',
  crit: 'test/crit.test.ts',
  cyc: 'test/cyc.test.ts',
  db: 'test/db.test.ts',
  dbx: 'test/dbx.test.ts',
  direct: 'test/direct.test.ts',
  dyn: 'test/dyn.test.ts',
  gen: 'test/gen.test.ts',
  lone: 'test/lone.test.ts',
  open: 'test/open.test.ts',
  unknown: 'test/unknown.test.ts',
} as const;
const mod = (path: string, imports: string[] = [], open = false): GraphModule => ({
  path,
  imports,
  open,
});
const WORLD_MODULES: GraphModule[] = [
  mod('build/gen.js'),
  mod('src/a.ts', ['src/mid.ts']),
  mod('src/b.ts'),
  mod('src/c.ts'),
  mod('src/cyc1.ts', ['src/cyc2.ts']),
  mod('src/cyc2.ts', ['src/cyc1.ts']),
  mod('src/dyn.ts', [], true),
  mod('src/mid.ts', ['src/settings.ts', SHARED]),
  mod('src/orphan.ts'),
  mod('src/settings.ts'),
  mod(SHARED),
  mod('src/unused.ts', ['src/orphan.ts']),
  mod(T.a, ['src/a.ts']),
  mod(T.b, ['src/b.ts']),
  mod(T.c, ['src/c.ts']),
  mod(T.crit, ['src/b.ts']),
  mod(T.cyc, ['src/cyc1.ts']),
  mod(T.db, [SHARED]),
  mod(T.dbx, ['src/b.ts']),
  mod(T.direct, [SHARED]),
  mod(T.dyn, ['src/dyn.ts']),
  mod(T.gen, ['build/gen.js']),
  mod(T.lone, ['src/b.ts']),
  mod(T.open, [], true),
];
const WORLD_TESTS = [
  T.a,
  T.b,
  T.c,
  T.crit,
  T.cyc,
  T.db,
  T.dbx,
  T.direct,
  T.dyn,
  T.gen,
  T.lone,
  T.open,
];
function graphOf(
  modules: readonly GraphModule[],
  tests: readonly string[],
  options: {
    configuration?: readonly string[];
    tree?: string;
    runner?: string;
    runnerVersion?: number;
  } = {},
): Graph {
  return {
    schemaVersion: 1,
    kind: 'test-graph',
    tree: options.tree ?? TREE,
    runner: options.runner ?? 'node',
    runnerVersion: options.runnerVersion ?? 1,
    tests: [...tests].sort(),
    modules: [...modules].sort(byPath),
    configuration: [...(options.configuration ?? [])].sort(),
  };
}
// `src/settings.ts` is a configuration path of the runner and also a module test/a.test.ts reaches.
const WORLD_CONFIGURATION = ['package.json', 'src/settings.ts'];
const WORLD_GRAPH = graphOf(WORLD_MODULES, WORLD_TESTS, { configuration: WORLD_CONFIGURATION });
const TREE_PATHS = [
  'docs/readme.md',
  'package.json',
  'src/a.ts',
  'src/b.ts',
  'src/c.ts',
  'src/cyc1.ts',
  'src/cyc2.ts',
  'src/dyn.ts',
  'src/mid.ts',
  'src/orphan.ts',
  'src/settings.ts',
  SHARED,
  'src/unused.ts',
  ...Object.values(T),
  'tools/gen.sh',
].sort();

const CONTRACT: Contract = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'M9.1',
  scope: 'repository',
  risks: ['db-risk'],
  criteria: [{ id: 'crit-one', tests: [T.crit] }],
  protective: true,
};
const contractWith = (changes: Partial<Contract>): Contract => ({ ...CONTRACT, ...changes });

const CORE_CHANGED = [SHARED, T.c];
const UNIT_ALL = [T.a, T.b, T.c, T.crit, T.dyn, T.gen, T.open, T.unknown];
const UNIT_SELECTED = [T.a, T.c, T.crit, T.dyn, T.gen, T.open, T.unknown];
const GROUPS_CORE: GroupList = [
  { group: 'cycles', members: [T.cyc, T.direct] },
  { group: 'db', members: [T.db, T.dbx] },
  { group: 'unit', members: UNIT_ALL },
];
const WHOLE_CORE: [string, string[]][] = [
  ['cycles', [T.cyc, T.direct]],
  ['db', [T.db, T.dbx]],
  ['unit', UNIT_ALL],
];
// The broad run (planChange step 7): `affected` of every tree path names the whole suite, here
// with a group the change's answer did not name.
const BROAD_WHOLE: [string, string[]][] = [
  ['cycles', [T.cyc, T.direct]],
  ['db', [T.db, T.dbx]],
  ['lonely', [T.lone]],
  ['unit', UNIT_ALL],
];
const BROAD_GROUPS: GroupList = BROAD_WHOLE.map(([group, members]) => ({ group, members }));

function affectedAnswer(groups: GroupList, unknown: string[] = []): AffectedResult {
  const tests = [...new Set(groups.flatMap((group) => group.members))]
    .sort()
    .map((path) => ({ path, testKind: 'unit' }));
  return { outcome: 'answered', output: { tests, groups, unknown } };
}
const BROAD_ANSWER = affectedAnswer(BROAD_GROUPS, ['tools/gen.sh']);
const foundLookup = (graph: Graph = WORLD_GRAPH): GraphLookup => ({
  outcome: 'found',
  graph,
  origin: 'produced',
});

function selected(
  selection: 'complete' | 'unknown',
  reason: null | 'unmapped' | 'graph_failed',
  unknown: string[],
  groups: [string, string[]][],
  narrowed: string[],
  whole: string[],
) {
  return {
    outcome: 'selected',
    selection,
    reason,
    unknown,
    groups: groups.map(([group, members]) => ({ group, members })),
    narrowed,
    whole,
  };
}
const blocked = (
  reason: 'adapter_refused' | 'selection_unknown' | 'uncovered',
  unknown: string[],
  tests: string[] = [],
) => ({ outcome: 'blocked', reason, unknown, tests });

const RUNNERS: ReadonlyMap<string, string | null> = new Map([
  ['cycles', 'node'],
  ['db', 'node'],
  ['lonely', 'node'],
  ['reach', 'node'],
  ['unit', 'node'],
  ['web', 'vitest'],
]);
const runnersWith = (group: string, runner: string | null | undefined) => {
  const map = new Map(RUNNERS);
  if (runner === undefined) map.delete(group);
  else map.set(group, runner);
  return map;
};
function impact(changes: Partial<ImpactInput> = {}): ImpactInput {
  return {
    changed: CORE_CHANGED,
    treePaths: TREE_PATHS,
    affected: affectedAnswer(GROUPS_CORE),
    graphs: [foundLookup()],
    contract: CONTRACT,
    whole: ['db'],
    runners: RUNNERS,
    ...changes,
  };
}

// ---------------------------------------------------------------------------------------------
// Stub stack adapter: hand-written answers, every call recorded.
// ---------------------------------------------------------------------------------------------
const qualified = { outcome: 'qualified', reason: null } as const;
const needs = { window: false, capture: false } as const;
const GROUP_RISKS: Readonly<Record<string, readonly string[]>> = {
  db: ['db-risk'],
  cycles: ['other-risk'],
};
function testDraft(
  label: string,
  members: readonly string[],
  risks: readonly string[] = [],
  runner = 'node',
) {
  const draft: StepDraft = {
    label,
    class: 'test',
    testKind: 'unit',
    runner,
    members: [...members],
    command: { tool: 'node', args: ['--test'], cwd: '.' },
    inputs: 'repository',
    outputs: [],
    resources: [],
    needs,
    fixed: false,
    risks: [...risks],
    criteria: [],
  };
  return draft;
}
function staticDraft(label: string, tool: string, fixed: boolean): StepDraft {
  return {
    label,
    class: 'static',
    testKind: null,
    runner: null,
    members: [],
    command: { tool, args: ['.'], cwd: '.' },
    inputs: 'repository',
    outputs: [],
    resources: [],
    needs,
    fixed,
    risks: [],
    criteria: [],
  };
}
const TYPECHECK = staticDraft('typecheck', 'tsc', true);
const entry = (group: string, step: StepDraft): StepEntry => ({
  group,
  step,
  qualification: qualified,
  listing: null,
  report: step.class === 'test' ? { path: `reports/${step.label}.xml`, stdout: true } : null,
});
function describeAnswer(fixed: StepDraft[] = [TYPECHECK]): DescribeResult {
  return {
    outcome: 'answered',
    output: {
      adapter: 'toy-stack',
      adapterVersion: 3,
      pathClasses: ['source', 'test'],
      testKinds: ['unit'],
      runners: [
        { runner: 'node', runnerVersion: 1 },
        { runner: 'vitest', runnerVersion: 2 },
      ],
      riskClasses: ['db-risk', 'other-risk'],
      fixed,
    },
  };
}
/** One test step per requested group, labelled `<group>-s<n>` for the n-th `steps` call. */
function defaultSteps(groups: StepsRequest, call: number): StepsResult {
  return {
    outcome: 'answered',
    output: {
      steps: groups.map((g) =>
        entry(g.group, testDraft(`${g.group}-s${call}`, g.members, GROUP_RISKS[g.group] ?? [])),
      ),
    },
  };
}
interface Call {
  readonly op: string;
  readonly arg: unknown;
}
/** `affected` answers `affected` first and `broad` (default: the whole suite) on any later call. */
function stubAdapter(options: {
  describe?: DescribeResult;
  affected: AffectedResult;
  broad?: AffectedResult;
  steps?: (groups: StepsRequest, call: number) => StepsResult;
}) {
  const calls: Call[] = [];
  let stepsCalls = 0;
  let affectedCalls = 0;
  const refused = { outcome: 'refused', reason: 'unsupported_operation' } as const;
  const adapter: Adapter = {
    describe: async () => {
      calls.push({ op: 'describe', arg: null });
      return options.describe ?? describeAnswer();
    },
    layout: async (paths) => {
      calls.push({ op: 'layout', arg: [...paths] });
      return refused;
    },
    affected: async (changed) => {
      affectedCalls += 1;
      calls.push({ op: 'affected', arg: [...changed] });
      return affectedCalls === 1 ? options.affected : (options.broad ?? BROAD_ANSWER);
    },
    steps: async (groups) => {
      stepsCalls += 1;
      const arg = groups
        .map((g) => ({ group: g.group, members: [...g.members] }))
        .sort((x, y) => (x.group < y.group ? -1 : 1));
      calls.push({ op: 'steps', arg });
      return (options.steps ?? defaultSteps)(groups, stepsCalls);
    },
    inventory: async () => {
      calls.push({ op: 'inventory', arg: null });
      return refused;
    },
    evidence: async () => {
      calls.push({ op: 'evidence', arg: null });
      return refused;
    },
  };
  return { adapter, calls };
}
const describeCall: Call = { op: 'describe', arg: null };
const affectedCall = (changed: string[]): Call => ({ op: 'affected', arg: changed });
const stepsCall = (groups: [string, string[]][]): Call => ({
  op: 'steps',
  arg: groups.map(([group, members]) => ({ group, members })),
});

// Graph sources.
function graphSource(text: (tree: string) => string, runner = 'node', runnerVersion = 1) {
  const asked: string[] = [];
  const source: Source = {
    runner,
    runnerVersion,
    produce: async (tree) => {
      asked.push(tree);
      return text(tree);
    },
  };
  return { source, asked };
}
function rejectingSource(runner = 'node', runnerVersion = 1) {
  const asked: string[] = [];
  const source: Source = {
    runner,
    runnerVersion,
    produce: async (tree) => {
      asked.push(tree);
      throw new Error('no graph for this tree');
    },
  };
  return { source, asked };
}
function throwingSource(runner = 'node', runnerVersion = 1) {
  const asked: string[] = [];
  const source: Source = {
    runner,
    runnerVersion,
    produce(tree: string): Promise<string> {
      asked.push(tree);
      throw new Error('synchronous failure');
    },
  };
  return { source, asked };
}
const worldSource = () => graphSource(() => canon(WORLD_GRAPH));

function changeInput(options: {
  adapter: Adapter;
  changed: string[];
  sources: Source[];
  cache?: GraphCache | null;
  policy?: Policy;
  contract?: Contract;
}): ChangePlanInput {
  return {
    adapter: options.adapter,
    base: BASE,
    tree: TREE,
    treePaths: TREE_PATHS,
    changed: options.changed,
    configuration: { digest: CONFIG, unknownPolicy: options.policy ?? 'broad' },
    profile: PROFILE,
    contract: options.contract ?? CONTRACT,
    graphs: { sources: options.sources, cache: options.cache ?? null },
  };
}
function planned(result: ChangePlan) {
  if (result.outcome !== 'planned') assert.fail(`expected planned, got ${JSON.stringify(result)}`);
  return result;
}
/** Groups of a base plan as `group`, `fixed` and the sorted labels of their steps. */
function planShape(plan: BasePlan) {
  const labels = new Map(plan.steps.map((step) => [step.id, step.label]));
  return plan.groups.map((g) => ({
    group: g.group,
    fixed: g.fixed,
    steps: g.steps.map((id) => labels.get(id) ?? `missing-${id}`).sort(),
  }));
}
const shape = (group: string, fixed: boolean, steps: string[]) => ({ group, fixed, steps });
function stepNamed(plan: BasePlan, label: string) {
  const step = plan.steps.find((s) => s.label === label);
  if (step === undefined) assert.fail(`no step ${label} in the base plan`);
  return step;
}
const mandatory = (plan: BasePlan, contract: Contract = CONTRACT) =>
  [...mandatoryGroups(plan, contract).entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1));
function planHead(plan: BasePlan) {
  return {
    schemaVersion: plan.schemaVersion,
    kind: plan.kind,
    base: plan.base,
    configuration: plan.configuration,
    adapter: plain(plan.adapter),
    changed: plain(plan.changed),
    unknown: plain(plan.unknown),
    selection: plan.selection,
    unknownPolicy: plan.unknownPolicy,
  };
}
const head = (changed: string[], unknown: string[], selection: string, policy = 'broad') => ({
  schemaVersion: 1,
  kind: 'base-plan',
  base: BASE,
  configuration: CONFIG,
  adapter: { name: 'toy-stack', version: 3 },
  changed,
  unknown,
  selection,
  unknownPolicy: policy,
});

// Temporary folders, removed after the file.
const tmpRoot = mkdtempSync(join(tmpdir(), 'temrax-claim4-oracle-'));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
let areas = 0;
function area() {
  areas += 1;
  const root = join(tmpRoot, `area-${areas}`);
  const folder = join(root, 'cache');
  const candidate = join(root, 'candidate');
  mkdirSync(folder, { recursive: true });
  mkdirSync(candidate, { recursive: true });
  const cache: GraphCache = { folder, candidate };
  return { root, folder, candidate, cache };
}
const KEY: GraphKey = {
  tree: TREE,
  runner: { runner: 'node', runnerVersion: 1 },
  adapter: { name: 'toy-stack', version: 3 },
  configuration: CONFIG,
  profile: PROFILE,
};
const entryName = (key: GraphKey) => `${sha256(canon(key))}.json`;
/** A cache entry: the record with `digest`, the SHA-256 of the graph's canonical text. */
const entryRecord = (key: unknown, graph: unknown) => ({
  schemaVersion: 1,
  kind: 'test-graph-cache',
  key,
  graph,
  digest: sha256(canon(graph)),
});
const entryText = (key: unknown, graph: unknown) => canon(entryRecord(key, graph));

function smallGraph(tag: string, tree = TREE, runner = 'node', runnerVersion = 1): Graph {
  return graphOf(
    [mod(`src/${tag}.ts`), mod('test/small.test.ts', [`src/${tag}.ts`])],
    ['test/small.test.ts'],
    { tree, runner, runnerVersion },
  );
}
function expectFound(lookup: GraphLookup, origin: 'cache' | 'produced', graph: Graph) {
  assert.deepEqual(plain(lookup), { outcome: 'found', graph: plain(graph), origin });
}
async function rejectsWith(run: () => Promise<unknown>, code: string) {
  try {
    await run();
  } catch (error) {
    assert.ok(
      error instanceof VerifyRefusal,
      `expected VerifyRefusal ${code}, got ${String(error)}`,
    );
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected VerifyRefusal ${code}, got a result`);
}
function graphRefusal(text: string): string {
  try {
    readTestGraph(text);
  } catch (error) {
    if (error instanceof TestGraphRefusal) return error.code;
    return `other error: ${String(error)}`;
  }
  return 'read';
}
function linkPossible(kind: 'file' | 'junction'): boolean {
  const probe = join(tmpRoot, `link-probe-${kind}`);
  const target = join(tmpRoot, kind === 'file' ? 'link-probe-target.txt' : 'link-probe-dir');
  try {
    if (kind === 'file') writeFileSync(target, 'x');
    else mkdirSync(target, { recursive: true });
    symlinkSync(target, probe, kind);
    rmSync(probe, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// =============================================================================================
// 1. Claim 4 core: selectImpact narrows by reachability and keeps the mandatory members.
// =============================================================================================
describe('claim 4 core selection (selectImpact)', () => {
  test('a shared module changed: tests reaching it run, the rest of a narrowed group is dropped', () => {
    // unit: a reaches shared through src/a.ts -> src/mid.ts; c changed itself; crit is a criterion
    // test; dyn reaches the open src/dyn.ts; gen reaches build/gen.js (no tree path); open is
    // itself open; unknown is no test of the graph. b reaches nothing changed: dropped.
    // cycles: direct imports shared; cyc only loops through cyc1/cyc2: dropped.
    // db is whole: both members stay although dbx reaches nothing changed.
    assert.deepEqual(
      plain(selectImpact(impact())),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', UNIT_SELECTED],
        ],
        ['cycles', 'unit'],
        ['db'],
      ),
    );
  });

  test('twins: each keep-rule removed drops exactly its member', () => {
    // Twin of "reaches a module that is not one of the tree's paths": build/gen.js in the tree.
    const withBuilt = selectImpact(impact({ treePaths: [...TREE_PATHS, 'build/gen.js'].sort() }));
    // Twin of "reaches an open module": src/dyn.ts and test/open.test.ts closed.
    const closed = WORLD_MODULES.map((m) => (m.open ? mod(m.path, [...m.imports], false) : m));
    const withClosed = selectImpact(
      impact({ graphs: [foundLookup(graphOf(closed, WORLD_TESTS))] }),
    );
    // Twin of "a criterion test": no criteria.
    const noCriteria = selectImpact(impact({ contract: contractWith({ criteria: [] }) }));
    // Twin of "not a test of any graph": test/unknown.test.ts known to the graph, importing src/b.ts.
    const known = graphOf(
      [...WORLD_MODULES, mod(T.unknown, ['src/b.ts'])],
      [...WORLD_TESTS, T.unknown],
    );
    const withKnown = selectImpact(impact({ graphs: [foundLookup(known)] }));
    const unitOf = (result: unknown) =>
      (plain(result) as { groups: { group: string; members: string[] }[] }).groups.find(
        (g) => g.group === 'unit',
      )?.members;
    assert.deepEqual(unitOf(withBuilt), [T.a, T.c, T.crit, T.dyn, T.open, T.unknown]);
    assert.deepEqual(unitOf(withClosed), [T.a, T.c, T.crit, T.gen, T.unknown]);
    assert.deepEqual(unitOf(noCriteria), [T.a, T.c, T.dyn, T.gen, T.open, T.unknown]);
    assert.deepEqual(unitOf(withKnown), [T.a, T.c, T.crit, T.dyn, T.gen, T.open]);
  });

  test('groups in `whole` are never narrowed', () => {
    assert.deepEqual(
      plain(selectImpact(impact({ whole: ['db', 'unit'] }))),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', UNIT_ALL],
        ],
        ['cycles'],
        ['db', 'unit'],
      ),
    );
  });

  // OPEN READING, resolved in the contract: the oracle first expected `narrowed` to name only
  // planned groups; the implementation lists the dropped group `lonely` too. The README now states
  // that `narrowed` names every group that lost a member, a group narrowed to no member included
  // (it is not planned). Only the `narrowed` list of this case changed; groups and whole did not.
  test('a narrowed group with no member left is not planned, and is named in narrowed', () => {
    const groups: GroupList = [...GROUPS_CORE, { group: 'lonely', members: [T.lone] }];
    const result = plain(selectImpact(impact({ affected: affectedAnswer(groups) })));
    assert.deepEqual(
      result,
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', UNIT_SELECTED],
        ],
        ['cycles', 'lonely', 'unit'],
        ['db'],
      ),
    );
  });

  test('a group that loses no member counts as whole', () => {
    const groups: GroupList = [...GROUPS_CORE, { group: 'reach', members: [T.a, T.direct] }];
    assert.deepEqual(
      plain(selectImpact(impact({ affected: affectedAnswer(groups) }))),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['reach', [T.a, T.direct]],
          ['unit', UNIT_SELECTED],
        ],
        ['cycles', 'unit'],
        ['db', 'reach'],
      ),
    );
  });
});

// =============================================================================================
// Contract update: each group is narrowed only by the graphs of its own runner.
// =============================================================================================
describe('narrowing per runner (selectImpact)', () => {
  const web = graphOf(
    [mod('web/v.test.ts'), mod('web/w.test.ts', ['web/w.ts']), mod('web/w.ts')],
    ['web/v.test.ts', 'web/w.test.ts'],
    { runner: 'vitest', runnerVersion: 2 },
  );
  const webGroups: GroupList = [
    ...GROUPS_CORE,
    { group: 'web', members: ['web/v.test.ts', 'web/w.test.ts', 'web/x.test.ts'] },
  ];
  const webTree = [
    ...TREE_PATHS,
    'web/v.test.ts',
    'web/w.test.ts',
    'web/w.ts',
    'web/x.test.ts',
  ].sort();
  const withWeb = (changed: string[]) =>
    plain(
      selectImpact(
        impact({
          changed,
          affected: affectedAnswer(webGroups),
          graphs: [foundLookup(), foundLookup(web)],
          treePaths: webTree,
        }),
      ),
    );
  test('a node change narrows the node groups; the vitest group stays whole (its graph does not reach it)', () => {
    assert.deepEqual(
      withWeb(CORE_CHANGED),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', UNIT_SELECTED],
          ['web', ['web/v.test.ts', 'web/w.test.ts', 'web/x.test.ts']],
        ],
        ['cycles', 'unit'],
        ['db', 'web'],
      ),
    );
  });
  test('a vitest change narrows only the vitest group', () => {
    assert.deepEqual(
      withWeb(['web/w.ts']),
      selected(
        'complete',
        null,
        [],
        [...WHOLE_CORE, ['web', ['web/w.test.ts', 'web/x.test.ts']]],
        ['web'],
        ['cycles', 'db', 'unit'],
      ),
    );
  });
  test('a test named only by a graph of another runner is no test of the group runner: kept', () => {
    const other = graphOf([mod(T.unknown)], [T.unknown], { runner: 'vitest', runnerVersion: 2 });
    assert.deepEqual(
      plain(selectImpact(impact({ graphs: [foundLookup(), foundLookup(other)] }))),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', UNIT_SELECTED],
        ],
        ['cycles', 'unit'],
        ['db'],
      ),
    );
  });
  const unitWhole = selected(
    'complete',
    null,
    [],
    [
      ['cycles', [T.direct]],
      ['db', [T.db, T.dbx]],
      ['unit', UNIT_ALL],
    ],
    ['cycles'],
    ['db', 'unit'],
  );
  for (const [name, runner] of [
    ['runner null', null],
    ['not named in runners', undefined],
    ['a runner without a found graph (vitest)', 'vitest'],
  ] as const) {
    test(`a group whose runner is ${name} is never narrowed`, () => {
      assert.deepEqual(
        plain(selectImpact(impact({ runners: runnersWith('unit', runner) }))),
        unitWhole,
      );
    });
  }
  test('no changed path: nothing is narrowed', () => {
    assert.deepEqual(
      plain(selectImpact(impact({ changed: [] }))),
      selected('complete', null, [], WHOLE_CORE, [], ['cycles', 'db', 'unit']),
    );
  });
  for (const changed of [['src/settings.ts'], ['package.json'], ['package.json', SHARED]]) {
    test(`a changed configuration path of the runner (${changed.join(', ')}) narrows nothing`, () => {
      assert.deepEqual(
        plain(selectImpact(impact({ changed }))),
        selected('complete', null, [], WHOLE_CORE, [], ['cycles', 'db', 'unit']),
      );
    });
  }
  test('twin: the same module, not a configuration path, narrows', () => {
    const graph = graphOf(WORLD_MODULES, WORLD_TESTS, { configuration: ['package.json'] });
    assert.deepEqual(
      plain(
        selectImpact(
          impact({
            changed: ['src/settings.ts'],
            graphs: [foundLookup(graph)],
            whole: ['cycles', 'db'],
          }),
        ),
      ),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.cyc, T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', [T.a, T.crit, T.dyn, T.gen, T.open, T.unknown]],
        ],
        ['unit'],
        ['cycles', 'db'],
      ),
    );
  });
});

// =============================================================================================
// 2. A changed path no graph knows: nothing narrowed, selection still complete.
// =============================================================================================
describe('changed path unknown to every graph (selectImpact)', () => {
  const allWhole = selected('complete', null, [], WHOLE_CORE, [], ['cycles', 'db', 'unit']);
  test('a changed documentation file next to the shared module narrows nothing', () => {
    assert.deepEqual(
      plain(selectImpact(impact({ changed: ['docs/readme.md', SHARED] }))),
      allWhole,
    );
  });
  test('a deleted module (in neither tree nor graph) narrows nothing', () => {
    assert.deepEqual(
      plain(selectImpact(impact({ changed: [SHARED, 'src/removed.ts'] }))),
      allWhole,
    );
  });
  test('no graph sources at all: tier 1 plans every group whole', () => {
    assert.deepEqual(plain(selectImpact(impact({ graphs: [] }))), allWhole);
  });
  // Contract update: a module of the graph that no test reaches narrows nothing either.
  for (const changed of [['src/orphan.ts'], ['src/unused.ts'], ['src/orphan.ts', SHARED]]) {
    test(`a changed module no test reaches (${changed.join(', ')}) narrows nothing`, () => {
      assert.deepEqual(plain(selectImpact(impact({ changed }))), allWhole);
    });
  }
  test('twin: a changed module a test reaches narrows', () => {
    assert.deepEqual(
      plain(selectImpact(impact({ changed: [SHARED] }))),
      selected(
        'complete',
        null,
        [],
        [
          ['cycles', [T.direct]],
          ['db', [T.db, T.dbx]],
          ['unit', [T.a, T.crit, T.dyn, T.gen, T.open, T.unknown]],
        ],
        ['cycles', 'unit'],
        ['db'],
      ),
    );
  });
});

// =============================================================================================
// 3. Unmapped path (affected `unknown`), 4. graph failed, 5. adapter refused, 6. blocked rules.
// =============================================================================================
describe('selection failures (selectImpact)', () => {
  const unmappedChanged = [SHARED, 'tools/gen.sh'];
  test('unmapped path: unknown, reason unmapped, those paths unknown, every group whole', () => {
    const result = selectImpact(
      impact({
        changed: unmappedChanged,
        affected: affectedAnswer(GROUPS_CORE, ['tools/gen.sh']),
      }),
    );
    assert.deepEqual(
      plain(result),
      selected('unknown', 'unmapped', ['tools/gen.sh'], WHOLE_CORE, [], ['cycles', 'db', 'unit']),
    );
  });
  test('twin: the same graphs with a mapped change narrow (complete)', () => {
    const result = plain(selectImpact(impact())) as { selection: string; narrowed: string[] };
    assert.equal(result.selection, 'complete');
    assert.deepEqual(result.narrowed, ['cycles', 'unit']);
  });
  test('rule order: unmapped beats a failed graph and names only the unmapped paths', () => {
    const result = selectImpact(
      impact({
        changed: unmappedChanged,
        affected: affectedAnswer(GROUPS_CORE, ['tools/gen.sh']),
        graphs: [foundLookup(), { outcome: 'failed', reason: 'producer_failed' }],
      }),
    );
    assert.deepEqual(
      plain(result),
      selected('unknown', 'unmapped', ['tools/gen.sh'], WHOLE_CORE, [], ['cycles', 'db', 'unit']),
    );
  });

  for (const reason of [
    'producer_failed',
    'foreign_graph',
    'invalid_json',
    'invalid_document',
    'unsupported_version',
  ] as const) {
    test(`a graph lookup failed (${reason}) beside a found one: unknown, graph_failed, every changed path unknown`, () => {
      const result = selectImpact(
        impact({ graphs: [foundLookup(), { outcome: 'failed', reason }] }),
      );
      assert.deepEqual(
        plain(result),
        selected('unknown', 'graph_failed', CORE_CHANGED, WHOLE_CORE, [], ['cycles', 'db', 'unit']),
      );
    });
  }

  for (const affected of [
    { outcome: 'refused', reason: 'tool_failed' },
    { outcome: 'refused', reason: 'unavailable' },
    { outcome: 'invalid', reason: 'invalid_document' },
    { outcome: 'invalid', reason: 'transport_failed' },
  ] as const) {
    test(`affected ${affected.outcome} (${affected.reason}): blocked adapter_refused, every changed path unknown`, () => {
      assert.deepEqual(
        plain(selectImpact(impact({ affected }))),
        blocked('adapter_refused', CORE_CHANGED),
      );
    });
  }
  test('rule order: a refused adapter beats an uncovered criterion test', () => {
    const contract = contractWith({ criteria: [{ id: 'gone', tests: ['test/zeta.test.ts'] }] });
    assert.deepEqual(
      plain(
        selectImpact(impact({ affected: { outcome: 'refused', reason: 'tool_failed' }, contract })),
      ),
      blocked('adapter_refused', CORE_CHANGED),
    );
  });

  test('a criterion test no group holds: blocked uncovered with the tests, sorted and once', () => {
    const contract = contractWith({
      criteria: [
        { id: 'crit-one', tests: [T.crit, 'test/zeta.test.ts'] },
        { id: 'crit-two', tests: ['test/alpha.test.ts', 'test/zeta.test.ts'] },
      ],
    });
    assert.deepEqual(
      plain(selectImpact(impact({ contract }))),
      blocked('uncovered', [], ['test/alpha.test.ts', 'test/zeta.test.ts']),
    );
  });
  test('rule order: uncovered beats unmapped and an empty answer', () => {
    const contract = contractWith({ criteria: [{ id: 'gone', tests: ['test/zeta.test.ts'] }] });
    assert.deepEqual(
      plain(
        selectImpact(
          impact({
            contract,
            changed: unmappedChanged,
            affected: affectedAnswer([], ['tools/gen.sh']),
          }),
        ),
      ),
      blocked('uncovered', [], ['test/zeta.test.ts']),
    );
  });
  test('twin: every criterion test in a group selects', () => {
    assert.equal((plain(selectImpact(impact())) as { outcome: string }).outcome, 'selected');
  });

  test('unknown selection (unmapped) with no group: blocked selection_unknown, never empty', () => {
    const contract = contractWith({ criteria: [] });
    assert.deepEqual(
      plain(
        selectImpact(
          impact({
            contract,
            changed: ['tools/gen.sh'],
            affected: affectedAnswer([], ['tools/gen.sh']),
          }),
        ),
      ),
      blocked('selection_unknown', ['tools/gen.sh']),
    );
  });
  test('unknown selection (graph failed) with no group: blocked selection_unknown with every changed path', () => {
    const contract = contractWith({ criteria: [] });
    assert.deepEqual(
      plain(
        selectImpact(
          impact({
            contract,
            affected: affectedAnswer([]),
            graphs: [{ outcome: 'failed', reason: 'producer_failed' }],
          }),
        ),
      ),
      blocked('selection_unknown', CORE_CHANGED),
    );
  });
  test('twin: the same unknown selection with a group selects whole', () => {
    const contract = contractWith({ criteria: [] });
    const groups: GroupList = [{ group: 'unit', members: UNIT_ALL }];
    assert.deepEqual(
      plain(
        selectImpact(
          impact({
            contract,
            changed: ['tools/gen.sh'],
            affected: affectedAnswer(groups, ['tools/gen.sh']),
          }),
        ),
      ),
      selected('unknown', 'unmapped', ['tools/gen.sh'], [['unit', UNIT_ALL]], [], ['unit']),
    );
  });
});

// =============================================================================================
// planChange: the adapter calls, the graph lookups and the base plan.
// =============================================================================================
describe('planChange', () => {
  const coreCalls = (second: [string, string[]][] | null): Call[] => [
    describeCall,
    affectedCall(CORE_CHANGED),
    stepsCall(WHOLE_CORE),
    ...(second === null ? [] : [stepsCall(second)]),
  ];

  test('claim 4 core: narrowed groups re-planned with their selected members; fixed and risk groups whole', async () => {
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = worldSource();
    const result = planned(
      await planChange(changeInput({ adapter, changed: CORE_CHANGED, sources: [graph.source] })),
    );
    assert.deepEqual(
      calls,
      coreCalls([
        ['cycles', [T.direct]],
        ['unit', UNIT_SELECTED],
      ]),
    );
    assert.deepEqual(graph.asked, [TREE]);
    assert.deepEqual(planHead(result.basePlan), head(CORE_CHANGED, [], 'complete'));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s2']),
    ]);
    assert.deepEqual(stepNamed(result.basePlan, 'unit-s2').members, UNIT_SELECTED);
    assert.deepEqual(stepNamed(result.basePlan, 'cycles-s2').members, [T.direct]);
    assert.deepEqual(stepNamed(result.basePlan, 'db-s1').members, [T.db, T.dbx]);
    assert.equal(stepNamed(result.basePlan, 'typecheck').fixed, true);
    assert.deepEqual(mandatory(result.basePlan), [
      ['db', 'risk'],
      ['fixed', 'fixed'],
    ]);
    const selection = plain(result.selection) as { selection: string; reason: unknown };
    assert.equal(selection.selection, 'complete');
    assert.equal(selection.reason, null);
  });

  test('risk twin: a risk class the contract head does not name lets the group narrow', async () => {
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const contract = contractWith({ risks: [] });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source], contract }),
      ),
    );
    assert.deepEqual(
      calls,
      coreCalls([
        ['cycles', [T.direct]],
        ['db', [T.db]],
        ['unit', UNIT_SELECTED],
      ]),
    );
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s2']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s2']),
    ]);
    assert.deepEqual(mandatory(result.basePlan, contract), [['fixed', 'fixed']]);
  });

  test('a group holding a fixed step stays whole and is fixed', async () => {
    const lint = staticDraft('unit-lint', 'eslint', true);
    const { adapter, calls } = stubAdapter({
      affected: affectedAnswer(GROUPS_CORE),
      steps: (groups, call) => {
        const answer = defaultSteps(groups, call);
        if (answer.outcome !== 'answered' || call !== 1) return answer;
        return {
          outcome: 'answered',
          output: { steps: [...answer.output.steps, entry('unit', lint)] },
        };
      },
    });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
      ),
    );
    assert.deepEqual(calls, coreCalls([['cycles', [T.direct]]]));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', true, ['unit-lint', 'unit-s1']),
    ]);
    assert.deepEqual(mandatory(result.basePlan), [
      ['db', 'risk'],
      ['fixed', 'fixed'],
      ['unit', 'fixed'],
    ]);
  });

  // Contract update: planChange derives each group's runner from the whole `steps` answer.
  test('a group whose test steps name two runners has no runner and stays whole', async () => {
    const second = testDraft('unit-vt', [T.a], [], 'vitest');
    const { adapter, calls } = stubAdapter({
      affected: affectedAnswer(GROUPS_CORE),
      steps: (groups, call) => {
        const answer = defaultSteps(groups, call);
        if (answer.outcome !== 'answered' || call !== 1) return answer;
        return {
          outcome: 'answered',
          output: { steps: [...answer.output.steps, entry('unit', second)] },
        };
      },
    });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
      ),
    );
    assert.deepEqual(calls, coreCalls([['cycles', [T.direct]]]));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s1', 'unit-vt']),
    ]);
  });
  test('a group of another runner than every graph found stays whole', async () => {
    const { adapter, calls } = stubAdapter({
      affected: affectedAnswer(GROUPS_CORE),
      steps: (groups, call) => ({
        outcome: 'answered',
        output: {
          steps: groups.map((g) =>
            entry(
              g.group,
              testDraft(
                `${g.group}-s${call}`,
                g.members,
                GROUP_RISKS[g.group] ?? [],
                g.group === 'unit' ? 'vitest' : 'node',
              ),
            ),
          ),
        },
      }),
    });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
      ),
    );
    assert.deepEqual(calls, coreCalls([['cycles', [T.direct]]]));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s1']),
    ]);
  });
  test("a changed configuration path of the graph's runner plans every group whole", async () => {
    const changed = ['src/settings.ts'];
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const result = planned(
      await planChange(changeInput({ adapter, changed, sources: [worldSource().source] })),
    );
    assert.deepEqual(calls, [describeCall, affectedCall(changed), stepsCall(WHOLE_CORE)]);
    assert.deepEqual(planHead(result.basePlan), head(changed, [], 'complete'));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s1']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s1']),
    ]);
  });

  test("describe's fixed steps form the group `fixed`, marked fixed whatever the answer said", async () => {
    const unmarked = { ...TYPECHECK, fixed: false };
    const { adapter } = stubAdapter({
      describe: describeAnswer([unmarked]),
      affected: affectedAnswer(GROUPS_CORE),
    });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
      ),
    );
    const fixedGroup = planShape(result.basePlan).find((g) => g.group === 'fixed');
    assert.deepEqual(fixedGroup, shape('fixed', true, ['typecheck']));
    assert.equal(stepNamed(result.basePlan, 'typecheck').fixed, true);
  });

  test('a narrowed group with no member left is neither requested again nor planned', async () => {
    const groups: GroupList = [...GROUPS_CORE, { group: 'lonely', members: [T.lone] }];
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(groups) });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
      ),
    );
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s2']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s2']),
    ]);
    assert.deepEqual(
      calls.at(-1),
      stepsCall([
        ['cycles', [T.direct]],
        ['unit', UNIT_SELECTED],
      ]),
    );
  });

  test('a changed path no graph knows: complete, every group whole, no second steps call', async () => {
    const changed = ['docs/readme.md', SHARED];
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = worldSource();
    const result = planned(
      await planChange(changeInput({ adapter, changed, sources: [graph.source] })),
    );
    assert.deepEqual(calls, [describeCall, affectedCall(changed), stepsCall(WHOLE_CORE)]);
    assert.deepEqual(graph.asked, [TREE]);
    assert.deepEqual(planHead(result.basePlan), head(changed, [], 'complete'));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s1']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s1']),
    ]);
  });

  // ---- 3. Unmapped path; the broad run of step 7 ----
  const unmappedChanged = [SHARED, 'tools/gen.sh'];
  const broadCalls = (changed: string[]): Call[] => [
    describeCall,
    affectedCall(changed),
    stepsCall(WHOLE_CORE),
    affectedCall(TREE_PATHS),
    stepsCall(BROAD_WHOLE),
  ];
  const BROAD_SHAPE = [
    shape('cycles', false, ['cycles-s2']),
    shape('db', false, ['db-s2']),
    shape('fixed', true, ['typecheck']),
    shape('lonely', false, ['lonely-s2']),
    shape('unit', false, ['unit-s2']),
  ];
  const BROAD_MANDATORY = [
    ['cycles', 'unknown'],
    ['db', 'risk'],
    ['fixed', 'fixed'],
    ['lonely', 'unknown'],
    ['unit', 'unknown'],
  ];
  for (const policy of ['broad', 'block'] as const) {
    test(`unmapped path under ${policy}: unknown base plan, whole groups, no graph lookup`, async () => {
      const { adapter, calls } = stubAdapter({
        affected: affectedAnswer(GROUPS_CORE, ['tools/gen.sh']),
      });
      const graph = worldSource();
      const space = area();
      const result = planned(
        await planChange(
          changeInput({
            adapter,
            changed: unmappedChanged,
            sources: [graph.source],
            cache: space.cache,
            policy,
          }),
        ),
      );
      assert.deepEqual(calls, broadCalls(unmappedChanged));
      assert.deepEqual(graph.asked, []);
      assert.deepEqual(readdirSync(space.folder), []);
      assert.deepEqual(
        planHead(result.basePlan),
        head(unmappedChanged, ['tools/gen.sh'], 'unknown', policy),
      );
      assert.deepEqual(planShape(result.basePlan), BROAD_SHAPE);
      assert.deepEqual(
        plain(result.selection),
        selected(
          'unknown',
          'unmapped',
          ['tools/gen.sh'],
          BROAD_WHOLE,
          [],
          ['cycles', 'db', 'lonely', 'unit'],
        ),
      );
      if (policy === 'broad') assert.deepEqual(mandatory(result.basePlan), BROAD_MANDATORY);
    });
  }
  test('twin: the same change mapped is complete (tools/gen.sh is no module, so whole groups)', async () => {
    const { adapter } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = worldSource();
    const result = planned(
      await planChange(changeInput({ adapter, changed: unmappedChanged, sources: [graph.source] })),
    );
    assert.deepEqual(graph.asked, [TREE]);
    assert.deepEqual(planHead(result.basePlan), head(unmappedChanged, [], 'complete'));
    assert.deepEqual(mandatory(result.basePlan), [
      ['db', 'risk'],
      ['fixed', 'fixed'],
    ]);
  });

  // ---- 4. A graph lookup failed ----
  const failingSources: [string, () => { source: Source; asked: string[] }][] = [
    ['producer rejects', () => rejectingSource()],
    ['producer throws synchronously', () => throwingSource()],
    ['not JSON', () => graphSource(() => 'not json')],
    ['unknown version', () => graphSource(() => canon({ ...WORLD_GRAPH, schemaVersion: 2 }))],
    ['non-canonical text', () => graphSource(() => JSON.stringify(WORLD_GRAPH, null, 2))],
    ['graph of another tree', () => graphSource(() => canon({ ...WORLD_GRAPH, tree: OTHER_TREE }))],
    [
      'graph of another runner',
      () => graphSource(() => canon({ ...WORLD_GRAPH, runner: 'vitest' })),
    ],
    [
      'graph of another runner version',
      () => graphSource(() => canon({ ...WORLD_GRAPH, runnerVersion: 2 })),
    ],
  ];
  for (const [name, make] of failingSources) {
    test(`graph lookup failed (${name}): unknown, graph_failed, every changed path unknown, whole groups`, async () => {
      const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
      const graph = make();
      const result = planned(
        await planChange(changeInput({ adapter, changed: CORE_CHANGED, sources: [graph.source] })),
      );
      assert.deepEqual(graph.asked, [TREE]);
      assert.deepEqual(calls, broadCalls(CORE_CHANGED));
      assert.deepEqual(planHead(result.basePlan), head(CORE_CHANGED, CORE_CHANGED, 'unknown'));
      assert.deepEqual(planShape(result.basePlan), BROAD_SHAPE);
      assert.deepEqual(
        plain(result.selection),
        selected(
          'unknown',
          'graph_failed',
          CORE_CHANGED,
          BROAD_WHOLE,
          [],
          ['cycles', 'db', 'lonely', 'unit'],
        ),
      );
      assert.deepEqual(mandatory(result.basePlan), BROAD_MANDATORY);
    });
  }

  // ---- Step 7, the broad run: refusals and their twin ----
  const broadRefusals: [string, Parameters<typeof stubAdapter>[0], unknown, number][] = [
    [
      'broad affected refused',
      {
        affected: affectedAnswer(GROUPS_CORE),
        broad: { outcome: 'refused', reason: 'tool_failed' },
      },
      blocked('adapter_refused', CORE_CHANGED),
      1,
    ],
    [
      'broad affected invalid',
      {
        affected: affectedAnswer(GROUPS_CORE),
        broad: { outcome: 'invalid', reason: 'invalid_document' },
      },
      blocked('adapter_refused', CORE_CHANGED),
      1,
    ],
    [
      'broad answer without a group',
      { affected: affectedAnswer(GROUPS_CORE), broad: affectedAnswer([], ['tools/gen.sh']) },
      blocked('selection_unknown', CORE_CHANGED),
      1,
    ],
    [
      "broad answer missing a member of the change's answer",
      {
        affected: affectedAnswer(GROUPS_CORE),
        broad: affectedAnswer(
          BROAD_GROUPS.map((g) =>
            g.group === 'unit' ? { group: 'unit', members: g.members.filter((m) => m !== T.b) } : g,
          ),
        ),
      },
      blocked('adapter_refused', CORE_CHANGED),
      1,
    ],
    [
      'steps of the broad groups refused',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) =>
          call === 1 ? defaultSteps(groups, call) : { outcome: 'refused', reason: 'tool_failed' },
      },
      blocked('adapter_refused', CORE_CHANGED),
      2,
    ],
    [
      'steps of the broad groups dropping a member',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) =>
          defaultSteps(
            call === 1
              ? groups
              : groups.map((g) =>
                  g.group === 'unit'
                    ? { group: 'unit', members: g.members.filter((m) => m !== T.open) }
                    : g,
                ),
            call,
          ),
      },
      blocked('adapter_refused', CORE_CHANGED),
      2,
    ],
  ];
  for (const [name, options, expected, stepsCalls] of broadRefusals) {
    test(`unknown selection (graph failed), ${name}: ${(expected as { reason: string }).reason}`, async () => {
      const { adapter, calls } = stubAdapter(options);
      const result = await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [rejectingSource().source] }),
      );
      assert.deepEqual(plain(result), expected);
      assert.deepEqual(
        calls.filter((c) => c.op === 'affected'),
        [affectedCall(CORE_CHANGED), affectedCall(TREE_PATHS)],
      );
      assert.equal(calls.filter((c) => c.op === 'steps').length, stepsCalls);
    });
  }
  test('broad run of an unmapped change without a group: selection_unknown with the unmapped paths', async () => {
    const { adapter } = stubAdapter({
      affected: affectedAnswer(GROUPS_CORE, ['tools/gen.sh']),
      broad: affectedAnswer([], ['tools/gen.sh']),
    });
    const result = await planChange(
      changeInput({ adapter, changed: unmappedChanged, sources: [worldSource().source] }),
    );
    assert.deepEqual(plain(result), blocked('selection_unknown', ['tools/gen.sh']));
  });
  test('broad run twin: an answer holding every member is planned whole', async () => {
    const { adapter } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [rejectingSource().source] }),
      ),
    );
    assert.deepEqual(planShape(result.basePlan), BROAD_SHAPE);
  });
  test('a complete selection makes no broad run; a changed module no test reaches plans whole', async () => {
    const changed = ['src/orphan.ts'];
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const result = planned(
      await planChange(changeInput({ adapter, changed, sources: [worldSource().source] })),
    );
    assert.deepEqual(calls, [describeCall, affectedCall(changed), stepsCall(WHOLE_CORE)]);
    assert.deepEqual(planHead(result.basePlan), head(changed, [], 'complete'));
    assert.deepEqual(planShape(result.basePlan), [
      shape('cycles', false, ['cycles-s1']),
      shape('db', false, ['db-s1']),
      shape('fixed', true, ['typecheck']),
      shape('unit', false, ['unit-s1']),
    ]);
  });
  test('one of two graph sources failing makes the selection unknown', async () => {
    const { adapter } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const good = worldSource();
    const bad = rejectingSource('vitest', 2);
    const result = planned(
      await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [good.source, bad.source] }),
      ),
    );
    assert.deepEqual(bad.asked, [TREE]);
    assert.deepEqual(planHead(result.basePlan), head(CORE_CHANGED, CORE_CHANGED, 'unknown'));
  });
  test('graph failed and no group: blocked selection_unknown', async () => {
    const changed = [SHARED];
    const { adapter } = stubAdapter({
      affected: affectedAnswer([]),
      steps: () => ({ outcome: 'answered', output: { steps: [] } }),
    });
    const result = await planChange(
      changeInput({
        adapter,
        changed,
        sources: [rejectingSource().source],
        contract: contractWith({ criteria: [] }),
      }),
    );
    assert.deepEqual(plain(result), blocked('selection_unknown', changed));
  });
  test('unmapped and no group: blocked selection_unknown with the unmapped paths, no broad run', async () => {
    const { adapter, calls } = stubAdapter({
      affected: affectedAnswer([], ['tools/gen.sh']),
      steps: () => ({ outcome: 'answered', output: { steps: [] } }),
    });
    const graph = worldSource();
    const result = await planChange(
      changeInput({
        adapter,
        changed: unmappedChanged,
        sources: [graph.source],
        contract: contractWith({ criteria: [] }),
      }),
    );
    assert.deepEqual(plain(result), blocked('selection_unknown', ['tools/gen.sh']));
    assert.deepEqual(graph.asked, []);
    assert.deepEqual(
      calls.filter((c) => c.op === 'affected'),
      [affectedCall(unmappedChanged)],
    );
  });
  test('a criterion test no group holds: blocked uncovered (after the graph lookup)', async () => {
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = worldSource();
    const contract = contractWith({
      criteria: [{ id: 'crit-one', tests: [T.crit, 'test/zeta.test.ts'] }],
    });
    const result = await planChange(
      changeInput({ adapter, changed: CORE_CHANGED, sources: [graph.source], contract }),
    );
    assert.deepEqual(plain(result), blocked('uncovered', [], ['test/zeta.test.ts']));
    assert.deepEqual(calls, coreCalls(null));
    assert.deepEqual(graph.asked, [TREE]);
  });

  // ---- 5. The adapter refuses or answers invalidly ----
  const refusals: [string, Parameters<typeof stubAdapter>[0], Call[]][] = [
    [
      'describe refused',
      {
        describe: { outcome: 'refused', reason: 'unavailable' },
        affected: affectedAnswer(GROUPS_CORE),
      },
      [describeCall],
    ],
    [
      'describe invalid',
      {
        describe: { outcome: 'invalid', reason: 'invalid_document' },
        affected: affectedAnswer(GROUPS_CORE),
      },
      [describeCall],
    ],
    [
      'affected refused',
      { affected: { outcome: 'refused', reason: 'tool_failed' } },
      [describeCall, affectedCall(CORE_CHANGED)],
    ],
    [
      'affected invalid',
      { affected: { outcome: 'invalid', reason: 'mismatched_answer' } },
      [describeCall, affectedCall(CORE_CHANGED)],
    ],
    [
      'steps refused',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: () => ({ outcome: 'refused', reason: 'tool_failed' }),
      },
      [describeCall, affectedCall(CORE_CHANGED), stepsCall(WHOLE_CORE)],
    ],
    [
      'steps invalid',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: () => ({ outcome: 'invalid', reason: 'transport_failed' }),
      },
      [describeCall, affectedCall(CORE_CHANGED), stepsCall(WHOLE_CORE)],
    ],
    [
      'steps answer without a step for a requested group',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) =>
          defaultSteps(
            groups.filter((g) => g.group !== 'db'),
            call,
          ),
      },
      [describeCall, affectedCall(CORE_CHANGED), stepsCall(WHOLE_CORE)],
    ],
    [
      'steps answer naming a group that was not requested',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) =>
          defaultSteps([...groups, { group: 'ghost', members: [T.b] }], call),
      },
      [describeCall, affectedCall(CORE_CHANGED), stepsCall(WHOLE_CORE)],
    ],
    [
      'steps answer dropping a requested member',
      {
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) =>
          defaultSteps(
            groups.map((g) =>
              g.group === 'unit'
                ? { group: 'unit', members: g.members.filter((m) => m !== T.b) }
                : g,
            ),
            call,
          ),
      },
      [describeCall, affectedCall(CORE_CHANGED), stepsCall(WHOLE_CORE)],
    ],
  ];
  for (const [name, options, expectedCalls] of refusals) {
    test(`${name}: blocked adapter_refused with every changed path unknown, no graph lookup`, async () => {
      const { adapter, calls } = stubAdapter(options);
      const graph = worldSource();
      const result = await planChange(
        changeInput({ adapter, changed: CORE_CHANGED, sources: [graph.source] }),
      );
      assert.deepEqual(plain(result), blocked('adapter_refused', CORE_CHANGED));
      assert.deepEqual(calls, expectedCalls);
      assert.deepEqual(graph.asked, []);
    });
  }

  // ---- 8. The second `steps` call ----
  const secondAnswers: [string, (groups: StepsRequest, call: number) => StepsResult][] = [
    ['refused', () => ({ outcome: 'refused', reason: 'unavailable' })],
    ['invalid', () => ({ outcome: 'invalid', reason: 'invalid_document' })],
    [
      'dropping a requested member',
      (groups, call) =>
        defaultSteps(
          groups.map((g) =>
            g.group === 'unit'
              ? { group: 'unit', members: g.members.filter((m) => m !== T.open) }
              : g,
          ),
          call,
        ),
    ],
    [
      'without a step for a requested group',
      (groups, call) =>
        defaultSteps(
          groups.filter((g) => g.group !== 'unit'),
          call,
        ),
    ],
    [
      'naming a group that was not requested',
      (groups, call) => defaultSteps([...groups, { group: 'db', members: [T.db] }], call),
    ],
  ];
  for (const [name, second] of secondAnswers) {
    test(`second steps answer ${name}: the narrowed groups are planned whole with the first steps`, async () => {
      const { adapter, calls } = stubAdapter({
        affected: affectedAnswer(GROUPS_CORE),
        steps: (groups, call) => (call === 1 ? defaultSteps(groups, call) : second(groups, call)),
      });
      const result = planned(
        await planChange(
          changeInput({ adapter, changed: CORE_CHANGED, sources: [worldSource().source] }),
        ),
      );
      assert.deepEqual(
        calls,
        coreCalls([
          ['cycles', [T.direct]],
          ['unit', UNIT_SELECTED],
        ]),
      );
      assert.deepEqual(planHead(result.basePlan), head(CORE_CHANGED, [], 'complete'));
      assert.deepEqual(planShape(result.basePlan), [
        shape('cycles', false, ['cycles-s1']),
        shape('db', false, ['db-s1']),
        shape('fixed', true, ['typecheck']),
        shape('unit', false, ['unit-s1']),
      ]);
    });
  }

  // ---- The graph cache through planChange: the key ----
  const planKey: GraphKey = KEY;
  test('a produced graph is cached under the key of tree, runner, adapter, configuration and profile', async () => {
    const space = area();
    const { adapter } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    planned(
      await planChange(
        changeInput({
          adapter,
          changed: CORE_CHANGED,
          sources: [worldSource().source],
          cache: space.cache,
        }),
      ),
    );
    assert.deepEqual(readdirSync(space.folder), [entryName(planKey)]);
    assert.equal(
      readFileSync(join(space.folder, entryName(planKey)), 'utf8'),
      entryText(planKey, WORLD_GRAPH),
    );
  });
  test('a hand-written cache entry for exactly the key is used; the source is not asked', async () => {
    const space = area();
    writeFileSync(join(space.folder, entryName(planKey)), entryText(planKey, WORLD_GRAPH));
    const { adapter, calls } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = rejectingSource();
    const result = planned(
      await planChange(
        changeInput({
          adapter,
          changed: CORE_CHANGED,
          sources: [graph.source],
          cache: space.cache,
        }),
      ),
    );
    assert.deepEqual(graph.asked, []);
    assert.deepEqual(
      calls,
      coreCalls([
        ['cycles', [T.direct]],
        ['unit', UNIT_SELECTED],
      ]),
    );
    assert.equal(result.basePlan.selection, 'complete');
  });
  test('twin: an entry of another profile at that name is not used; a failing source then fails the graph', async () => {
    const space = area();
    const stale = { ...planKey, profile: '7'.repeat(64) };
    writeFileSync(join(space.folder, entryName(planKey)), entryText(stale, WORLD_GRAPH));
    const { adapter } = stubAdapter({ affected: affectedAnswer(GROUPS_CORE) });
    const graph = rejectingSource();
    const result = planned(
      await planChange(
        changeInput({
          adapter,
          changed: CORE_CHANGED,
          sources: [graph.source],
          cache: space.cache,
        }),
      ),
    );
    assert.deepEqual(graph.asked, [TREE]);
    assert.deepEqual(planHead(result.basePlan), head(CORE_CHANGED, CORE_CHANGED, 'unknown'));
  });
});

// =============================================================================================
// 9. Claim 8 at the graph boundary: readTestGraph.
// =============================================================================================
describe('readTestGraph (claim 8)', () => {
  const valid: Graph = graphOf(
    [
      mod('src/a.ts', ['src/b.ts']),
      mod('src/b.ts', [], true),
      mod('test/a.test.ts', ['src/a.ts', 'src/b.ts']),
      mod('test/b.test.ts'),
    ],
    ['test/a.test.ts', 'test/b.test.ts'],
  );
  const text = canon(valid);
  const withField = (field: string, value: unknown) =>
    canon({ ...(plain(valid) as object), [field]: value });
  const without = (field: string) => {
    const copy = plain(valid) as Record<string, unknown>;
    delete copy[field];
    return canon(copy);
  };
  const withModules = (modules: unknown[]) => withField('modules', modules);
  const single = (path: string) =>
    canon({ ...(plain(valid) as object), tests: [path], modules: [mod(path)] });
  const validModules = plain(valid.modules) as GraphModule[];

  test('the valid canonical twin reads to its value and writes back to the same text', () => {
    const graph = readTestGraph(text);
    assert.deepEqual(plain(graph), plain(valid));
    assert.equal(testGraphText(graph), text);
    assert.equal(canonicalJson(valid), text);
  });
  const validTwins: [string, Graph][] = [
    ['a 64-digit tree', { ...valid, tree: 'e'.repeat(64) }],
    ['the largest runner version', { ...valid, runnerVersion: 2147483647 }],
    [
      'a 64-character runner with digits, _ and -',
      { ...valid, runner: `n${'o_-9'.repeat(15)}abc` },
    ],
    ['no tests and no modules', { ...valid, tests: [], modules: [] }],
    [
      'configuration paths that are no modules, and one that is',
      { ...valid, configuration: ['package.json', 'src/b.ts', 'vitest.config.ts'] },
    ],
    [
      'paths sorted by UTF-16 code units (U+1F600 before U+FF5E)',
      graphOf([mod('src/\u{1F600}.ts'), mod('src/\uFF5E.ts')], []),
    ],
  ];
  for (const [name, graph] of validTwins) {
    test(`valid twin reads: ${name}`, () => {
      assert.equal(graphRefusal(canon(graph)), 'read');
      assert.deepEqual(plain(readTestGraph(canon(graph))), plain(graph));
    });
  }

  const cases: [string, string, string][] = [
    ['empty text', '', 'invalid_json'],
    ['not JSON', 'not json', 'invalid_json'],
    ['truncated object', text.slice(0, 20), 'invalid_json'],
    ['trailing comma', `${text.slice(0, -1)},}`, 'invalid_json'],
    ['single quotes', "{'kind':'test-graph'}", 'invalid_json'],
    ['schemaVersion 2', withField('schemaVersion', 2), 'unsupported_version'],
    ['schemaVersion 3', withField('schemaVersion', 3), 'unsupported_version'],
    ['schemaVersion 1000', withField('schemaVersion', 1000), 'unsupported_version'],
    ['byte-order mark', `\uFEFF${text}`, 'invalid_document'],
    ['trailing line feed', `${text}\n`, 'invalid_document'],
    ['leading space', ` ${text}`, 'invalid_document'],
    ['pretty-printed', JSON.stringify(JSON.parse(text), null, 2), 'invalid_document'],
    ['keys in insertion order', JSON.stringify(valid), 'invalid_document'],
    ['an escaped letter', text.replace('"node"', '"\\u006eode"'), 'invalid_document'],
    ['a repeated key', text.replace('"kind":', '"kind":"test-graph","kind":'), 'invalid_document'],
    [
      'schemaVersion written 1.0',
      text.replace('"schemaVersion":1', '"schemaVersion":1.0'),
      'invalid_document',
    ],
    ['schemaVersion 0', withField('schemaVersion', 0), 'invalid_document'],
    ['schemaVersion -1', withField('schemaVersion', -1), 'invalid_document'],
    ['schemaVersion 1.5', withField('schemaVersion', 1.5), 'invalid_document'],
    ['schemaVersion "1"', withField('schemaVersion', '1'), 'invalid_document'],
    ['schemaVersion null', withField('schemaVersion', null), 'invalid_document'],
    ['missing schemaVersion', without('schemaVersion'), 'invalid_document'],
    ['missing kind', without('kind'), 'invalid_document'],
    ['missing tree', without('tree'), 'invalid_document'],
    ['missing runner', without('runner'), 'invalid_document'],
    ['missing runnerVersion', without('runnerVersion'), 'invalid_document'],
    ['missing tests', without('tests'), 'invalid_document'],
    ['missing modules', without('modules'), 'invalid_document'],
    ['missing configuration', without('configuration'), 'invalid_document'],
    [
      'configuration unsorted',
      withField('configuration', ['vitest.config.ts', 'package.json']),
      'invalid_document',
    ],
    [
      'configuration repeated',
      withField('configuration', ['package.json', 'package.json']),
      'invalid_document',
    ],
    ['a configuration parent path', withField('configuration', ['../x.json']), 'invalid_document'],
    ['configuration not a list', withField('configuration', 'package.json'), 'invalid_document'],
    ['an extra field', withField('extra', 1), 'invalid_document'],
    ['another kind', withField('kind', 'test-graph-cache'), 'invalid_document'],
    ['an upper-case tree', withField('tree', 'A'.repeat(40)), 'invalid_document'],
    ['a 39-digit tree', withField('tree', 'a'.repeat(39)), 'invalid_document'],
    ['a 63-digit tree', withField('tree', 'a'.repeat(63)), 'invalid_document'],
    ['a non-hex tree', withField('tree', 'g'.repeat(40)), 'invalid_document'],
    ['an upper-case runner', withField('runner', 'Node'), 'invalid_document'],
    ['a runner starting with a digit', withField('runner', '1node'), 'invalid_document'],
    ['a 65-character runner', withField('runner', 'a'.repeat(65)), 'invalid_document'],
    ['an empty runner', withField('runner', ''), 'invalid_document'],
    ['runnerVersion 0', withField('runnerVersion', 0), 'invalid_document'],
    ['runnerVersion 2147483648', withField('runnerVersion', 2147483648), 'invalid_document'],
    ['runnerVersion 1.5', withField('runnerVersion', 1.5), 'invalid_document'],
    ['runnerVersion "1"', withField('runnerVersion', '1'), 'invalid_document'],
    [
      'tests unsorted',
      withField('tests', ['test/b.test.ts', 'test/a.test.ts']),
      'invalid_document',
    ],
    [
      'tests repeated',
      withField('tests', ['test/a.test.ts', 'test/a.test.ts', 'test/b.test.ts']),
      'invalid_document',
    ],
    [
      'a test that is no module',
      withField('tests', ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts']),
      'invalid_document',
    ],
    ['tests not a list', withField('tests', 'test/a.test.ts'), 'invalid_document'],
    ['modules unsorted', withModules([...validModules].reverse()), 'invalid_document'],
    ['a module repeated', withModules([validModules[0], ...validModules]), 'invalid_document'],
    [
      'imports unsorted',
      withModules(
        validModules.map((m) =>
          m.path === 'test/a.test.ts' ? { ...m, imports: ['src/b.ts', 'src/a.ts'] } : m,
        ),
      ),
      'invalid_document',
    ],
    [
      'an import repeated',
      withModules(
        validModules.map((m) =>
          m.path === 'src/a.ts' ? { ...m, imports: ['src/b.ts', 'src/b.ts'] } : m,
        ),
      ),
      'invalid_document',
    ],
    [
      'an import that is no module',
      withModules(
        validModules.map((m) => (m.path === 'src/a.ts' ? { ...m, imports: ['src/z.ts'] } : m)),
      ),
      'invalid_document',
    ],
    [
      'open not a boolean',
      withModules(validModules.map((m) => ({ ...m, open: m.open ? 1 : 0 }))),
      'invalid_document',
    ],
    [
      'a module with an extra field',
      withModules(validModules.map((m) => ({ ...m, size: 1 }))),
      'invalid_document',
    ],
    [
      'a module without open',
      withModules(validModules.map((m) => ({ path: m.path, imports: m.imports }))),
      'invalid_document',
    ],
    ['modules not a list', withField('modules', {}), 'invalid_document'],
    [
      'paths sorted by code point instead of UTF-16 code units',
      canon({
        ...(plain(valid) as object),
        tests: [],
        modules: [mod('src/\uFF5E.ts'), mod('src/\u{1F600}.ts')],
      }),
      'invalid_document',
    ],
    ['a top-level list', '[]', 'invalid_document'],
    ['a top-level null', 'null', 'invalid_document'],
    ['a top-level number', '1', 'invalid_document'],
    ['a top-level string', '"test-graph"', 'invalid_document'],
    ['an empty object', '{}', 'invalid_document'],
    ['a backslash in a path', single('src\\a.ts'), 'invalid_document'],
    ['a parent segment', single('src/../a.ts'), 'invalid_document'],
    ['a dot segment', single('src/./a.ts'), 'invalid_document'],
    ['an absolute path', single('/src/a.ts'), 'invalid_document'],
    ['a trailing slash', single('src/a.ts/'), 'invalid_document'],
    ['an empty segment', single('src//a.ts'), 'invalid_document'],
    ['a drive colon', single('C:/a.ts'), 'invalid_document'],
    ['an asterisk', single('src/a*.ts'), 'invalid_document'],
    ['a control character', single('src/a\u0001.ts'), 'invalid_document'],
    ['a lone surrogate', single('src/\uD800.ts'), 'invalid_document'],
    ['an empty path', single(''), 'invalid_document'],
  ];
  for (const [name, input, code] of cases) {
    test(`refuses ${name} with ${code}`, () => {
      assert.equal(graphRefusal(input), code);
    });
  }
});

// =============================================================================================
// 10. Graph cache (graphFor).
// =============================================================================================
describe('graphFor and the graph cache', () => {
  const G0 = smallGraph('zero');
  const G1 = smallGraph('fresh');

  test('entry name: SHA-256 of the canonical key text and .json', () => {
    assert.equal(graphCacheEntryName(KEY), entryName(KEY));
    assert.match(graphCacheEntryName(KEY), /^[0-9a-f]{64}\.json$/u);
  });

  test('a produced graph is written as the canonical entry and then reused without asking the source', async () => {
    const space = area();
    const first = graphSource(() => canon(G0));
    expectFound(
      await graphFor({ key: KEY, source: first.source, cache: space.cache }),
      'produced',
      G0,
    );
    assert.deepEqual(first.asked, [TREE]);
    assert.deepEqual(readdirSync(space.folder), [entryName(KEY)]);
    assert.equal(readFileSync(join(space.folder, entryName(KEY)), 'utf8'), entryText(KEY, G0));
    const second = rejectingSource();
    expectFound(
      await graphFor({ key: KEY, source: second.source, cache: space.cache }),
      'cache',
      G0,
    );
    assert.deepEqual(second.asked, []);
  });

  test('a hand-written entry for exactly the key is used', async () => {
    const space = area();
    writeFileSync(join(space.folder, entryName(KEY)), entryText(KEY, G0));
    const source = rejectingSource();
    expectFound(
      await graphFor({ key: KEY, source: source.source, cache: space.cache }),
      'cache',
      G0,
    );
    assert.deepEqual(source.asked, []);
  });

  test('without a cache the source is asked every time', async () => {
    const source = graphSource(() => canon(G0));
    expectFound(await graphFor({ key: KEY, source: source.source, cache: null }), 'produced', G0);
    expectFound(await graphFor({ key: KEY, source: source.source, cache: null }), 'produced', G0);
    assert.deepEqual(source.asked, [TREE, TREE]);
  });

  const variants: [string, GraphKey][] = [
    ['tree', { ...KEY, tree: OTHER_TREE }],
    ['runner', { ...KEY, runner: { runner: 'vitest', runnerVersion: 1 } }],
    ['runnerVersion', { ...KEY, runner: { runner: 'node', runnerVersion: 2 } }],
    ['adapter name', { ...KEY, adapter: { name: 'other-stack', version: 3 } }],
    ['adapter version', { ...KEY, adapter: { name: 'toy-stack', version: 4 } }],
    ['configuration', { ...KEY, configuration: '6'.repeat(64) }],
    ['profile', { ...KEY, profile: '7'.repeat(64) }],
  ];
  for (const [field, key] of variants) {
    test(`an entry is used only for exactly its key: ${field} changed means produced again`, async () => {
      const space = area();
      const first = graphSource(() => canon(G0));
      await graphFor({ key: KEY, source: first.source, cache: space.cache });
      assert.notEqual(entryName(key), entryName(KEY));
      // The entry of KEY placed under the other key's name must not serve it either.
      writeFileSync(join(space.folder, entryName(key)), entryText(KEY, G0));
      const other = smallGraph('other', key.tree, key.runner.runner, key.runner.runnerVersion);
      const source = graphSource(() => canon(other), key.runner.runner, key.runner.runnerVersion);
      expectFound(
        await graphFor({ key, source: source.source, cache: space.cache }),
        'produced',
        other,
      );
      assert.deepEqual(source.asked, [key.tree]);
      const again = rejectingSource();
      expectFound(
        await graphFor({ key: KEY, source: again.source, cache: space.cache }),
        'cache',
        G0,
      );
      const otherAgain = rejectingSource(key.runner.runner, key.runner.runnerVersion);
      expectFound(
        await graphFor({ key, source: otherAgain.source, cache: space.cache }),
        'cache',
        other,
      );
      assert.deepEqual([...again.asked, ...otherAgain.asked], []);
    });
  }

  const good = entryText(KEY, G0);
  const goodBytes = Buffer.from(good, 'utf8');
  const badEntries: [string, string | Uint8Array][] = [
    ['garbage', 'garbage'],
    ['an empty file', ''],
    ['a truncated entry', good.slice(0, Math.floor(good.length / 2))],
    ['a byte-order mark', `\uFEFF${good}`],
    ['a trailing line feed', `${good}\n`],
    ['a pretty-printed entry', JSON.stringify(JSON.parse(good), null, 2)],
    ['keys in insertion order', JSON.stringify(entryRecord(KEY, G0))],
    ['schemaVersion written 1.0', good.replace('"schemaVersion":1}', '"schemaVersion":1.0}')],
    ['another kind', canon({ ...entryRecord(KEY, G0), kind: 'test-graph' })],
    ['schemaVersion 2', canon({ ...entryRecord(KEY, G0), schemaVersion: 2 })],
    ['an extra field', canon({ ...entryRecord(KEY, G0), extra: 1 })],
    [
      'no graph',
      canon({ schemaVersion: 1, kind: 'test-graph-cache', key: KEY, digest: sha256(canon(G0)) }),
    ],
    ['no digest', canon({ schemaVersion: 1, kind: 'test-graph-cache', key: KEY, graph: G0 })],
    // Contract update: an entry altered without its digest is no entry.
    ['a graph altered without its digest', canon({ ...entryRecord(KEY, G0), graph: G1 })],
    ['a digest of other bytes', canon({ ...entryRecord(KEY, G0), digest: '0'.repeat(64) })],
    [
      'an upper-case digest',
      canon({ ...entryRecord(KEY, G0), digest: sha256(canon(G0)).toUpperCase() }),
    ],
    [
      'a digest of the graph written non-canonically',
      canon({ ...entryRecord(KEY, G0), digest: sha256(JSON.stringify(G0)) }),
    ],
    ['a foreign key (profile)', entryText({ ...KEY, profile: '7'.repeat(64) }, G0)],
    ['a key with an extra field', entryText({ ...KEY, extra: 1 }, G0)],
    ['a graph of another tree', entryText(KEY, smallGraph('zero', OTHER_TREE))],
    ['a graph of another runner', entryText(KEY, smallGraph('zero', TREE, 'vitest'))],
    ['a graph of another runner version', entryText(KEY, smallGraph('zero', TREE, 'node', 2))],
    [
      'an invalid graph (tests unsorted)',
      entryText(KEY, { ...G0, tests: ['test/z.test.ts', 'test/small.test.ts'] }),
    ],
    [
      'invalid UTF-8',
      Uint8Array.from(
        goodBytes.map((byte, index) => (index === goodBytes.indexOf(0x7a) ? 0xff : byte)),
      ),
    ],
  ];
  for (const [name, content] of badEntries) {
    test(`a corrupted or foreign entry is never used (${name}); the produced graph replaces it`, async () => {
      const space = area();
      const path = join(space.folder, entryName(KEY));
      writeFileSync(path, content);
      const source = graphSource(() => canon(G1));
      expectFound(
        await graphFor({ key: KEY, source: source.source, cache: space.cache }),
        'produced',
        G1,
      );
      assert.deepEqual(source.asked, [TREE]);
      assert.deepEqual(readdirSync(space.folder), [entryName(KEY)]);
      assert.equal(readFileSync(path, 'utf8'), entryText(KEY, G1));
    });
  }

  test('an entry that is a folder is never used and is no error', async () => {
    const space = area();
    mkdirSync(join(space.folder, entryName(KEY)));
    writeFileSync(join(space.folder, entryName(KEY), 'inner.json'), good);
    const source = graphSource(() => canon(G1));
    expectFound(
      await graphFor({ key: KEY, source: source.source, cache: space.cache }),
      'produced',
      G1,
    );
    assert.deepEqual(source.asked, [TREE]);
  });

  test('an entry that is a link to a valid entry file is never used', async (t) => {
    if (!linkPossible('file')) {
      t.skip('this host cannot create file symbolic links without privilege');
      return;
    }
    const space = area();
    const target = join(space.root, 'elsewhere.json');
    writeFileSync(target, good);
    symlinkSync(target, join(space.folder, entryName(KEY)), 'file');
    const source = graphSource(() => canon(G1));
    expectFound(
      await graphFor({ key: KEY, source: source.source, cache: space.cache }),
      'produced',
      G1,
    );
    assert.deepEqual(source.asked, [TREE]);
    assert.equal(readFileSync(target, 'utf8'), good, 'the link target must not be written');
  });

  test('an entry that is a junction or folder link is never used', async (t) => {
    if (!linkPossible('junction')) {
      t.skip('this host cannot create a folder link');
      return;
    }
    const space = area();
    const targetFolder = join(space.root, 'elsewhere');
    mkdirSync(targetFolder);
    symlinkSync(targetFolder, join(space.folder, entryName(KEY)), 'junction');
    const source = graphSource(() => canon(G1));
    expectFound(
      await graphFor({ key: KEY, source: source.source, cache: space.cache }),
      'produced',
      G1,
    );
    assert.deepEqual(source.asked, [TREE]);
  });

  const failures: [string, () => { source: Source; asked: string[] }, string][] = [
    ['the producer rejects', () => rejectingSource(), 'producer_failed'],
    ['the producer throws synchronously', () => throwingSource(), 'producer_failed'],
    ['not JSON', () => graphSource(() => '{"kind":'), 'invalid_json'],
    [
      'an unknown version',
      () => graphSource(() => canon({ ...G0, schemaVersion: 2 })),
      'unsupported_version',
    ],
    ['a non-canonical graph', () => graphSource(() => JSON.stringify(G0)), 'invalid_document'],
    [
      'a graph of another tree',
      () => graphSource(() => canon(smallGraph('zero', OTHER_TREE))),
      'foreign_graph',
    ],
    [
      'a graph of another runner',
      () => graphSource(() => canon(smallGraph('zero', TREE, 'vitest'))),
      'foreign_graph',
    ],
    [
      'a graph of another runner version',
      () => graphSource(() => canon(smallGraph('zero', TREE, 'node', 2))),
      'foreign_graph',
    ],
  ];
  for (const [name, make, reason] of failures) {
    test(`failed lookup when ${name}: ${reason}, nothing cached`, async () => {
      const space = area();
      const source = make();
      assert.deepEqual(
        plain(await graphFor({ key: KEY, source: source.source, cache: space.cache })),
        { outcome: 'failed', reason },
      );
      assert.deepEqual(source.asked, [TREE]);
      assert.deepEqual(readdirSync(space.folder), []);
    });
  }

  // Provenance of the cache folder (claim 11 for the cache role).
  test('a cache folder that is the candidate refuses candidate_source before reading', async () => {
    const space = area();
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder: space.candidate, candidate: space.candidate },
        }),
      'candidate_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('a cache folder inside the candidate refuses candidate_source; nothing is written', async () => {
    const space = area();
    const inside = join(space.candidate, '.cache', 'graphs');
    mkdirSync(inside, { recursive: true });
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder: inside, candidate: space.candidate },
        }),
      'candidate_source',
    );
    assert.deepEqual(source.asked, []);
    assert.deepEqual(readdirSync(inside), []);
  });
  test('a cache folder that holds the candidate refuses candidate_source', async () => {
    const space = area();
    const candidate = join(space.folder, 'checkout');
    mkdirSync(candidate);
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({ key: KEY, source: source.source, cache: { folder: space.folder, candidate } }),
      'candidate_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('a cache folder reached through a link into the candidate refuses candidate_source', async (t) => {
    if (!linkPossible('junction')) {
      t.skip('this host cannot create a folder link');
      return;
    }
    const space = area();
    const inside = join(space.candidate, 'graphs');
    mkdirSync(inside);
    const link = join(space.root, 'linked-cache');
    symlinkSync(inside, link, 'junction');
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder: link, candidate: space.candidate },
        }),
      'candidate_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('a cache folder naming the candidate in other case refuses candidate_source (Windows, macOS)', async (t) => {
    if (process.platform !== 'win32' && process.platform !== 'darwin') {
      t.skip('names compare with case on this platform');
      return;
    }
    const space = area();
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder: space.candidate.toUpperCase(), candidate: space.candidate },
        }),
      'candidate_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('a missing cache folder refuses unresolvable_source', async () => {
    const space = area();
    const source = graphSource(() => canon(G0));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder: join(space.root, 'missing'), candidate: space.candidate },
        }),
      'unresolvable_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('a relative cache folder refuses unresolvable_source', async () => {
    const space = area();
    const source = graphSource(() => canon(G0));
    // A path that is relative on every host: across drives Windows has no relative path from the
    // working folder to the temporary folder, and path.relative gives an absolute one.
    const folder = join('.', basename(space.folder));
    await rejectsWith(
      () =>
        graphFor({
          key: KEY,
          source: source.source,
          cache: { folder, candidate: space.candidate },
        }),
      'unresolvable_source',
    );
    assert.deepEqual(source.asked, []);
  });
  test('twin: a cache folder beside the candidate is used', async () => {
    const space = area();
    const source = graphSource(() => canon(G0));
    expectFound(
      await graphFor({ key: KEY, source: source.source, cache: space.cache }),
      'produced',
      G0,
    );
    assert.deepEqual(readdirSync(space.folder), [entryName(KEY)]);
  });
});

// =============================================================================================
// Canonical text: keys sorted by UTF-16 code units.
// =============================================================================================
test('canonicalJson sorts keys by UTF-16 code units, keeps arrays and writes no white space', () => {
  const value = { '\uFF5E': 1, '\u{1F600}': 2, b: [3, { d: null, c: 'é' }], a: true };
  assert.equal(
    canonicalJson(value),
    '{"a":true,"b":[3,{"c":"é","d":null}],"\u{1F600}":2,"\uFF5E":1}',
  );
  assert.equal(canonicalJson(value), canon(value));
});
