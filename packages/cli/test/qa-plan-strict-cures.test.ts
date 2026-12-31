// Cures for V1.124 findings:
// 1. No part of the matched line (including table row IDs) ever appears in any generated note, refusal, or blocked CLI output.
// 4. Blocking QA reports (`owner_needed`, `blocked`) are never auto-corrected into `finished`.
// 5. Unusable `state_missing` answers are checked against configured patterns before display.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildView, type ReviewView } from '@temrax/router';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { localReport } from '@temrax/vcs-local';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import {
  correctionNote,
  orderRefusal,
  placedObjection,
  planRefusal,
  reviewRefusal,
} from '../src/qa-plan-check.ts';
import { setup } from './support/qa-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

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

test('whatever the pattern, no part of the matched line stands in generated notes or refusal messages', async () => {
  const url = ['https', '//user:pw9x7q@host.invalid/x'].join(':');
  const diffHeader = ['diff', '--git a/x b/x'].join(' ');
  const cases: readonly {
    label: string;
    patterns: readonly string[];
    body: string;
    forbidden: readonly string[];
  }[] = [
    // Five pattern classes in one table: greedy span across cells, whole-line match from column 0,
    // multi-pattern overlap, lookbehind from cell 1, and clean-cell secret/diff controls.
    {
      label: 'greedy configured pattern spanning cell 1 and suffix',
      patterns: ['Q[0-9]{4}.*END'],
      body: '| Q1234 | Q5678 END |',
      forbidden: ['Q1234', 'Q5678', 'END'],
    },
    {
      label: 'whole-line configured pattern from column 0',
      patterns: [String.raw`[^\n]*END [|]`],
      body: '| Q1234 | Q5678 END |',
      forbidden: ['Q1234', 'Q5678', 'END'],
    },
    {
      label: 'two overlapping configured patterns across cell 1 and suffix',
      patterns: [String.raw`Q1234.*\|`, 'Q5678 END'],
      body: '| Q1234 | Q5678 END |',
      forbidden: ['Q1234', 'Q5678', 'END'],
    },
    {
      label: 'lookbehind configured pattern anchored on cell 1',
      patterns: [String.raw`(?<=Q1234 \| )Q5678 END`],
      body: '| Q1234 | Q5678 END |',
      forbidden: ['Q1234', 'Q5678', 'END'],
    },
    {
      label: 'configured pattern in later cell only (cell 1 still never echoed)',
      patterns: ['Q5678 END'],
      body: '| Q1234 | Q5678 END |',
      forbidden: ['Q1234', 'Q5678', 'END'],
    },
    // Additional context-sensitive and fixed-recognizer table rows.
    {
      label: 'lookahead on pipe after cell 1',
      patterns: [String.raw`Q[0-9]{4}(?= \|)`],
      body: '| Q1234 | clean |',
      forbidden: ['Q1234', 'clean'],
    },
    {
      label: 'lookahead on pipe with second ID',
      patterns: [String.raw`Q[0-9]{4}(?= \|)`],
      body: '| Q1234 | Q9999 |',
      forbidden: ['Q1234', 'Q9999'],
    },
    {
      label: 'lookahead on pipe-space',
      patterns: [String.raw`Q[0-9]{4}(?= \| )`],
      body: '| Q1234 | Q9999 | ',
      forbidden: ['Q1234', 'Q9999'],
    },
    {
      label: 'delimited cell 1',
      patterns: [String.raw`\|\s*Q[0-9]{4}\s*\|`],
      body: '| Q1234 | clean |',
      forbidden: ['Q1234', 'clean'],
    },
    {
      label: 'cell 1 plus second cell (single pair)',
      patterns: [String.raw`Q[0-9]{4}\s*\|\s*clean`],
      body: '| Q1234 | clean |',
      forbidden: ['Q1234', 'clean'],
    },
    {
      label: 'cell 1 plus second cell (repeated pair)',
      patterns: [String.raw`Q[0-9]{4}\s*\|\s*clean`],
      body: '| Q1234 | clean | Q5678 | clean |',
      forbidden: ['Q1234', 'Q5678', 'clean'],
    },
    {
      label: 'fixed URL-with-password recognizer in second cell',
      patterns: [],
      body: `| B14c | open ${url} |`,
      forbidden: ['B14c', 'open', 'pw9x7q', url],
    },
    {
      label: 'fixed URL-with-password recognizer in third cell',
      patterns: [],
      body: `| B14c | clean | open ${url} |`,
      forbidden: ['B14c', 'clean', 'open', 'pw9x7q', url],
    },
    {
      label: 'raw diff header in table row',
      patterns: [],
      body: `| B14d | ${diffHeader} |`,
      forbidden: ['B14d', diffHeader, '--git', 'a/x', 'b/x'],
    },
  ];
  for (const item of cases) {
    const review = await viewWith(item.patterns);
    const caught = placedObjection(review, item.body);
    assert.notEqual(caught, null, item.label);
    assert.equal(caught!.place, 'line 1', `${item.label}: ${caught!.place}`);
    // The router's constant kind text for raw diffs is `a diff header` (`request.ts`); check every
    // input-specific token from the line (cell IDs, secret values, and diff header payload).
    const tokens = new Set([
      ...item.forbidden,
      ...item.body.split(/\s+/u).filter((part) => part !== '' && part !== '|' && part !== 'diff'),
    ]);
    const messages = [
      correctionNote(caught!),
      planRefusal(caught!),
      orderRefusal(caught!),
      reviewRefusal(review, item.body, '', [{ role: 'qa', body: item.body }])!,
      reviewRefusal(review, item.body, item.body, [])!,
      reviewRefusal(review, item.body, 'Prompt.', [])!,
    ];
    for (const msg of messages) {
      assert.match(msg, /\bline 1\b/u, `${item.label}: expected line 1 in ${msg}`);
      assert.doesNotMatch(msg, /\brow\b/iu, `${item.label}: unexpected row in ${msg}`);
      for (const token of tokens)
        assert.ok(!msg.includes(token), `${item.label} leaked ${token}: ${msg}`);
    }
  }
});

