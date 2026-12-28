// `temrax review run` and `temrax review status` without options, from the first demanded role to
// the last one: refusals, corrections, a named profile and what stays on the computer.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { APPROVE, FINDING, LUNA } from './support/review-answers.ts';
import { reviewCheckout } from './support/review-checkout.ts';
import { CONFIG } from './support/review-platform.ts';
import { MODEL } from './support/world.ts';

test('a review runs from the checkout alone until every demanded role has passed', async (t) => {
  const c = reviewCheckout(t, {
    ...CONFIG,
    router: {
      ...CONFIG.router,
      assignments: [
        { role: 'a-second', profiles: ['sol'] },
        { role: 'code-review', profiles: ['sol', 'luna'] },
      ],
    },
    models: [...CONFIG.models, LUNA],
    review: {
      familyPolicy: [
        { role: 'a-second', policy: 'any' },
        { role: 'code-review', policy: 'other-family' },
      ],
      rounds: 3,
      required: [
        { role: 'a-second', paths: ['example.ts'] },
        { role: 'code-review', paths: 'repository' },
      ],
    },
  });
  const writer = c.session('claude-code', MODEL);
  const roles = ['a-second', 'code-review'];
  c.api.answer = FINDING;
  c.row.draft = true;
  const files = c.files();

  const status = await c.review(writer, 'status');
  assert.equal(status.exit, EXIT.passed);
  assert.deepEqual([status.line.role, status.line.plan.round], ['a-second', 1]);
  assert.equal(status.line.hint, 'Run temrax review run.');
  const by = [{ kind: 'author', family: 'claude', model: MODEL }];
  assert.deepEqual(status.line.authors, { from: 'sessions', entries: by });
  // Who names the role before the first review hears that the other one is not known.
  const one = await c.review(writer, 'status', '--role', 'code-review');
  assert.deepEqual([one.exit, one.line.plan.status], [EXIT.passed, 'review']);
  assert.equal(
    one.line.hint,
    'Run temrax review run --role code-review. This says nothing about the other reviews the change needs: "a-second".',
  );
  // A role that the project does not have is refused by both in the same words.
  const [asked, ran] = [
    await c.review(writer, 'status', '--role', 'nobody'),
    await c.review(writer, 'run', '--role', 'nobody'),
  ];
  assert.deepEqual([asked.exit, ran.exit], [EXIT.refused, EXIT.refused]);
  assert.deepEqual({ ...asked.line, subcommand: 'run' }, ran.line);
  assert.equal(asked.line.reason.code, 'role_without_policy');
  assert.equal(c.api.calls, 0);

  const red = await c.review(writer);
  assert.equal(red.exit, EXIT.domainBlocked, JSON.stringify(red.line));
  assert.deepEqual(red.line.roles, roles);
  assert.deepEqual([red.line.role, red.line.outcome], ['a-second', 'changes']);
  assert.deepEqual(red.line.findingLines, [
    { severity: 'major', line: 'FINDING: major | example.ts:1 | the value is wrong' },
  ]);
  assert.match(red.line.hint, /commit, push and run temrax review run again/u);
  const authors = [{ kind: 'author', family: 'claude', model: MODEL }];
  assert.deepEqual(red.line.authors, { from: 'sessions', entries: authors });
  // The unchanged red review answers again, and the next role does not start.
  const again = await c.review(writer);
  assert.deepEqual([again.exit, again.line.status], [EXIT.domainBlocked, 'current']);
  assert.deepEqual(again.line.authors, red.line.authors);
  assert.match((await c.review(writer, 'status')).line.hint, /asks for changes: correct the/u);
  assert.equal(c.api.requests, 1);

  c.push({ 'example.ts': 'export const example = 8;\n' });
  c.api.answer = APPROVE;
  const corrected = await c.review(writer);
  assert.deepEqual([corrected.exit, corrected.line.role], [EXIT.passed, 'a-second']);
  assert.match(corrected.line.hint, /again for the role "code-review"/u);
  // Who names the role learns nothing about the other one, and is told so.
  for (const subcommand of ['run', 'status']) {
    const { exit, line } = await c.review(writer, subcommand, '--role', 'a-second');
    assert.equal(exit, EXIT.passed);
    assert.deepEqual(line.roles, roles);
    assert.match(line.hint, /^Run temrax review run without --role: it goes on with the next/u);
  }
  // A named profile is for the review to come, not for the one that has passed.
  const named = await c.review(writer, 'run', '--profile', 'luna');
  assert.equal(JSON.parse(c.api.body).model, 'gpt-6.1-terra', JSON.stringify(named.line));
  // The stand-in answers for another model, so this review did not count.
  assert.equal(named.line.cause, 'model_mismatch');
  const other = await c.review(writer);
  assert.deepEqual([other.exit, other.line.role], [EXIT.passed, 'code-review']);
  assert.match(other.line.hint, /Run temrax deliver/u);
  assert.equal(c.api.requests, 4);
  // Nobody but the marks knows the caller: a person in a terminal gets the same answer.
  for (const caller of [writer, null]) {
    const done = await c.review(caller);
    assert.deepEqual([done.exit, done.line.status], [EXIT.passed, 'current']);
    assert.match(done.line.hint, /Run temrax deliver/u);
    assert.match((await c.review(caller, 'status')).line.hint, /Run temrax deliver/u);
  }
  assert.equal(c.api.requests, 4);
  assert.deepEqual(
    c.files().filter(([path]) => !path!.endsWith('example.ts')),
    files.filter(([path]) => !path!.endsWith('example.ts')),
  );
  const kept = placesOf(c.world.home).routerResults;
  assert.equal(readdirSync(kept).length, 4);
  for (const job of readdirSync(kept))
    assert.deepEqual(readdirSync(join(kept, job)).sort(), [
      'job-record.json',
      'project.json',
      'result.json',
    ]);
});
