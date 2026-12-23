import assert from 'node:assert/strict';
import test from 'node:test';
import { gateCure } from '../src/cures.ts';

test('a delivery that waits for a plan or a review names the role and the line to type', () => {
  // As a decision names them: without a mark at the one that plans.
  const assignments = [{ role: 'code-review' }, { role: 'planner' }];
  const cure = (...reasons: [string, string | null][]) =>
    gateCure(
      { reasons: reasons.map(([code, role]) => ({ code, role })), required: { assignments } },
      ['planner'],
    );
  for (const code of ['assignment_missing', 'record_stale']) {
    assert.match(cure([code, 'code-review'])!, /"code-review"\. Run temrax review run, then/u);
    assert.match(cure([code, 'planner'])!, /"planner"\. Run temrax qa, then/u);
    // The reviewer reads the plan, so the plan comes first.
    assert.match(cure([code, 'code-review'], [code, 'planner'])!, /Run temrax qa/u);
  }
  assert.equal(cure(['changes_requested', 'code-review'], ['green_missing', null]), null);
  assert.equal(cure(), null);
});
