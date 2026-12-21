import assert from 'node:assert/strict';
import test from 'node:test';
import { recordValidity } from '@temrax/gate';
import { releasedPaths } from '@temrax/review';
import { buildView, type ReviewView } from '@temrax/router';
import { recordViews } from '../src/gate-views.ts';
import { configOf, roleResult, verdict } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { cases } from './support/record-view-oracle.ts';

const objects = memoryObjects();
const base = objects.commit({ kept: 'a', removed: 'b' });
const head = objects.commit({ kept: 'a', added: 'c' });
const pair = { objects, base, candidate: head };
const global = configOf().security;
const full = await buildView({ ...pair, security: global });
const narrow = await buildView({ ...pair, security: { ...global, sides: ['candidate'] } });
const release = { provider: 'openai', operations: ['review'], attachments: false };
const config = (providerData: unknown) =>
  configOf({
    version: 6,
    extra: { security: { providerData } },
  });
const bound = (view: ReviewView) => {
  const record = verdict({ base, head });
  return {
    ...record,
    binding: { ...record.binding, view: { sha256: view.sha256, paths: releasedPaths(view) } },
  };
};

for (const [rules, candidate, movement, expected] of cases) {
  test(`stored review under ${rules} release, ${candidate} head, base change to ${movement}`, async () => {
    const record = bound(rules === 'full' || rules === 'absent' ? full : narrow);
    const sides = rules === 'narrow' ? ['candidate'] : ['base', 'candidate'];
    const current = config(rules === 'absent' ? [] : [{ ...release, sides }]);
    const viewOf = recordViews(({ base, head }, security) =>
      buildView({ objects, base, candidate: head, security }),
    );
    const answer = await recordValidity(
      record,
      {
        base: movement === 'none' ? base : 'a'.repeat(40),
        head: candidate === 'same' ? head : 'b'.repeat(40),
      },
      {
        viewOf: (pair) => viewOf(pair, current),
        changes: async (from, to) =>
          from === to || (from === head && candidate === 'empty')
            ? []
            : [from === base ? movement : 'added'],
      },
    );
    const actual =
      answer.status === 'unknown'
        ? [answer.failure.cause]
        : answer.status === 'stale'
          ? answer.reasons.map(({ code }) => code)
          : [answer.status];
    assert.deepEqual(actual, expected);
  });
}

test('an absent release or an unreleased operation refuses before reading either commit', async () => {
  let reads = 0;
  const viewOf = recordViews(async () => {
    reads++;
    return full;
  });
  const reviewOnly = config([{ ...release, sides: ['base', 'candidate'] }]);
  const check = (
    record: ReturnType<typeof verdict> | ReturnType<typeof roleResult>,
    current = reviewOnly,
  ) =>
    recordValidity(
      record,
      { base, head },
      {
        viewOf: (pair) => viewOf(pair, current),
        changes: async () => [],
      },
    );
  for (const answer of [
    await check(bound(full), configOf({ version: 5 })),
    await check(bound(full), configOf({ version: 6 })),
    await check(roleResult({ base, head, used: 'sol' })),
    await check(roleResult({ base, head, used: 'sol', operation: 'role' })),
  ]) {
    assert.equal(answer.status, 'unknown');
    if (answer.status === 'unknown') assert.equal(answer.failure.cause, 'view_refused');
  }
  assert.equal(reads, 0);
  assert.deepEqual(await check(bound(full)), { status: 'effective' });
  assert.equal(reads, 1);
});
