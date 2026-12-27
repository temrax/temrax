import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewContent } from '@temrax/gate';
import { buildView } from '@temrax/router';
import { protectedImport } from '../../gate/src/required.ts';
import { configOf, contractHead } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { qaFacts } from '../src/review-input.ts';

for (const [prefix, covered] of [
  ['LIB/x.ts', true],
  ['lib/x.ts', true],
  ['lib./x.ts', true],
  ['LIB/', true],
  ['LIB-extra/x.ts', false],
  ['unrelated.ts', false],
] as const) {
  test(`review and QA ${covered ? 'include' : 'omit'} withheld lib/ for ${prefix}`, async () => {
    const objects = memoryObjects();
    const base = objects.commit({ 'lib/x.ts': 'before' });
    const candidate = objects.commit({ 'lib/x.ts': 'after' });
    const security = { exclude: ['lib'], secretPatterns: [] };
    const view = await buildView({ objects, base, candidate, security });
    const qa = await buildView({ objects, base, candidate: base, security, baseOnly: true });
    const required = [{ role: 'review', paths: [prefix] }];
    const config = configOf({ required });
    const { judged } = reviewContent(view, config, 'review', contractHead());
    assert.deepEqual(
      reviewContent(view, config, 'review', contractHead(), ['LIB/x.ts']).judged,
      judged,
    );
    assert.deepEqual(
      reviewContent(view, config, 'review', contractHead(), ['LIB-extra/x.ts']).judged,
      [],
    );
    assert.deepEqual(
      {
        protected: protectedImport(config, 'lib/'),
        judged: judged.map((unit) => unit.path),
        inputs: qaFacts(qa, required, true).inputs,
      },
      {
        protected: covered,
        judged: covered ? ['lib/'] : [],
        inputs: covered ? [{ path: 'lib/', base: { withheld: 'excluded' } }] : [],
      },
    );
  });
}
