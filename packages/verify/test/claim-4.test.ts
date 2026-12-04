// Claim 4 and REQ-VERIFY-002/-003: impact selection misses no test the change reaches, a selection
// error is UNKNOWN and never empty or narrower, and the clean mapped twin runs the narrowed selection.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { StackOutputs, StepGroup } from '@temrax/core/evidence';
import {
  mandatoryGroups,
  planChange,
  selectImpact,
  type ChangePlanInput,
  type GraphLookup,
  type ImpactInput,
} from '../src/index.ts';
import {
  answered,
  invalidAnswer,
  refusedAnswer,
  toyAdapter,
  toyAffected,
  toyDigest,
  toyGraph,
  toySource,
  toyStepsFor,
  toyTests,
  toyTree,
  toyTreePaths,
  type ToyAdapterOptions,
} from './support/impact.ts';
import { buildStep, testStep, toyContract } from './support/world.ts';

const found: GraphLookup = { outcome: 'found', graph: toyGraph(), origin: 'produced' };
const contract = toyContract({ risks: [] });

function select(changed: readonly string[], overrides: Partial<ImpactInput> = {}) {
  return selectImpact({
    changed,
    treePaths: toyTreePaths,
    affected: toyAffected(),
    graphs: [found],
    contract,
    whole: [],
    runners: new Map([
      ['toy-unit', 'toy-runner'],
      ['toy-risk', 'toy-runner'],
    ]),
    ...overrides,
  });
}
function members(selection: ReturnType<typeof select>, group = 'toy-unit'): readonly string[] {
  assert.equal(selection.outcome, 'selected');
  return selection.groups.find((one) => one.group === group)?.members ?? [];
}
// Always planned: the test of an open module and the test of a built file outside the tree.
const always = ['toy/test/built.test.ts', 'toy/test/dynamic.test.ts'];

test('claim 4: a changed shared module selects every test that reaches it, directly or not', () => {
  const selection = select(['toy/src/shared.ts']);
  assert.deepEqual(members(selection), [
    'toy/test/alpha.test.ts', // through alpha.ts
    ...always,
    'toy/test/shared.test.ts',
  ]);
  assert.equal(selection.outcome === 'selected' && selection.selection, 'complete');
  assert.deepEqual(selection.outcome === 'selected' && selection.narrowed, ['toy-unit']);
  // Transitively: gamma.test reaches beta.ts through gamma.ts.
  assert.deepEqual(members(select(['toy/src/beta.ts'])), [
    'toy/test/beta.test.ts',
    ...always,
    'toy/test/gamma.test.ts',
  ]);
});

test('claim 4: a changed test runs itself; a criterion test and a test no graph knows always run', () => {
  assert.deepEqual(members(select(['toy/test/gamma.test.ts'])), [
    ...always,
    'toy/test/gamma.test.ts',
  ]);
  const criterion = toyContract({
    risks: [],
    criteria: [{ id: 'toy-criterion', tests: ['toy/test/beta.test.ts'] }],
  });
  assert.deepEqual(members(select(['toy/src/shared.ts'], { contract: criterion })), [
    'toy/test/alpha.test.ts',
    'toy/test/beta.test.ts',
    ...always,
    'toy/test/shared.test.ts',
  ]);
  const extra = 'toy/test/extra.test.ts';
  const affected = toyAffected([], [{ group: 'toy-unit', members: [...toyTests, extra].sort() }]);
  assert.ok(members(select(['toy/src/shared.ts'], { affected })).includes(extra));
});

test('claim 4: open modules and modules outside the tree keep their tests; the twin drops them', () => {
  // Twin: the same graph with the open flag cleared and the built file in the tree.
  const closed = toyGraph({
    modules: toyGraph().modules.map((module) => ({ ...module, open: false })),
  });
  const selection = select(['toy/src/shared.ts'], {
    graphs: [{ outcome: 'found', graph: closed, origin: 'produced' }],
    treePaths: [...toyTreePaths, 'toy/dist/out.js'].sort(),
  });
  assert.deepEqual(members(selection), ['toy/test/alpha.test.ts', 'toy/test/shared.test.ts']);
});

