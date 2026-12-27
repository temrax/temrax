// Claim 3, continued (see claim-3.test.ts): retries, stopped originals and resume. Reuse list
// tests are in claim-3-resume-list.test.ts. Paths, digests and the grant are invented.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executePlan } from '../src/index.ts';
import { ends, executionWorld } from './support/execution.ts';
import {
  green,
  red,
  allGreen,
  grant,
  runId,
  executed,
  reasonOf,
  reusedOf,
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
