// Claim 3: evidence is reused only for identical effective inputs. The execution witness is the
// toy slot API: every command a hold is asked to run is recorded, independently of the journal and
// the records. Each refusal with its reason beside the eligible twin that is reused without a fresh
// execution mark. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord, type BasePlan } from '@temrax/schema/verify';
import {
  admitPlan,
  canonicalJson,
  createJournal,
  executePlan,
  planBinding,
  planScaffold,
  type AdmittedPlan,
  type ExecutionInput,
  type ExecutionRun,
  type ReuseGrant,
} from '../src/index.ts';
import { ends, executionWorld, toyReport, type ExecutionWorld } from './support/execution.ts';
import { buildStep, temporaryFolder, testStep, toyGroups } from './support/world.ts';

const green = toyReport({ passed: 3, failed: 0 });
const red = toyReport({ passed: 2, failed: 1 });
const allGreen = { build: ends(0), alpha: ends(0, green), beta: ends(0, green) };
// An invented grant: the toy adapter's name and version, a made-up evidence digest.
const grant: ReuseGrant = { adapter: 'toy-stack', version: 1, evidence: 'f'.repeat(64) };
const runId = (n: number) => n.toString(16).padStart(32, '0');

function executed(run: ExecutionRun) {
  assert.equal(run.outcome, 'executed', JSON.stringify(run));
  return run as Extract<ExecutionRun, { outcome: 'executed' }>;
}
const resultOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.obligations.find((entry) => entry.step === world.stepOf(member).id)!;
const reasonOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) =>
  run.reuse.fresh.find((entry) => entry.step === world.stepOf(member).id)?.reason ?? null;
const reusedOf = (run: ReturnType<typeof executed>, world: ExecutionWorld, member: string) => {
  const result = resultOf(run, world, member);
  return result.outcome === 'passed' ? result.reused : null;
};
const callsOf = (world: ExecutionWorld, member: string) =>
  world.witnessed.filter((call) => call.member === member).length;

/** The execution input of run `n` with the plan's records and a reuse request. */
function withReuse(
  world: ExecutionWorld,
  scripts: Parameters<ExecutionWorld['input']>[0],
  n: number,
  overrides: Partial<ExecutionInput> = {},
  plan: { admission: AdmittedPlan; basePlan: BasePlan } | null = null,
): ExecutionInput {
  // The reports of an earlier run are in the evidence store; a verify command clears its report
  // folder before the next run (a project ignores it), so the checkout starts clean.
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  return world.input(scripts, {
    run: runId(n),
    ...(plan === null ? {} : { admission: plan.admission }),
    records: {
      basePlan: plan?.basePlan ?? world.world.plan,
      contract: world.world.contract,
      approvals: world.world.store,
    },
    reuse: { grant, resume: null },
    ...overrides,
  });
}

