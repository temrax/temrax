import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { APPROVE, FINDING } from './support/review-answers.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { OPENAI_KEY } from './support/review-platform.ts';
import { edit, setup } from './support/review-rounds.ts';
import { MODEL } from './support/world.ts';

test('a missing credential and exhausted rounds both keep the request file in the retry', async (t) => {
  const c = reviewCheckout(t, {
    ...REVIEWED,
    mergeGovernance: { ...REVIEWED.mergeGovernance, approvers: ['toy-owner'] },
    review: { ...REVIEWED.review, rounds: 1 },
  });
  const words = ['--request-file', c.world.file('order.txt', 'Keep two items in stock.')];
  const command = ['review', 'run', '--author', 'claude', ...words];
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 2');
  const host = { ...c.host, environment: { ...c.host.environment, [OPENAI_KEY]: undefined } };
  assert.equal(await run(command, host), EXIT.jobBlocked);
  assert.equal(c.last().cause, 'key_missing');
  assert.ok(c.last().hint.includes('temrax review run --request-file <file> again.'));
  assert.equal(c.api.requests, 0);
  assert.equal(await run(command, c.host), EXIT.passed);
  c.push({ 'example.ts': 'export const remaining = 2;' });
  assert.equal(await run(command, c.host), EXIT.domainBlocked);
  assert.equal(c.last().reason.code, 'rounds_exhausted');
  assert.ok(c.last().hint.includes('temrax review authorize --request-file <file>'));
  assert.ok(c.last().hint.includes('temrax review run --request-file <file> again.'));
  assert.equal(c.api.requests, 1);
});

test('only the authorized words can spend an extra review', async (t) => {
  const { p, state, records, invoke, check } = setup(t, false, 1);
  await check(1, 1);
  p.head = p.commitOn(p.head, edit(2));
  const request = ['--request-file', p.world.file('request.txt', 'Keep two items in stock.')];
  const other = ['--request-file', p.world.file('other.txt', 'Keep three items in stock.')];
  assert.equal((await invoke('run', EXIT.domainBlocked, request)).reason.code, 'rounds_exhausted');
  const calls = state.calls;
  assert.equal((await invoke('authorize', EXIT.passed, request)).status, 'authorized');
  assert.equal((await invoke('run', EXIT.domainBlocked, other)).reason.code, 'rounds_exhausted');
  assert.equal(state.calls, calls);
  assert.equal(records().length, 1);
  state.expectClaim = true;
  assert.equal((await invoke('run', EXIT.passed, request)).status, 'written');
  assert.equal(p.api.requests, 2);
});

test('status keeps the request option for named criteria before and after rejection', async (t) => {
  const c = reviewCheckout(t);
  const writer = c.session('claude-code', MODEL);
  const command = 'temrax review run --request-file <file>';
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 2');
  assert.equal((await c.review(writer, 'status')).line.hint, 'Run ' + command + '.');
  c.api.answer = FINDING;
  const file = c.world.file('order.txt', 'Keep two items in stock.');
  assert.equal((await c.review(writer, 'run', '--request-file', file)).exit, EXIT.domainBlocked);
  const rejected = await c.review(writer, 'status');
  assert.ok(rejected.line.hint.includes('push and run ' + command + ' again.'));
  c.row.head = c.commit({}, 'Criterion stock: remaining items => 3');
  const stale = await c.review(writer, 'status', '--role', 'code-review');
  assert.equal(stale.line.hint, 'Run ' + command + ' --role code-review.');
  assert.equal(c.api.requests, 1);
});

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
