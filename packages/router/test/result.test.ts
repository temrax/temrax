import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseResult, ResultRefusal } from '@temrax/schema';
import type { Result } from '@temrax/schema';
import {
  checkLimits,
  countFindings,
  dispatchedResult,
  parseReportState,
  parseVerdict,
  refusedResult,
  resultText,
  routerLimits,
  ROUTER_LIMIT_DEFAULTS,
  runJob,
  SCHEMA_OUTCOME,
  STATE_FORMAT,
  writeResultFile,
} from '../src/index.ts';
import type { Outcome } from '../src/index.ts';
import {
  anthropicFallback,
  anthropicPrimary,
  answer,
  binding,
  context,
  ended,
  job,
  LIMITS,
  openaiFallback,
  openaiPrimary,
  scripted,
  USAGE,
} from './support/jobs.ts';

const blocked = (result: Result) => (result.status === 'blocked' ? result.cause : null);
const last = (result: Result) => result.attempts.at(-1)?.outcome;

// ---- Verdict reading ----

test('a canonical verdict line is the verdict; emphasis, a heading mark and a period are allowed', () => {
  assert.deepEqual(parseVerdict('Notes.\nVERDICT: APPROVE'), { kind: 'line', verdict: 'APPROVE' });
  assert.deepEqual(parseVerdict('VERDICT: **REQUEST_CHANGES**.'), {
    kind: 'line',
    verdict: 'REQUEST_CHANGES',
  });
  assert.deepEqual(parseVerdict('**VERDICT:** `APPROVE`'), { kind: 'line', verdict: 'APPROVE' });
  assert.deepEqual(parseVerdict('## VERDICT: REQUEST_CHANGES'), {
    kind: 'line',
    verdict: 'REQUEST_CHANGES',
  });
  // An agreeing prose verdict beside the line changes nothing.
  assert.deepEqual(parseVerdict('Decision: approve\nVERDICT: APPROVE\nVERDICT: APPROVE'), {
    kind: 'line',
    verdict: 'APPROVE',
  });
});

test('a prose-only verdict is recorded as prose, never as a verdict line', () => {
  const prose = (text: string) => parseVerdict(text);
  for (const text of [
    'Verdict: approve',
    '**Decision:** Approved, the change is sound.',
    'Final verdict - pass',
    '- Recommendation: LGTM',
    'Summary of the review.\n\nPASS',
    'verdict: APPROVE',
    // Any text after the canonical token makes the line prose.
    'VERDICT: APPROVE; the change is sound.',
    'We approve this change.',
  ])
    assert.deepEqual(prose(text), { kind: 'prose', verdict: 'APPROVE' }, text);
  for (const text of [
    'The design has two blockers.\n\nFAIL',
    'Recommendation: request changes before merging',
    '**Outcome:** rejected',
    'Overall assessment: changes requested',
    '> Conclusion: fail',
    'VERDICT: REQUEST_CHANGES for candidate x',
    'I request changes before merging.',
    'We cannot approve this yet.',
    "We can't approve this yet.",
    'We can’t approve this yet.',
    'We can not accept the guard as it is.',
  ])
    assert.deepEqual(prose(text), { kind: 'prose', verdict: 'REQUEST_CHANGES' }, text);
});

test('a contradicting or self-contradicting verdict is never an approval', () => {
  for (const text of [
    'VERDICT: APPROVE\nVERDICT: REQUEST_CHANGES',
    'VERDICT: APPROVE\n\nFAIL',
    'Recommendation: request changes\nVERDICT: APPROVE',
    'Verdict: approve\nDecision: reject',
    // Sentence-form verdicts beside a canonical approval.
    'VERDICT: APPROVE\nI request changes before merging.',
    'VERDICT: APPROVE\nWe cannot approve this yet.',
    'VERDICT: APPROVE\nThis should not be merged as it stands.',
    'VERDICT: APPROVE\nThe change is not ready to merge.',
    'VERDICT: APPROVE\nChanges are required in the guard.',
    "VERDICT: APPROVE\nWe can't approve this yet.",
    'VERDICT: APPROVE\nNo blocking issue; changes are required in the guard.',
    'VERDICT: APPROVE\nPlease request changes before merging.',
    // A negator does not reach across a clause boundary.
    'VERDICT: APPROVE\nNo tests failed, but changes are required in the guard.',
    'VERDICT: APPROVE\nNothing is blocking, however changes are required.',
    // A verdict label with further text, alone or beside a canonical line.
    'VERDICT: APPROVE; Decision: reject',
    'VERDICT: APPROVE; request changes before merging',
    'VERDICT: APPROVE or REQUEST_CHANGES',
    'VERDICT: APPROVE\nVERDICT: APPROVE or REQUEST_CHANGES',
    'VERDICT: APPROVE\nThe answer stays REQUEST_CHANGES until the guard is fixed.',
    'VERDICT: APPROVE\nSummary of the guard. Decision: reject.',
    // An approval beside an in-scope blocker or major in the contract's field form.
    'VERDICT: APPROVE\nFINDING: major | in-scope | T1 | src/a.ts:1 | evidence | change',
    'VERDICT: APPROVE\n- FINDING: **blocker** | in-scope | T4 | src/b.ts:2 | evidence | change',
  ])
    assert.deepEqual(parseVerdict(text), { kind: 'contradictory' }, text);
  // The permitted twins.
  for (const [text, verdict] of [
    ['VERDICT: APPROVE\nI approve; no changes are required.', 'APPROVE'],
    ['VERDICT: APPROVE\nNo further changes are required.', 'APPROVE'],
    ['VERDICT: APPROVE\nThere is no need to request changes.', 'APPROVE'],
    ["VERDICT: APPROVE\nWe don't need to request changes.", 'APPROVE'],
    ['VERDICT: APPROVE\nWe don’t need to request changes.', 'APPROVE'],
    ['VERDICT: APPROVE\nThe contract quotes `` `REQUEST_CHANGES` `` as a token.', 'APPROVE'],
    [
      'VERDICT: APPROVE\nThe contract asks for `VERDICT: REQUEST_CHANGES` only for a major.',
      'APPROVE',
    ],
    [
      'VERDICT: APPROVE\nFINDING: minor | in-scope | T3 | src/verdict.ts:1 | a REQUEST_CHANGES case | none',
      'APPROVE',
    ],
    ['VERDICT: REQUEST_CHANGES\nI request changes before merging.', 'REQUEST_CHANGES'],
    ['VERDICT: APPROVE\nFINDING: major | out-of-scope | other | src/a.ts:1 | e | c', 'APPROVE'],
    ['VERDICT: APPROVE\nFINDING: minor | in-scope | T1 | src/a.ts:1 | e | c', 'APPROVE'],
    [
      'VERDICT: REQUEST_CHANGES\nFINDING: major | in-scope | T1 | src/a.ts:1 | e | c',
      'REQUEST_CHANGES',
    ],
  ] as const)
    assert.deepEqual(parseVerdict(text), { kind: 'line', verdict }, text);
});