/** Commits `files` on the candidate and admits the plan of the new head. */
async function readmit(world: ExecutionWorld, files: Readonly<Record<string, string>>) {
  const toy = world.world.toy;
  // The earlier run's reports are not part of the change.
  rmSync(join(toy.repository, '.toy-reports'), { recursive: true, force: true });
  toy.commit(files, 'Toy follow-up');
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow();
  const binding = planBinding({
    head: toy.run('rev-parse', 'HEAD'),
    tree: toy.run('rev-parse', 'HEAD^{tree}'),
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted');
  return { admission: admitted as AdmittedPlan, basePlan: plan };
}

test('an eligible original is reused without a fresh execution mark; the record names it', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  assert.equal(first.reuse.state, 'granted');
  assert.equal(world.witnessed.length, 3);
  assert.equal(reasonOf(first, world, 'beta'), 'no_original');
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(second.verdict, 'passed');
  // No command ran: the witness saw nothing new.
  assert.equal(world.witnessed.length, 3);
  for (const member of ['build', 'alpha', 'beta']) {
    const reused = reusedOf(second, world, member);
    assert.ok(reused, member);
    assert.equal(reused.run, runId(1));
    const record = parseVerifyRecord(
      Buffer.from((await world.store.get(reused.record))!).toString('utf8'),
      'step-record',
    );
    assert.equal(record.origin, 'reused');
    assert.equal(record.run, runId(2));
    assert.equal(record.original?.record, reused.original);
    assert.equal(record.original?.run, runId(1));
    assert.equal(record.original?.head, world.admission.binding.head);
  }
});

test('without a covering tier-3 grant nothing is reused, a resume included', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const cases: [Partial<ExecutionInput>, string][] = [
    [{ reuse: { grant: null, resume: null } }, 'tier_unqualified'],
    [{ reuse: { grant: null, resume: runId(1) } }, 'tier_unqualified'],
    [{ reuse: { grant: { ...grant, version: 2 }, resume: null } }, 'tier_unqualified'],
    [{ reuse: { grant: { ...grant, adapter: 'other-stack' }, resume: null } }, 'tier_unqualified'],
    [
      { reuse: { grant: { ...grant, evidence: 'not a digest' }, resume: null } },
      'tier_unqualified',
    ],
    [{ reuse: undefined }, 'not_requested'],
  ];
  let n = 2;
  for (const [overrides, state] of cases) {
    const before = world.witnessed.length;
    const run = executed(await executePlan(withReuse(world, allGreen, n++, overrides)));
    assert.equal(run.reuse.state, state);
    assert.equal(world.witnessed.length, before + 3);
    assert.ok(
      run.obligations.every((entry) => entry.outcome === 'passed' && entry.reused === null),
    );
  }
});

test("one changed byte anywhere in the tree refuses every original, outside a step's scope too", async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // Shared configuration outside the tests' declared scope (`toy/`) that a step may still read.
  const outside = await readmit(world, { 'docs/toy.md': '# Toy\n\nThe toy library!\n' });
  const second = executed(await executePlan(withReuse(world, allGreen, 2, {}, outside)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'inputs_changed', member);
  // One byte inside the scope.
  const inside = await readmit(world, { 'toy/src/alpha.ts': 'export const alpha = 5;\n' });
  const third = executed(await executePlan(withReuse(world, allGreen, 3, {}, inside)));
  for (const member of ['alpha', 'beta', 'build'])
    assert.equal(reasonOf(third, world, member), 'inputs_changed', member);
  assert.equal(callsOf(world, 'alpha'), 3);
  // Twin: the same head again reuses everything.
  const fourth = executed(await executePlan(withReuse(world, allGreen, 4, {}, inside)));
  assert.ok(fourth.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
});

test("an ignored file that a step may read refuses the original; the step's own outputs do not", async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  // The build writes the same output each time: the tests that may read it see the same state.
  const build = ends(0, undefined, (checkout) => {
    mkdirSync(join(checkout, 'toy-build-output/app'), { recursive: true });
    writeFileSync(join(checkout, 'toy-build-output/app/main.js'), 'built\n');
  });
  mkdirSync(join(root, 'toy-build-output'), { recursive: true });
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'one\n');
  executed(await executePlan(withReuse(world, { ...allGreen, build }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build }, 2)));
  assert.ok(twin.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
  // An ignored file no step writes changes: every step may read it.
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'two\n');
  const changed = executed(await executePlan(withReuse(world, { ...allGreen, build }, 3)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(changed, world, member), 'inputs_changed', member);
});

test('a step without a declared scope still binds the whole tree', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? { group: group.group, steps: group.steps.map((step) => ({ ...step, inputs: [] })) }
      : group,
  );
  const world = await executionWorld(t, { groups });
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const changed = await readmit(world, { 'docs/toy.md': '# Toy\n\nAnother line.\n' });
  const second = executed(await executePlan(withReuse(world, allGreen, 2, {}, changed)));
  assert.equal(reasonOf(second, world, 'beta'), 'inputs_changed');
  const again = executed(await executePlan(withReuse(world, allGreen, 3, {}, changed)));
  assert.ok(again.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
});

