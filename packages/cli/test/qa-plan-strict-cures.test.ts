// Cures for V1.124 strict-reading findings 1, 4 and 5:
// 1. Context-sensitive secret matches involving a table's first cell never echo the row ID.
// 4. Blocking QA reports (`owner_needed`, `blocked`) are never auto-corrected into `finished`.
// 5. Unusable `state_missing` answers are checked against configured patterns before display.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildView, type ReviewView } from '@temrax/router';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { EXIT } from '../src/outcome.ts';
import {
  correctionNote,
  orderRefusal,
  placedObjection,
  planRefusal,
  reviewRefusal,
} from '../src/qa-plan-check.ts';
import { setup } from './support/qa-world.ts';

async function viewWith(secretPatterns: readonly string[] = []): Promise<ReviewView> {
  const objects = memoryObjects();
  const commit = objects.commit({ 'src/app.ts': 'export const value = 1;\n' });
  return buildView({
    objects,
    base: commit,
    candidate: commit,
    security: { exclude: [], secretPatterns },
    baseOnly: true,
  });
}

test('finding 1: context-sensitive match involving the first table cell never echoes the row ID', async () => {
  const cases: readonly { pattern: string; row: string; body: string }[] = [
    { pattern: String.raw`Q[0-9]{4}(?= \|)`, row: 'Q1234', body: '| Q1234 | clean |' },
    { pattern: String.raw`Q[0-9]{4}(?= \|)`, row: 'Q1234', body: '| Q1234 | Q9999 |' },
    { pattern: String.raw`Q[0-9]{4}(?= \| )`, row: 'Q1234', body: '| Q1234 | Q9999 | ' },
    { pattern: String.raw`\|\s*Q[0-9]{4}\s*\|`, row: 'Q1234', body: '| Q1234 | clean |' },
    { pattern: String.raw`Q[0-9]{4}\s*\|\s*clean`, row: 'Q1234', body: '| Q1234 | clean |' },
    {
      pattern: String.raw`Q[0-9]{4}\s*\|\s*clean`,
      row: 'Q1234',
      body: '| Q1234 | clean | Q5678 | clean |',
    },
  ];
  for (const item of cases) {
    const review = await viewWith([item.pattern]);
    const caught = placedObjection(review, item.body);
    assert.notEqual(caught, null, item.pattern);
    assert.equal(caught!.place, 'line 1', `${item.pattern} on ${item.body}`);
    const messages = [
      correctionNote(caught!),
      planRefusal(caught!),
      orderRefusal(caught!),
      reviewRefusal(review, item.body, '', [{ role: 'qa', body: item.body }])!,
    ];
    for (const msg of messages)
      assert.ok(!msg.includes(item.row), `${item.pattern} leaked ${item.row}: ${msg}`);
  }
  // Control: a genuinely clean row ID stays named when the match stands in a later cell.
  const plain = await viewWith();
  const url = ['https', '//user:pw9x7q@host.invalid/x'].join(':');
  assert.equal(placedObjection(plain, `| B14c | open ${url} |`)?.place, 'row B14c (line 1)');
  assert.equal(
    placedObjection(plain, `| B14c | clean | open ${url} |`)?.place,
    'row B14c (line 1)',
  );
});

test(
  'finding 4: owner_needed and blocked QA reports are never auto-corrected into finished',
  compiledToyOptions(),
  async (t) => {
    const diffHeader = ['diff', '--git a/x b/x'].join(' ');
    for (const state of ['owner_needed', 'blocked'] as const) {
      const w = await setup(t);
      w.stub.behave({
        billing: 'subscription',
        answer: `${state}\n${diffHeader}`,
        corrected: 'finished\nNotes',
      });
      const { exit, line } = await w.invoke('qa');
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(line.results.length, 1);
      assert.equal(line.results[0].state, state);
      assert.equal(w.calls().length, 1, `${state} must not trigger automatic correction`);
      const records = await w.records();
      assert.deepEqual(
        records.map((r) => r.state),
        [state],
      );
      await w.judge(`result_${state}`);
    }
    // Control: a finished plan with a diff header still gets one correction and records finished.
    const w = await setup(t);
    w.stub.behave({
      billing: 'subscription',
      answer: `finished\n${diffHeader}`,
      corrected: 'finished\nClean plan',
    });
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.equal(w.calls().length, 2);
    assert.deepEqual(
      (await w.records()).map((r) => r.state),
      ['finished'],
    );
    await w.judge();
  },
);

test(
  'finding 5: unusable state_missing answers omit text matching configured patterns',
  compiledToyOptions(),
  async (t) => {
    const none = undefined;
    // Via correction retry: first answer finished with match, second lacks state and repeats match.
    const afterRetry = await setup(
      t,
      false,
      2,
      ['src/'],
      none,
      none,
      false,
      false,
      none,
      false,
      none,
      ['MARK77'],
    );
    afterRetry.stub.behave({
      billing: 'subscription',
      answer: 'finished\nMARK77',
      corrected: 'MARK77',
    });
    const retried = await afterRetry.invoke('qa');
    assert.equal(retried.exit, EXIT.jobBlocked);
    assert.equal(afterRetry.calls().length, 2);
    assert.equal(retried.line.results[0].cause, 'state_missing');
    assert.equal(retried.line.results[0].unusableAnswer, undefined);
    assert.doesNotMatch(JSON.stringify(retried.line), /MARK77/u);

    // Directly on the first attempt without a state word.
    const first = await setup(t, false, 2, ['src/'], none, none, false, false, none, false, none, [
      'MARK77',
    ]);
    first.stub.behave({ billing: 'subscription', answer: 'MARK77' });
    const direct = await first.invoke('qa');
    assert.equal(direct.exit, EXIT.jobBlocked);
    assert.equal(first.calls().length, 1);
    assert.equal(direct.line.results[0].cause, 'state_missing');
    assert.equal(direct.line.results[0].unusableAnswer, undefined);
    assert.doesNotMatch(JSON.stringify(direct.line), /MARK77/u);

    // Control: a clean state_missing answer is still shown in unusableAnswer.
    const cleanText = '# Draft plan without state\nNothing sensitive here.';
    const clean = await setup(t, false, 2, ['src/'], none, none, false, false, none, false, none, [
      'MARK77',
    ]);
    clean.stub.behave({ billing: 'subscription', answer: cleanText });
    const shown = await clean.invoke('qa');
    assert.equal(shown.exit, EXIT.jobBlocked);
    assert.equal(shown.line.results[0].cause, 'state_missing');
    assert.equal(shown.line.results[0].unusableAnswer, cleanText);
  },
);
