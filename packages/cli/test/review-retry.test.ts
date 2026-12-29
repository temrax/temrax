import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, FINDING } from './support/review-answers.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { MODEL } from './support/world.ts';

for (const supplied of [false, true]) {
  test('a rejected review keeps the request option if supplied: ' + supplied, async (t) => {
    const c = reviewCheckout(t);
    const writer = c.session('claude-code', MODEL);
    const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
    c.api.answer = FINDING;
    const options = supplied ? ['--request-file', file] : [];
    const command = supplied ? 'temrax review run --request-file <file>' : 'temrax review run';
    for (const status of ['written', 'current']) {
      const { exit, line } = await c.review(writer, 'run', ...options);
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.equal(line.status, status);
      assert.equal(
        line.hint,
        'The review asks for changes: correct the findings, commit, push and run ' +
          command +
          ' again.',
      );
    }
    assert.equal(c.api.requests, 1);
  });
}

test('the next required reviewer also needs the supplied file', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      assignments: [...REVIEWED.router.assignments, { role: 'second', profiles: ['sol'] }],
    },
    review: {
      ...REVIEWED.review,
      familyPolicy: [...REVIEWED.review.familyPolicy, { role: 'second', policy: 'any' }],
      required: [...REVIEWED.review.required, { role: 'second', paths: 'repository' }],
    },
  });
  const writer = c.session('claude-code', MODEL);
  const file = c.world.file('original-order.txt', 'Refuse an order above the stock.');
  c.api.answer = APPROVE;
  const { exit, line } = await c.review(writer, 'run', '--request-file', file);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(
    line.hint,
    'Run temrax review run --request-file <file> again for the role "second".',
  );
  assert.equal(c.api.requests, 1);
});

for (const supplied of [false, true]) {
  test('an unfinished review keeps the request option if supplied: ' + supplied, async (t) => {
    const c = reviewCheckout(t);
    const writer = c.session('claude-code', MODEL);
    const words = 'Refuse an order above the stock.';
    const file = c.world.file('original-order.txt', words);
    c.api.answer = 'No verdict here.';
    const { line } = await c.review(writer, 'run', ...(supplied ? ['--request-file', file] : []));
    assert.equal(line.cause, 'verdict_missing');
    assert.equal(c.api.requests, 1);
    assert.equal(c.api.body.includes(words), supplied);
    const command = supplied ? 'temrax review run --request-file <file>' : 'temrax review run';
    assert.equal(
      line.hint,
      'The review did not finish, and it used none of the reviews this change may have. Run ' +
        command +
        ' once more. If it ends the same way, run temrax doctor.',
    );
  });
}
