// Claim 8 at the two forms the published records add (`docs/design/published-records.md`): the
// contract choice, a governance record kind, and the record tips. Each exact reader takes its
// example, refuses an unknown version, every structural mutation, each bound one past its limit and
// each stated rule, and never reads one form as the other.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canonicalRecordTipsText,
  GovernanceRecordRefusal,
  governanceRefs,
  parseGovernanceRecord,
  parseRecordTips,
} from '@temrax/schema/governance';
import { applyMutation, structuralMutations, type Json } from './support/coverage.ts';

const json = JSON.stringify;
const choice = (): Json => ({
  schemaVersion: 1,
  kind: 'contract-choice',
  repository: 'toy-org/toy-repo',
  pullRequest: 7,
  head: '2'.repeat(40),
  contract: 'c'.repeat(64),
});
const tips = (): Json => ({
  schemaVersion: 1,
  kind: 'record-tips',
  repository: 'toy-org/toy-repo',
  tips: [
    { ref: 'refs/temrax/choices', commit: '1'.repeat(40) },
    { ref: 'refs/temrax/contracts', commit: '2'.repeat(40) },
    { ref: 'refs/temrax/results', commit: '3'.repeat(40) },
    { ref: 'refs/temrax/verdicts', commit: '4'.repeat(40) },
  ],
});

function outcomeOf(read: () => unknown): string {
  try {
    read();
    return 'accept';
  } catch (error) {
    if (error instanceof GovernanceRecordRefusal) return error.code;
    throw error;
  }
}
const choiceOutcome = (record: Json) =>
  outcomeOf(() => parseGovernanceRecord(json(record), 'contract-choice'));
const tipsOutcome = (record: Json) => outcomeOf(() => parseRecordTips(json(record)));
const tipsText = (text: string) => outcomeOf(() => parseRecordTips(text));
function changed(make: () => Json, change: (record: Json) => void): Json {
  const record = make();
  change(record);
  return record;
}

test('the contract choice has its own store ref, and its example reads', () => {
  assert.equal(governanceRefs['contract-choice'], 'refs/temrax/choices');
  assert.deepEqual(parseGovernanceRecord(json(choice()), 'contract-choice'), choice());
  // SHA-256 object IDs are a head too.
  assert.equal(choiceOutcome(changed(choice, (r) => (r.head = '2'.repeat(64)))), 'accept');
});

test('claim 8 contract choice: forms of head, contract, pull request and repository', () => {
  const cases: readonly [string, (record: Json) => void, string][] = [
    ['a head of 41 characters', (r) => (r.head = '2'.repeat(41)), 'invalid_document'],
    ['an uppercase head', (r) => (r.head = 'A'.repeat(40)), 'invalid_document'],
    ['an object ID as contract', (r) => (r.contract = 'c'.repeat(40)), 'invalid_document'],
    ['an uppercase contract', (r) => (r.contract = 'C'.repeat(64)), 'invalid_document'],
    ['pull request 0', (r) => (r.pullRequest = 0), 'invalid_document'],
    ['a fractional pull request', (r) => (r.pullRequest = 1.5), 'invalid_document'],
    ['pull request 2^53', (r) => (r.pullRequest = 2 ** 53), 'invalid_document'],
    ['pull request 2^53 - 1', (r) => (r.pullRequest = 2 ** 53 - 1), 'accept'],
    ['a repository with a space', (r) => (r.repository = 'toy org/x'), 'invalid_document'],
    ['an account field', (r) => (r.approver = { account: 'toy' }), 'invalid_document'],
    ['a model field', (r) => (r.model = 'toy-model'), 'invalid_document'],
    ['version 2', (r) => (r.schemaVersion = 2), 'unsupported_version'],
    ['version 0', (r) => (r.schemaVersion = 0), 'invalid_document'],
    ['another kind', (r) => (r.kind = 'verdict'), 'invalid_document'],
  ];
  for (const [label, change, expected] of cases)
    assert.equal(choiceOutcome(changed(choice, change)), expected, label);
  // A choice is never read as any other kind, and no other kind's example as a choice.
  for (const kind of ['verdict', 'role-result', 'acceptance', 'gate-decision'] as const)
    assert.equal(
      outcomeOf(() => parseGovernanceRecord(json(choice()), kind)),
      'invalid_document',
      kind,
    );
  assert.equal(choiceOutcome(tips()), 'invalid_document');
});

