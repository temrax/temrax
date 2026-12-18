// The report text: the counts per severity and the finding lines with their display labels, in
// English and German; a role result; a report from the record alone; the disclosures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { findingLines } from '@temrax/router';
import { domainAnswer, recordDisclosures, renderReport } from '../src/index.ts';
import type { ReportInput } from '../src/index.ts';
import { exampleResult, exampleVerdict, verdictWith } from './support/records.ts';

const DIGEST = 'e'.repeat(64);
const ANSWER = [
  'VERDICT: REQUEST_CHANGES',
  'FINDING: blocker | in-scope | T1 | src/job.ts:4 | evidence | change',
  'FINDING: minor | out-of-scope | other | README.md:3 | evidence\u0007 | change',
  'FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change',
  'FINDING: minor | in-scope | T4 | src/qa.ts:20 | evidence | change',
].join('\n');

function input(fields: Partial<ReportInput> = {}): ReportInput {
  const record = verdictWith({
    verdictLine: 'VERDICT: REQUEST_CHANGES',
    findings: { blocker: 1, major: 1, minor: 2 },
  });
  return {
    digest: DIGEST,
    record,
    findings: findingLines(ANSWER),
    answer: domainAnswer(['changes_required'], 'required'),
    rounds: 2,
    fixLevels: ['blocker', 'major'],
    disclosures: [],
    locale: 'en',
    ...fields,
  };
}

test('the English report shows the verdict, the binding, the counts per severity and each finding', () => {
  assert.equal(
    renderReport(input()),
    [
      '## Temrax review: changes requested; fixes needed',
      '',
      '- Role: review-of-claude, round 2, head limit 2',
      '- Pull request: toy-org/toy-repo 7',
      `- Base: ${'1'.repeat(40)}`,
      `- Head: ${'2'.repeat(40)}`,
      '- Reviewer: toy-fallback (gpt, gpt-toy-3, xhigh)',
      '- Read profile: strict',
      '- Effect level: required',
      '- Blocks for: changes required',
      '- Disclosures: none',
      '- Findings: Blocker 1, Major 1, Minor 2 (to fix: Blocker, Major)',
      `- Record: verdict ${DIGEST}`,
      '',
      '### Blocker',
      '',
      '- FINDING: blocker | in-scope | T1 | src/job.ts:4 | evidence | change',
      '',
      '### Major',
      '',
      '- FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change',
      '',
      '### Minor',
      '',
      '- FINDING: minor | out-of-scope | other | README.md:3 | evidence  | change',
      '- FINDING: minor | in-scope | T4 | src/qa.ts:20 | evidence | change',
      '',
    ].join('\n'),
  );
});

test('the count per severity follows the record; each severity heading lists exactly its findings', () => {
  for (const [blocker, major, minor] of [
    [0, 0, 0],
    [3, 0, 1],
    [0, 2, 0],
  ] as const) {
    const answer = [
      'VERDICT: REQUEST_CHANGES',
      ...Array.from(
        { length: blocker },
        (_, i) => `FINDING: blocker | in-scope | b | a.ts:${i + 1} | e | c`,
      ),
      ...Array.from(
        { length: major },
        (_, i) => `FINDING: major | in-scope | m | a.ts:${i + 1} | e | c`,
      ),
      ...Array.from(
        { length: minor },
        (_, i) => `FINDING: minor | in-scope | n | a.ts:${i + 1} | e | c`,
      ),
    ].join('\n');
    const record = verdictWith({ findings: { blocker, major, minor } });
    const text = renderReport(input({ record, findings: findingLines(answer) }));
    assert.ok(
      text.includes(`- Findings: Blocker ${blocker}, Major ${major}, Minor ${minor} (`),
      text,
    );
    for (const [label, count] of [
      ['Blocker', blocker],
      ['Major', major],
      ['Minor', minor],
    ] as const) {
      const section = text.split(`### ${label}\n\n`)[1]?.split('\n\n')[0] ?? '';
      assert.equal(count === 0 ? 0 : section.trimEnd().split('\n').length, count, label);
      assert.equal(text.includes(`### ${label}`), count > 0, label);
    }
  }
});