test('claim 4: a changed path no graph knows narrows nothing, the selection stays complete', () => {
  for (const path of ['docs/toy.md', 'package.json', 'toy/src/deleted.ts']) {
    const selection = select(['toy/src/shared.ts', path]);
    assert.equal(selection.outcome, 'selected');
    assert.equal(selection.outcome === 'selected' && selection.selection, 'complete');
    assert.deepEqual(members(selection), toyTests, path);
    assert.deepEqual(selection.outcome === 'selected' && selection.narrowed, []);
  }
  // Without a graph (tier 1) every group runs whole.
  assert.deepEqual(members(select(['toy/src/shared.ts'], { graphs: [] })), toyTests);
});

test('REQ-VERIFY-003: an unmapped path is UNKNOWN and runs every group whole; the mapped twin narrows', () => {
  const affected = toyAffected(['toy/assets/logo.bin']);
  const unknown = select(['toy/assets/logo.bin', 'toy/src/shared.ts'], { affected });
  assert.deepEqual(unknown, {
    outcome: 'selected',
    selection: 'unknown',
    reason: 'unmapped',
    unknown: ['toy/assets/logo.bin'],
    groups: [{ group: 'toy-unit', members: toyTests }],
    narrowed: [],
    whole: ['toy-unit'],
  });
  assert.equal(members(select(['toy/src/shared.ts'])).length, 4);
});

test('REQ-VERIFY-003: a failed graph is UNKNOWN over every changed path, never a narrower run', () => {
  for (const reason of [
    'producer_failed',
    'invalid_document',
    'unsupported_version',
    'foreign_graph',
  ] as const) {
    const selection = select(['toy/src/beta.ts', 'toy/src/shared.ts'], {
      graphs: [found, { outcome: 'failed', reason }],
    });
    assert.deepEqual(selection, {
      outcome: 'selected',
      selection: 'unknown',
      reason: 'graph_failed',
      unknown: ['toy/src/beta.ts', 'toy/src/shared.ts'],
      groups: [{ group: 'toy-unit', members: toyTests }],
      narrowed: [],
      whole: ['toy-unit'],
    });
  }
  // With nothing changed a failed graph decides nothing.
  const quiet = select([], { graphs: [{ outcome: 'failed', reason: 'producer_failed' }] });
  assert.equal(quiet.outcome === 'selected' && quiet.selection, 'complete');
});

test('claim 4: an adapter that cannot answer blocks; an unknown selection is never empty', () => {
  for (const affected of [refusedAnswer, invalidAnswer])
    assert.deepEqual(select(['toy/src/shared.ts'], { affected }), {
      outcome: 'blocked',
      reason: 'adapter_refused',
      unknown: ['toy/src/shared.ts'],
      tests: [],
    });
  const empty = toyAffected(['toy/assets/logo.bin'], []);
  assert.deepEqual(select(['toy/assets/logo.bin'], { affected: empty }), {
    outcome: 'blocked',
    reason: 'selection_unknown',
    unknown: ['toy/assets/logo.bin'],
    tests: [],
  });
  // Twin: a complete answer without groups plans nothing to test, which is no error.
  const none = select(['docs/toy.md'], { affected: toyAffected([], []), graphs: [] });
  assert.equal(none.outcome === 'selected' && none.groups.length, 0);
});

test('REQ-VERIFY-002: a criterion test no group holds blocks as uncovered', () => {
  const criterion = toyContract({
    risks: [],
    criteria: [
      { id: 'toy-criterion', tests: ['toy/test/missing.test.ts', 'toy/test/beta.test.ts'] },
    ],
  });
  assert.deepEqual(select(['toy/src/shared.ts'], { contract: criterion }), {
    outcome: 'blocked',
    reason: 'uncovered',
    unknown: [],
    tests: ['toy/test/missing.test.ts'],
  });
});