test('no verdict, an unknown token or a verdict inside a code fence is missing', () => {
  for (const text of [
    '',
    'No verdict here.',
    'VERDICT: MAYBE',
    'Verdict: not approved yet',
    'The contract asks for `VERDICT: APPROVE` at the end.',
    '```\nVERDICT: APPROVE\n```',
    '~~~~\nPASS\n~~~~',
  ])
    assert.deepEqual(parseVerdict(text), { kind: 'missing' }, JSON.stringify(text));
  assert.deepEqual(parseVerdict(null), { kind: 'missing' });
});

test('a finding needs its severity first and a location; prose about severities is none', () => {
  const none = { blocker: 0, major: 0, minor: 0 };
  assert.deepEqual(
    countFindings(
      [
        '**BLOCKER** src/a.ts:12 x - y',
        '+ Major src/b.ts:2 x - y',
        '* **minor** `src/c.ts:3` x - y',
        '1. major: `src/d.ts:4-9` text',
        '2) [minor] [e.ts:7](src/e.ts:7) text',
        'major screenshot-wide.png clipped graph',
        'major src/a.ts:no x - y',
        'major `src/a.ts:12 x - y',
        'Summary: major src/a.ts:12 x - y',
      ].join('\n'),
    ),
    { blocker: 1, major: 3, minor: 2 },
  );
  for (const line of [
    'Major from round 1 fixed.',
    'Major: none',
    '## Majors',
    'Findings: 1 blocker, 2 major, 0 minor',
    'major src/a.ts:12-x text',
    '```\nmajor src/a.ts:12 inside a fence\n```',
  ])
    assert.deepEqual(countFindings(line), none, line);
  assert.deepEqual(countFindings(null), none);
  // The field form the review contracts ask for.
  assert.deepEqual(
    countFindings(
      [
        'VERDICT: REQUEST_CHANGES',
        'FINDING: major | in-scope | T3 | src/qa.ts:12 | evidence | change',
        '- FINDING: **minor** | out-of-scope | other | README.md:3 | evidence | change',
        'FINDING: blocker | in-scope | T1 | src/job.ts:4 | evidence | change',
        'FINDING: none',
        'FINDING: major issues are listed below',
      ].join('\n'),
    ),
    { blocker: 1, major: 1, minor: 1 },
  );
});

