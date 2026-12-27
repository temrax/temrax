import assert from 'node:assert/strict';
import test from 'node:test';
import { contentKey } from '@temrax/review';
import { buildView } from '../../router/src/index.ts';
import type { Verdict } from '@temrax/schema/governance';
import { memoryObjects, type FileSpec } from '../../router/test/support/objects.ts';
import { recordValidity, reviewContent } from '../src/index.ts';
import { configOf, contractHead, verdict } from './support/world.ts';

type Files = Record<string, FileSpec>;

async function approved(baseFiles: Files, candidate: Files, paths: string[]) {
  const objects = memoryObjects();
  const role = 'review';
  const contract = contractHead();
  const config = configOf({ required: [{ role, paths }] });
  const view = (base: Files, head: Files) =>
    buildView({
      objects,
      base: objects.commit(base),
      candidate: objects.commit(head),
      security: { exclude: [], secretPatterns: [] },
    });
  const original = await view(baseFiles, candidate);
  const prior = verdict({ role, base: original.base, head: original.candidate });
  const record: Verdict = {
    ...prior,
    schemaVersion: 4,
    team: null,
    toolRevision: '1.0.0',
    contentKey: contentKey(reviewContent(original, config, role, contract), prior.profile.used),
  };
  return async (base: Files, head: Files, authored?: string[]) => {
    const review = await view(base, head);
    return recordValidity(
      record,
      { base: review.base, head: review.candidate },
      {
        content: { config, contract, configAt: async () => config, authored: authored ?? null },
        viewOf: async (pair) => {
          const selected =
            pair.base === original.base && pair.head === original.candidate ? original : review;
          return { review: selected, paths: [], sha256: selected.sha256 };
        },
        changes: async () => assert.fail('the content comparison uses the view'),
      },
    );
  };
}

test('author changes to a resolved import invalidate credit even when resolution moves elsewhere', async () => {
  const file = 'ui.ts';
  const dep = 'widget.js';
  const fallback = 'widget/index.js';
  const content = 'target.js';
  const link = { link: content };
  const caller = "import './widget';";
  const cases: [string, Files, Files][] = [
    ['delete', { [dep]: content }, {}],
    ['add', {}, { [dep]: content }],
    ['edit', { [dep]: content }, { [dep]: 'different' }],
    ['rename', { [dep]: content }, { 'renamed.js': content }],
    ['file to link', { [dep]: content }, { [dep]: link }],
    ['link to file', { [dep]: link }, { [dep]: content }],
    ['mode', { [dep]: content }, { [dep]: { executable: content } }],
  ];
  const actual: string[] = [];
  for (const [name, before, after] of cases) {
    const shared = { [fallback]: 'other', 'target.js': 'value' };
    const base = { ...shared, ...before };
    const candidate = { ...base, [file]: caller };
    const check = await approved(base, candidate, [file]);
    assert.equal((await check(base, candidate)).status, 'effective', name);
    const changed = { ...shared, ...after };
    const next = { ...changed, [file]: caller };
    const result = await check(base, next);
    if (result.status === 'stale' && result.delta.paths.includes(dep)) actual.push(name);
    const upstream = await check(changed, next);
    if (name === 'file to link' || name === 'link to file') {
      assert.equal(upstream.status, 'stale', name);
      assert.deepEqual(upstream.delta.paths, [dep], name);
    } else {
      assert.equal(upstream.status, 'effective', name);
    }
  }
  assert.deepEqual(
    actual,
    cases.map(([name]) => name),
  );
});
