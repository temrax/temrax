import assert from 'node:assert/strict';
import test from 'node:test';
import { gateCure } from '../src/cures.ts';

test('a delivery that waits for a plan or a review names the role and the line to type', () => {
  // As a decision names them: without a mark at the one that plans.
  const assignments = ['both', 'code-review', 'planner', 'second-review'].map((role) => ({ role }));
  const cure = (...reasons: [string, string | null][]) =>
    gateCure(
      { reasons: reasons.map(([code, role]) => ({ code, role })), required: { assignments } },
      { planners: ['planner', 'both'], reviewers: ['code-review', 'second-review', 'both'] },
    );
  for (const code of ['assignment_missing', 'record_stale']) {
    assert.match(cure([code, 'code-review'])!, /"code-review"\. Run temrax review run, then/u);
    assert.match(cure([code, 'planner'])!, /"planner"\. Run temrax qa, then/u);
    // The reviewer reads the plan, so the plan comes first.
    assert.match(cure([code, 'code-review'], [code, 'planner'])!, /Run temrax qa/u);
    // One role with both duties: the decision does not say which of them is missing.
    assert.match(cure([code, 'both'])!, /"both"\. Run temrax qa, then temrax review run, then/u);
  }
  // Nobody pays for a review while the plan itself says that something is missing.
  for (const code of ['result_blocked', 'result_owner_needed'])
    assert.match(
      cure([code, 'planner'], ['assignment_missing', 'code-review'])!,
      /QA plan of the role "planner" is blocked, .* Correct what they name.* run temrax qa/u,
    );
  // Corrections come before a review that is still missing, and a plan before both.
  const red = ['changes_requested', 'second-review'] as [string, string];
  const missing = ['assignment_missing', 'code-review'] as [string, string];
  for (const text of [cure(red), cure(missing, red)])
    assert.match(
      text!,
      /"second-review" asks for changes\. Correct the findings, commit, push and run temrax review run, then temrax deliver/u,
    );
  assert.match(cure(red, ['record_stale', 'planner'])!, /Run temrax qa/u);
  // The findings are corrected already, and only the new review is missing.
  assert.match(cure(red, ['record_stale', 'second-review'])!, /a current review of the role/u);
  assert.equal(cure(['green_missing', null]), null);
  assert.equal(cure(), null);
});