test('the report state stands first or with its label directly below an opening heading', () => {
  const answers: [string, string, string | null][] = [
    [
      'the heading first',
      '# Test plan\n\n**State: finished.** No goal is missing.\n\n## Rows',
      'finished',
    ],
    ['no blank line below it', '## Plan\r\nState: owner_needed\r\n', 'owner_needed'],
    ['the state first', 'State: finished\n\n# Test plan', 'finished'],
    ['a reason after a dash', '## Report\n\nStatus: blocked - unreadable', 'blocked'],
    ['its word in a sentence', '# Plan\n\n**State: finished.**\n\nNothing is blocked.', 'finished'],
    ['in bold', '**State:** blocked. A protective goal is missing for A3.', 'blocked'],
    ['a sentence after it', '**State: finished**, with seven open questions.', 'finished'],
    ['the same state again', '# Plan\n\nState: finished\n\nRows\n\nState: finished', 'finished'],
    ['no label below the heading', '# Plan\n\nfinished', null],
    ['prose before it', 'Here is the plan.\n\nState: finished', null],
    ['the choices without a label', 'finished, owner_needed or blocked', null],
    ['another state further down', '# P\n\n**State: finished.**\n\n**State: blocked.**', null],
    ['text between them', '# Plan\n\nBase 4f9b4851.\n\nState: finished', null],
    ['in a table', '# Plan\n\n| State | finished |\n| --- | --- |', null],
    ['in a list', '# Plan\n\n- State: finished', null],
    ['in a code block', '# Plan\n\n```text\nState: finished\n```', null],
    ['in the running text', '# Plan\n\nThe answer has State: finished as asked.', null],
    ['two states', 'State: finished\n\n# Plan\n\nState: blocked', null],
    ['two states below a heading', '# Plan\n\nState: finished\nState: owner_needed', null],
    ['the instruction quoted', '# Plan\n\nState: finished, owner_needed or blocked', null],
    ['the instruction quoted first', 'State: "finished", "owner_needed" or "blocked"', null],
    ['the choices with strokes', 'State: finished | owner_needed | blocked', null],
    ['the instruction itself', STATE_FORMAT, null],
    ['a code block by indentation', '# Plan\n\n    State: finished', null],
    ['a code block by a tab', '# Plan\n\n\tState: finished', null],
    ['the choices with semicolons', 'State: finished; owner_needed; blocked', null],
    ['the choices with dashes', 'State: finished - owner_needed - blocked', null],
    ['the choices in brackets', 'State: finished (or owner_needed, or blocked)', null],
    ['the choices with more text', 'State: finished, owner_needed or blocked, as asked', null],
    ['the choices with an and', '# P\n\nState: finished, owner_needed and blocked', null],
    ['the choices with a last and', 'State: finished, owner_needed, and blocked', null],
    ['another state in a heading', '# P\n\nState: finished\n\n## State: blocked', null],
    ['a second heading first', '# P\n\n## Goals\n\nState: finished', null],
    ['a question', '# P\n\nState: finished? No.', null],
    ['a state taken back', '# P\n\nState: finished (not yet)', null],
    ['two states on one line', 'State: finished. State: blocked', null],
    [
      'another one behind the same',
      '# P\n\nState: finished. State: finished. State: blocked.',
      null,
    ],
    [
      'the same three times',
      '# P\n\nState: finished. State: finished. State: finished.',
      'finished',
    ],
    [
      'another state in a code block',
      'State: finished\n\n```text\nState: blocked\n```',
      'finished',
    ],
    ['two states on a later line', 'State: finished\n\nState: finished. State: blocked.', null],
    ['running text below a heading', '# Plan\n\nStatus: finished goals are listed below.', null],
    // Words of a plan that are no second state.
    [
      'a goal that is blocked',
      'State: finished\n\nStatus: blocked jobs keep their cost.',
      'finished',
    ],
    [
      'a second one with the other label',
      '# P\n\nState: finished\n\nStatus: blocked (see A3)',
      null,
    ],
    ['a second one by a dash', '# P\n\nState: finished\n\nStatus: blocked - see A3', null],
    ['a second one of the report', 'State: finished\n\nReport state: blocked as A3 shows', null],
    ['a second one with a reason', '# P\n\nState: finished\n\nState: blocked (see A3)', null],
    ['a second one in a sentence', '# P\n\nState: finished\n\nState: blocked because of A3', null],
    ['a second one in bold', '# P\n\nState: finished\n\n**State:** blocked (see A3)', null],
    ['a second one in a list', '# P\n\nState: finished\n\n- State: blocked', null],
    ['a second one in a numbered list', 'State: finished\n\n2. State: owner_needed', null],
    ['a second one in a quotation', '# P\n\nState: finished\n\n> State: blocked', null],
    ['a second one with a capital', '# P\n\nState: finished\n\nState: Blocked', null],
    ['the same state in a list', '# P\n\nState: finished\n\n- State: finished', 'finished'],
    ['the choices further down', 'State: finished\n\nState: finished | blocked', 'finished'],
    ['another state right behind it', 'State: finished, blocked jobs are listed below.', null],
    ['another state with a reason', 'State: finished, owner_needed for the licence.', null],
    ['its word in the next sentence', 'State: finished. Nothing is blocked.', 'finished'],
    ['the words on the next line', 'State: finished\nblocked, owner_needed: none.', 'finished'],
    ['a bare state on the next line', 'State: finished\nblocked', 'finished'],
    ['the choices line by line', 'State: finished\nowner_needed\nblocked', null],
    [
      'the choices with their meaning',
      'State: finished (all goals), owner_needed (a question) or blocked (no base)',
      null,
    ],
    [
      'the choices below another state',
      'blocked\n\nState: finished, owner_needed or blocked',
      'blocked',
    ],
    // On the first line a word can follow, below a heading only the end of a line or a sentence.
    ['a word after it', 'State: blocked jobs', 'blocked'],
    ['a word after the other label', 'Status: blocked jobs', 'blocked'],
    ['a word after it below a heading', '# Plan\n\nState: blocked jobs', null],
    ['the choices with slashes', 'State: finished / owner_needed / blocked', null],
    ['in a row of a table', '# Plan\n\n| State: finished | A1 |', null],
    ['a bare one and another in a heading', 'finished\n\n## State: blocked by A3', null],
    ['a bare one and another in a list', 'finished\n\n- State: blocked by A3', null],
    ['a bare one and another in a quotation', 'finished\n\n> State: blocked by A3', null],
    ['a bare one and a property', 'finished\n\nStatus: blocked jobs keep their cost.', 'finished'],
    // What stands behind the marks of a code block is the name of a language.
    ['a language below a heading', '# Plan\n\n```State: finished\nexample\n```', null],
    ['a language on the first line', '```State: finished\nexample\n```', null],
    ['in simple backticks', '`State: finished`', 'finished'],
    // Lists of the possible states, whatever their capitals and what follows.
    ['the choices in capitals', '# P\n\nState: finished, Owner_needed or Blocked', null],
    ['one other choice and a reason', 'State: finished or blocked, depending on A3', null],
    ['one other choice by a stroke', 'finished / blocked (choose one)', null],
    ['no answer', '', null],
  ];
  // Every way in which a further line, or the rest of a line, speaks against the state. In each of
  // them the same state changes nothing.
  for (const [what, line] of [
    ['a capital on the same line', 'State: finished. State: Blocked.'],
    ['a quotation without a space', '>State: blocked'],
    ['a quotation in a quotation', '> > State: blocked'],
    ['a list in a list', '- a\n    - State: blocked'],
    ['a task', '- [ ] State: blocked'],
    ['a done task in bold', '- [x] **State:** blocked'],
    ['a bullet sign', '• State: blocked'],
    ['quotation marks', '"State: blocked"'],
    ['signs around the state', 'State: [blocked]'],
    ['a second one behind a property', 'Status: blocked jobs are listed. State: blocked.'],
    ['one behind the choices', 'State: finished | blocked. State: blocked.'],
    ['a hard space', 'State:\u00a0blocked'],
    ['a wide colon', 'State： blocked'],
    ['an invisible character', '\u200bState: blocked'],
    ['a lone carriage return', 'Text\rState: blocked'],
    ['a line separator', 'Text\u2028State: blocked'],
    ['code on one line before it', '```example```\n\nState: blocked'],
    ['a language inside a code block', '```\na\n```text\nb\n```\n\nState: blocked'],
    ['a list three levels deep', '- a\n    - b\n        - State: blocked'],
    ['a list by tabs', '- a\n\t- b\n\t\t- State: blocked'],
    ['emphasis by underscores', '_State: blocked_'],
    ['a state in underscores', 'State: __blocked__'],
    ['a state with its reason', 'State: blocked (owner needed)'],
    ['a state in bold before a word', '**Status: blocked** by A3'],
    ['a reason with all three words', 'State: blocked, not finished: owner needed'],
    ['a numbered heading', '## 1.2 State: blocked'],
    ['a list by letters', 'a) State: blocked'],
    ['a final state', 'Final state: blocked'],
    ['a text of a list', '1. A3\n\n    State: blocked'],
    ['a paragraph that goes on', 'The result:\n    State: blocked'],
    ['tags', '<b>State:</b> blocked'],
    ['a link', '[State](#state): blocked'],
    ['a link with another address', '[State](#report-state): blocked'],
    ['a link by its name', '[**State**][1]: blocked'],
    ['a link around the colon', '[State:](#report-state "the state") blocked'],
    ['a link by a tag', '<a href="#report-state">State</a>: blocked'],
    ['a remark behind the label', '**State (corrected): blocked**'],
    ['a footnote behind the label', 'State[^1]: blocked'],
    ['marks of code that go on with a text', 'Result:\n    ```text\n    State: blocked\n    ```'],
    ['such marks behind a tab', 'Result:\n\t```text\n\tState: blocked\n\t```'],
    ['such marks in a list', '- Result:\n      ~~~\n      State: blocked\n      ~~~'],
    ['such marks in a quotation', '> Result:\n>     ~~~\n>     State: blocked\n>     ~~~'],
    ['a text of an item that begins further out', '- a\nb\n\n    State: blocked'],
    ['such marks behind an item far in', 'Result:\n    - ```text\n      State: blocked\n      ```'],
    ['such marks behind a number below a text', 'Result:\n2. ```text\n   State: blocked\n   ```'],
    [
      'such marks below a list that has ended',
      '- a\n\nResult:\n    ```\n    State: blocked\n    ```',
    ],
    ['such marks below a wide item', '-    a\n    ```\n    State: blocked\n    ```'],
    ['a quotation inside code', '```\n> ```\n```\n\nState: blocked\n\n```\na\n```'],
    ['a second text of an item', '- a\n\n  b\n\n    State: blocked'],
    ['a footnote', 'State: blocked\u00b9'],
    ['code in a list before it', '- ```text\n  a\n  ```\n\nState: blocked'],
    ['code that its list ends', '- ```\n  a\n\nState: blocked\n\n```\nb\n```'],
    ['code with a text at its end', '```\na\n``` b\n\nState: blocked\n\n```\nc\n```'],
    ['code with marks far in', '```\na\n    ```\n```\n\nState: blocked\n\n```\nb\n```'],
    ['code that nothing closes', '```text\na\n\nState: blocked'],
    ['code on one line and a block', '```a```\n\nState: blocked\n\n```\nb\n```'],
    ['a language and a block', '```\na\n```text\nb\n```\n\nState: blocked\n\n```\nc\n```'],
    ['fewer marks and a block', '````\na\n```\nb\n````\n\nState: blocked\n\n````\nc\n````'],
    ['an item far in below a text', 'Rows:\n\n    - State: blocked'],
  ] as const)
    for (const [first, spoken] of [
      ['State: finished\n\n', line],
      ['# Plan\n\nState: finished\n\n', line],
    ] as const) {
      assert.equal(parseReportState(first + spoken), null, what);
      const same = spoken.replace(/blocked(?![^]*blocked)/iu, 'finished');
      assert.equal(parseReportState(first + same), 'finished', what);
    }
  for (const owner of ['owner needed', 'owner\\_needed', 'owner\u2011needed', '_owner_needed_'])
    assert.equal(parseReportState('State: finished\n\nState: ' + owner), null, owner);
  assert.equal(parseReportState('State: finished\n\nState: blo\u00adcked'), null);
  assert.equal(parseReportState('finished. Report_state：Blocked'), null);
  // What is no further statement: code, a table, running text and a property.
  for (const line of [
    '    State: blocked',
    '```text\nState: blocked\n```',
    '~~~\nState: blocked\n~~~',
    '- ```text\n  State: blocked\n  ```',
    '1. a\n\n    ```yaml\n    - state: blocked\n    ```',
    '> ```\n> State: blocked\n> ```',
    '```State: blocked\na\n```',
    '- a\n  \t```text\n  \tState: blocked\n  \t```',
    '| State: blocked |',
    'The state of A3 is blocked.',
    '- **Status:** blocked jobs keep their cost.',
  ])
    assert.equal(parseReportState('State: finished\n\n' + line), 'finished', line);
  for (const [what, text, state] of answers) assert.equal(parseReportState(text), state, what);
  // The instruction names every state, and its example is an answer that can be read.
  for (const state of ['finished', 'owner_needed', 'blocked'])
    assert.ok(STATE_FORMAT.includes(`\nState: ${state}\n`), state);
  assert.equal(parseReportState(STATE_FORMAT.split('An example:\n\n')[1]!), 'finished');
});

