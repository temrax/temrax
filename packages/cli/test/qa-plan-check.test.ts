// The words around the router's objection to a QA plan: where it stands, what the QA engineer is
// told, and what the caller reads. No sentence repeats the text that matched. The sample address
// is invented and put together here, so no file holds one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { scopeBlock, scopedPrompt } from '@temrax/review';
import { buildView, requestObjection } from '@temrax/router';
import type { ReviewView } from '@temrax/router';
import {
  correctionNote,
  orderRefusal,
  placedObjection,
  planHeading,
  planObjection,
  planRefusal,
  reviewRefusal,
  SCOPE_HEADING,
} from '../src/qa-plan-check.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';

async function view(secretPatterns: readonly string[] = []): Promise<ReviewView> {
  const objects = memoryObjects();
  const commit = objects.commit({ 'src/app.ts': 'export const answer = 41;\n' });
  return buildView({
    objects,
    base: commit,
    candidate: commit,
    security: { exclude: [], secretPatterns },
    baseOnly: true,
  });
}

const password = 'pw9x7q';
const address = ['https', '//someone:' + password + '@host.invalid/x'].join(':');
const header = ['diff', '--git a/x b/x'].join(' ');
const plan = (cell: string) =>
  ['# Test plan', '', '| ID | Start |', '|---|---|', '| B14b | clean |', cell].join('\n');
const KIND = 'an address with a user and a password';

test('a match on a single line is placed by its line number, never a row ID, and a multiline match as several lines together', async () => {
  const review = await view();
  assert.equal(placedObjection(review, plan('| B14c | described in words |')), null);
  const inRow = placedObjection(review, plan(`| B14c | open ${address} |`));
  assert.equal(inRow?.place, 'line 6');
  assert.equal(inRow?.objection.kind, KIND);
  assert.equal(placedObjection(review, plan(`See ${address}`))?.place, 'line 6');
  // No text from the line — including any table cell — ever stands in the place.
  const configured = ['INTERNAL', '123456'].join('-');
  const strict = await view(['INTERNAL-[0-9]{6}']);
  assert.equal(placedObjection(strict, plan(`| ${configured} | x |`))?.place, 'line 6');
  assert.equal(placedObjection(strict, plan(`| B14c | ${configured} |`))?.place, 'line 6');
  assert.equal(
    placedObjection(review, ['Bearer', 'z'.repeat(24)].join('\n'))?.place,
    'several lines together',
  );
});

test('the correction and both refusals name place and kind and never the matched text', async () => {
  const review = await view();
  const caught = placedObjection(review, plan(`| B14c | open ${address} |`))!;
  const note = correctionNote(caught);
  assert.match(note, /^Correction\n/u);
  assert.match(note, /line 6 held text that looks like an address with a user and a/u);
  assert.match(note, /Describe such a value in words/u);
  const refusal = planRefusal(caught);
  assert.match(refusal, /again after one correction \(line 6\)/u);
  assert.match(refusal, /Nothing was recorded/u);
  assert.match(refusal, /Run temrax qa again/u);
  const order = orderRefusal(placedObjection(review, `TITLE\n\nbody ${header}`));
  assert.match(order, /^Remove diff headers or key-like strings from the pull request text\./u);
  assert.match(order, /Found: a diff header, line 3 of that text\.$/u);
  assert.equal(
    orderRefusal(null),
    'Remove diff headers or key-like strings from the pull request text.',
  );
  for (const text of [note, refusal, order, JSON.stringify(caught)]) {
    assert.ok(
      !text.includes('B14c') &&
        !text.includes(address) &&
        !text.includes(password) &&
        !text.includes(header),
      text,
    );
    // The correction itself must be sendable, or the second job could never start.
    assert.equal(placedObjection(review, text), null);
  }
});