test('a newer overlapping failure refuses an older original; a newer pass does not', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // Run 2 without reuse: the beta test fails twice.
  executed(
    await executePlan(
      withReuse(world, { ...allGreen, beta: ends(1, red) }, 2, { reuse: undefined }),
    ),
  );
  const third = executed(await executePlan(withReuse(world, allGreen, 3)));
  assert.equal(reasonOf(third, world, 'beta'), 'newer_failure');
  assert.equal(
    third.obligations.find((e) => e.step === world.stepOf('beta').id)?.outcome,
    'passed',
  );
  // The build passed again in run 2: its newest original is that one.
  assert.equal(reusedOf(third, world, 'build')?.run, runId(2));
  // Twin: after run 3 passed beta fresh, run 4 reuses that newest pass.
  const fourth = executed(await executePlan(withReuse(world, allGreen, 4)));
  assert.equal(reusedOf(fourth, world, 'beta')?.run, runId(3));
});

test('a newer failure of another obligation over the same test overlaps', async (t) => {
  const image = testStep('toy/test/beta.test.ts', {
    label: 'toy-image',
    command: { tool: 'node', args: ['--test', 'toy/test/beta.test.ts', 'toy-image'], cwd: '.' },
    needs: { window: false, capture: true },
  });
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta' ? { group: group.group, steps: [...group.steps, image] } : group,
  );
  const world = await executionWorld(t, { groups });
  const obligations = world.obligations((step) =>
    step.needs.capture ? { report: { path: '.toy-reports/toy-image.json', stdout: false } } : {},
  );
  const scripts = { ...allGreen, 'toy-image': ends(0, green) };
  executed(await executePlan(withReuse(world, scripts, 1, { obligations })));
  // Run 2 without reuse: the image obligation over the same test fails.
  executed(
    await executePlan(
      withReuse(world, { ...scripts, 'toy-image': ends(1, red) }, 2, {
        obligations,
        reuse: undefined,
      }),
    ),
  );
  const third = executed(await executePlan(withReuse(world, scripts, 3, { obligations })));
  assert.equal(reasonOf(third, world, 'beta'), 'newer_failure');
});

test('an incomplete receipt refuses reuse; an unreadable journal folder refuses every reuse', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  const beta = resultOf(first, world, 'beta');
  assert.ok(beta.outcome === 'passed');
  const record = parseVerifyRecord(
    Buffer.from((await world.store.get(beta.attempts[0]!.record!))!).toString('utf8'),
    'step-record',
  );
  // The report the receipt names is gone from the store.
  const report = record.receipt!.report!;
  rmSync(join(world.storeFolder, report.slice(0, 2), report));
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(reasonOf(second, world, 'beta'), 'incomplete_receipt');
  assert.ok(reusedOf(second, world, 'alpha'));
  // An execution record changed on disk: nothing in the journal folder is trusted any more.
  const execution = beta.attempts[0]!.execution;
  writeFileSync(join(world.storeFolder, execution.slice(0, 2), execution), '{}');
  const third = executed(await executePlan(withReuse(world, allGreen, 3)));
  assert.equal(third.reuse.state, 'journal_unreadable');
  assert.deepEqual(
    third.reuse.fresh.map((entry) => entry.reason),
    third.obligations.map(() => 'journal_unreadable'),
  );
  assert.ok(
    third.obligations.every((entry) => entry.outcome === 'passed' && entry.reused === null),
  );
});

test('same-name obligations with different members never share an original', async (t) => {
  // The alpha and beta steps have the same label and different members.
  const world = await executionWorld(t);
  assert.equal(world.stepOf('alpha').label, world.stepOf('beta').label);
  const obligations = world.obligations((step) =>
    step.id === world.stepOf('alpha').id
      ? { qualification: { outcome: 'blocked', reason: 'runner_unqualified' } }
      : {},
  );
  executed(await executePlan(withReuse(world, allGreen, 1, { obligations })));
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(reasonOf(second, world, 'alpha'), 'no_original');
  assert.equal(callsOf(world, 'alpha'), 1);
  assert.ok(reusedOf(second, world, 'beta'));
});