test('the report state is the first line alone, with an optional label', () => {
  assert.equal(parseReportState('finished\nThe plan is written.'), 'finished');
  assert.equal(parseReportState('**State:** owner_needed'), 'owner_needed');
  assert.equal(parseReportState('Status: blocked - the brief is unreadable'), 'blocked');
  assert.equal(parseReportState('\nfinished'), null);
  assert.equal(parseReportState('Report\nfinished'), null);
  assert.equal(parseReportState('finishedness'), null);
  assert.equal(parseReportState('Finished'), null);
  assert.equal(parseReportState(null), null);
});

// ---- Results of dispatched jobs ----

test('a review with a canonical verdict is finished with the verdict line, counts and every attempt field', async () => {
  const { registry } = scripted({
    openaiApi: [answer('major src/a.ts:3 off by one\nVERDICT: REQUEST_CHANGES')],
  });
  const request = job({ operation: 'review' });
  const { result, text } = await runJob(request, context(registry));
  assert.equal(result.status, 'finished');
  assert.ok(result.operation === 'review' && result.status === 'finished');
  if (result.operation !== 'review' || result.status !== 'finished') return;
  assert.equal(result.verdictLine, 'VERDICT: REQUEST_CHANGES');
  assert.deepEqual(result.findings, { blocker: 0, major: 1, minor: 0 });
  assert.match(text!, /off by one/u);
  assert.deepEqual(result.attempts, [
    {
      sentViewSha256: request.binding.viewSha256,
      requestSha256: request.binding.requestSha256,
      model: 'example-gpt-large',
      effort: 'high',
      channel: 'openai-agents-api',
      outcome: 'completed',
      usage: { inputTokens: 100_000, outputTokens: 10_000 },
      priceCatalog: 'invented-catalog-2026-11-30',
      apiEquivalentCostUsd: 0.3,
      // Only a range is known under API billing at this catalog entry: the charge stays null.
      amountPaidUsd: null,
    },
  ]);
  assert.deepEqual(result.binding, request.binding);
  assert.equal(result.route, 'api-first');
  assert.equal(result.job, request.job);
});

