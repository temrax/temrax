import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateCure } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { commit, stock } from './support/criteria.ts';
import { project, report, step } from './support/delivery-reviews.ts';
import { API_MODEL } from './support/review-platform.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('delivery says when the reviews are used up, and only then leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const p = await project(t, false, false, rounds);
    commit(p.work, stock, report);
    assert.equal(await p.review(false), 'written');
    commit(p.work, 'Criterion units-after: two items must still be in stock => 2');
    const { answer, exit } = await p.delivery.deliver();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(answer.decision.reasons[0].code, 'record_stale');
    if (rounds === 1) {
      assert.ok(
        answer.hint.startsWith('This change has used the one review that review.rounds allows.'),
        answer.hint,
      );
      assert.ok(answer.hint.includes('Only the user decides on more'), answer.hint);
      assert.ok(answer.hint.includes('goes from 1 to the number the user names'), answer.hint);
      assert.ok(!answer.hint.includes(step), answer.hint);
    } else {
      assert.ok(answer.hint.includes(step), answer.hint);
      assert.ok(!answer.hint.includes('Only the user'), answer.hint);
    }
    assert.deepEqual(p.calls, [API_MODEL]);
  }
});

test('delivery on the last permitted review that asks for changes leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const p = await project(t, false, false, rounds, 'REQUEST_CHANGES');
    commit(p.work, stock, report);
    assert.equal(await p.review(false), 'written');
    const { answer, exit } = await p.delivery.deliver();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    assert.equal(answer.decision.reasons[0].code, 'changes_requested');
    assert.equal(answer.hint.includes('Only the user decides on more'), rounds === 1, answer.hint);
    assert.deepEqual(p.calls, [API_MODEL]);
  }
});

test('the combined plan and rejected review retain the original advice on legacy projects', () => {
  const role = 'code-review';
  for (const code of ['changes_requested', 'assignment_missing', 'record_stale']) {
    const required = { assignments: [{ role }] };
    const decision = { required, reasons: [{ role, code }] };
    const duties = { planners: [role], reviewers: [role] };
    const old =
      code === 'changes_requested'
        ? 'The review of the role "code-review" asks for changes. Correct the findings, commit, push and run temrax review run, then temrax deliver again.'
        : 'This change needs a current QA plan and a current review of the role "code-review". Run temrax qa, then temrax review run, then temrax deliver again. What is current costs nothing.';
    assert.equal(gateCure(decision, duties), old);
    assert.ok(gateCure(decision, duties, true)?.includes(step));
  }
});