test('the German report shows the glossary displays; the stored identifiers are unchanged', () => {
  const text = renderReport(
    input({
      locale: 'de',
      answer: domainAnswer(['changes_required', 'non_strict_unaccepted'], 'observing'),
      disclosures: ['non-strict-read-review'],
    }),
  );
  assert.match(text, /^## Temrax-Review: Änderungen angefordert; Korrekturen nötig\n/u);
  assert.ok(text.includes('- Rolle: review-of-claude, Runde 2, Limit für PR-Stände 2\n'));
  assert.ok(text.includes('- Wirkstufe: mitlaufend; würde sperren\n'));
  assert.ok(
    text.includes('- Sperrt wegen: Änderungen nötig, nicht striktes Lesen nicht erlaubt\n'),
  );
  assert.ok(text.includes('- Offenlegungen: Review mit nicht striktem Lesen\n'));
  assert.ok(
    text.includes(
      '- Befunde: Blocker 1, schwerwiegend 1, geringfügig 2 (zu beheben: Blocker, schwerwiegend)\n',
    ),
  );
  assert.ok(text.includes('### schwerwiegend\n'));
  // The finding lines stay as the answer wrote them.
  assert.ok(text.includes('- FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change\n'));
});

test('a report from the record alone says the finding lines are not at hand; a role result shows its state', () => {
  const alone = renderReport(input({ findings: null }));
  assert.ok(alone.endsWith('\n\nThe finding lines are not at hand for this report.\n'));
  assert.ok(!alone.includes('###'));
  const result = renderReport(
    input({
      record: exampleResult,
      findings: null,
      answer: domainAnswer(['state_owner_needed'], 'required'),
    }),
  );
  assert.match(result, /^## Temrax role result \(QA\): owner needed\n/u);
  assert.ok(result.includes('- Read profile: non-strict\n'));
  assert.ok(!result.includes('Findings'));
  assert.ok(result.includes(`- Record: role-result ${DIGEST}\n`));
});

test('disclosures: a counted non-strict read, and a same-family first review only under the explicit mode', () => {
  const counted = { counts: true, disclosure: 'non-strict-read-review' } as const;
  assert.deepEqual(recordDisclosures(exampleVerdict, counted, 'other-family'), [
    'non-strict-read-review',
  ]);
  assert.deepEqual(recordDisclosures(exampleVerdict, { counts: false }, 'other-family'), []);
  const claude = {
    ...exampleVerdict.profile.used,
    id: 'opus',
    family: 'claude',
    model: 'claude-toy-9',
  };
  const single = verdictWith({
    familyMode: 'single-family',
    profile: { ...exampleVerdict.profile, used: claude, requested: 'opus', switches: [] },
  });
  const strict = { counts: true, disclosure: null } as const;
  assert.deepEqual(recordDisclosures(single, strict, 'other-family'), ['same-family-review']);
  // Its twins: an other-model second review, and cross-family mode, disclose nothing.
  assert.deepEqual(recordDisclosures(single, strict, 'other-model'), []);
  assert.deepEqual(
    recordDisclosures(verdictWith({ profile: single.profile }), strict, 'other-family'),
    [],
  );
  assert.deepEqual(recordDisclosures(exampleResult, strict, 'any'), []);
});

test('the heading names the outcome under the fix levels: an approval with a finding to fix needs fixes', () => {
  const approveMajor = verdictWith({
    verdictLine: 'VERDICT: APPROVE',
    findings: { blocker: 0, major: 1, minor: 0 },
  });
  const heading = (fields: Partial<ReportInput>) => renderReport(input(fields)).split('\n')[0];
  assert.equal(heading({ record: approveMajor }), '## Temrax review: approved; fixes needed');
  // Its twins: the same approval when majors are listed, not fixed; and one without findings.
  assert.equal(
    heading({ record: approveMajor, fixLevels: ['blocker'] }),
    '## Temrax review: approved; no fix needed',
  );
  assert.equal(
    heading({
      record: verdictWith({
        verdictLine: 'VERDICT: APPROVE',
        findings: { blocker: 0, major: 0, minor: 0 },
      }),
    }),
    '## Temrax review: approved; no fix needed',
  );
  assert.equal(
    heading({ record: approveMajor, locale: 'de' }),
    '## Temrax-Review: freigegeben; Korrekturen nötig',
  );
});
