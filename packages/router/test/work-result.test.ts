import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { attemptCost, type PriceEntry } from '@temrax/pricing';
import { parseResult } from '@temrax/schema';
import {
  parseWorkResult,
  refusedResult,
  resultText,
  workResult,
  WorkResultRefusal,
  writeResultFile,
  type WorkResult,
  type WorkResultInput,
} from '../src/index.ts';

const price: PriceEntry = {
  model: 'toy-loom',
  provider: 'openai',
  inputPerMillion: 2,
  outputPerMillion: 10,
  reasoningPerMillion: 10,
  containerSmallPerSession: 0.03,
  retrievedAt: '2030-01-01',
  source: 'https://example.org/prices',
};
const usage = { input_tokens: 1000, output_tokens: 300 };
const input: WorkResultInput = {
  job: 'toy-turn',
  binding: { delivery: 'toy-package', base: 'a'.repeat(40), head: 'b'.repeat(40) },
  conversation: 'sample-conversation',
  worktreeClean: true,
  text: 'finished\nPrivate answer body.',
  priceCatalog: 'sample-prices',
  attempt: {
    model: price.model,
    effort: 'medium',
    channel: 'codex-cli',
    billing: 'subscription',
    outcome: 'completed',
    usage,
    cost: attemptCost(usage, price, 'subscription'),
  },
};

test('each worker report is independent of technical completion and only the first line counts', () => {
  for (const state of ['finished', 'owner_needed', 'blocked']) {
    const result = workResult({ ...input, text: state + '\r\nfinished' });
    assert.equal(result.status, 'finished');
    assert.equal(result.reportState, state);
    assert.equal('cause' in result, false);
  }
  for (const text of [
    ...[null, 'done', '\nfinished', 'finished_later'],
    'State: finished, owner_needed or blocked',
    '# Report\n\n- State: finished',
  ]) {
    const result = workResult({ ...input, text });
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, 'state_missing');
    assert.equal(result.reportState, 'blocked');
  }
});

test('a stop keeps the observed head, worktree and attempt, even beside a success line', () => {
  const stopped = workResult({
    ...input,
    worktreeClean: false,
    conversation: null,
    attempt: { ...input.attempt, outcome: 'interrupted' },
  });
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.cause, 'interrupted');
  assert.equal(stopped.reportState, 'blocked');
  assert.equal(stopped.attempts[0].outcome, 'interrupted');
  assert.equal(stopped.conversation, null);
  assert.equal(stopped.worktreeClean, false);
  assert.deepEqual(stopped.binding, input.binding);
  for (const [change, cause] of [
    [{ worktreeClean: false }, 'worktree_dirty'],
    [{ worktreeClean: false, cause: 'commit_refused' }, 'commit_refused'],
    [{ conversation: null }, 'conversation_missing'],
  ] as const) {
    const result = workResult({ ...input, ...change });
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, cause);
    assert.equal(result.reportState, 'blocked');
    assert.equal(result.attempts[0].outcome, 'completed');
  }
});

test('one subscription attempt carries its API equivalent and an unknown charge', () => {
  // At 2 and 10 USD per million, 1000 input and 300 output cost 0.002 + 0.003 USD.
  const known = workResult(input);
  assert.deepEqual(known.attempts, [
    {
      model: 'toy-loom',
      effort: 'medium',
      channel: 'codex-cli',
      outcome: 'completed',
      usage: { inputTokens: 1000, outputTokens: 300 },
      priceCatalog: 'sample-prices',
      apiEquivalentCostUsd: 0.005,
      amountPaidUsd: null,
    },
  ]);
  const unlisted = workResult({
    ...input,
    attempt: {
      ...input.attempt,
      channel: 'agy-cli',
      model: 'toy-unlisted',
      cost: attemptCost(usage, null, 'subscription'),
    },
  });
  assert.equal(unlisted.attempts[0].channel, 'agy-cli');
  assert.equal(unlisted.attempts[0].priceCatalog, null);
  assert.deepEqual(unlisted.attempts[0].usage, known.attempts[0].usage);
  const missing = workResult({
    ...input,
    attempt: { ...input.attempt, usage: null, cost: attemptCost(null, price, 'subscription') },
  });
  assert.equal(missing.attempts[0].usage, null);
  for (const result of [unlisted, missing]) {
    const [attempt] = parseWorkResult(resultText(result)).attempts;
    assert.equal(attempt.apiEquivalentCostUsd, null);
    assert.equal(attempt.amountPaidUsd, null);
  }
});

test('unavailability ends the turn on its only profile, with no billing switch', () => {
  const attempt = { ...input.attempt, outcome: 'unavailable' } as const;
  const result = workResult({ ...input, attempt });
  assert.equal(result.status, 'blocked');
  assert.equal(result.cause, 'unavailable');
  assert.equal(result.attempts.length, 1);
  assert.equal(result.route, 'subscription-only');
  const wrongBilling = { ...attempt, billing: 'api' } as unknown as WorkResultInput['attempt'];
  assert.throws(() => workResult({ ...input, attempt: wrongBilling }), TypeError);
});

test('the router checks work bytes before creating a file and never replaces a result', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'work-result-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'result.json');
  const result = workResult(input);
  const bad = { ...result, reportState: 'done' } as unknown as WorkResult;
  assert.throws(() => writeResultFile(file, bad), WorkResultRefusal);
  assert.equal(existsSync(file), false);
  const written = writeResultFile(file, result);
  assert.equal(written, readFileSync(file, 'utf8'));
  assert.equal(written.includes('Private answer body.'), false);
  assert.deepEqual(parseWorkResult(written), result);
  assert.throws(() => parseResult(written), { code: 'unsupported_version' });
  assert.throws(() => writeResultFile(file, result), { code: 'EEXIST' });
});

test('the dispatch operations still write version 1', () => {
  for (const operation of ['review', 'qa', 'role'] as const) {
    const result = refusedResult({ job: 'test', operation, route: 'api-first' }, null, 'no_view');
    const text = resultText(result);
    assert.equal(parseResult(text).schemaVersion, 1);
    assert.throws(() => parseWorkResult(text), { code: 'unsupported_version' });
  }
});