test('the prose-verdict cases: prose only, verdict line, both contradicting, none', async () => {
  const cases: [string, string | null, string | undefined][] = [
    ['The change is sound.\n\nPASS', 'verdict_prose_approve', 'invalid_response'],
    ['Two blockers remain.\n\nFAIL', 'verdict_prose_request_changes', 'invalid_response'],
    ['VERDICT: APPROVE', null, 'completed'],
    ['VERDICT: APPROVE\nNo further changes are required.', null, 'completed'],
    ["VERDICT: APPROVE\nWe can't approve this yet.", 'verdict_contradictory', 'invalid_response'],
    [
      'VERDICT: APPROVE\nNo tests failed, but changes are required in the guard.',
      'verdict_contradictory',
      'invalid_response',
    ],
    ["VERDICT: APPROVE\nWe don't need to request changes.", null, 'completed'],
    ['VERDICT: APPROVE\nRecommendation: reject', 'verdict_contradictory', 'invalid_response'],
    ['Looks fine to me.', 'verdict_missing', 'invalid_response'],
  ];
  for (const [answerText, cause, outcome] of cases) {
    const { registry } = scripted({ openaiApi: [answer(answerText)] });
    const { result } = await runJob(job({ operation: 'review' }), context(registry));
    assert.equal(blocked(result), cause, answerText);
    assert.equal(last(result), outcome, answerText);
    assert.ok(!('verdictLine' in result) || cause === null, answerText);
    parseResult(resultText(result));
  }
});

test('QA and role: a blocked report state is a finished job, distinguishable from a technical block', async () => {
  const role = await runJob(
    job({ operation: 'role' }),
    context(scripted({ openaiApi: [answer('blocked\nThe evidence is missing.')] }).registry),
  );
  assert.equal(role.result.status, 'finished');
  assert.ok('reportState' in role.result && role.result.reportState === 'blocked');
  assert.equal(last(role.result), 'completed');

  for (const text of ['I would say it is blocked.', 'State: finished, owner_needed or blocked']) {
    const missing = await runJob(
      job({ operation: 'role' }),
      context(scripted({ openaiApi: [answer(text)] }).registry),
    );
    assert.equal(missing.result.status, 'blocked');
    assert.equal(blocked(missing.result), 'state_missing');
    assert.equal(last(missing.result), 'invalid_response');
    assert.ok(!('reportState' in missing.result));
  }
});

test('outcomes the schema lacks keep their name as the cause and map to a stop class', async () => {
  const mapped: [Outcome, string][] = [
    ['authentication_failed', 'invalid_response'],
    ['rate_limited', 'limit_exceeded'],
    ['content_rejected', 'model_refused'],
    ['model_mismatch', 'invalid_response'],
  ];
  for (const [outcome, schemaOutcome] of mapped) {
    assert.equal(SCHEMA_OUTCOME[outcome], schemaOutcome);
    // The primary stops; the fallback profile is never reached.
    const { registry, calls } = scripted({ openaiApi: [ended(outcome)] });
    const { result } = await runJob(
      job({ operation: 'review', profiles: [openaiPrimary, openaiFallback] }),
      context(registry),
    );
    assert.equal(blocked(result), outcome);
    assert.equal(last(result), schemaOutcome);
    assert.equal(calls.length, 1);
    assert.ok(!['unavailable', 'credit_exhausted', 'spending_limit'].includes(schemaOutcome));
  }
  // The schema's own stop outcomes name themselves.
  for (const outcome of ['model_refused', 'interrupted', 'invalid_response'] as const) {
    const { result } = await runJob(
      job({ operation: 'review' }),
      context(scripted({ openaiApi: [ended(outcome)] }).registry),
    );
    assert.equal(blocked(result), outcome);
    assert.equal(last(result), outcome);
  }
});