test('REQ-VERIFY-005: a group that must stay whole is never narrowed; its neighbour is', () => {
  const groups: StepGroup[] = [
    { group: 'toy-risk', members: ['toy/test/beta.test.ts', 'toy/test/gamma.test.ts'] },
    { group: 'toy-unit', members: toyTests },
  ];
  const selection = select(['toy/src/shared.ts'], {
    affected: toyAffected([], groups),
    whole: ['toy-risk'],
  });
  assert.equal(selection.outcome, 'selected');
  assert.deepEqual(members(selection, 'toy-risk'), groups[0]!.members);
  assert.equal(members(selection, 'toy-unit').length, 4);
  assert.deepEqual(selection.outcome === 'selected' && selection.whole, ['toy-risk']);
});

function planInput(adapter: ToyAdapterOptions = {}, overrides: Partial<ChangePlanInput> = {}) {
  const stub = toyAdapter(adapter);
  const source = toySource();
  const input: ChangePlanInput = {
    adapter: stub,
    base: 'b'.repeat(40),
    tree: toyTree,
    treePaths: toyTreePaths,
    changed: ['toy/src/shared.ts'],
    configuration: { digest: toyDigest, unknownPolicy: 'broad' },
    profile: 'e'.repeat(64),
    contract,
    graphs: { sources: [source], cache: null },
    ...overrides,
  };
  return { input, stub, source };
}

test('planChange: whole steps first, then steps of the narrowed group with its selected members', async () => {
  const { input, stub, source } = planInput();
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  assert.deepEqual(
    stub.calls.map((call) => call.operation),
    ['describe', 'affected', 'steps', 'steps'],
  );
  assert.deepEqual(stub.calls[3]!.input, [
    {
      group: 'toy-unit',
      members: ['toy/test/alpha.test.ts', ...always, 'toy/test/shared.test.ts'],
    },
  ]);
  assert.deepEqual(source.produced, [toyTree]);
  if (plan.outcome !== 'planned') return;
  assert.equal(plan.basePlan.selection, 'complete');
  assert.deepEqual(
    plan.basePlan.groups.map((group) => [group.group, group.fixed]),
    [
      ['fixed', true],
      ['toy-unit', false],
    ],
  );
  const unit = plan.basePlan.steps.find((step) => step.class === 'test')!;
  assert.deepEqual(unit.members, ['toy/test/alpha.test.ts', ...always, 'toy/test/shared.test.ts']);
});

test('planChange: an adapter that cannot plan the narrower group runs it whole, never less', async () => {
  for (const narrow of [
    () => refusedAnswer,
    // An answer that drops a requested member cannot plan.
    (groups: readonly StepGroup[]) =>
      toyStepsFor([{ group: groups[0]!.group, members: groups[0]!.members.slice(1) }]),
  ]) {
    const { input } = planInput({
      steps: (groups, call) => (call === 1 ? toyStepsFor(groups) : narrow(groups)),
    });
    const plan = await planChange(input);
    assert.equal(plan.outcome, 'planned');
    if (plan.outcome !== 'planned') return;
    const unit = plan.basePlan.steps.find((step) => step.class === 'test')!;
    assert.deepEqual(unit.members, toyTests);
    assert.deepEqual([plan.selection.narrowed, plan.selection.whole], [[], ['toy-unit']]);
  }
});

test('planChange: an adapter that refuses describe, affected or the whole steps blocks', async () => {
  const refusals: ToyAdapterOptions[] = [
    { describe: refusedAnswer },
    { affected: () => invalidAnswer },
    { steps: () => refusedAnswer },
    // A whole-steps answer without a step for the group, or with a foreign group.
    { steps: () => toyStepsFor([]) },
    { steps: () => toyStepsFor([{ group: 'toy-other', members: toyTests }]) },
  ];
  for (const adapter of refusals) {
    const { input } = planInput(adapter);
    assert.deepEqual(await planChange(input), {
      outcome: 'blocked',
      reason: 'adapter_refused',
      unknown: ['toy/src/shared.ts'],
      tests: [],
    });
  }
});

