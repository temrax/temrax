import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SharedResult } from '@temrax/schema/governance';
import { sharedAnswers, sharedState } from '../src/index.ts';

const id = (name: string) => Buffer.from(name.padEnd(20)).toString('hex');
/** Main from its first commit to its tip, each written as `commit:tree`. */
const main = (...commits: string[]) =>
  commits.map((entry) => {
    const [commit, tree] = entry.split(':') as [string, string];
    return { commit: id(commit), tree: id(tree) };
  });
const counts = {
  test: 2,
  check: 0,
  file: 0,
  open: 0,
  dropped: 0,
  changed: 0,
  unreadable: 0,
  none: false,
};
function result(landed: string, base: string, tree: string, changes: Partial<SharedResult> = {}) {
  return {
    schemaVersion: 1,
    kind: 'shared-result',
    landed: id(landed),
    base: id(base),
    head: id(landed),
    tree: id(tree),
    verify: '5'.repeat(64),
    check: 'tests',
    request: null,
    criteria: counts,
    temrax: '2.0.0',
    ...changes,
  } satisfies SharedResult;
}
const open = { criteria: { ...counts, open: 1 } };
const said = (...given: Parameters<typeof sharedAnswers>) =>
  sharedAnswers(...given).map(({ commit, state }) => [
    Buffer.from(commit, 'hex').toString().trim(),
    state,
  ]);

test('a change that landed by fast-forward or squash has the result that names it', () => {
  const line = main('start:a', 'one:b', 'two:c', 'squash:d');
  const shared = [
    result('two', 'start', 'c'),
    result('squash', 'two', 'd', { head: id('branch') }),
  ];
  // Commit one belongs to the change that ends with two.
  assert.deepEqual(said(line, shared), [
    ['squash', 'verified'],
    ['two', 'verified'],
    ['start', 'none'],
  ]);
  assert.deepEqual(said(line, [...shared].reverse()), said(line, shared));
  assert.deepEqual(said(line, shared, 1), [['squash', 'verified']]);
});

test('a result for other files, another base or another commit says nothing about this change', () => {
  const line = main('start:a', 'moved:a', 'tip:b');
  assert.equal(said(line, [result('tip', 'moved', 'b')])[0]![1], 'verified');
  for (const [why, shared] of Object.entries({
    'other files': result('tip', 'moved', 'c'),
    'a base that main never held': result('tip', 'elsewhere', 'b'),
    'a base behind the change': result('moved', 'tip', 'a'),
    'a commit with the same files': result('branch', 'moved', 'b'),
  }))
    assert.ok(
      said(line, [shared]).every(([, state]) => state === 'none'),
      why,
    );
  // An empty commit has the files of the checked change before it, and nobody checked it.
  assert.deepEqual(said(main('start:a', 'tip:b', 'empty:b'), [result('tip', 'start', 'b')]), [
    ['empty', 'none'],
    ['tip', 'verified'],
    ['start', 'none'],
  ]);
});

test('the verdict follows the counts, and of two reports the weaker one counts', () => {
  for (const [changes, state] of [
    [{}, 'verified'],
    [{ criteria: { ...counts, test: 0, file: 1 } }, 'verified'],
    [{ check: 'tests + review', request: true }, 'verified'],
    [open, 'open'],
    [{ criteria: { ...counts, unreadable: 1 } }, 'open'],
    [{ criteria: { ...counts, test: 0, none: true } }, 'open'],
    [{ check: 'tests + review', request: false }, 'open'],
  ] as const)
    assert.equal(sharedState(result('tip', 'start', 'b', changes)), state, JSON.stringify(changes));
  const line = main('start:a', 'tip:b');
  const reports = [result('tip', 'start', 'b'), result('tip', 'start', 'b', open)];
  for (const shared of [reports, [...reports].reverse()])
    assert.equal(said(line, shared)[0]![1], 'open');
  assert.deepEqual(sharedAnswers([], reports), []);
});
