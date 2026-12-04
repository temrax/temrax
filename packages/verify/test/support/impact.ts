// An invented project for impact selection: its test graph, the tree's paths and a stub stack
// adapter that answers from hand-written data and records every call.
import type {
  StackAdapter,
  StackOutputs,
  StackResult,
  StepDraft,
  StepGroup,
  TestGraphSource,
} from '@temrax/core/evidence';
import { testGraphText, type GraphModule, type TestGraph } from '../../src/index.ts';
import { buildStep, testStep } from './world.ts';

export const toyTree = 'a'.repeat(40);
export const toyDigest = 'c'.repeat(64);

/** module -> its imports; `open` marks a module that loads something the graph cannot name. */
const imports: Record<string, readonly string[]> = {
  'toy/src/shared.ts': [],
  'toy/src/alpha.ts': ['toy/src/shared.ts'],
  'toy/src/beta.ts': [],
  'toy/src/gamma.ts': ['toy/src/beta.ts'],
  'toy/src/dynamic.ts': [],
  'toy/dist/out.js': [],
  'toy/test/alpha.test.ts': ['toy/src/alpha.ts'],
  'toy/test/beta.test.ts': ['toy/src/beta.ts'],
  'toy/test/gamma.test.ts': ['toy/src/gamma.ts'],
  'toy/test/shared.test.ts': ['toy/src/shared.ts'],
  'toy/test/dynamic.test.ts': ['toy/src/dynamic.ts'],
  'toy/test/built.test.ts': ['toy/dist/out.js'],
};
const openModules = new Set(['toy/src/dynamic.ts']);
export const toyTests = Object.keys(imports)
  .filter((path) => path.startsWith('toy/test/'))
  .sort();

export function toyGraph(overrides: Partial<TestGraph> = {}): TestGraph {
  const modules: GraphModule[] = Object.keys(imports)
    .sort()
    .map((path) => ({ path, imports: [...imports[path]!].sort(), open: openModules.has(path) }));
  return {
    schemaVersion: 1,
    kind: 'test-graph',
    tree: toyTree,
    runner: 'toy-runner',
    runnerVersion: 1,
    tests: toyTests,
    modules,
    configuration: ['package.json'],
    ...overrides,
  };
}

/** Every path of the tree: the graph's modules except the built file, and two more files. */
export const toyTreePaths = [
  ...Object.keys(imports).filter((path) => path !== 'toy/dist/out.js'),
  'docs/toy.md',
  'package.json',
].sort();

export interface ToySource extends TestGraphSource {
  readonly produced: string[];
}
export function toySource(text: () => string = () => testGraphText(toyGraph())): ToySource {
  const produced: string[] = [];
  return {
    runner: 'toy-runner',
    runnerVersion: 1,
    produced,
    async produce(tree: string): Promise<string> {
      produced.push(tree);
      return text();
    },
  };
}

export function answered<K extends keyof StackOutputs>(output: StackOutputs[K]): StackResult<K> {
  return { outcome: 'answered', output } as StackResult<K>;
}
export const refusedAnswer = { outcome: 'refused', reason: 'unavailable' } as const;
export const invalidAnswer = { outcome: 'invalid', reason: 'mismatched_answer' } as const;

/** The `affected` answer of the toy adapter: one group with every test, and `unknown` as given. */
export function toyAffected(
  unknown: readonly string[] = [],
  groups: readonly StepGroup[] = [{ group: 'toy-unit', members: toyTests }],
): StackResult<'affected'> {
  return answered<'affected'>({
    tests: groups.flatMap((group) => group.members.map((path) => ({ path, testKind: 'unit' }))),
    groups,
    unknown,
  });
}

/** One test step per group over the members asked for. */
export function toyStepsFor(
  groups: readonly StepGroup[],
  overrides: Partial<StepDraft> = {},
): StackResult<'steps'> {
  return answered<'steps'>({
    steps: groups.map(({ group, members }) => ({
      group,
      step: testStep(members[0]!, {
        label: group,
        members: [...members],
        command: { tool: 'node', args: ['--test', ...members], cwd: '.' },
        ...overrides,
      }),
      qualification: { outcome: 'qualified', reason: null },
      listing: null,
      report: null,
    })),
  });
}

export interface ToyAdapter extends StackAdapter {
  readonly calls: { readonly operation: string; readonly input: unknown }[];
}
export interface ToyAdapterOptions {
  readonly describe?: StackResult<'describe'>;
  readonly affected?: (changed: readonly string[]) => StackResult<'affected'>;
  readonly steps?: (groups: readonly StepGroup[], call: number) => StackResult<'steps'>;
}
export function toyAdapter(options: ToyAdapterOptions = {}): ToyAdapter {
  const calls: { operation: string; input: unknown }[] = [];
  let stepCalls = 0;
  const unused = async (): Promise<never> => {
    throw new Error('not part of planning');
  };
  return {
    calls,
    async describe() {
      calls.push({ operation: 'describe', input: null });
      return (
        options.describe ??
        answered<'describe'>({
          adapter: 'toy',
          adapterVersion: 1,
          pathClasses: ['source', 'test'],
          testKinds: ['unit'],
          runners: [{ runner: 'toy-runner', runnerVersion: 1 }],
          riskClasses: ['toy-risk'],
          fixed: [buildStep({ fixed: false })],
        })
      );
    },
    async layout() {
      return unused();
    },
    async affected(changed) {
      calls.push({ operation: 'affected', input: [...changed] });
      return (options.affected ?? (() => toyAffected()))(changed);
    },
    async steps(groups) {
      calls.push({ operation: 'steps', input: groups.map((group) => ({ ...group })) });
      stepCalls += 1;
      return (options.steps ?? ((asked) => toyStepsFor(asked)))(groups, stepCalls);
    },
    async inventory() {
      return unused();
    },
    async evidence() {
      return unused();
    },
  };
}