test('planChange: an unmapped path asks no graph and plans the broad run; under block too', async () => {
  for (const unknownPolicy of ['broad', 'block'] as const) {
    const { input, source, stub } = planInput(
      { affected: () => toyAffected(['toy/assets/logo.bin']) },
      {
        changed: ['toy/assets/logo.bin', 'toy/src/shared.ts'],
        configuration: { digest: toyDigest, unknownPolicy },
      },
    );
    const plan = await planChange(input);
    assert.deepEqual(source.produced, []);
    // The broad run is asked for every path of the tree.
    assert.deepEqual(
      stub.calls.map((call) => call.operation),
      ['describe', 'affected', 'steps', 'affected', 'steps'],
    );
    assert.deepEqual(stub.calls[3]!.input, toyTreePaths);
    assert.equal(plan.outcome, 'planned');
    if (plan.outcome !== 'planned') return;
    assert.deepEqual(
      [plan.basePlan.selection, plan.basePlan.unknown, plan.basePlan.unknownPolicy],
      ['unknown', ['toy/assets/logo.bin'], unknownPolicy],
    );
    // Every group is mandatory while the selection is unknown: no approval narrows the run.
    assert.deepEqual(
      [...mandatoryGroups(plan.basePlan, contract)],
      [
        ['fixed', 'fixed'],
        ['toy-unit', 'unknown'],
      ],
    );
  }
});

test('planChange: a group with a fixed or a contract risk step stays whole', async () => {
  for (const overrides of [{ fixed: true }, { risks: ['toy-risk'] }]) {
    const { input, stub } = planInput(
      { steps: (groups) => toyStepsFor(groups, overrides) },
      { contract: toyContract({ risks: ['toy-risk'] }) },
    );
    const plan = await planChange(input);
    assert.equal(plan.outcome, 'planned');
    assert.equal(stub.calls.filter((call) => call.operation === 'steps').length, 1);
    if (plan.outcome === 'planned') assert.deepEqual(plan.selection.whole, ['toy-unit']);
  }
  // Twin: a risk class the contract does not name narrows as before.
  const { input } = planInput({ steps: (groups) => toyStepsFor(groups, { risks: ['toy-risk'] }) });
  const plan = await planChange(input);
  assert.ok(plan.outcome === 'planned' && plan.selection.narrowed.includes('toy-unit'));
});

test('planChange: own use without graph sources plans the whole suite (tier 1)', async () => {
  const { input, stub } = planInput({}, { graphs: { sources: [], cache: null } });
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  assert.equal(stub.calls.filter((call) => call.operation === 'steps').length, 1);
  if (plan.outcome === 'planned') {
    assert.deepEqual(plan.selection.whole, ['toy-unit']);
    assert.deepEqual(plan.basePlan.steps.find((step) => step.class === 'test')!.members, toyTests);
  }
});

test('planChange: a producer that fails makes the selection UNKNOWN; the plan is the broad run', async () => {
  const failing = toySource(() => {
    throw new Error('toy producer failed');
  });
  const { input } = planInput({}, { graphs: { sources: [failing], cache: null } });
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  if (plan.outcome !== 'planned') return;
  assert.deepEqual(
    [plan.selection.reason, plan.basePlan.selection, plan.basePlan.unknown],
    ['graph_failed', 'unknown', ['toy/src/shared.ts']],
  );
  assert.deepEqual(plan.basePlan.steps.find((step) => step.class === 'test')!.members, toyTests);
});

test('planChange: on an unknown selection the broad answer replaces an adapter that narrowed', async () => {
  // A narrowing adapter: for the change only the shared test, for the whole tree every test.
  const narrowing = (changed: readonly string[]) =>
    changed.length === toyTreePaths.length
      ? toyAffected()
      : toyAffected(
          ['toy/assets/logo.bin'],
          [{ group: 'toy-unit', members: ['toy/test/shared.test.ts'] }],
        );
  const { input } = planInput(
    { affected: narrowing },
    { changed: ['toy/assets/logo.bin', 'toy/src/shared.ts'] },
  );
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  if (plan.outcome !== 'planned') return;
  assert.deepEqual(plan.selection.groups, [{ group: 'toy-unit', members: toyTests }]);
  assert.deepEqual(plan.basePlan.steps.find((step) => step.class === 'test')!.members, toyTests);
});