test('a fallback after unavailability keeps both attempts in order; switches end in the switch outcome', async () => {
  const { registry, calls } = scripted({
    anthropicApi: [ended('unavailable'), answer('VERDICT: APPROVE')],
    anthropicSubscription: [ended('unavailable')],
  });
  const { result, switches } = await runJob(
    job({ operation: 'review', profiles: [anthropicPrimary, anthropicFallback] }),
    context(registry),
  );
  assert.deepEqual(calls, [
    'anthropic/api:example-claude-large',
    'anthropic/subscription:example-claude-large',
    'anthropic/api:example-claude-small',
  ]);
  assert.deepEqual(
    result.attempts.map((attempt) => [attempt.model, attempt.outcome]),
    [
      ['example-claude-large', 'unavailable'],
      ['example-claude-large', 'unavailable'],
      ['example-claude-small', 'completed'],
    ],
  );
  assert.equal(result.status, 'finished');
  // Without usage the subscription attempt's API equivalent is unknown; its amount paid is unknown
  // on a subscription in any case.
  assert.deepEqual(
    [result.attempts[1]!.apiEquivalentCostUsd, result.attempts[1]!.amountPaidUsd],
    [null, null],
  );
  // The job hands out the switch chain dispatch recorded; result.json has no place for it.
  const primary = anthropicPrimary.id;
  assert.deepEqual(switches, [
    {
      kind: 'billing',
      reason: 'unavailable',
      from: { profile: primary, billing: 'api' },
      to: { profile: primary, billing: 'subscription' },
    },
    {
      kind: 'model',
      reason: 'unavailable',
      from: { profile: primary, billing: 'subscription' },
      to: { profile: anthropicFallback.id, billing: 'api' },
    },
  ]);
  assert.equal('switches' in result, false);

  const exhausted = await runJob(
    job({ operation: 'review', profiles: [anthropicPrimary] }),
    context(
      scripted({
        anthropicApi: [ended('unavailable')],
        anthropicSubscription: [ended('unavailable')],
      }).registry,
    ),
  );
  assert.equal(blocked(exhausted.result), 'unavailable');
});

test('a refusal before any call is blocked with its code, the bound view and no attempt', async () => {
  const { registry, calls } = scripted({});
  const request = job({ operation: 'review' });
  const { result, switches } = await runJob(
    request,
    context(registry, { credentials: { read: () => undefined } }),
  );
  assert.equal(blocked(result), 'key_missing');
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(switches, []);
  assert.deepEqual(result.binding, request.binding);
  assert.deepEqual(calls, []);
  const crossing = await runJob(
    job({ operation: 'review', profiles: [openaiPrimary, anthropicPrimary] }),
    context(registry),
  );
  assert.equal(blocked(crossing.result), 'fallback_provider');
  assert.equal(
    blocked(refusedResult({ job: 'j', operation: 'qa', route: 'api-first' }, null, 'no_view')),
    'no_view',
  );
});

// ---- Claim 8 at the result boundary ----

test('claim 8: the written result.json is read back; an invalid twin and an unknown version are refused', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'temrax-result-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { result } = await runJob(
    job({ operation: 'review' }),
    context(scripted({ openaiApi: [answer('VERDICT: APPROVE')] }).registry),
  );
  const file = join(directory, 'result.json');
  const written = writeResultFile(file, result);
  const text = readFileSync(file, 'utf8');
  assert.equal(text, written);
  assert.deepEqual(parseResult(text), result);
  // An existing result is never replaced.
  assert.throws(() => writeResultFile(file, result), { code: 'EEXIST' });

  const document = JSON.parse(text);
  const refusal = (changed: unknown) => {
    try {
      parseResult(JSON.stringify(changed));
    } catch (error) {
      return error instanceof ResultRefusal ? error.code : 'other';
    }
    return 'accepted';
  };
  assert.equal(refusal(document), 'accepted');
  assert.equal(refusal({ ...document, schemaVersion: 2 }), 'unsupported_version');
  // A verdict line on a blocked result, a finished review without one, an unknown outcome.
  assert.equal(
    refusal({ ...document, status: 'blocked', cause: 'verdict_missing' }),
    'invalid_document',
  );
  assert.equal(refusal({ ...document, verdictLine: undefined }), 'invalid_document');
  assert.equal(
    refusal({ ...document, attempts: [{ ...document.attempts[0], outcome: 'rate_limited' }] }),
    'invalid_document',
  );
});

function sampleDispatch() {
  return {
    status: 'finished' as const,
    route: 'api-first' as const,
    attempts: [
      {
        profile: 'p',
        channel: 'invented-channel',
        billing: 'api' as const,
        model: 'example-gpt-large',
        effort: 'high',
        outcome: 'completed' as const,
        evidencedModel: 'example-gpt-large',
        usage: USAGE,
        cost: {
          apiEquivalentUsd: 0.3,
          apiEquivalentMethod: 'exact' as const,
          amountPaidUsd: 0.3,
          note: null,
        },
        detail: null,
        viewSha256: 'a'.repeat(64),
        requestSha256: 'b'.repeat(64),
      },
    ],
    switches: [],
    outcome: 'completed' as const,
    cause: null,
    text: 'VERDICT: APPROVE',
    probeExceptions: [],
    binding: {
      format: 'evidence-bytes-v1' as const,
      base: 'c'.repeat(40),
      candidate: 'd'.repeat(40),
      viewSha256: 'a'.repeat(64),
      requestSha256: 'b'.repeat(64),
      attachments: [],
      omissions: [],
    },
  };
}

