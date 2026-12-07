// Claim 3, continued (see claim-3.test.ts): retries, stopped originals, resume and the reuse/n// list. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { canonicalJson, executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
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