test('planChange: a broad answer that is refused, misses a member or has no group blocks', async () => {
  const changed = ['toy/assets/logo.bin', 'toy/src/shared.ts'];
  const first = () => toyAffected(['toy/assets/logo.bin']);
  const cases: [string, (asked: readonly string[]) => ReturnType<typeof toyAffected>, string][] = [
    ['refused', () => refusedAnswer, 'adapter_refused'],
    [
      'a member missing',
      () => toyAffected([], [{ group: 'toy-unit', members: toyTests.slice(1) }]),
      'adapter_refused',
    ],
    ['no group', () => toyAffected([], []), 'selection_unknown'],
  ];
  for (const [label, broad, reason] of cases) {
    const { input } = planInput(
      { affected: (asked) => (asked.length === toyTreePaths.length ? broad(asked) : first()) },
      { changed },
    );
    const plan = await planChange(input);
    assert.equal(plan.outcome === 'blocked' && plan.reason, reason, label);
  }
});

test('claim 4: a changed module that no test reaches narrows nothing', () => {
  const orphan = toyGraph({
    modules: [...toyGraph().modules, { path: 'toy/src/orphan.ts', imports: [], open: false }].sort(
      (one, other) => (one.path < other.path ? -1 : 1),
    ),
  });
  const selection = select(['toy/src/orphan.ts', 'toy/src/shared.ts'], {
    graphs: [{ outcome: 'found', graph: orphan, origin: 'produced' }],
    treePaths: [...toyTreePaths, 'toy/src/orphan.ts'].sort(),
  });
  assert.deepEqual(members(selection), toyTests);
});

test('claim 4: a changed configuration path narrows nothing, even when a test imports it', () => {
  // alpha.ts reads the manifest as a module: the graph knows it, and only alpha.test reaches it.
  const manifest = (configuration: readonly string[]) =>
    toyGraph({
      configuration,
      modules: [
        ...toyGraph().modules.map((module) =>
          module.path === 'toy/src/alpha.ts'
            ? { ...module, imports: ['package.json', 'toy/src/shared.ts'] }
            : module,
        ),
        { path: 'package.json', imports: [], open: false },
      ].sort((one, other) => (one.path < other.path ? -1 : 1)),
    });
  const graphs = (configuration: readonly string[]): GraphLookup[] => [
    { outcome: 'found', graph: manifest(configuration), origin: 'produced' },
  ];
  assert.deepEqual(
    members(select(['package.json'], { graphs: graphs(['package.json']) })),
    toyTests,
  );
  // Twin: a graph that does not name the file as configuration narrows to its importer.
  assert.deepEqual(members(select(['package.json'], { graphs: graphs([]) })), [
    'toy/test/alpha.test.ts',
    ...always,
  ]);
});

test('claim 4: a graph narrows only the groups of its own runner, even for a shared test file', () => {
  const groups: StepGroup[] = [
    { group: 'toy-other', members: ['toy/test/beta.test.ts', 'toy/test/shared.test.ts'] },
    { group: 'toy-unit', members: toyTests },
  ];
  const runners = new Map([
    ['toy-other', 'toy-other-runner'],
    ['toy-unit', 'toy-runner'],
  ]);
  const selection = select(['toy/src/shared.ts'], { affected: toyAffected([], groups), runners });
  // The other runner has no graph: its group, which shares a test file, runs whole.
  assert.deepEqual(members(selection, 'toy-other'), groups[0]!.members);
  assert.equal(members(selection, 'toy-unit').length, 4);
  // A group whose test steps name no single runner is never narrowed.
  const mixed = select(['toy/src/shared.ts'], {
    affected: toyAffected([], groups),
    runners: new Map([['toy-other', null]]),
  });
  assert.deepEqual(members(mixed, 'toy-other'), groups[0]!.members);
  assert.deepEqual(members(mixed, 'toy-unit'), toyTests);
});

test('claim 4: with no changed path a graph narrows nothing', () => {
  assert.deepEqual(members(select([])), toyTests);
});

