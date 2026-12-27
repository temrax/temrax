import assert from 'node:assert/strict';
import test from 'node:test';
import { contentKey } from '@temrax/review';
import type { Verdict } from '@temrax/schema/governance';
import { buildView } from '../../router/src/index.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { recordValidity, reviewContent } from '../src/index.ts';
import { configOf, contractHead, verdict, type ConfigOptions } from './support/world.ts';

const app = 'src/app.ts';
const helper = 'lib/helper.ts';
const objects = memoryObjects();
const initial = { [app]: 'export const app = 1;', [helper]: 'export const value = 1;' };
const edit = { [app]: "import '../lib/helper.ts';" };
const upstream = { ...initial, [helper]: 'export const value = 2;' };
const base = objects.commit(initial);
const head = objects.commit({ ...initial, ...edit });
const moved = objects.commit(upstream);
const merge = objects.commit({ ...upstream, ...edit });
const view = (base: string, candidate: string) =>
  buildView({ objects, base, candidate, security: { exclude: [], secretPatterns: [] } });

const second = { role: 'second-review', tags: ['security'] };
const scoped = { role: 'review', paths: ['src/'] };

async function approval(
  role: string,
  required: ConfigOptions['required'] = [scoped],
  risks = ['security'],
) {
  const config = configOf({ required, second });
  const contract = contractHead({ risks });
  const prior = verdict({ role, base, head });
  const content = reviewContent(await view(base, head), config, role, contract);
  const record: Verdict = {
    ...prior,
    schemaVersion: 4,
    team: null,
    toolRevision: '1.0.0',
    contentKey: contentKey(content, prior.profile.used),
  };
  assert.deepEqual(
    record.contentKey.imports.map((unit) => unit.path),
    [helper],
  );
  return (base: string, projection: { merge?: string; authored?: string[] }) =>
    recordValidity(
      record,
      { base, head },
      {
        content: { config, contract, configAt: async () => config, ...projection },
        viewOf: async ({ base, head }) => {
          const review = await view(base, head);
          return { review, paths: [], sha256: review.sha256 };
        },
        changes: async () => assert.fail('v4 compares content'),
      },
    );
}

const stale = {
  status: 'stale',
  reasons: [{ code: 'base_moved_in_view', paths: [helper] }],
  delta: { role: second.role, paths: [helper] },
};

test('a risk-triggered second review retains imports outside required paths', async () => {
  const check = await approval(second.role);
  assert.deepEqual(await check(base, {}), { status: 'effective' });
  assert.deepEqual(await check(moved, { merge }), stale);
});

test('the review refresh retains the same second-review import on the incoming base', async () => {
  const check = await approval(second.role);
  assert.deepEqual(await check(moved, { authored: [app] }), stale);
});

test('repository-wide required paths protect the same import', async () => {
  const check = await approval(second.role, [{ role: 'review', paths: 'repository' }]);
  assert.deepEqual(await check(moved, { merge }), stale);
});

test('the ordinary review stays scoped during a risk-triggered second review', async () => {
  const check = await approval('review');
  assert.deepEqual(await check(moved, { merge }), { status: 'effective' });
});

test('a path-assigned second role stays scoped without a matching risk', async () => {
  const check = await approval(second.role, [{ role: second.role, paths: ['src/'] }], ['storage']);
  assert.deepEqual(await check(moved, { merge }), { status: 'effective' });
});
