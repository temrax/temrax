import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT } from '../src/outcome.ts';
import { project } from './support/verify-at-once.ts';

test('a test that outlives its Temrax keeps its checkout until it has ended', async (t) => {
  const p = project(t);
  const [{ folder }, other] = [p.worktree('left'), p.worktree('right')];
  const { temrax } = p.verifyApart(folder);
  await p.until(() => p.begun('left'), 'the test begins');
  temrax.kill('SIGKILL');
  await once(temrax, 'exit');

  const beside = await p.verify(folder);
  assert.deepEqual([beside.exit, beside.answer.refusal], [EXIT.refused, 'checkout_busy']);
  assert.match(beside.answer.message, /A job of an earlier Temrax verification still runs/u);
  assert.equal(p.witness().length, 1);
  const left = [...p.jobs().filter((name) => name !== 'owners'), ...p.reports()];
  assert.equal(left.length, 2, left.join());
  // Another worktree is not concerned.
  const right = p.verify(other.folder);
  await p.until(() => p.begun('right'), 'the other test begins');
  // Its start takes nothing away from the test that still runs.
  const there = [...p.jobs(), ...p.reports()];
  assert.ok(
    left.every((name) => there.includes(name)),
    there.join(),
  );
  p.letGo();
  assert.equal((await right).answer.outcome, 'passed');
  await p.until(() => p.witness().some((line) => line.startsWith('end left ')), 'the test ends');

  // Nobody has to tidy up. The supervisor needs a moment to confirm the end.
  let after = await p.verify(folder);
  const busy = () => after.answer.refusal === 'checkout_busy';
  for (const end = Date.now() + 30_000; busy() && Date.now() < end; await delay(200))
    after = await p.verify(folder);
  assert.equal(after.answer.outcome, 'passed', JSON.stringify(after.answer));
  assert.deepEqual([p.jobs(), p.reports()], [['owners'], []]);
});