test('results of another host are never taken over', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const base = withReuse(world, allGreen, 2);
  const other = executed(
    await executePlan({ ...base, host: { ...base.host, host: 'c'.repeat(64) } }),
  );
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(other, world, member), 'other_host', member);
  assert.equal(world.witnessed.length, 6);
});

test('an original that passed only on its retry is never reused', async (t) => {
  const world = await executionWorld(t);
  executed(
    await executePlan(withReuse(world, { ...allGreen, beta: [ends(1, red), ends(0, green)] }, 1)),
  );
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.notEqual(reasonOf(second, world, 'beta'), null);
  assert.equal(reusedOf(second, world, 'beta'), null);
  assert.ok(reusedOf(second, world, 'alpha'));
});

test('outputs changed on disk refuse the reuse of the step that wrote them', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const writes = ends(0, undefined, (root) => {
    rmSync(join(root, 'toy-build-output'), { recursive: true, force: true });
    mkdirSync(join(root, 'toy-build-output'), { recursive: true });
    writeFileSync(join(root, 'toy-build-output/app.js'), 'built\n');
  });
  executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 2)));
  assert.ok(reusedOf(twin, world, 'build'));
  writeFileSync(join(world.world.toy.repository, 'toy-build-output/app.js'), 'changed\n');
  const changed = executed(await executePlan(withReuse(world, { ...allGreen, build: writes }, 3)));
  assert.equal(reasonOf(changed, world, 'build'), 'outputs_changed');
});

test('a resume takes originals of the named run only', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const resumed = executed(
    await executePlan(withReuse(world, allGreen, 2, { reuse: { grant, resume: runId(1) } })),
  );
  assert.ok(resumed.obligations.every((entry) => entry.outcome === 'passed' && entry.reused));
  const unknown = executed(
    await executePlan(withReuse(world, allGreen, 3, { reuse: { grant, resume: runId(9) } })),
  );
  assert.ok(unknown.obligations.every((entry) => entry.outcome === 'passed' && !entry.reused));
});

test("records that are not the binding's refuse before anything starts", async (t) => {
  const world = await executionWorld(t);
  const other = {
    ...world.world.plan,
    changed: [...world.world.plan.changed, 'docs/other.md'].sort(),
  };
  for (const records of [
    { basePlan: other, contract: world.world.contract, approvals: world.world.store },
    {
      basePlan: world.world.plan,
      contract: { ...world.world.contract, risks: [] },
      approvals: world.world.store,
    },
  ])
    assert.deepEqual(await executePlan(withReuse(world, allGreen, 1, { records })), {
      outcome: 'refused',
      reason: 'unbound_records',
    });
  assert.equal(world.witnessed.length, 0);
});

test('a test step whose declared output is its report is reused after its report folder is cleared', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, outputs: ['.toy-reports/beta.json'] })),
        }
      : group,
  );
  const world = await executionWorld(t, { groups });
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // `withReuse` clears the report folder before the run, as a verify command does.
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.ok(reusedOf(second, world, 'beta'));
  assert.equal(callsOf(world, 'beta'), 1);
});

