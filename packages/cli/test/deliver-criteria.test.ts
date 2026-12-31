import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commit, deliveries, measured, stock } from './support/criteria.ts';
import { greenDigests, setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('passing tests with a different answer cannot move main', async (t) => {
  const at = await setup(t);
  const { deliver } = deliveries(at);
  const { work } = at.world;
  const head = commit(
    work,
    stock,
    measured("const units = 2 - 3; await t.test('units-after=' + units, () => {});"),
  );
  const { exit, answer } = await deliver();
  assert.equal(exit, 1, JSON.stringify(answer));
  assert.deepEqual(
    [answer.outcome, answer.stage, answer.reason],
    ['blocked', 'criteria', 'result_differs'],
  );
  assert.deepEqual(answer.differs, [{ name: 'units-after', expected: '2', observed: '-1' }]);
  assert.equal(
    answer.message,
    'The tests are green, but a reported value differs from the expected one: units-after, expected 2, reported -1. Nothing was merged.',
  );
  assert.deepEqual(at.service.advances(), []);
  assert.equal(git(work, ['rev-parse', 'HEAD']), head);
  assert.equal(git(work, ['for-each-ref', 'refs/temrax/proofs']), '');
  assert.equal(greenDigests(at.world.host.home).length, 1);
});

test('one test can report two results after a rename, at the same cost as unnamed results', async (t) => {
  for (const named of [false, true]) {
    const at = await setup(t);
    const { deliver, calls } = deliveries(at);
    const { work, world, host } = at.world;
    const head = commit(
      work,
      named ? stock + '\nCriterion refused: a third item is refused => yes' : 'Join the tests',
      measured(
        "const left = 5 - 3; await t.test('units-after=' + left, () => {}); await t.test('refused=' + (left < 3 ? 'yes' : 'no'), () => {});",
        'joined orders',
      ),
    );
    const { exit, answer } = await deliver();
    assert.equal(exit, 0, JSON.stringify(answer));
    assert.equal(answer.outcome, 'merged');
    assert.equal(readFileSync(join(world.root, 'starts'), 'utf8'), 'S');
    assert.equal(greenDigests(host.home).length, 1);
    assert.deepEqual(calls, { questions: 0, requests: 0, background: 0 });
    assert.equal(at.service.advances().length, 1);
    const previous = `All 2 tests passed on commit ${head.slice(0, 7)}. Pull request #${at.row.number} is merged into main.`;
    assert.equal(
      answer.message,
      named ? 'Verified: 2 of 2 criteria, checked by tests. ' + previous : previous,
    );
    assert.equal(answer.proof.state, named ? 'verified' : 'open');
    assert.deepEqual(
      answer.proof.criteria.map(({ id }: { id: string }) => id),
      named ? ['refused', 'units-after'] : [],
    );
    assert.ok(git(work, ['for-each-ref', 'refs/temrax/proofs']));
  }
});

test('an absent report stops once before tests, even across an amend, then remains open', async (t) => {
  const at = await setup(t);
  const { deliver, notices } = deliveries(at);
  const starts = join(at.world.world.root, 'starts');
  const { work } = at.world;
  commit(work, stock, measured(''));
  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'proof_missing');
  assert.equal(
    first.answer.message,
    'Nothing was tested or merged yet. Temrax found no literal match for units-after (expected "2"). Write each name in full in a test file. Use it in only one test in the project. This is the only stop for criteria on this branch on this computer.',
  );
  assert.deepEqual(notices, []);
  assert.equal(existsSync(starts), false);
  assert.deepEqual(at.service.advances(), []);
  commit(work, stock + '\n\nKeep the request', undefined, true);
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'open');
  assert.ok(
    second.answer.message.startsWith(
      'Checks passed, proof open: 0 of 1 criterion proven. No test reported a value for units-after. ',
    ),
  );
  assert.equal(readFileSync(starts, 'utf8'), 'S');
  assert.equal((await deliver()).answer.reason, 'proof_missing', 'merging cleared the note');
});

test('a report behind dead code proves nothing, even when its name is present', async (t) => {
  const at = await setup(t);
  commit(at.world.work, stock, measured("if (false) await t.test('units-after=2', () => {});"));
  const { deliver } = deliveries(at);
  const first = await deliver();
  assert.equal(first.answer.reason, 'proof_missing');
  const { exit, answer } = await deliver();
  assert.equal(exit, 0, JSON.stringify(answer));
  assert.equal(answer.proof.state, 'open');
  assert.equal(answer.proof.criteria[0].reason, 'not_reported');
});

test('logging alone gets one stop after tests and a real observation then verifies', async (t) => {
  const at = await setup(t);
  const { work } = at.world;
  const { deliver, calls } = deliveries(at);
  commit(
    work,
    'Criterion total: two items => 2',
    measured("const x = 2; console.log('total=' + x);"),
  );
  const first = await deliver();
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'proof_missing');
  assert.equal(
    first.answer.message,
    'The tests passed. Nothing was merged yet. No test reports a value for: total (expected "2"). This is the only stop for criteria on this branch on this computer.',
  );
  assert.ok(first.answer.next[0].includes("await t.test('total=' + String(count)"));
  assert.deepEqual(at.service.advances(), []);
  assert.equal(calls.requests, 0);
  assert.equal(git(work, ['for-each-ref', 'refs/temrax/proofs']), '');
  commit(
    work,
    'Report the observed value',
    measured("const x = 2; await t.test('total=' + x, () => {});"),
  );
  const second = await deliver();
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'verified');
});
