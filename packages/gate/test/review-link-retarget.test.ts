import assert from 'node:assert/strict';
import test from 'node:test';
import { contentKey } from '@temrax/review';
import type { Verdict } from '@temrax/schema/governance';
import { buildView } from '../../router/src/index.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { recordValidity, reviewContent } from '../src/index.ts';
import { configOf, contractHead, verdict } from './support/world.ts';

const role = 'review';
const config = configOf({ required: [{ role, paths: ['src/'] }] });
const contract = contractHead();
const app = 'src/app.ts';
const dependency = 'lib/link.ts';
const secret = 'src/secret.ts';
const targets = { [secret]: 'export const value = 1;', 'src/other.ts': 'export const value = 2;' };
const before = '../src/secret.ts';
const after = '../src/other.ts';
const link = { [dependency]: { link: before } };
const file = { [dependency]: before };

for (const [name, specifier, initial, change, expected] of [
  ['retargeted link', '../lib/link.ts', link, { [dependency]: { link: after } }, dependency],
  ['link replaced by a file with the same bytes', '../lib/link.ts', link, file, dependency],
  ['file replaced by a link with the same bytes', '../lib/link.ts', file, link, dependency],
  ['deleted link', '../lib/link.ts', link, null, dependency],
  ['added link', '../lib/link.ts', {}, link, dependency],
  ['deleted regular file', '../lib/link.ts', file, null, null],
  ['added regular file', '../lib/link.ts', {}, file, null],
  [
    'edited regular file',
    '../lib/link.ts',
    { [dependency]: before },
    { [dependency]: after },
    null,
  ],
  ['edited protected file', './secret.ts', {}, { [secret]: 'export const value = 3;' }, secret],
  ['unchanged link', '../lib/link.ts', link, { 'notes.txt': 'unrelated' }, null],
] as const) {
  test(`review credit on an incoming base: ${name}`, async () => {
    const objects = memoryObjects();
    const files = { ...targets, ...initial };
    const delivery = { [app]: `import '${specifier}';` };
    const base = objects.commit(files);
    const head = objects.commit({ ...files, ...delivery });
    const next = change === null ? targets : { ...files, ...change };
    const incoming = objects.commit(next);
    const integrated = objects.commit({ ...next, ...delivery });
    const view = (base: string, candidate: string) =>
      buildView({ objects, base, candidate, security: { exclude: [], secretPatterns: [] } });
    const prior = verdict({ role, base, head });
    const content = reviewContent(await view(base, head), config, role, contract);
    const record: Verdict = {
      ...prior,
      schemaVersion: 4,
      team: null,
      toolRevision: '1.0.0',
      contentKey: contentKey(content, prior.profile.used),
    };
    const results = [];
    for (const candidate of [head, integrated]) {
      const result = await recordValidity(
        record,
        { base: incoming, head: candidate },
        {
          content: { config, contract, configAt: async () => config, authored: [app] },
          viewOf: async ({ base, head }) => {
            const review = await view(base, head);
            return { review, paths: [], sha256: review.sha256 };
          },
          changes: async () => assert.fail('expected content comparison'),
        },
      );
      results.push(result.status === 'stale' ? result.delta.paths : result.status);
    }
    const answer = expected ? [expected] : 'effective';
    assert.deepEqual(results, [answer, answer]);
  });
}
