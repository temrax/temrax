import assert from 'node:assert/strict';
import test from 'node:test';
import { contentKey } from '@temrax/review';
import { buildView } from '../../router/src/index.ts';
import type { Verdict } from '@temrax/schema/governance';
import { memoryObjects, type FileSpec } from '../../router/test/support/objects.ts';
import { recordValidity, reviewContent } from '../src/index.ts';
import { configOf, contractHead, verdict } from './support/world.ts';

type Files = Record<string, FileSpec>;

async function approved(
  baseFiles: Files,
  candidate: Files,
  paths: string[],
  exclude: string[] = [],
  schemaVersion: 4 | 5 = 4,
  changed?: 'rules' | 'order' | 'profile',
) {
  const objects = memoryObjects();
  const role = 'review';
  const contract = contractHead();
  const config = configOf({ required: [{ role, paths }] });
  const view = (base: Files, head: Files) =>
    buildView({
      objects,
      base: objects.commit(base),
      candidate: objects.commit(head),
      security: { exclude, secretPatterns: [] },
    });
  const original = await view(baseFiles, candidate);
  const prior = verdict({ role, base: original.base, head: original.candidate });
  const key = contentKey(reviewContent(original, config, role, contract), prior.profile.used);
  const record: Verdict = {
    ...prior,
    schemaVersion,
    team: null,
    toolRevision: '1.0.0',
    contentKey: changed ? { ...key, [changed]: 'f'.repeat(64) } : key,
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

test('both stored content formats retain credit and detect an edited import', async () => {
  const base = { 'lib.ts': 'original' };
  const head = { ...base, 'main.ts': "import './lib';" };
  for (const version of [4, 5] as const) {
    const check = await approved(base, head, ['main.ts'], [], version);
    assert.equal((await check(base, head)).status, 'effective');
    const changed = await check(base, { ...head, 'lib.ts': 'edited' });
    assert.equal(changed.status, 'stale');
    assert.ok(changed.delta.paths.includes('lib.ts'));
    for (const field of ['rules', 'order', 'profile'] as const) {
      const other = await approved(base, head, ['main.ts'], [], version, field);
      assert.equal((await other(base, head)).status, 'stale', field);
    }
  }
});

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

for (const [caller, source, target, neighbour, hidden] of [
  [
    'src/main.rs',
    'use crate::{secret::Tax, other};',
    'src/secret/mod.rs',
    'src/unused.rs',
    'src/secret',
  ],
  ['src/main.rs', 'use crate::{secret::Tax, other};', 'src/other.rs', 'src/unused.rs'],
  [
    'src/orders.rs',
    '#[cfg(test)] mod tests;',
    'src/orders/tests/mod.rs',
    'src/tests.rs',
    'src/orders/tests',
  ],
  ['src/lib.rs', '#[cfg(test)] pub(crate) mod tests;', 'src/tests.rs', 'src/unused.rs'],
  [
    'src/lib.rs',
    'pub use crate::{orders::{tax::Rate as Local,\n fees}, other};',
    'src/orders/fees.rs',
    'src/fees.rs',
  ],
] as const) {
  for (const directory of hidden ? [undefined, hidden] : [undefined]) {
    const expected = directory ? directory + '/' : target;
    test(`Rust review follows ${expected} but ignores ${neighbour}`, async () => {
      const files = { [target]: '// original', [neighbour]: '// unrelated' };
      const candidate = { ...files, [caller]: source };
      const check = await approved(files, candidate, [caller], directory ? [directory] : []);
      assert.equal((await check(files, candidate)).status, 'effective');
      const changed = await check(files, { ...candidate, [target]: '// edited' });
      assert.equal(changed.status, 'stale');
      assert.deepEqual(changed.delta.paths, [expected]);
      assert.equal(
        (await check(files, { ...candidate, [neighbour]: '// edited' })).status,
        'effective',
      );
    });
  }
}
