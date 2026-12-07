// Counter-test of the binding check before and after each dispatch, written from the README
// contract (section "Execution") alone. Its oracle reads the toy checkout with Git directly: the
// checkout still holds the bound state when `HEAD` is the bound head and `git status` lists nothing
// but untracked files inside the declared outputs and reports of obligations already dispatched.
// Each disturbance and each harmless twin runs at two moments: made by the build step's own command
// (the check after that dispatch must see it) and made while the first test step's evidence is read
// (the check before the next dispatch must see it). Fixtures: support/execution.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import { parseVerifyRecord, type StepBody } from '@temrax/schema/verify';
import { executePlan, loadJournal, readExecutionRecord } from '../src/index.ts';
import { ends, executionWorld, toyAdapter, type ExecutionWorld } from './support/execution.ts';
import { allGreen, bytes, executed, result } from './support/execution-cases.ts';

type Run = ReturnType<typeof executed>;
type Moment = 'after' | 'before';

interface Action {
  readonly name: string;
  readonly disturbs: boolean;
  act(world: ExecutionWorld): void;
}

const checkoutOf = (world: ExecutionWorld) => world.world.toy.repository;
/** Git on the toy checkout that never writes its index (no refresh of stat data). */
const readGit = (world: ExecutionWorld, ...args: string[]) =>
  world.world.toy.run('--no-optional-locks', ...args);

/** The paths obligations already handed to the slot API may write: declared outputs and reports. */
function dispatchedAreas(world: ExecutionWorld): string[] {
  const dispatched = new Set(world.witnessed.map((call) => world.stepOf(call.member).id));
  return world
    .obligations()
    .filter((obligation) => dispatched.has(obligation.step.id))
    .flatMap((obligation) => [
      ...obligation.step.outputs,
      ...(obligation.report ? [obligation.report.path] : []),
    ]);
}

const liesIn = (path: string, area: string) =>
  area.endsWith('/') ? path.startsWith(area) : path === area || path.startsWith(`${area}/`);

