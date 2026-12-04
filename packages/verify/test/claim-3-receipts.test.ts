// Claim 3, continued (see claim-3.test.ts): newer overlapping failures, receipts, hosts, retries,
// journals, resume and the reuse list. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { canonicalJson, createJournal, executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import { testStep, toyGroups } from './support/world.ts';
import {
  green,
  red,
  allGreen,
  grant,
  runId,
  executed,
  resultOf,
  reasonOf,
  reusedOf,
  callsOf,
  withReuse,
} from './support/reuse.ts';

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