test("another step's output that is not ignored binds the steps after it", async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy/dist/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  const builds = (text: string) =>
    ends(0, undefined, (checkout) => {
      mkdirSync(join(checkout, 'toy/dist'), { recursive: true });
      writeFileSync(join(checkout, 'toy/dist/app.js'), text);
    });
  // The build's output is not ignored: a run starts only on a clean checkout, so it goes first.
  const clean = () => rmSync(join(root, 'toy/dist'), { recursive: true, force: true });
  executed(await executePlan(withReuse(world, { ...allGreen, build: builds('one\n') }, 1)));
  clean();
  // The build writes other bytes: the tests that may read them run again.
  const other = executed(
    await executePlan(withReuse(world, { ...allGreen, build: builds('two\n') }, 2)),
  );
  assert.equal(reasonOf(other, world, 'alpha'), 'inputs_changed');
  assert.equal(reasonOf(other, world, 'beta'), 'inputs_changed');
  clean();
  // Twin: the same bytes again, and the tests are taken over.
  const same = executed(
    await executePlan(withReuse(world, { ...allGreen, build: builds('two\n') }, 3)),
  );
  assert.ok(reusedOf(same, world, 'alpha'));
  assert.ok(reusedOf(same, world, 'beta'));
});

test('an original of the same identity but another step body is not taken over', async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  // The same head planned with the beta step needing a capture: its identity does not change.
  const capture = toyGroups().map((group) =>
    group.group === 'toy-beta'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, needs: { window: false, capture: true } })),
        }
      : group,
  );
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow({ groups: capture });
  const binding = planBinding({
    head: world.admission.binding.head,
    tree: world.admission.binding.tree,
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  const admission = admitted as AdmittedPlan;
  const beta = admission.steps.find((step) => step.needs.capture)!;
  assert.equal(beta.id, world.stepOf('beta').id);
  const obligations = admission.steps.map((step) => ({
    step,
    qualification: { outcome: 'qualified' as const, reason: null },
    report:
      step.class === 'test'
        ? {
            path: `.toy-reports/${step.command.args
              .at(-1)!
              .split('/')
              .at(-1)!
              .replace(/\.test\.ts$/u, '')}.json`,
            stdout: false,
          }
        : null,
  }));
  const second = executed(
    await executePlan(
      withReuse(world, allGreen, 2, { obligations }, { admission, basePlan: plan }),
    ),
  );
  assert.equal(reasonOf(second, world, 'beta'), 'step_changed');
  assert.ok(reusedOf(second, world, 'alpha'));
});

test('a stopped original, or one whose tree or inputs moved while it ran, is never taken over', async (t) => {
  // Stopped by the slot API (its runtime limit) with exit 0 and a green report: no receipt at all.
  const stopped = await executionWorld(t);
  executed(
    await executePlan(
      withReuse(
        stopped,
        {
          ...allGreen,
          beta: (call, checkout) => {
            ends(0, green)(call, checkout);
            return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: 'runtime_limit' };
          },
        },
        1,
      ),
    ),
  );
  const afterStop = executed(await executePlan(withReuse(stopped, allGreen, 2)));
  assert.equal(reasonOf(afterStop, stopped, 'beta'), 'no_original');
  // A command that moves an ignored input while it runs: its result is never an original.
  const moved = await executionWorld(t);
  const root = moved.world.toy.repository;
  mkdirSync(join(root, 'toy-build-output'), { recursive: true });
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'one\n');
  const moving = ends(0, green, (checkout) => {
    writeFileSync(join(checkout, 'toy-build-output/shared.cfg'), 'two\n');
  });
  executed(await executePlan(withReuse(moved, { ...allGreen, beta: moving }, 1)));
  writeFileSync(join(root, 'toy-build-output/shared.cfg'), 'one\n');
  const afterMove = executed(await executePlan(withReuse(moved, allGreen, 2)));
  assert.equal(reasonOf(afterMove, moved, 'beta'), 'incomplete_receipt');
  // A command that changes a tracked file: the run stops, and once the checkout is restored its
  // green result is still no original.
  const changed = await executionWorld(t);
  const tracked = join(changed.world.toy.repository, 'toy/src/alpha.ts');
  const bytes = readFileSync(tracked);
  const changing = ends(0, green, (checkout) => {
    writeFileSync(join(checkout, 'toy/src/alpha.ts'), 'export const alpha = 9;\n');
  });
  const first = await executePlan(withReuse(changed, { ...allGreen, beta: changing }, 1));
  assert.ok(first.outcome === 'executed');
  writeFileSync(tracked, bytes);
  const afterChange = executed(await executePlan(withReuse(changed, allGreen, 2)));
  const reason = reasonOf(afterChange, changed, 'beta');
  assert.ok(reason === 'incomplete_receipt' || reason === 'no_original', String(reason));
  assert.equal(reusedOf(afterChange, changed, 'beta'), null);
});

