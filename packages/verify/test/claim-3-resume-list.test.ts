// Claim 3, continued (see claim-3-resume.test.ts): reuse list resolution and substitution.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { canonicalJson, executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import {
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
