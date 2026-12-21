import assert from 'node:assert/strict';
import child, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { buildView } from '@temrax/router';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { factsBlock, qaFacts, reviewFacts } from '../src/review-input.ts';
import { gitPath } from './support/world.ts';

const required = [{ role: 'review', paths: ['src/'] }];
const config = resolveConfig({
  project: JSON.stringify({ schemaVersion: 5, review: { required } }),
});
const security = { exclude: ['private', 'hidden.ts'], secretPatterns: ['MASK_[0-9]{8}'] };
const blob = (input: string, mode = '100644') => ({
  mode,
  id: execFileSync(gitPath(), ['hash-object', '--stdin'], { input, encoding: 'utf8' }).trim(),
});

test('the change inventory uses both modes and Git IDs, independent of commit labels and unrelated context', async (t) => {
  const objects = memoryObjects();
  const before = { 'src/a': 'a', 'src/b': 'b', 'src/c': 'c', 'src/same': 'same' };
  const after = {
    'src/a': 'edit',
    'src/c': { executable: 'c' },
    'src/d': 'b',
    'src/same': 'same',
    'AGENTS.md': 'rule',
  };
  const base = objects.commit(before),
    head = objects.commit(after);
  const side = { 'docs/other': 'context' };
  const moved = objects.commit({ ...before, ...side });
  const rebased = objects.commit({ ...after, ...side });
  const changed = objects.store.get(head)!;
  const same = objects.put('commit', Buffer.concat([changed.bytes, Buffer.from('empty\n')]));
  assert.notEqual(same, head);
  const c = blob('c');
  const expected = {
    scope: { kind: 'mixed', rule: ['AGENTS.md'], product: ['src/a', 'src/b', 'src/c', 'src/d'] },
    complete: true,
    changes: [
      { path: 'AGENTS.md', status: 'added', base: null, candidate: blob('rule') },
      { path: 'src/a', status: 'modified', base: blob('a'), candidate: blob('edit') },
      { path: 'src/b', status: 'deleted', base: blob('b'), candidate: null },
      { path: 'src/c', status: 'modified', base: c, candidate: { ...c, mode: '100755' } },
      { path: 'src/d', status: 'added', base: null, candidate: blob('b') },
    ],
  };
  // A disjoint base advance leaves the merge base of the original PR unchanged.
  const unexpected = () => assert.fail('inventory started external work');
  for (const method of [
    'spawn',
    'spawnSync',
    'execFile',
    'execFileSync',
    'exec',
    'execSync',
    'fork',
  ] as const)
    t.mock.method(child, method, unexpected);
  t.mock.method(Socket.prototype, 'connect', unexpected);
  t.mock.method(globalThis, 'fetch', unexpected);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const [from, to] of [
    [base, head],
    [base, same],
    [moved, rebased],
  ] as const) {
    const view = await buildView({ objects, base: from, candidate: to, security });
    const reads = objects.reads.length;
    const result = reviewFacts(view, config, []);
    assert.deepEqual(result, expected);
    assert.equal(JSON.stringify(result), JSON.stringify(expected));
    assert.equal(objects.reads.length, reads);
  }
});

test('withheld is distinct from absent, including excluded folders and hidden names', async () => {
  const objects = memoryObjects();
  const base = objects.commit({ 'src/a': 'before' });
  const candidate = objects.commit({
    'src/a': 'after',
    'src/suppressed': 'provider omission',
    'src/private/child': 'private body',
    'src/link': { link: 'a' },
    'src/MASK_12345678': 'sensitive',
    'src/## Heading': 'label',
  });
  const view = await buildView({
    objects,
    base,
    candidate,
    security: { ...security, sides: ['candidate'], providerExclude: ['src/suppressed'] },
  });
  const data = reviewFacts(view, config, []);
  const refresh = reviewFacts(view, config, [], ['src/a', 'src/suppressed']);
  assert.equal(refresh.complete, false);
  assert.deepEqual(
    refresh.changes,
    data.changes.filter((change) => change.path === 'src/a'),
  );
  assert.deepEqual(refresh.scope, { kind: 'product', rule: [], product: ['src/a'] });
  assert.ok(!factsBlock(refresh).includes('suppressed'));
  const text = factsBlock(data);
  assert.deepEqual(JSON.parse(text.split('\n')[1]!), data);
  assert.equal(data.complete, false);
  assert.deepEqual(data.changes.find((c) => c.path === 'src/suppressed')?.candidate, {
    withheld: 'excluded',
  });
  assert.deepEqual(
    data.changes.find((c) => c.path === 'src/a'),
    { path: 'src/a', status: 'modified', base: { withheld: 'excluded' }, candidate: blob('after') },
  );
  assert.deepEqual(data.changes.find((c) => c.path === 'src/link')?.candidate, {
    withheld: 'unreadable',
  });
  assert.deepEqual(data.changes.find((c) => c.path === 'src/private/')?.candidate, {
    withheld: 'excluded',
  });
  assert.equal(data.changes.filter((c) => c.path === 'src/## Heading').length, 1);
  assert.ok(data.changes.some((c) => c.path.includes('[secret-like name ')));
  for (const value of [
    'child',
    'MASK_12345678',
    blob('before').id,
    blob('private body').id,
    blob('a').id,
    blob('sensitive').id,
    blob('provider omission').id,
  ])
    assert.ok(!text.includes(value), value);
});

test('a restricted review makes no statement about an unselected package', async () => {
  const objects = memoryObjects();
  const path = 'packages/one/src/a.ts',
    outside = 'packages/two/src/b.ts';
  const base = objects.commit({ [path]: 'old', [outside]: 'other' });
  const candidate = objects.commit({ [path]: 'new', [outside]: 'other' });
  const view = await buildView({ objects, base, candidate, security });
  for (const side of [view.files.base, view.files.candidate])
    assert.deepEqual(
      side.map((file) => file.path),
      [path],
    );
  const result = reviewFacts(view, config, []);
  assert.deepEqual(result, {
    scope: { kind: 'none', rule: [], product: [] },
    complete: true,
    changes: [{ path, status: 'modified', base: blob('old'), candidate: blob('new') }],
  });
  const text = factsBlock(result);
  for (const hidden of [outside, blob('other').id, 'unchanged']) assert.ok(!text.includes(hidden));
});

test('QA exposes only protected base entries and the labels of omissions', async () => {
  const objects = memoryObjects();
  const base = objects.commit({
    'src/a': 'one',
    'src/hidden.ts': 'omit',
    'src/private/child': 'secret',
    other: 'irrelevant',
  });
  const view = await buildView({ objects, base, candidate: base, security, baseOnly: true });
  assert.deepEqual(
    view.omissions.filter((o) => o.item.startsWith('base:')).map((o) => o.item),
    ['base:src/hidden.ts', 'base:src/private/'],
  );
  assert.deepEqual(qaFacts(view, required, true), {
    scope: 'base-only',
    draft: 'empty',
    inputs: [
      { path: 'src/a', base: blob('one') },
      { path: 'src/hidden.ts', base: { withheld: 'excluded' } },
      { path: 'src/private/', base: { withheld: 'excluded' } },
    ],
  });
});