test('a newer open start of another run refuses the original; a torn journal refuses all reuse', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  const beta = resultOf(first, world, 'beta');
  assert.ok(beta.outcome === 'passed');
  // Another run started the beta step again, later, and never ended it: an open start.
  const original = parseVerifyRecord(
    Buffer.from((await world.store.get(beta.attempts[0]!.dispatch))!).toString('utf8'),
    'dispatch',
  );
  const open = await world.store.put(
    Buffer.from(
      canonicalJson({
        ...original,
        run: runId(7),
        sequence: 1,
        startedAt: '2026-12-04T11:00:00.000Z',
      }),
    ),
  );
  const writer = createJournal(world.journalRoot, runId(7));
  writer.append({ entry: 'start', sequence: 1, dispatch: open });
  writer.close();
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.equal(second.reuse.state, 'granted');
  assert.equal(reasonOf(second, world, 'beta'), 'newer_failure');
  assert.ok(reusedOf(second, world, 'alpha'));
  // A journal whose last line lost its line end may hide a start: every reuse refuses.
  const torn = createJournal(world.journalRoot, runId(8));
  torn.close();
  appendFileSync(join(world.journalRoot, runId(8), 'journal'), '{"dispatch"');
  const third = executed(await executePlan(withReuse(world, allGreen, 3)));
  assert.equal(third.reuse.state, 'journal_unreadable');
  assert.ok(third.obligations.every((entry) => entry.outcome === 'passed' && !entry.reused));
});

test("an original made under another adapter version is not taken over under this one's grant", async (t) => {
  const world = await executionWorld(t);
  executed(await executePlan(withReuse(world, allGreen, 1)));
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const { plan, inventory } = await world.world.planNow({ adapterVersion: 2 });
  const binding = planBinding({
    head: world.admission.binding.head,
    tree: world.admission.binding.tree,
    base: world.world.base,
    contract: world.world.contract,
    profile: world.admission.binding.profile,
    basePlan: plan,
  });
  const scaffold = planScaffold({ binding, basePlan: plan, inventory });
  const approval = await world.world.approve({}, scaffold, plan);
  const admitted = await admitPlan(world.world.admission({ basePlan: plan, inventory, approval }));
  assert.equal(admitted.outcome, 'admitted', JSON.stringify(admitted));
  const second = executed(
    await executePlan(
      withReuse(
        world,
        allGreen,
        2,
        { reuse: { grant: { ...grant, version: 2 }, resume: null } },
        { admission: admitted as AdmittedPlan, basePlan: plan },
      ),
    ),
  );
  assert.equal(second.reuse.state, 'granted');
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'adapter_changed', member);
});

test('a link out of the checkout among the untracked files leaves the inputs unbound', async (t) => {
  const world = await executionWorld(t);
  const outside = temporaryFolder(t, 'outside');
  writeFileSync(join(outside, 'dependency.js'), 'one\n');
  const root = world.world.toy.repository;
  mkdirSync(join(root, 'toy-build-output'), { recursive: true });
  symlinkSync(outside, join(root, 'toy-build-output/dependency'), 'junction');
  executed(await executePlan(withReuse(world, allGreen, 1)));
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  for (const member of ['build', 'alpha', 'beta'])
    assert.equal(reasonOf(second, world, member), 'inputs_unbound', member);
});