test('planChange: the runner of a group comes from its test steps; another runner is never narrowed', async () => {
  const { input } = planInput({
    steps: (groups) => toyStepsFor(groups, { runner: 'toy-other-runner' }),
  });
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  if (plan.outcome === 'planned') assert.deepEqual(plan.selection.whole, ['toy-unit']);
});

test('claim 4: a whole group without members is planned with its steps; only narrowing empties', () => {
  const groups: StepGroup[] = [
    { group: 'toy-static', members: [] },
    { group: 'toy-unit', members: toyTests },
  ];
  const selection = select(['toy/src/shared.ts'], {
    affected: toyAffected([], groups),
    whole: ['toy-static'],
  });
  assert.equal(selection.outcome, 'selected');
  if (selection.outcome !== 'selected') return;
  assert.deepEqual(selection.groups[0], { group: 'toy-static', members: [] });
  assert.ok(selection.whole.includes('toy-static'));
  // Without any graph too.
  const tier1 = select(['toy/src/shared.ts'], { affected: toyAffected([], groups), graphs: [] });
  assert.equal(tier1.outcome === 'selected' && tier1.groups.length, 2);
});

test('claim 4: an answer that names an affected test no group holds blocks', () => {
  const affected = answered<'affected'>({
    tests: [
      { path: 'toy/test/alpha.test.ts', testKind: 'unit' },
      { path: 'toy/test/beta.test.ts', testKind: 'unit' },
    ],
    groups: [{ group: 'toy-unit', members: ['toy/test/alpha.test.ts'] }],
    unknown: [],
  });
  assert.deepEqual(select(['toy/test/beta.test.ts'], { affected }), {
    outcome: 'blocked',
    reason: 'adapter_refused',
    unknown: ['toy/test/beta.test.ts'],
    tests: [],
  });
  // Twin: the same answer with the test in its group plans.
  const held = toyAffected(
    [],
    [{ group: 'toy-unit', members: ['toy/test/alpha.test.ts', 'toy/test/beta.test.ts'] }],
  );
  assert.equal(select(['toy/test/beta.test.ts'], { affected: held }).outcome, 'selected');
});

test('planChange: a group with a build or static step is never narrowed', async () => {
  const { input, stub } = planInput({
    steps: (groups) =>
      answered<'steps'>({
        steps: [
          ...(toyStepsFor(groups) as { output: StackOutputs['steps'] }).output.steps,
          ...groups.map(({ group }) => ({
            group,
            step: buildStep({ label: 'toy-check', class: 'static', fixed: false }),
            qualification: { outcome: 'qualified' as const, reason: null },
            listing: null,
            report: null,
          })),
        ],
      }),
  });
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  assert.equal(stub.calls.filter((call) => call.operation === 'steps').length, 1);
  if (plan.outcome === 'planned') {
    assert.deepEqual(plan.selection.whole, ['toy-unit']);
    assert.ok(plan.basePlan.steps.some((step) => step.label === 'toy-check'));
  }
});

test('planChange: a graph source must match the runner and version the adapter describes', async () => {
  // Another version of a described runner: foreign, never asked, the selection UNKNOWN.
  const other = { ...toySource(), runnerVersion: 2 };
  const { input } = planInput({}, { graphs: { sources: [other], cache: null } });
  const plan = await planChange(input);
  assert.deepEqual(other.produced, []);
  assert.ok(plan.outcome === 'planned' && plan.selection.reason === 'graph_failed');
  // A runner the adapter does not describe: not asked, nothing narrowed, the selection complete.
  const stranger = { ...toySource(), runner: 'toy-stranger' };
  const { input: second } = planInput({}, { graphs: { sources: [stranger], cache: null } });
  const complete = await planChange(second);
  assert.deepEqual(stranger.produced, []);
  assert.ok(complete.outcome === 'planned' && complete.selection.selection === 'complete');
  assert.ok(complete.outcome === 'planned' && complete.selection.narrowed.length === 0);
});

