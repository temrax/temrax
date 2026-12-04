// The installed `node` stack adapter run as its own process through the supervisor, and the test
// step it proposes run through the supervisor too: the path verify takes (record 0004 decisions
// 9 to 11). Invented project in the test's own folder; no network, no port.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, stackAdapter, type StackAdapter } from '@temrax/core/evidence';
import { nativeExecution } from '@temrax/supervisor/execution';
import { createPrivateFolder } from '../src/places.ts';
import { supervisedStackTransport, type InstalledStack } from '../src/stacks.ts';

const tree = 'b'.repeat(40);
const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('later', { todo: true });\n";

function removeAll(folder: string): void {
  if (process.platform !== 'win32')
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true }))
      if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o700);
  rmSync(folder, { recursive: true, force: true });
}

function world(t: TestContext, files: Readonly<Record<string, string>>) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-stack-adapter-')));
  t.after(() => removeAll(root));
  const project = join(root, 'project');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  }
  const jobs = join(root, 'jobs');
  createPrivateFolder(jobs, process.platform, process.env);
  let lane = 0;
  const execution = () => nativeExecution(join(jobs, `lane-${(lane += 1)}`));
  // The names a Node process needs, each once as the environment spells it.
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && ['systemroot', 'path', 'temp', 'tmp'].includes(name.toLowerCase()))
      environment[name] = value;
  const adapter = (name: string): StackAdapter =>
    stackAdapter(
      {
        exchange: (request) =>
          supervisedStackTransport({
            execution: execution(),
            node: process.execPath,
            adapter: name as InstalledStack,
            cwd: project,
            environment,
          }).exchange(request),
      },
      tree,
    );
  return { project, execution, environment, adapter };
}

const toyFiles = {
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': passing,
  'test/b.test.mjs': passing,
};

test('the node adapter answers through the supervisor and its test step is read back', async (t) => {
  const { project, execution, environment, adapter } = world(t, toyFiles);
  const node = adapter('node');
  const described = await node.describe();
  assert.equal(described.outcome, 'answered');
  assert.deepEqual(described.outcome === 'answered' && described.output.runners, [
    { runner: 'node', runnerVersion: 1 },
    { runner: 'playwright', runnerVersion: 1 },
    { runner: 'vitest', runnerVersion: 1 },
  ]);
  const affected = await node.affected(['test/a.test.mjs']);
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  const proposed = await node.steps(affected.output.groups);
  assert.equal(proposed.outcome, 'answered');
  if (proposed.outcome !== 'answered') return;
  const [entry] = proposed.output.steps;
  assert.deepEqual(entry!.qualification, { outcome: 'qualified', reason: null });
  const step = identifyStep(entry!.step);
  const inventory = await node.inventory([step]);
  assert.deepEqual(
    inventory.outcome === 'answered' && inventory.output.steps[0]!.outcome,
    'not_listable',
  );
  // What the core does with the step: resolve the tool to the project's Node (here this host's
  // only Node), prepare the output folder and run the argument vector through the supervisor.
  assert.equal(step.command.tool, 'node');
  mkdirSync(join(project, '.temrax', 'reports'), { recursive: true });
  const ran = await execution()({
    executable: process.execPath,
    cwd: project,
    args: step.command.args,
    env: environment,
    input: '',
  });
  assert.equal(ran.confirmedEnd, true);
  const evidence = await node.evidence(step, step.outputs[0]!, ran.code);
  assert.deepEqual(evidence.outcome === 'answered' && evidence.output.cases, {
    total: 4,
    passed: 2,
    failed: 0,
    skipped: 2,
  });
});

test('a report that was never written is no result', async (t) => {
  const { adapter } = world(t, toyFiles);
  const node = adapter('node');
  const affected = await node.affected([]);
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  const proposed = await node.steps(affected.output.groups);
  if (proposed.outcome !== 'answered') return assert.fail('steps refused');
  const step = identifyStep(proposed.output.steps[0]!.step);
  assert.deepEqual(await node.evidence(step, step.outputs[0]!, 0), {
    outcome: 'refused',
    reason: 'tool_failed',
  });
});

test('an adapter the installation does not have gives no answer', async (t) => {
  const { project, execution, environment } = world(t, toyFiles);
  // Both calls share one lane: the installed adapter answering through the same supervisor is the
  // positive control, so a launcher the host blocks cannot make this test pass.
  const lane = execution();
  const through = (name: string) =>
    stackAdapter(
      {
        exchange: (request) =>
          supervisedStackTransport({
            execution: lane,
            node: process.execPath,
            adapter: name as InstalledStack,
            cwd: project,
            environment,
          }).exchange(request),
      },
      tree,
    );
  assert.deepEqual(await through('python').describe(), {
    outcome: 'invalid',
    reason: 'transport_failed',
  });
  assert.equal((await through('node').describe()).outcome, 'answered');
});