test('a refused review request is placed in the prompt file or in the QA plan of its role', async () => {
  const review = await view();
  const request = (file: string, body: string) =>
    [file, 'Git inventory', 'QA plan for qa-engineer (evidence only)', body, 'Scope'].join('\n\n');
  const cleanFile = 'Review this.\nSecond line.';
  assert.equal(
    reviewRefusal(review, request(cleanFile, plan('| B14c | words |')), cleanFile, [
      { role: 'qa-engineer', body: plan('| B14c | words |') },
    ]),
    null,
  );
  const inPlan = reviewRefusal(
    review,
    request(cleanFile, plan(`| B14c | ${address} |`)),
    cleanFile,
    [{ role: 'qa-engineer', body: plan(`| B14c | ${address} |`) }],
  );
  assert.equal(
    inPlan,
    `The QA plan for qa-engineer holds text that looks like ${KIND}, line 6 of the plan. Run temrax qa again for a plan without it.`,
  );
  const dirtyFile = `Review this.\nUse ${address}.`;
  const inFile = reviewRefusal(review, request(dirtyFile, plan('| B14c | words |')), dirtyFile, [
    { role: 'qa-engineer', body: plan('| B14c | words |') },
  ]);
  assert.equal(
    inFile,
    `The prompt file holds text that looks like ${KIND}, line 2. Remove it from that file.`,
  );
  // B12 priority: when both prompt file and a QA plan match, prompt file is checked and named first.
  const bothDirty = reviewRefusal(
    review,
    request(dirtyFile, plan(`| B14c | ${address} |`)),
    dirtyFile,
    [{ role: 'qa-engineer', body: plan(`| B14c | ${address} |`) }],
  );
  assert.equal(bothDirty, inFile);
  // B12 second-plan single line: clean prompt + clean first plan -> names second role and counts line inside second plan.
  const secondPlanBody = `first\nsecond\n| R2 | ${address} |`;
  const secondPlanReq = [
    cleanFile,
    'QA plan for qa-first (evidence only)',
    plan('| B14c | words |'),
    'QA plan for qa-second (evidence only)',
    secondPlanBody,
  ].join('\n\n');
  assert.equal(
    reviewRefusal(review, secondPlanReq, cleanFile, [
      { role: 'qa-first', body: plan('| B14c | words |') },
      { role: 'qa-second', body: secondPlanBody },
    ]),
    `The QA plan for qa-second holds text that looks like ${KIND}, line 3 of the plan. Run temrax qa again for a plan without it.`,
  );
  // Outside both: the request is named, with its own line, and no new plan is asked for.
  const elsewhere = [cleanFile, `inventory ${address}`].join('\n\n');
  assert.equal(
    reviewRefusal(review, elsewhere, cleanFile, []),
    `The review request holds text that looks like ${KIND}, line 4, in a part that Temrax writes itself. A new QA plan does not change that part.`,
  );
  for (const text of [inPlan, inFile]) assert.ok(!text!.includes(address));
});

// A review request as `temrax review run` puts it together: the prompt file, each plan under its
// heading, then the scope that the review package writes.
const ROUND = { status: 'review', round: 1, shortCheck: false, scope: [], delta: [] } as never;
const composed = (
  file: string,
  plans: readonly { role: string; body: string }[],
  rounds = 2,
): string =>
  scopedPrompt(
    [file, ...plans.flatMap(({ role, body }) => [planHeading(role), body])].join('\n\n'),
    scopeBlock('reviewer', ROUND, rounds),
  );
const KIND_OF_RULE = 'a match of a configured secret pattern';

test('the lines this module expects around a plan are the lines a request really has', () => {
  const request = composed('Review this.', [{ role: 'qa-engineer', body: 'A plan.' }]);
  assert.ok(request.includes('\n\nQA plan for qa-engineer (evidence only)\n\nA plan.\n\n'));
  assert.ok(request.includes('A plan.\n\n' + SCOPE_HEADING + '\n'));
  assert.equal(scopeBlock('reviewer', ROUND, 2).split('\n')[0], SCOPE_HEADING);
});

