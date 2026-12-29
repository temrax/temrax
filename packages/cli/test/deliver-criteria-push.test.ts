import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { commit, countedStock, measured, stock } from './support/criteria.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';

async function project(t: TestContext, file: string) {
  const { world, branch, invoke } = await gitHostSetup(t, { testFile: file });
  const state = {
    defaultBranch: 'main',
    targetTip: world.base,
    branchName: branch,
    branchTip: world.head,
  };
  const remote = makeFakeRemote(state);
  const deliver = (message: string, amend = false) => {
    state.branchTip = commit(world.work, message, undefined, amend);
    return invoke({ ...world.host, gitPush: () => remote.runner });
  };
  return { world, state, remote, deliver };
}

test('missing ancestry on a shallow direct checkout asks for history before suggesting a merge', async (t) => {
  const { world, branch, invoke } = await gitHostSetup(t);
  const boundary = join(world.work, '.git', 'shallow');
  writeFileSync(boundary, world.head + '\n');
  const attempt = async (targetTip: string) => {
    const remote = makeFakeRemote({
      defaultBranch: 'main',
      branchName: branch,
      branchTip: world.head,
      targetTip,
    });
    const { answer } = await invoke({ ...world.host, gitPush: () => remote.runner });
    assert.equal(answer.refusal, 'base_changed', JSON.stringify(answer));
    assert.deepEqual(remote.pushInvocations, []);
    return answer.message;
  };
  const missing = 'c'.repeat(40);
  for (const tip of [missing, world.base]) {
    assert.equal(
      await attempt(tip),
      'This clone holds only part of the branch history. Run "git fetch --unshallow", then "temrax deliver" again.',
    );
  }
  unlinkSync(boundary);
  assert.match(await attempt(missing), /^The default branch main moved on /u);
});

test('an observed difference blocks a direct push, even with equal numbers', async (t) => {
  const { world, state, remote, deliver } = await project(
    t,
    measured("await t.test('total-with-tax=' + (100 + 7.70), () => {});"),
  );
  const first = await deliver('Criterion total-with-tax: order of 100 with tax => 107.70');
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'result_differs');
  assert.deepEqual(first.answer.differs, [
    { name: 'total-with-tax', expected: '107.70', observed: '107.7' },
  ]);
  assert.match(
    first.answer.message,
    /Same number, written differently: report it as in the criterion\./u,
  );
  assert.equal(state.targetTip, world.base);
  assert.deepEqual(remote.pushInvocations, []);
  const second = await deliver('Criterion total-with-tax: order of 100 with tax => 107.7');
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.ok(
    second.answer.message.startsWith(
      'Verified: 1 of 1 criterion, checked by a test; 1 expected value changed: total-with-tax (first 107.70, now 107.7). ',
    ),
  );
  assert.equal(state.targetTip, state.branchTip);
});

test('one stop on a direct push survives an amend and reports both gaps', async (t) => {
  const { state, remote, deliver } = await project(t, measured(''));
  const first = await deliver(stock);
  assert.equal(first.exit, 1, JSON.stringify(first.answer));
  assert.equal(first.answer.reason, 'proof_missing');
  assert.deepEqual(remote.pushInvocations, []);
  const second = await deliver(stock + '\nCriterion printer open: needs a real printer', true);
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'open');
  assert.match(second.answer.message, /printer is open: needs a real printer\./u);
  assert.match(second.answer.message, /No test reported a value for units-after\./u);
  assert.equal(state.targetTip, state.branchTip);
});

for (const ref of ['decisions', 'proofs']) {
  test(
    'failure to store ' + ref + ' after confirmation leaves the push delivered with proof open',
    async (t) => {
      const { world, state, remote, deliver } = await project(t, measured(countedStock));
      git(world.work, ['update-ref', 'refs/temrax/' + ref + '/occupied', world.base]);
      const { exit, answer } = await deliver(stock);
      assert.equal(exit, 0, JSON.stringify(answer));
      assert.equal(answer.outcome, 'merged');
      assert.equal(state.targetTip, state.branchTip);
      assert.equal(remote.pushInvocations.length, 1);
      assert.equal(answer.proof.state, 'open');
      assert.ok(
        answer.message.startsWith('Checks passed, proof open: Temrax could not store the proof. '),
      );
      if (ref === 'decisions') assert.match(answer.message, /Do not push again\./u);
    },
  );
}

test('an unreported value stops before a direct push and ignoring it leaves proof open', async (t) => {
  const { world, state, remote, deliver } = await project(
    t,
    measured("console.log('units-after=' + (5 - 3));"),
  );
  const first = await deliver(stock);
  assert.equal(first.answer.reason, 'proof_missing');
  assert.match(first.answer.message, /^The tests passed\. Nothing was merged yet\./u);
  assert.equal(state.targetTip, world.base);
  assert.deepEqual(remote.pushInvocations, []);
  const second = await deliver('Keep the current test');
  assert.equal(second.exit, 0, JSON.stringify(second.answer));
  assert.equal(second.answer.proof.state, 'open');
  assert.equal(second.answer.proof.criteria[0].reason, 'not_reported');
  assert.equal(remote.pushInvocations.length, 1);
});