test('planChange: the broad run keeps every step of the change answer a broad answer left out', async () => {
  const contractRisk = toyContract({ risks: ['toy-risk'] });
  const riskStep = testStep('toy/test/alpha.test.ts', { label: 'toy-risky', risks: ['toy-risk'] });
  const { input } = planInput(
    {
      affected: (asked) =>
        toyAffected(asked.length === toyTreePaths.length ? [] : ['toy/assets/logo.bin']),
      // The change's answer holds a risk step; the broad answer (second call) leaves it out.
      steps: (groups, call) =>
        call === 1
          ? answered<'steps'>({
              steps: [
                ...(toyStepsFor(groups) as { output: StackOutputs['steps'] }).output.steps,
                {
                  group: 'toy-unit',
                  step: riskStep,
                  qualification: { outcome: 'qualified', reason: null },
                  listing: null,
                  report: null,
                },
              ],
            })
          : toyStepsFor(groups),
    },
    { changed: ['toy/assets/logo.bin', 'toy/src/shared.ts'], contract: contractRisk },
  );
  const plan = await planChange(input);
  assert.equal(plan.outcome, 'planned');
  if (plan.outcome === 'planned')
    assert.ok(plan.basePlan.steps.some((step) => step.label === 'toy-risky'));
});

test('planChange: a broad answer that names a test no group holds blocks; its twin plans', async () => {
  const changed = ['toy/assets/logo.bin', 'toy/src/shared.ts'];
  const unheld = answered<'affected'>({
    tests: [...toyTests, 'toy/test/extra.test.ts'].map((path) => ({ path, testKind: 'unit' })),
    groups: [{ group: 'toy-unit', members: toyTests }],
    unknown: [],
  });
  for (const [broad, outcome] of [
    [unheld, 'blocked'],
    [toyAffected(), 'planned'],
  ] as const) {
    const { input } = planInput(
      {
        affected: (asked) =>
          asked.length === toyTreePaths.length ? broad : toyAffected(['toy/assets/logo.bin']),
      },
      { changed },
    );
    const plan = await planChange(input);
    assert.equal(plan.outcome, outcome);
    if (plan.outcome === 'blocked') assert.equal(plan.reason, 'adapter_refused');
  }
});

test('planChange: narrowed steps of another runner keep the group whole; the same runner narrows', async () => {
  for (const [runner, narrowed] of [
    ['toy-other-runner', false],
    ['toy-runner', true],
  ] as const) {
    const { input } = planInput({
      steps: (groups, call) => (call === 1 ? toyStepsFor(groups) : toyStepsFor(groups, { runner })),
    });
    const plan = await planChange(input);
    assert.equal(plan.outcome, 'planned');
    if (plan.outcome !== 'planned') return;
    const unit = plan.basePlan.steps.find((step) => step.class === 'test')!;
    assert.equal(unit.members.length, narrowed ? 4 : toyTests.length, runner);
    assert.deepEqual(plan.selection.narrowed, narrowed ? ['toy-unit'] : [], runner);
  }
});

test('planChange: a broad answer that repeats a step without its risk blocks; a new label does not', async () => {
  const changed = ['toy/assets/logo.bin', 'toy/src/shared.ts'];
  const affected = (asked: readonly string[]) =>
    toyAffected(asked.length === toyTreePaths.length ? [] : ['toy/assets/logo.bin']);
  for (const [broad, outcome] of [
    [{ risks: [] as string[] }, 'blocked'],
    [{ label: 'toy-broad' }, 'planned'],
  ] as const) {
    const { input } = planInput(
      {
        affected,
        steps: (groups, call) =>
          call === 1
            ? toyStepsFor(groups, { risks: ['toy-risk'] })
            : toyStepsFor(groups, { risks: ['toy-risk'], ...broad }),
      },
      { changed, contract: toyContract({ risks: ['toy-risk'] }) },
    );
    const plan = await planChange(input);
    assert.equal(plan.outcome, outcome);
    if (plan.outcome === 'blocked') assert.equal(plan.reason, 'adapter_refused');
    if (plan.outcome === 'planned')
      assert.ok(
        plan.basePlan.steps.every(
          (step) => step.class !== 'test' || step.risks.includes('toy-risk'),
        ),
      );
  }
});
