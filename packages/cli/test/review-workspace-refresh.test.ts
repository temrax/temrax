import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { decide, source } from './support/review-content.ts';
import { CONFIG, onPlatform } from './support/review-platform.ts';

test('review and gate resolve an authored import against the workspace exports at the incoming tip', async (t) => {
  const entry = 'packages/b/src/next.ts';
  const manifest = 'packages/b/package.json';
  const previous = 'packages/b/src/old.ts';
  const required = [{ role: 'code-review', paths: [source, entry] }];
  const p = onPlatform(t, { ...CONFIG, review: { ...CONFIG.review, required } });
  p.tip = p.commitOn(p.world.base, {
    [manifest]: JSON.stringify({ exports: './src/old.ts' }),
    [previous]: 'export const count = 1;',
  });
  p.head = p.commitOn(p.tip, { [source]: "export { count } from '@temrax/b';" });
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  const digest = p.last().record.digest;
  p.tip = p.commitOn(p.tip, { [previous]: 'export const count = 2;' });
  assert.equal(await run(p.args('status'), p.host), EXIT.passed);
  assert.equal(p.last().plan.status, 'current');
  assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  p.tip = p.commitOn(p.tip, {
    [manifest]: JSON.stringify({ exports: './src/next.ts' }),
    [entry]: 'export const count = 3;',
  });
  const answer = await decide(p);
  assert.ok(answer.reasons.some((r) => r.record === digest && r.code === 'record_stale'));
  assert.equal(await run(p.args('status'), p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().plan.status, 'review');
  assert.deepEqual(p.last().plan.delta, [entry]);
  assert.equal(p.api.requests, 1);
  assert.equal(await run(p.args('run'), p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.deepEqual((await decide(p)).inputs.verdicts, [p.last().record.digest]);
  assert.equal(p.api.requests, 2);
});