test('an output link pointed elsewhere refuses the reuse of the step that wrote it', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy-build-output/app/'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const root = world.world.toy.repository;
  mkdirSync(join(root, 'toy-build-output/one'), { recursive: true });
  mkdirSync(join(root, 'toy-build-output/two'), { recursive: true });
  const linking = ends(0, undefined, (checkout) => {
    mkdirSync(join(checkout, 'toy-build-output/app'), { recursive: true });
    symlinkSync(
      join(checkout, 'toy-build-output/one'),
      join(checkout, 'toy-build-output/app/current'),
      'junction',
    );
  });
  executed(await executePlan(withReuse(world, { ...allGreen, build: linking }, 1)));
  const twin = executed(await executePlan(withReuse(world, { ...allGreen, build: linking }, 2)));
  assert.ok(reusedOf(twin, world, 'build'));
  rmSync(join(root, 'toy-build-output/app/current'), { recursive: true, force: true });
  symlinkSync(
    join(root, 'toy-build-output/two'),
    join(root, 'toy-build-output/app/current'),
    'junction',
  );
  const retargeted = executed(
    await executePlan(withReuse(world, { ...allGreen, build: linking }, 3)),
  );
  assert.equal(reasonOf(retargeted, world, 'build'), 'outputs_changed');
});

test('a resume of a run that took results over finds their originals through its reuse list', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  // The beta original's report leaves the store: run 2 takes everything over but the beta test,
  // which runs and fails twice.
  const beta = resultOf(first, world, 'beta');
  assert.ok(beta.outcome === 'passed');
  const record = parseVerifyRecord(
    Buffer.from((await world.store.get(beta.attempts[0]!.record!))!).toString('utf8'),
    'step-record',
  );
  const report = record.receipt!.report!;
  rmSync(join(world.storeFolder, report.slice(0, 2), report));
  const second = executed(
    await executePlan(
      withReuse(world, { ...allGreen, beta: ends(1, red) }, 2, {
        reuse: { grant, resume: null },
      }),
    ),
  );
  // The hand-written list: what did not pass in run 2 (the beta test, and what its red stopped).
  const expected = second.obligations.filter((entry) => entry.outcome !== 'passed');
  assert.ok(expected.some((entry) => entry.step === world.stepOf('beta').id));
  const before = world.witnessed.length;
  const resumed = executed(
    await executePlan(withReuse(world, allGreen, 3, { reuse: { grant, resume: runId(2) } })),
  );
  // Only what has no usable original in run 2 runs; what run 2 took over is taken over again.
  assert.equal(world.witnessed.length - before, expected.length);
  for (const entry of second.obligations) {
    const now = resumed.obligations.find((result) => result.step === entry.step)!;
    assert.equal(now.outcome === 'passed' && now.reused !== null, entry.outcome === 'passed');
  }
  assert.ok(reusedOf(resumed, world, 'build'));
});

test('a report taken over is put back on disk, and a stale report is an input of the steps before it', async (t) => {
  const world = await executionWorld(t);
  const root = world.world.toy.repository;
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  const reportOf = (member: string) => join(root, '.toy-reports', `${member}.json`);
  const originalAlpha = readFileSync(reportOf('alpha'));
  // Run 2 takes everything over: the reports the originals left are on disk again for later steps.
  const second = executed(await executePlan(withReuse(world, allGreen, 2)));
  assert.ok(reusedOf(second, world, 'alpha') && reusedOf(second, world, 'beta'));
  assert.deepEqual(readFileSync(reportOf('alpha')), originalAlpha);
  // With the reports ignored, one of an obligation that has not run yet may lie on disk, stale.
  const ignored = await readmit(world, { '.gitignore': 'toy-build-output/\n.toy-reports/\n' });
  const order = (run: ReturnType<typeof executed>) => run.obligations.map((entry) => entry.step);
  const steps = order(first);
  const [early, late] = ['alpha', 'beta'].sort(
    (one, two) => steps.indexOf(world.stepOf(one).id) - steps.indexOf(world.stepOf(two).id),
  ) as [string, string];
  const stale = (bytes: string) => {
    mkdirSync(join(root, '.toy-reports'), { recursive: true });
    writeFileSync(reportOf(late), bytes);
  };
  executed(await executePlan(withReuse(world, allGreen, 3, {}, ignored)));
  const fresh = withReuse(world, allGreen, 4, {}, ignored);
  stale('stale one');
  const fourth = executed(await executePlan(fresh));
  assert.equal(reasonOf(fourth, world, early), 'inputs_changed');
  // Twin: the same stale bytes again, and the earlier step's original from run 4 stands.
  const again = withReuse(world, allGreen, 5, {}, ignored);
  stale('stale one');
  const fifth = executed(await executePlan(again));
  assert.ok(reusedOf(fifth, world, early));
  // Other stale bytes: refused again.
  const other = withReuse(world, allGreen, 6, {}, ignored);
  stale('stale two');
  const sixth = executed(await executePlan(other));
  assert.equal(reasonOf(sixth, world, early), 'inputs_changed');
});

