// Claim 14: a real run of the public synthetic suite on the second stack. The suite is read exactly
// (`readSyntheticSuite`: no link, only its own files, identifiers resolved to its own folders) and
// only then copied into the test's own folder, where it is the checkout: nothing outside it reaches
// the run. The installed `python` adapter answers through the supervisor, and pytest's listing and
// the test step run through the supervisor with the project's own Python, as the core will run
// them. The run needs a Python with pytest (`TEMRAX_PYTHON`); without one it is skipped and named,
// never passed.
import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSyntheticSuite, SyntheticRefusal } from '@temrax/bench/synthetic';
import { identifyStep, stackAdapter } from '@temrax/core/evidence';
import { nativeExecution } from '@temrax/supervisor/execution';
import { createPrivateFolder } from '../src/places.ts';
import { supervisedStackTransport } from '../src/stacks.ts';

const suite = fileURLToPath(new URL('../../bench/synthetic/', import.meta.url));
const python = process.env['TEMRAX_PYTHON'];
const tree = 'e'.repeat(40);

/**
 * The suite at `source`, read and accepted, copied into the test's own folder with the reference
 * or the initial state in place: the replacement uses only the folders the reader resolved.
 */
function copySuite(t: TestContext, source: string, state: 'reference' | 'initial') {
  const read = readSyntheticSuite(source);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-synthetic-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'suite');
  cpSync(source, project, { recursive: true });
  if (state === 'initial')
    for (const { folders } of read.tasks) {
      rmSync(join(project, folders.reference), { recursive: true });
      renameSync(join(project, folders.initial), join(project, folders.reference));
    }
  return { read, root, project };
}

function world(t: TestContext, state: 'reference' | 'initial') {
  const { read, root, project } = copySuite(t, suite, state);
  const jobs = join(root, 'jobs');
  createPrivateFolder(jobs, process.platform, process.env);
  let lane = 0;
  const execution = () => nativeExecution(join(jobs, `lane-${(lane += 1)}`));
  // The names a Python and a Node process need, each once as the environment spells it.
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && ['systemroot', 'path', 'temp', 'tmp'].includes(name.toLowerCase()))
      environment[name] = value;
  const adapter = stackAdapter(
    {
      exchange: (request) =>
        supervisedStackTransport({
          execution: execution(),
          node: process.execPath,
          adapter: 'python',
          cwd: project,
          environment,
        }).exchange(request),
    },
    tree,
  );
  return { tasks: read.tasks, project, execution, environment, adapter };
}

test('a suite that is not exactly the suite is refused before anything is copied', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-synthetic-hostile-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A task identifier that climbs out of the suite, next to a folder it would name.
  const hostile = join(root, 'deep', 'suite');
  cpSync(suite, hostile, { recursive: true });
  mkdirSync(join(root, 'victim', 'reference'), { recursive: true });
  writeFileSync(join(root, 'victim', 'reference', 'canary.txt'), 'untouched');
  const inventory = JSON.parse(readFileSync(join(hostile, 'inventory.json'), 'utf8')) as {
    tasks: { id: string }[];
  };
  inventory.tasks[0]!.id = '../../victim';
  writeFileSync(join(hostile, 'inventory.json'), JSON.stringify(inventory));
  for (const state of ['reference', 'initial'] as const)
    assert.throws(
      () => copySuite(t, hostile, state),
      (error: unknown) => error instanceof SyntheticRefusal && error.code === 'invalid_inventory',
    );
  assert.equal(readFileSync(join(root, 'victim', 'reference', 'canary.txt'), 'utf8'), 'untouched');
});

/** The core's path through one run: plan, listing, inventory, test step, evidence. */
async function run(t: TestContext, state: 'reference' | 'initial') {
  const { tasks, project, execution, environment, adapter } = world(t, state);
  const handInventory = tasks
    .flatMap((task) => task.cases.map((name) => `${task.oracle}::${name}`))
    .sort();
  const affected = await adapter.affected([]);
  if (affected.outcome !== 'answered') return assert.fail('affected refused');
  assert.deepEqual(affected.output.groups, [
    { group: 'pytest', members: tasks.map((task) => task.oracle).sort() },
  ]);
  const proposed = await adapter.steps(affected.output.groups);
  if (proposed.outcome !== 'answered') return assert.fail('steps refused');
  const [entry] = proposed.output.steps;
  assert.deepEqual(entry!.qualification, { outcome: 'qualified', reason: null });
  const step = identifyStep(entry!.step);
  const listing = entry!.listing!;
  const listed = await execution()({
    executable: python!,
    cwd: project,
    args: listing.args,
    env: environment,
    input: '',
  });
  assert.equal(listed.confirmedEnd, true);
  assert.equal(listed.code, 0);
  // pytest's own listing names exactly the hand-written cases.
  assert.deepEqual(listed.stdout.split(/\r?\n/u).slice(0, -3).sort(), handInventory);
  mkdirSync(join(project, '.temrax', 'reports'), { recursive: true });
  writeFileSync(join(project, listing.report), listed.stdout);
  const inventory = await adapter.inventory([step], [{ step: step.id, report: listing.report }]);
  assert.deepEqual(
    inventory.outcome === 'answered' && inventory.output.steps[0]!.files,
    tasks
      .map((task) => ({ path: task.oracle, testKind: 'pytest', cases: task.cases.length }))
      .sort((one, other) => (one.path < other.path ? -1 : 1)),
  );
  const ran = await execution()({
    executable: python!,
    cwd: project,
    args: step.command.args,
    env: environment,
    input: '',
  });
  assert.equal(ran.confirmedEnd, true);
  const evidence = await adapter.evidence(step, step.outputs[0]!, ran.code);
  if (evidence.outcome !== 'answered') return assert.fail(`evidence ${evidence.reason}`);
  return { code: ran.code, evidence: evidence.output };
}

const skip = python === undefined ? 'TEMRAX_PYTHON names no Python with pytest' : false;

test('the reference state passes every hand-listed case', { skip }, async (t) => {
  const { code, evidence } = await run(t, 'reference');
  assert.equal(code, 0);
  assert.deepEqual(evidence.cases, { total: 47, passed: 47, failed: 0, skipped: 0 });
});

test(
  'the initial state fails every hand-listed case: the oracle tells them apart',
  { skip },
  async (t) => {
    const { code, evidence } = await run(t, 'initial');
    assert.equal(code, 1);
    assert.deepEqual(evidence.cases, { total: 47, passed: 0, failed: 47, skipped: 0 });
  },
);
