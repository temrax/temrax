// Claim 3, continued (see claim-3.test.ts): newer overlapping failures, receipts, hosts and/n// journals. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, writeFileSync } from 'node:fs';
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

for (const place of ['the same tree', 'another tree'])
  test(`a newer open start on ${place} refuses the original; a torn journal refuses all reuse`, async (t) => {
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
          ...(place === 'another tree' && {
            binding: { ...original.binding, tree: 'd'.repeat(40) },
          }),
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