/** The oracle: does the checkout still hold what the binding names? */
function holdsBinding(world: ExecutionWorld): boolean {
  if (readGit(world, 'rev-parse', 'HEAD') !== world.admission.binding.head) return false;
  const areas = dispatchedAreas(world);
  // The helper trims its output; a first entry that loses its leading blank is still no `??`.
  return readGit(world, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
    .split('\0')
    .filter((entry) => entry !== '')
    .every(
      (entry) => entry.startsWith('?? ') && areas.some((area) => liesIn(entry.slice(3), area)),
    );
}

function flipCaseOfFirstByte(file: string): void {
  const content = readFileSync(file);
  content[0] = content[0]! ^ 0x20;
  writeFileSync(file, content);
}

function moveBranchToParent(world: ExecutionWorld): void {
  const parent = readGit(world, 'rev-parse', 'HEAD^');
  assert.equal(parent, world.admission.binding.base);
  world.world.toy.run('update-ref', readGit(world, 'symbolic-ref', 'HEAD'), parent);
}

const actions: readonly Action[] = [
  {
    name: 'a changed byte in a tracked file',
    disturbs: true,
    act: (world) => flipCaseOfFirstByte(join(checkoutOf(world), 'toy/src/alpha.ts')),
  },
  {
    name: 'a deleted tracked file',
    disturbs: true,
    act: (world) => rmSync(join(checkoutOf(world), 'toy/src/beta.ts')),
  },
  {
    name: 'a new untracked file outside every output and report',
    disturbs: true,
    act: (world) => writeFileSync(join(checkoutOf(world), 'toy/planted.ts'), '// planted\n'),
  },
  {
    name: 'a branch moved to the parent of the bound head',
    disturbs: true,
    act: moveBranchToParent,
  },
  {
    name: "a file in the build step's declared output folder",
    disturbs: false,
    act: (world) => {
      mkdirSync(join(checkoutOf(world), 'toy/dist'), { recursive: true });
      writeFileSync(join(checkoutOf(world), 'toy/dist/out.js'), '// built\n');
    },
  },
  {
    name: 'a tracked file rewritten with its own bytes',
    disturbs: false,
    act: (world) => {
      const file = join(checkoutOf(world), 'docs/toy.md');
      writeFileSync(file, readFileSync(file));
    },
  },
];

interface Observed {
  readonly run: Run;
  /** The oracle right before and right after the action. */
  readonly clean: { readonly before: boolean; readonly after: boolean };
  /** The step whose evidence was read when the action was made (the `before` moment only). */
  readonly evidenceStep: StepBody | null;
}

async function runWith(world: ExecutionWorld, moment: Moment, action: Action): Promise<Observed> {
  const oracle: boolean[] = [];
  const perform = () => {
    oracle.push(holdsBinding(world));
    action.act(world);
    oracle.push(holdsBinding(world));
  };
  const read: StepBody[] = [];
  const toy = toyAdapter(checkoutOf(world));
  const adapter: StackAdapter = {
    ...toy,
    async evidence(step, report, exit) {
      const answer = await toy.evidence(step, report, exit);
      if (moment === 'before' && read.length === 0) perform();
      read.push(step);
      return answer;
    },
  };
  const scripts =
    moment === 'after' ? { ...allGreen, build: ends(0, undefined, perform) } : allGreen;
  const run = executed(await executePlan(world.input(scripts, { adapter })));
  assert.equal(oracle.length, 2, 'the action was made exactly once');
  return {
    run,
    clean: { before: oracle[0]!, after: oracle[1]! },
    evidenceStep: moment === 'before' ? read[0]! : null,
  };
}

/** The execution record's `tree` of every journalled dispatch with a terminal entry, by step. */
async function treesByStep(world: ExecutionWorld, run: Run): Promise<Map<string, string>> {
  const trees = new Map<string, string>();
  for (const entry of loadJournal(world.journalRoot, run.run).dispatches) {
    if (entry.terminal === null) continue;
    const dispatch = parseVerifyRecord(await bytes(world, entry.dispatch), 'dispatch');
    trees.set(
      dispatch.step,
      readExecutionRecord(await bytes(world, entry.terminal.execution)).tree,
    );
  }
  return trees;
}

const witnessedSteps = (world: ExecutionWorld) =>
  world.witnessed.map((call) => world.stepOf(call.member).id);

function assertGreen(world: ExecutionWorld, run: Run, trees: Map<string, string>): void {
  assert.equal(run.verdict, 'passed');
  assert.ok(run.obligations.every((entry) => entry.outcome === 'passed'));
  assert.equal(trees.size, world.admission.steps.length);
  assert.ok([...trees.values()].every((tree) => tree === 'intact'));
}

async function assertAfterDispatch(world: ExecutionWorld, observed: Observed): Promise<void> {
  const { run, clean } = observed;
  const trees = await treesByStep(world, run);
  const build = result(run, world, 'build');
  const changed = clean.after === false;
  assert.equal(build.outcome === 'blocked' && build.reason === 'tree_changed', changed);
  assert.equal(trees.get(build.step), changed ? 'changed' : 'intact');
  if (!changed) return assertGreen(world, run, trees);
  assert.equal(run.verdict, 'blocked');
  assert.deepEqual(witnessedSteps(world), [build.step]);
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
}

async function assertBeforeDispatch(world: ExecutionWorld, observed: Observed): Promise<void> {
  const { run, clean, evidenceStep } = observed;
  const trees = await treesByStep(world, run);
  const read = run.obligations.find((entry) => entry.step === evidenceStep!.id)!;
  assert.equal(read.outcome, 'passed');
  assert.equal(trees.get(read.step), 'intact');
  const blocked = run.obligations.filter(
    (entry) => entry.outcome === 'blocked' && entry.reason === 'tree_changed',
  );
  assert.equal(blocked.length === 1, clean.after === false);
  if (clean.after) return assertGreen(world, run, trees);
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'stale_plan');
  assert.deepEqual(witnessedSteps(world), [world.stepOf('build').id, read.step]);
  assert.ok(!witnessedSteps(world).includes(blocked[0]!.step), 'never handed to the slot API');
}

const momentName = {
  after: 'made by the build command, is judged by the check after that dispatch',
  before: 'made while evidence is read, is judged by the check before the next dispatch',
} as const;

for (const moment of ['after', 'before'] as const) {
  for (const action of actions) {
    const expectation = action.disturbs ? 'it stops the run tree_changed' : 'the run stays green';
    test(`${action.name}, ${momentName[moment]}: ${expectation}`, async (t) => {
      const world = await executionWorld(t);
      const observed = await runWith(world, moment, action);
      assert.equal(observed.clean.before, true, 'the oracle: clean right before the action');
      assert.equal(observed.clean.after, !action.disturbs, 'the oracle: the action disturbs');
      await (moment === 'after' ? assertAfterDispatch : assertBeforeDispatch)(world, observed);
    });
  }
}