test(
  'CLI qa correction note, refusal message, and blocked JSON output never repeat any part of the line',
  compiledToyOptions(),
  async (t) => {
    const none = undefined;
    // All five configured pattern classes through real `temrax qa`; bracket classes keep
    // `temrax.config.json` itself from self-redacting while matching the exact same strings.
    const patternSets: readonly (readonly string[])[] = [
      ['Q[0-9]{4}.*END'],
      [String.raw`[^\n]*END [|]`],
      [String.raw`Q123[4].*\|`, 'Q567[8] END'],
      [String.raw`(?<=Q123[4] \| )Q567[8] END`],
      ['Q567[8] END'],
    ];
    for (const patterns of patternSets) {
      const label = patterns.join(' + ');
      const w = await setup(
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
        patterns,
      );
      const dirty = 'finished\n| ID | Check |\n|---|---|\n| Q1234 | Q5678 END |';
      w.stub.behave({ billing: 'subscription', answer: dirty, corrected: dirty });
      const { exit, line } = await w.invoke('qa');
      assert.equal(exit, EXIT.jobBlocked, label);
      assert.equal(line.results[0].cause, 'plan_refused', label);
      assert.equal(w.calls().length, 2, label);
      const secondInput = w.calls()[1]!.input;
      const refusalMsg = String(line.results[0].message);
      const serialized = JSON.stringify(line);
      assert.match(secondInput, /line 4 held text that looks like a match of a configured secret/u);
      assert.match(refusalMsg, /again after one correction \(line 4\)\./u);
      for (const output of [secondInput, refusalMsg, serialized]) {
        for (const token of ['Q1234', 'Q5678', 'END'])
          assert.ok(!output.includes(token), `${label} leaked ${token}: ${output}`);
      }
    }
  },
);

test(
  'finding 4: owner_needed and blocked QA reports are never auto-corrected into finished',
  compiledToyOptions(),
  async (t) => {
    const diffHeader = ['diff', '--git a/x b/x'].join(' ');
    for (const state of ['owner_needed', 'blocked'] as const) {
      const w = await setup(t);
      const rawReport = `${state}\n${diffHeader}`;
      w.stub.behave({
        billing: 'subscription',
        answer: rawReport,
        corrected: 'finished\nNotes',
      });
      const { exit, line } = await w.invoke('qa');
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(line.results.length, 1);
      assert.equal(line.results[0].state, state);
      assert.equal(line.results[0].plan, rawReport);
      assert.equal(w.calls().length, 1, `${state} must not trigger automatic correction`);
      const records = await w.records();
      assert.deepEqual(
        records.map((r) => r.state),
        [state],
      );
      assert.equal(
        await localReport(join(w.work, '.git'), w.row.number, governanceRecordDigest(records[0]!)),
        rawReport,
      );
      await w.judge(`result_${state}`);
    }
    // Control (B5): a finished plan with a diff header still gets one correction, preserves view
    // digest, keeps both job records, returns exact corrected output, and records finished.
    const w = await setup(t);
    const cleaned = 'finished\nClean plan';
    w.stub.behave({
      billing: 'subscription',
      answer: `finished\n${diffHeader}`,
      corrected: cleaned,
    });
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.equal(line.results[0].plan, cleaned);
    assert.equal(w.calls().length, 2);
    const viewHash1 = /QA view ([0-9a-f]{64})/u.exec(w.calls()[0]!.input)?.[1];
    const viewHash2 = /QA view ([0-9a-f]{64})/u.exec(w.calls()[1]!.input)?.[1];
    assert.ok(viewHash1 && viewHash1 === viewHash2, 'retry must preserve exact view digest');
    const jobs = readdirSync(placesOf(w.world.home).routerResults);
    assert.equal(jobs.length, 2, 'both planning jobs must leave job records');
    for (const job of jobs) {
      const resultFile = join(placesOf(w.world.home).routerResults, job, 'result.json');
      const parsed = JSON.parse(readFileSync(resultFile, 'utf8')) as { status?: string };
      assert.equal(parsed.status, 'finished');
    }
    assert.ok(!w.calls()[1]!.input.includes(diffHeader));
    assert.ok(!JSON.stringify(line).includes(diffHeader));
    const records = await w.records();
    assert.deepEqual(
      records.map((r) => r.state),
      ['finished'],
    );
    assert.equal(
      await localReport(join(w.work, '.git'), w.row.number, governanceRecordDigest(records[0]!)),
      cleaned,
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
      ['MARK7[7]'],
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
      'MARK7[7]',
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
      'MARK7[7]',
    ]);
    clean.stub.behave({ billing: 'subscription', answer: cleanText });
    const shown = await clean.invoke('qa');
    assert.equal(shown.exit, EXIT.jobBlocked);
    assert.equal(shown.line.results[0].cause, 'state_missing');
    assert.equal(shown.line.results[0].unusableAnswer, cleanText);
  },
);