test('claim 8: the router never builds a result the schema refuses', async () => {
  const head = { job: 'invented-job', operation: 'review' as const, route: 'api-first' as const };
  assert.throws(() => refusedResult(head, null, 'Not A Cause'), TypeError);
  assert.throws(
    () => refusedResult(head, { ...binding(), viewSha256: 'not-a-digest' }, 'no_view'),
    ResultRefusal,
  );
  const dispatched = sampleDispatch();
  assert.throws(
    () => dispatchedResult({ head, binding: binding(), dispatched, priceCatalog: null }),
    TypeError,
  );
  const result = dispatchedResult({
    head,
    binding: binding(),
    dispatched: { ...dispatched, attempts: [{ ...dispatched.attempts[0]!, channel: 'codex-cli' }] },
    priceCatalog: null,
  });
  assert.equal(resultText(result), `${JSON.stringify(result, null, 2)}\n`);
});

test('the API result keeps the charge separate on both success and interruption', () => {
  const head = { job: 'api-call', operation: 'review' as const, route: 'api-first' as const };
  const base = sampleDispatch();
  const usage = { input_tokens: 32, output_tokens: 14, input_tokens_details: { cached_tokens: 8 } };
  const attempt = {
    ...base.attempts[0]!,
    channel: 'gemini-api',
    usage,
    cost: { ...base.attempts[0]!.cost, amountPaidUsd: null },
    accounting: {
      billableUsage: { ...usage, input_tokens: 27, output_tokens: 12 },
      costCoverage: 'whole' as const,
    },
  };
  const input = { head, binding: binding(), priceCatalog: 'toy-price-list' };
  const clean = dispatchedResult({ ...input, dispatched: { ...base, attempts: [attempt] } });
  assert.equal(clean.schemaVersion, 3);
  const [record] = clean.attempts;
  assert.equal(record.costCoverage, 'whole');
  assert.deepEqual(record.usage, { inputTokens: 32, outputTokens: 14, cachedInputTokens: 8 });
  assert.deepEqual(record.billableUsage, {
    inputTokens: 27,
    outputTokens: 12,
    cachedInputTokens: 8,
  });
  const stopped = dispatchedResult({
    ...input,
    dispatched: {
      ...base,
      status: 'stopped',
      outcome: 'interrupted',
      text: null,
      attempts: [
        {
          ...attempt,
          outcome: 'interrupted',
          accounting: { ...attempt.accounting, costCoverage: 'partial' },
        },
      ],
    },
  });
  assert.equal(stopped.schemaVersion, 3);
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.attempts[0].costCoverage, 'partial');
  assert.equal(stopped.attempts[0].apiEquivalentCostUsd, record.apiEquivalentCostUsd);
  for (const changed of [
    { ...attempt, channel: 'codex-cli' },
    { ...attempt, usage: { input_tokens: 32, output_tokens: 14 } },
    { ...attempt, billing: 'subscription' as const },
    { ...base.attempts[0]!, channel: 'gemini-api' },
  ])
    assert.throws(
      () => dispatchedResult({ ...input, dispatched: { ...base, attempts: [changed] } }),
      TypeError,
    );
});

// ---- Limits and budgets ----

test('limits map from the configuration and refuse values that would disable a check', () => {
  assert.deepEqual(routerLimits({ timeoutMs: 1234, maxBudgetUsd: 2.5 }), {
    ...ROUTER_LIMIT_DEFAULTS,
    limits: { ...ROUTER_LIMIT_DEFAULTS.limits, jobTimeoutMs: 1234 },
    budgetUsd: { job: 2.5 },
  });
  for (const broken of [
    { ...LIMITS, limits: { ...LIMITS.limits, jobTimeoutMs: 0 } },
    { ...LIMITS, limits: { ...LIMITS.limits, promptBytes: 1.5 } },
    { ...LIMITS, limits: { ...LIMITS.limits, answerBytes: -1 } },
    { ...LIMITS, budgetUsd: { job: Number.NaN } },
    { ...LIMITS, budgetUsd: { job: -1 } },
    { ...LIMITS, imageLimit: -1 },
  ])
    assert.throws(() => checkLimits(broken), TypeError);
});

