import assert from 'node:assert/strict';
import test from 'node:test';
import { buildView } from '../../router/src/index.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { reviewContent } from '../src/index.ts';
import { configOf, contractHead } from './support/world.ts';

// The role's list and the risk assignment decide which files need a verdict.
// Every variant below contains the same production change.
const source = 'src/a.ts';
const check = 'test/a.test.ts';
const note = 'docs/a.md';
async function pair(extra: Record<string, string> = {}) {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ [source]: 'before' }),
    candidate: objects.commit({ [source]: 'after', ...extra }),
    security: { exclude: [], secretPatterns: [] },
  });
}

test('only a path or risk assignment for the test or doc binds it', async () => {
  const initial = await pair();
  const contract = contractHead();
  for (const role of ['review', 'second-review']) {
    for (const file of [check, note]) {
      const changed = await pair({ [file]: 'new' });
      for (const paths of [[source], [source, check], [source, note], 'repository'] as const) {
        const config = configOf({
          required: [{ role: 'review', paths: paths === 'repository' ? paths : [...paths].sort() }],
        });
        const before = reviewContent(initial, config, role, contract);
        const after = reviewContent(changed, config, role, contract);
        if (
          role === 'second-review' ||
          paths === 'repository' ||
          paths.some((value) => value === file)
        )
          assert.notDeepEqual(after, before);
        else assert.deepEqual(after, before);
      }
    }
  }
});
test('an order binds the scope and criteria independently of the package label', async () => {
  const view = await pair();
  const config = configOf();
  const contract = contractHead();
  const key = (changes: Partial<typeof contract>) =>
    reviewContent(view, config, 'review', { ...contract, ...changes });
  assert.deepEqual(key({}), key({ package: 'other' }));
  assert.notDeepEqual(key({}), key({ scope: ['docs/'] }));
  assert.notDeepEqual(key({}), key({ criteria: [] }));
});