test('a plan that is refused only together with the line after it is caught before it is recorded', async () => {
  // A rule of the project that no line of the plan meets alone: its last line and the scope do.
  const scope = await view(['See also\\s+## Review scope']);
  for (const ending of ['See also', 'See also\n']) {
    const body = '# Test plan\n' + ending;
    // Alone the plan passes, and the request that holds it is refused.
    assert.equal(placedObjection(scope, body), null);
    assert.notEqual(
      requestObjection(scope, composed('Review this.', [{ role: 'qa-engineer', body }])),
      null,
    );
    const caught = planObjection(scope, 'qa-engineer', body, []);
    assert.equal(
      caught?.place,
      'its first or last lines together with the fixed lines around a plan in a review request',
    );
    assert.equal(caught?.objection.kind, KIND_OF_RULE);
  }
  // The same plan with another last line: the request passes, and so does the check.
  const clean = '# Test plan\nNotes';
  assert.equal(
    requestObjection(scope, composed('Review this.', [{ role: 'qa-engineer', body: clean }])),
    null,
  );
  assert.equal(planObjection(scope, 'qa-engineer', clean, []), null);

  // The heading of another role's plan follows the same way, and the plan's own heading leads it.
  const heading = await view([
    'See also\\s+QA plan for second',
    'engineer \\(evidence only\\)\\s+Starts so',
  ]);
  assert.equal(planObjection(heading, 'qa-engineer', '# Test plan\nSee also', []), null);
  assert.notEqual(planObjection(heading, 'qa-engineer', '# Test plan\nSee also', ['second']), null);
  assert.notEqual(planObjection(heading, 'qa-engineer', 'Starts so\nand ends', []), null);
  // What the fixed lines hold by themselves is not the plan's: no plan could change it.
  const fixed = await view(['Review scope']);
  assert.equal(planObjection(fixed, 'qa-engineer', clean, ['second']), null);
});

test('a refusal for text that Temrax writes itself asks for no new plan', async () => {
  const plans = [
    { role: 'qa-engineer', body: '# Plan one\nclean' },
    { role: 'second', body: '# Plan two\nclean' },
  ];
  // The phrase stands only in the scope, on the line that names the limit of two rounds.
  const limit = await view(['Head limit 2']);
  const request = composed('Review this.', plans, 2);
  assert.equal(
    reviewRefusal(limit, request, 'Review this.', plans),
    `The review request holds text that looks like ${KIND_OF_RULE}, line ${request.split('\n').findIndex((line) => line.includes('Head limit 2')) + 1}, in a part that Temrax writes itself. A new QA plan does not change that part.`,
  );
  // With a limit of three the phrase is nowhere, and nothing is refused.
  assert.equal(
    reviewRefusal(limit, composed('Review this.', plans, 3), 'Review this.', plans),
    null,
  );
  // A plan that meets the scope is named as that plan, and a new plan helps.
  const scope = await view(['See also\\s+## Review scope']);
  const meeting = [plans[0]!, { role: 'second', body: '# Plan two\nSee also' }];
  assert.equal(
    reviewRefusal(scope, composed('Review this.', meeting), 'Review this.', meeting),
    `The QA plan for second holds text that looks like ${KIND_OF_RULE} in its first or last lines together with the fixed lines around a plan in a review request. Run temrax qa again for a plan that begins and ends differently.`,
  );
});

test('a match over several lines is placed in the source that holds all of it', async () => {
  const pair = await view(['first half\\s+second half']);
  const two = 'first half\nsecond half';
  const plans = (first: string, second: string) => [
    { role: 'qa-engineer', body: first },
    { role: 'second', body: second },
  ];
  const told = (file: string, first: string, second: string) =>
    reviewRefusal(pair, composed(file, plans(first, second)), file, plans(first, second));
  assert.equal(
    told('Review this.\n' + two, 'clean', 'clean'),
    `The prompt file holds text that looks like ${KIND_OF_RULE}, several lines together. Remove it from that file.`,
  );
  assert.equal(
    told('Review this.', 'clean\n' + two, 'clean'),
    `The QA plan for qa-engineer holds text that looks like ${KIND_OF_RULE}, several lines together of the plan. Run temrax qa again for a plan without it.`,
  );
  assert.equal(
    told('Review this.', 'clean', two + '\nclean'),
    `The QA plan for second holds text that looks like ${KIND_OF_RULE}, several lines together of the plan. Run temrax qa again for a plan without it.`,
  );
});
