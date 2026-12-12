// Claim 8 counter-test. This table and the example are hand-written from the turn contract.
// No schema inspection, writer, shared fixtures or production lists supply the expected answers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { parseWorkResult } from '@temrax/schema/work-result';

const call = {
  channel: 'codex-cli',
  model: 'sample',
  effort: 'medium',
  outcome: 'completed',
  usage: { inputTokens: 1, outputTokens: 2 },
  priceCatalog: null,
  apiEquivalentCostUsd: null,
  amountPaidUsd: null,
};
const turn = {
  schemaVersion: 2,
  operation: 'work',
  route: 'subscription-only',
  job: 'turn-17',
  binding: { delivery: 'unit-4', base: '1'.repeat(40), head: '2'.repeat(40) },
  conversation: 'thread-5',
  worktreeClean: true,
  attempts: [call],
  status: 'finished',
  reportState: 'finished',
};

test('oracle: only a complete report can cross the work boundary, never the v1 boundary', () => {
  const text = JSON.stringify(turn);
  assert.deepEqual(parseWorkResult(text), turn);
  assert.throws(() => parseResult(text), { code: 'unsupported_version' });
  for (const edit of [
    { reportState: undefined },
    { reportState: 'done' },
    { reportState: null },
    { verdictLine: 'VERDICT: APPROVE' },
    { binding: { ...turn.binding, extra: false } },
    { attempts: [{ ...call, extra: false }] },
    { attempts: [{ ...call, usage: { ...call.usage, extra: false } }] },
    { attempts: [{ ...call, amountPaidUsd: 0 }] },
  ])
    assert.throws(() => parseWorkResult(JSON.stringify({ ...turn, ...edit })), {
      code: 'invalid_document',
    });
});

test('oracle: technical stops, partial work and domain states have different permissions', () => {
  // Each row lists the complete set of permitted reports for that observed situation.
  const all = ['finished', 'owner_needed', 'blocked'];
  const stop = { status: 'blocked', cause: 'interrupted' };
  const interrupted = { attempts: [{ ...call, outcome: 'interrupted' }] };
  const dirty = { worktreeClean: false };
  const rows: readonly [object, string[]][] = [
    [{}, all],
    [{ attempts: [{ ...call, channel: 'agy-cli' }] }, all],
    [interrupted, []],
    [dirty, []],
    [{ conversation: null }, []],
    [{ cause: 'interrupted' }, []],
    [{ status: 'blocked' }, []],
    [{ ...stop, ...interrupted, conversation: null }, ['blocked']],
    [{ ...stop, ...interrupted, ...dirty }, ['blocked']],
    [{ ...stop, ...dirty, cause: 'commit_refused' }, ['blocked']],
    [{ ...stop, attempts: [call, call] }, []],
  ];
  for (const [situation, allowed] of rows) {
    for (const reportState of [...all, 'unknown', undefined]) {
      const text = JSON.stringify({ ...turn, ...situation, reportState });
      if (reportState !== undefined && allowed.includes(reportState))
        assert.deepEqual(parseWorkResult(text), JSON.parse(text));
      else assert.throws(() => parseWorkResult(text), { code: 'invalid_document' }, text);
    }
  }
});