test('claim 8 record tips: the example reads and the canonical text reads back to it', () => {
  assert.deepEqual(parseRecordTips(json(tips())), tips());
  const text = canonicalRecordTipsText(tips());
  assert.ok(text.startsWith('{"kind":"record-tips","repository":'), text);
  assert.deepEqual(parseRecordTips(text), tips());
  assert.equal(tipsOutcome(changed(tips, (r) => (r.tips = []))), 'accept');
});

test('claim 8 record tips: version, kind, text and structure refuse', () => {
  assert.equal(tipsOutcome(changed(tips, (r) => (r.schemaVersion = 2))), 'unsupported_version');
  assert.equal(tipsOutcome(changed(tips, (r) => (r.schemaVersion = '1'))), 'invalid_document');
  assert.equal(
    tipsText(json(tips()).replace('"schemaVersion":1', '"schemaVersion":1.0')),
    'accept',
  );
  assert.equal(
    tipsText(json(tips()).replace('"schemaVersion":1', '"schemaVersion":1.5')),
    'invalid_document',
  );
  assert.equal(tipsOutcome(changed(tips, (r) => (r.kind = 'contract-choice'))), 'invalid_document');
  assert.equal(tipsOutcome(choice()), 'invalid_document');
  assert.equal(tipsText(json(tips()).slice(0, -1)), 'invalid_json');
  assert.equal(tipsText(undefined as unknown as string), 'invalid_json');
  assert.equal(tipsText(json(tips()).replace('{', '{"schemaVersion":1,')), 'invalid_document');
  assert.equal(tipsText(json(tips()).replace('{', '{"__proto__":{},')), 'invalid_document');
  // Built at run time: a value of a fixed secret shape is refused before the structure.
  const token = ['ghp', 'A'.repeat(36)].join('_');
  assert.equal(tipsText(json(tips()).replace('{', `{"x":"${token}",`)), 'secret_value');
  const padding = 'é'.repeat(4 * 1024 * 1024);
  assert.equal(tipsText(json(tips()).replace('{', `{"x":"${padding}",`)), 'invalid_document');
  let mutations = 0;
  for (const mutation of structuralMutations(
    tips(),
    (path) => path[0] === 'schemaVersion' || path[0] === 'kind',
  )) {
    mutations++;
    assert.equal(tipsOutcome(applyMutation(tips(), mutation)), 'invalid_document', mutation.label);
  }
  assert.ok(mutations > 40, String(mutations));
});

test('claim 8 record tips: refs, commits, order and the bound of 16', () => {
  const at = (n: number) =>
    changed(tips, (r) => {
      r.tips = Array.from({ length: n }, (_, i) => ({
        ref: `refs/temrax/s${String(i).padStart(2, '0')}`,
        commit: '1'.repeat(40),
      }));
    });
  assert.equal(tipsOutcome(at(16)), 'accept');
  assert.equal(tipsOutcome(at(17)), 'invalid_document');
  const cases: readonly [string, (record: Json) => void, string][] = [
    ['tips out of order', (r) => r.tips.reverse(), 'invalid_document'],
    ['a ref twice', (r) => (r.tips[1].ref = r.tips[0].ref), 'invalid_document'],
    ['commits of two lengths', (r) => (r.tips[0].commit = '1'.repeat(64)), 'invalid_document'],
    [
      'SHA-256 commits',
      (r) => r.tips.forEach((tip: Json) => (tip.commit = '5'.repeat(64))),
      'accept',
    ],
    ['a branch ref', (r) => (r.tips[0].ref = 'refs/heads/main'), 'invalid_document'],
    ['a tag ref', (r) => (r.tips[0].ref = 'refs/tags/pin-8'), 'invalid_document'],
    ['a ref outside refs/', (r) => (r.tips[0].ref = 'temrax/choices'), 'invalid_document'],
    ['an uppercase ref', (r) => (r.tips[0].ref = 'refs/temrax/Choices'), 'invalid_document'],
    ['a lock ref', (r) => (r.tips[0].ref = 'refs/temrax/choices.lock'), 'invalid_document'],
    ['an uppercase commit', (r) => (r.tips[0].commit = 'A'.repeat(40)), 'invalid_document'],
    ['a repository of 201 characters', (r) => (r.repository = 'a'.repeat(201)), 'invalid_document'],
  ];
  for (const [label, change, expected] of cases)
    assert.equal(tipsOutcome(changed(tips, change)), expected, label);
  // A lone surrogate is no string of the form.
  assert.equal(
    tipsText(json(tips()).replace('"toy-org/toy-repo"', '"toy-\\ud800"')),
    'invalid_document',
  );
});