test('each exceeded limit is a structured cause in the result', async () => {
  const run = async (
    fields: Parameters<typeof job>[0],
    script: Parameters<typeof scripted>[0],
    extra: Parameters<typeof context>[1] = {},
  ) => {
    const { registry, calls } = scripted(script);
    const { result, message } = await runJob(job(fields), context(registry, extra));
    return { result, calls, message };
  };
  const small = (changes: Partial<typeof LIMITS.limits>) => ({
    ...LIMITS,
    limits: { ...LIMITS.limits, ...changes },
  });

  let outcome = await run(
    { operation: 'review', prompt: 'x'.repeat(11), limits: small({ promptBytes: 10 }) },
    {},
  );
  assert.deepEqual([blocked(outcome.result), outcome.calls.length], ['prompt_limit_exceeded', 0]);
  outcome = await run(
    { operation: 'review', prompt: 'ü'.repeat(5), limits: small({ promptBytes: 10 }) },
    {
      openaiApi: [answer('VERDICT: APPROVE')],
    },
  );
  assert.equal(outcome.result.status, 'finished');

  outcome = await run({ operation: 'review', images: 9 }, {});
  assert.deepEqual([blocked(outcome.result), outcome.calls.length], ['image_limit_exceeded', 0]);
  outcome = await run(
    { operation: 'review', images: 8 },
    { openaiApi: [answer('VERDICT: APPROVE')] },
  );
  assert.equal(outcome.result.status, 'finished');

  outcome = await run(
    { operation: 'review', limits: small({ answerBytes: 10 }) },
    {
      openaiApi: [answer('VERDICT: APPROVE')],
    },
  );
  assert.equal(blocked(outcome.result), 'answer_limit_exceeded');
  assert.equal(last(outcome.result), 'limit_exceeded');

  // A zero budget allows no API attempt; the budget never counts a subscription attempt.
  const zero = { ...LIMITS, budgetUsd: { job: 0 } };
  outcome = await run({ operation: 'review', limits: zero }, {});
  assert.deepEqual([blocked(outcome.result), outcome.calls.length], ['budget_exceeded', 0]);
  assert.match(outcome.message!, /"maxBudgetUsd" under "router" .* for example 10 /u);
  outcome = await run(
    { operation: 'review', limits: zero, configuredRoute: 'subscription-only' },
    { openaiSubscription: [answer('VERDICT: APPROVE')] },
  );
  assert.equal(outcome.result.status, 'finished');

  // A spent budget starts no further API attempt; a finished attempt above it is blocked.
  const quarter = { ...LIMITS, budgetUsd: { job: 0.25 } };
  outcome = await run(
    { operation: 'review', profiles: [openaiPrimary, openaiFallback], limits: quarter },
    {
      openaiApi: [ended('unavailable', USAGE)],
      openaiSubscription: [ended('unavailable')],
    },
  );
  assert.equal(blocked(outcome.result), 'budget_exceeded');
  assert.equal(outcome.message, null);
  // API, then the subscription; the fallback profile's API attempt is never started.
  assert.deepEqual(outcome.calls, [
    'openai/api:example-gpt-large',
    'openai/subscription:example-gpt-large',
  ]);
  outcome = await run(
    { operation: 'review', limits: quarter },
    { openaiApi: [answer('VERDICT: APPROVE')] },
  );
  assert.equal(blocked(outcome.result), 'budget_exceeded');
  assert.equal(last(outcome.result), 'limit_exceeded');
  outcome = await run(
    { operation: 'review', limits: { ...LIMITS, budgetUsd: { job: 0.3 } } },
    {
      openaiApi: [answer('VERDICT: APPROVE')],
    },
  );
  assert.equal(outcome.result.status, 'finished');

  // The job time limit: the deadline passes during an attempt or between attempts.
  let now = 1_000;
  const clock = () => now;
  const timed = { ...LIMITS, limits: { ...LIMITS.limits, jobTimeoutMs: 100 } };
  outcome = await run(
    { operation: 'review', limits: timed },
    {
      openaiApi: [
        () => {
          now += 100;
          return ended('limit_exceeded')({} as never);
        },
      ],
    },
    { clock },
  );
  assert.equal(blocked(outcome.result), 'time_limit_exceeded');
  now = 1_000;
  outcome = await run(
    { operation: 'review', limits: timed, profiles: [openaiPrimary, openaiFallback] },
    {
      openaiApi: [
        () => {
          now += 100;
          return ended('unavailable')({} as never);
        },
      ],
    },
    { clock },
  );
  assert.equal(blocked(outcome.result), 'time_limit_exceeded');
  assert.equal(outcome.calls.length, 1);
  // A provider's own limit before the deadline stays the provider's limit.
  now = 1_000;
  outcome = await run(
    { operation: 'review', limits: timed },
    { openaiApi: [ended('limit_exceeded')] },
    { clock },
  );
  assert.equal(blocked(outcome.result), 'limit_exceeded');
});

test('a completed answer after the job deadline is late, not finished; before it, it finishes', async () => {
  let now = 1_000;
  const timed = { ...LIMITS, limits: { ...LIMITS.limits, jobTimeoutMs: 100 } };
  const late = await runJob(
    job({ operation: 'review', limits: timed }),
    context(
      scripted({
        openaiApi: [
          (request) => {
            now += 100;
            return answer('VERDICT: APPROVE')(request);
          },
        ],
      }).registry,
      { clock: () => now },
    ),
  );
  assert.equal(blocked(late.result), 'time_limit_exceeded');
  assert.equal(last(late.result), 'limit_exceeded');
  now = 1_000;
  const onTime = await runJob(
    job({ operation: 'review', limits: timed }),
    context(
      scripted({
        openaiApi: [
          (request) => {
            now += 99;
            return answer('VERDICT: APPROVE')(request);
          },
        ],
      }).registry,
      { clock: () => now },
    ),
  );
  assert.equal(onTime.result.status, 'finished');
  // A stop for a reason of its own keeps that reason even past the deadline.
  now = 1_000;
  const refused = await runJob(
    job({ operation: 'review', limits: timed }),
    context(
      scripted({
        openaiApi: [
          (request) => {
            now += 100;
            return ended('model_refused')(request);
          },
        ],
      }).registry,
      { clock: () => now },
    ),
  );
  assert.equal(blocked(refused.result), 'model_refused');
});

// ---- The job and the bound view ----

test('a job whose binding, prompt or bound request do not belong together is refused before any call; the matching job runs', async () => {
  const proper = job({ operation: 'review' });
  for (const broken of [
    { ...proper, binding: { ...proper.binding, viewSha256: 'e'.repeat(64) } },
    { ...proper, binding: { ...proper.binding, requestSha256: 'f'.repeat(64) } },
    { ...proper, prompt: 'Another prompt than the bound one.' },
    { ...proper, bound: job({ operation: 'review', prompt: 'Other.' }).bound },
  ]) {
    const { registry, calls } = scripted({ openaiApi: [answer('VERDICT: APPROVE')] });
    const { result } = await runJob(broken, context(registry));
    assert.deepEqual([blocked(result), calls.length], ['view_unbound', 0]);
  }
  const { registry } = scripted({ openaiApi: [answer('VERDICT: APPROVE')] });
  assert.equal((await runJob(proper, context(registry))).result.status, 'finished');
});
