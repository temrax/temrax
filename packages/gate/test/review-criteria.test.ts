import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { contentKey } from '@temrax/review';
import { buildView } from '../../router/src/index.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { reviewContent } from '../src/index.ts';
import { recordValidity } from '../src/record-validity.ts';
import { configOf, contractHead, verdict } from './support/world.ts';

test('a single-user review binds criteria and request presence only in the rules', async () => {
  const objects = memoryObjects();
  const view = await buildView({
    objects,
    base: objects.commit({ 'src/a.ts': 'before' }),
    candidate: objects.commit({ 'src/a.ts': 'after' }),
    security: { exclude: [], secretPatterns: [] },
  });
  const contract = contractHead();
  const role = 'review';
  const config = configOf({ version: 9 });
  const team = configOf({
    version: 9,
    gateEffect: 'required',
    extra: {
      operation: { mode: 'team' },
      delivery: {
        stages: [
          {
            component: 'queue-gate',
            stage: 'required',
            date: '2026-01-01',
            evidence: 'check',
            decision: 'decision',
          },
        ],
      },
    },
  });
  const legacy = reviewContent(view, config, role, contract);
  assert.equal(legacy.rules, view.rules);
  const criteria = '1'.repeat(64);
  for (const request of [false, true]) {
    const bound = { criteria, request };
    const content = reviewContent(view, config, role, contract, null, bound);
    // Ordered field names and ordinary JSON suffice for these ASCII inputs.
    const rules = createHash('sha256')
      .update(JSON.stringify({ criteria, request, rules: view.rules }))
      .digest('hex');
    assert.deepEqual(content, { ...legacy, rules });
    assert.deepEqual(
      reviewContent(view, team, role, contract, null, bound),
      reviewContent(view, team, role, contract),
    );

    const previous = verdict();
    const subject = { base: view.base, head: 'a'.repeat(40) };
    const record = {
      ...previous,
      schemaVersion: 4 as const,
      toolRevision: '1.5.0',
      team: null,
      binding: { ...previous.binding, ...subject },
      contentKey: contentKey(content, previous.profile.used),
    };
    assert.notEqual(view.candidate, subject.head);
    const check = (current: string | null) =>
      recordValidity(record, subject, {
        content: {
          config,
          contract,
          merge: view.candidate,
          configAt: async () => config,
          criteriaAt: async ({ base, head }) => {
            assert.deepEqual({ base, head }, subject);
            return current;
          },
        },
        viewOf: async () => ({
          review: view,
          paths: ['src/a.ts'],
          sha256: previous.binding.view.sha256,
        }),
        changes: async () => [],
      });
    assert.deepEqual(await check(criteria), { status: 'effective', request });
    assert.equal((await check('2'.repeat(64))).status, 'stale');
    assert.equal((await check(null)).status, 'stale');
  }
});
