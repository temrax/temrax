// A test that outlives the Temrax that started it: ended by the next command of its checkout when
// that Temrax is proven gone, left alone when it lives or cannot be judged.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ENDED_EARLIER } from '../src/checkout-owner.ts';
import { EXIT } from '../src/outcome.ts';
import { project } from './support/verify-at-once.ts';

const PROGRESS = 'Verifying the change. This can take as long as the tests.\n';
const STILL = 'Still verifying the change.\n';
const withoutHeartbeat = (stderr: string) => stderr.replaceAll(STILL, '');

test('a test whose Temrax was stopped is ended by the next command of its checkout, and by no other', async (t) => {
  const p = project(t);
  const [{ folder }, other] = [p.worktree('left'), p.worktree('right')];
  await p.stopped(folder, 'left');
  const [leftBehind] = p.witness();
  // Another checkout verifies beside it and ends nothing: the test of the first one is still there.
  const right = p.verify(other.folder);
  await p.until(() => p.begun('right'), 'the other test begins');
  assert.equal(p.folders().length, 2);
  assert.equal(withoutHeartbeat(p.output.stderr), PROGRESS);

  // The next command of the same checkout ends what the stopped one left, says so and goes on.
  const again = p.verify(folder);
  await p.until(
    () => p.witness().filter((line) => line.startsWith('begin left ')).length === 2,
    'the test begins again',
  );
  assert.equal(withoutHeartbeat(p.output.stderr), PROGRESS.repeat(2) + ENDED_EARLIER + '\n');
  assert.equal(
    ENDED_EARLIER,
    'An earlier Temrax command was stopped before it finished. Its tests have been ended, starting again.',
  );
  p.letGo();
  assert.equal((await again).answer.outcome, 'passed');
  assert.equal((await right).answer.outcome, 'passed');
  // The test that was left behind never reached its end; the two others did.
  const ends = p.witness().filter((line) => line.startsWith('end '));
  assert.ok(!ends.includes(leftBehind!.replace('begin', 'end')), ends.join());
  assert.deepEqual(ends.map((line) => line.split(' ')[1]).sort(), ['left', 'right']);
  assert.equal(withoutHeartbeat(p.output.stderr), PROGRESS.repeat(2) + ENDED_EARLIER + '\n');
  assert.deepEqual([p.jobs(), p.reports()], [['owners'], []]);
});

test('a test whose starter cannot be proven gone keeps its checkout until it has ended', async (t) => {
  const p = project(t);
  const { folder } = p.worktree('left');
  await p.stopped(folder, 'left');
  const [leftBehind] = p.witness();
  const [verification] = p.folders();
  const refusedOnce = async (what: string) => {
    // A command that ends the tests and starts them again answers only when the new ones are
    // through. Its line and its new start are seen at once, so the test does not wait for that.
    const expected = withoutHeartbeat(p.output.stderr) + PROGRESS;
    let answered = false;
    const run = p.verify(folder).finally(() => (answered = true));
    for (; !answered; await delay(100)) {
      if (withoutHeartbeat(p.output.stderr) === expected && p.witness().length === 1) continue;
      run.catch(() => {});
      p.letGo();
      assert.fail(what + ': the tests were ended or started again');
    }
    const { exit, answer } = await run;
    assert.deepEqual([exit, answer.refusal], [EXIT.refused, 'checkout_busy'], what);
    assert.match(
      answer.message,
      /^A job of an earlier Temrax verification still runs in this checkout\. Start again when it has ended\. Its tests run since \S+ and end by themselves at \S+ at the latest\. To end them now: temrax slot cancel --acquisition [0-9a-f]{32}$/u,
      what,
    );
  };
  // A note that names a process nobody can judge, a note of another form, and none at all.
  const note = join(verification!, 'starter');
  const written = JSON.parse(readFileSync(note, 'utf8')) as { pid: number; created: string };
  const { pid } = written;
  for (const [what, text] of [
    // The note of the ended starter itself, with one field more: another form, so it lives.
    ['a third field', JSON.stringify({ ...written, version: 2 })],
    ['a birth time nobody can compare', JSON.stringify({ pid, created: 'x' })],
    ['a living process', JSON.stringify({ pid: process.pid, created: 'x' })],
    ['no record', '[]'],
    ['no note', null],
  ] as const) {
    if (text === null) rmSync(note);
    else writeFileSync(note, text);
    await refusedOnce(what);
  }
  assert.equal(withoutHeartbeat(p.output.stderr), PROGRESS.repeat(5));
  assert.equal(p.witness().length, 1);
  // It was never ended: let go, it reaches its own end, and then the checkout is free.
  p.letGo();
  await p.until(() => p.witness().includes(leftBehind!.replace('begin', 'end')), 'the test ends');
  let attempts = 1;
  let after = await p.verify(folder);
  const busy = () => after.answer.refusal === 'checkout_busy';
  for (const end = Date.now() + 30_000; busy() && Date.now() < end; await delay(200)) {
    attempts++;
    after = await p.verify(folder);
  }
  assert.equal(after.answer.outcome, 'passed', JSON.stringify(after.answer));
  assert.equal(withoutHeartbeat(p.output.stderr), PROGRESS.repeat(5 + attempts));
  assert.deepEqual([p.jobs(), p.reports()], [['owners'], []]);
});