test('a reuse list entry counts only with its own reused record; a substituted entry gives nothing', async (t) => {
  const world = await executionWorld(t);
  const first = executed(await executePlan(withReuse(world, allGreen, 1)));
  const alpha = resultOf(first, world, 'alpha');
  assert.ok(alpha.outcome === 'passed');
  // Run 2 never takes the alpha test over: it runs without a grant and fails there, twice.
  executed(
    await executePlan(
      withReuse(world, { ...allGreen, alpha: ends(1, red) }, 2, {
        reuse: { grant: null, resume: null },
      }),
    ),
  );
  // An entry naming run 1's alpha original, with that original's own fresh record instead of a
  // reused record of run 2.
  appendFileSync(
    join(world.journalRoot, runId(2), 'reused'),
    canonicalJson({
      dispatch: alpha.attempts[0]!.dispatch,
      record: alpha.attempts[0]!.record!,
      step: world.stepOf('alpha').id,
    }) + '\n',
  );
  const before = callsOf(world, 'alpha');
  const resumed = executed(
    await executePlan(withReuse(world, allGreen, 3, { reuse: { grant, resume: runId(2) } })),
  );
  assert.equal(reusedOf(resumed, world, 'alpha'), null);
  assert.equal(reasonOf(resumed, world, 'alpha'), 'no_original');
  assert.equal(callsOf(world, 'alpha'), before + 1);
});

test('an original without stored report bytes is not taken over; with them its report goes back', async (t) => {
  const reportFile = 'toy-build-output/build-report.json';
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: [reportFile] })] }
      : group,
  );
  const run = async (size: number, first: number) => {
    const world = await executionWorld(t, { groups });
    const obligations = world.obligations((step) =>
      step.class === 'build' ? { report: { path: reportFile, stdout: false } } : {},
    );
    const bytes = Buffer.alloc(size, 0x7b);
    const build = ends(0, undefined, (checkout) => {
      mkdirSync(join(checkout, 'toy-build-output'), { recursive: true });
      writeFileSync(join(checkout, reportFile), bytes);
    });
    const scripts = { ...allGreen, build };
    executed(await executePlan(withReuse(world, scripts, first, { obligations })));
    const second = executed(
      await executePlan(withReuse(world, scripts, first + 1, { obligations })),
    );
    return { world, second, bytes };
  };
  // A report too large to keep (over 64 MiB): the original's receipt names none, so it does not stand.
  const large = await run(64 * 1024 * 1024 + 1, 1);
  assert.equal(reasonOf(large.second, large.world, 'build'), 'incomplete_receipt');
  assert.equal(reusedOf(large.second, large.world, 'build'), null);
  // Twin: a small report is stored, the build is taken over, and its report is back on disk.
  const small = await run(64, 1);
  assert.ok(reusedOf(small.second, small.world, 'build'));
  assert.deepEqual(readFileSync(join(small.world.world.toy.repository, reportFile)), small.bytes);
});
