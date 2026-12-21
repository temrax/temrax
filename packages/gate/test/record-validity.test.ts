import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedViews, recordValidity, type RecordPair } from '../src/record-validity.ts';
import { configOf, digestOf, reviewView, roleResult, subject, verdict } from './support/world.ts';

const changes = async () => [];

test('a v4 role report holds on its pair and goes stale on either viewed side', async () => {
  const old = roleResult({ operation: 'role' });
  const hex = digestOf('key');
  const report = {
    ...old,
    operation: 'role' as const,
    schemaVersion: 4 as const,
    contentKey: {
      judged: [{ path: 'src/a.ts', base: hex, candidate: hex }],
      imports: [],
      profile: hex,
      rules: hex,
      order: hex,
    },
  };
  const viewOf = async () => reviewView;
  assert.equal((await recordValidity(report, subject, { viewOf, changes })).status, 'effective');
  for (const side of ['base', 'head'] as const) {
    const moved = {
      ...subject,
      [side]: 'b'.repeat(40) === subject[side] ? 'c'.repeat(40) : 'b'.repeat(40),
    };
    const result = await recordValidity(report, moved, {
      viewOf,
      changes: async (from) => (from === subject[side] ? ['src/a.ts'] : []),
    });
    assert.equal(result.status, 'stale', side);
    assert.deepEqual(result.delta.paths, ['src/a.ts']);
  }
});

test('one pair keeps separate provider views and reuses each across rounds in either order', async () => {
  const full = verdict();
  const other = verdict({ used: 'fable' });
  const narrowView = { sha256: digestOf('candidate only'), paths: ['src/a.ts'] };
  const narrow = { ...other, binding: { ...other.binding, view: narrowView } };
  for (const order of [
    [full, narrow],
    [narrow, full],
  ]) {
    const reads: RecordPair[] = [];
    const viewOf = cachedViews(async (pair) => {
      reads.push(pair);
      return pair.provider === 'openai' ? reviewView : narrowView;
    }, configOf());
    for (const record of [...order, verdict({ round: 2 })]) {
      assert.deepEqual(await recordValidity(record, subject, { viewOf, changes }), {
        status: 'effective',
      });
    }
    assert.deepEqual(reads.map((pair) => pair.provider).sort(), ['anthropic', 'openai']);
  }
});

test('a view failure stays with its operation and provider across verdicts and role results', async () => {
  const calls: string[] = [];
  const viewOf = cachedViews(async ({ provider, operation }) => {
    calls.push(`${provider} ${operation}`);
    if (operation === 'qa' || provider === 'openai') throw new Error('unavailable');
    return reviewView;
  }, configOf());
  for (const record of [verdict(), verdict({ round: 2 }), roleResult()]) {
    const answer = await recordValidity(record, subject, { viewOf, changes });
    assert.equal(answer.status, 'unknown');
  }
  for (const record of [verdict({ used: 'opus' }), roleResult({ operation: 'role' })]) {
    assert.equal((await recordValidity(record, subject, { viewOf, changes })).status, 'effective');
  }
  assert.deepEqual(calls, ['openai review', 'anthropic qa', 'anthropic review', 'anthropic role']);
});

test('role results still report the failing side when Git cannot read changes', async () => {
  for (const side of ['base', 'head'] as const) {
    const record = roleResult();
    const failed = await recordValidity(record, subject, {
      viewOf: async () => reviewView,
      changes: async (from) => {
        if (from === record.binding[side]) throw new Error('unavailable');
        return [];
      },
    });
    assert.equal(failed.status, 'unknown');
    assert.equal(failed.step, side + '_changes');
  }
});
