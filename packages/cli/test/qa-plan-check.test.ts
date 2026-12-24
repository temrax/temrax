// The words around the router's objection to a QA plan: where it stands, what the QA engineer is
// told, and what the caller reads. No sentence repeats the text that matched. The sample address
// is invented and put together here, so no file holds one.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildView } from '@temrax/router';
import type { ReviewView } from '@temrax/router';
import {
  correctionNote,
  orderRefusal,
  placedObjection,
  planRefusal,
  reviewRefusal,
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

test('a match in a table line is placed by its row and line, elsewhere by its line', async () => {
  const review = await view();
  assert.equal(placedObjection(review, plan('| B14c | described in words |')), null);
  const inRow = placedObjection(review, plan(`| B14c | open ${address} |`));
  assert.equal(inRow?.place, 'row B14c (line 6)');
  assert.equal(inRow?.objection.kind, KIND);
  assert.equal(placedObjection(review, plan(`See ${address}`))?.place, 'line 6');
  // A first cell that holds the match itself is never used as the row's name.
  const configured = ['INTERNAL', '123456'].join('-');
  const strict = await view(['INTERNAL-[0-9]{6}']);
  assert.equal(placedObjection(strict, plan(`| ${configured} | x |`))?.place, 'line 6');
  assert.equal(
    placedObjection(strict, plan(`| B14c | ${configured} |`))?.place,
    'row B14c (line 6)',
  );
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
  assert.match(note, /row B14c \(line 6\) held text that looks like an address with a user and a/u);
  assert.match(note, /Describe such a value in words/u);
  const refusal = planRefusal(caught);
  assert.match(refusal, /again after one correction \(row B14c \(line 6\)\)/u);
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
    assert.ok(!text.includes(address) && !text.includes(password) && !text.includes(header), text);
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
    reviewRefusal(review, request(cleanFile, plan('| B14c | words |')), cleanFile),
    null,
  );
  const inPlan = reviewRefusal(
    review,
    request(cleanFile, plan(`| B14c | ${address} |`)),
    cleanFile,
  );
  assert.equal(
    inPlan,
    `The QA plan for qa-engineer holds text that looks like ${KIND}, row B14c (line 6) of the plan. Run temrax qa again for a plan without it.`,
  );
  const dirtyFile = `Review this.\nUse ${address}.`;
  const inFile = reviewRefusal(review, request(dirtyFile, plan('| B14c | words |')), dirtyFile);
  assert.equal(
    inFile,
    `The prompt file holds text that looks like ${KIND}, line 2. Remove it from that file.`,
  );
  // Outside both: the request is named, with its own line.
  const elsewhere = [cleanFile, `inventory ${address}`].join('\n\n');
  assert.equal(
    reviewRefusal(review, elsewhere, cleanFile),
    `The review request holds text that looks like ${KIND}, line 4.`,
  );
  for (const text of [inPlan, inFile]) assert.ok(!text!.includes(address));
});
