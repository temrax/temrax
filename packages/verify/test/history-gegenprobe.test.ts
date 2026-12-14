// Git's object graph independently establishes which commits and files each store kept.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { RecordTip } from '@temrax/schema/verify';
import { checkStoreTips, type GitRepository } from '../src/index.ts';
import { toyRepository, type ToyRepository } from './support/world.ts';

interface Stores {
  readonly toy: ToyRepository;
  readonly git: GitRepository;
  tree(files: Readonly<Record<string, string>>): string;
  commit(
    files: Readonly<Record<string, string>>,
    parents: readonly string[],
    message?: string,
  ): string;
}

function stores(context: TestContext): Stores {
  const toy = toyRepository(context);
  const tree = (files: Readonly<Record<string, string>>): string => {
    const lines: string[] = [];
    const folders = new Map<string, Record<string, string>>();
    for (const [path, text] of Object.entries(files)) {
      const slash = path.indexOf('/');
      if (slash < 0) {
        lines.push(`100644 blob ${toy.feed(text, 'hash-object', '-w', '--stdin')}\t${path}`);
        continue;
      }
      const folder = path.slice(0, slash);
      const inner = folders.get(folder) ?? {};
      inner[path.slice(slash + 1)] = text;
      folders.set(folder, inner);
    }
    for (const [folder, inner] of folders) lines.push(`040000 tree ${tree(inner)}\t${folder}`);
    return toy.feed(lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'mktree');
  };
  const commit = (
    files: Readonly<Record<string, string>>,
    parents: readonly string[],
    message = 'store',
  ) =>
    toy.run(
      'commit-tree',
      tree(files),
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      message,
    );
  return { toy, git: { repository: toy.repository, git: toy.git }, tree, commit };
}

const approvals = 'refs/temrax/approvals';
const contracts = 'refs/temrax/contracts';
const tip = (ref: string, commit: string | null): RecordTip => ({ ref, commit });

test('store tips: the second oracle agrees with the graph built here', (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2' }, [first]);
  s.toy.run('merge-base', '--is-ancestor', first, second);
  assert.throws(() => s.toy.run('merge-base', '--is-ancestor', second, first));
});

test('store tips: a grown store and an unchanged one are grown', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1', 'nested/c.json': '3' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2', 'nested/c.json': '3' }, [first]);
  const third = s.commit(
    { 'a.json': '1', 'b.json': '2', 'nested/c.json': '3', 'nested/d.json': '4' },
    [second],
  );
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, third)]), {
    outcome: 'grown',
  });
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, first)]), {
    outcome: 'grown',
  });
});

test('store tips: a recorded tip that is gone is tip_removed', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const second = s.commit({ 'a.json': '1', 'b.json': '2' }, [first]);
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, second)]), {
    outcome: 'grown',
  });
  assert.deepEqual(await checkStoreTips(s.git, [tip(approvals, first)], [tip(approvals, null)]), {
    outcome: 'rewritten',
    ref: approvals,
    reason: 'tip_removed',
  });
});

test('store tips: a recorded ref missing from the current tips is tip_removed', async (context) => {
  const s = stores(context);
  const first = s.commit({ 'a.json': '1' }, []);
  const other = s.commit({ 'x.json': '9' }, []);
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, first), tip(contracts, other)],
      [tip(approvals, first), tip(contracts, other)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, first), tip(contracts, other)],
      [tip(contracts, other)],
    ),
    { outcome: 'rewritten', ref: approvals, reason: 'tip_removed' },
  );
});

test('store tips: a current tip that does not descend is not_descendant', async (context) => {
  const s = stores(context);
  const root = s.commit({ 'a.json': '1' }, []);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, [root], 'recorded');
  // Same superset tree, once as a child of the recorded tip and once as its sibling.
  const files = { 'a.json': '1', 'b.json': '2', 'c.json': '3' };
  const child = s.commit(files, [recorded], 'child');
  const sibling = s.commit(files, [root], 'sibling');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, child)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, sibling)]),
    { outcome: 'rewritten', ref: approvals, reason: 'not_descendant' },
  );
});

test('store tips: a tip moved back to an ancestor with the same tree is not_descendant', async (context) => {
  const s = stores(context);
  const files = { 'a.json': '1', 'b.json': '2' };
  const ancestor = s.commit(files, [], 'ancestor');
  const recorded = s.commit(files, [ancestor], 'recorded');
  const later = s.commit(files, [recorded], 'later');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, later)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, ancestor)]),
    { outcome: 'rewritten', ref: approvals, reason: 'not_descendant' },
  );
});

test('store tips: a descendant whose tree lacks a recorded file is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const added = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3' }, [recorded]);
  const dropped = s.commit({ 'a.json': '1', 'c.json': '3' }, [recorded]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, added)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, dropped)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a dropped file two commits later is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const between = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3' }, [recorded]);
  const kept = s.commit({ 'a.json': '1', 'b.json': '2', 'c.json': '3', 'd.json': '4' }, [between]);
  const current = s.commit({ 'a.json': '1', 'c.json': '3', 'd.json': '4' }, [between]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, kept)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, current)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a recorded file with another object is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'b.json': '2' }, []);
  const same = s.commit({ 'a.json': '1', 'b.json': '2' }, [recorded], 'same');
  const changed = s.commit({ 'a.json': '1', 'b.json': '2 changed' }, [recorded], 'changed');
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, same)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, changed)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a nested recorded file dropped is entry_dropped', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1', 'store/deep/b.json': '2' }, []);
  const grown = s.commit({ 'a.json': '1', 'store/deep/b.json': '2', 'store/deep/c.json': '3' }, [
    recorded,
  ]);
  const dropped = s.commit({ 'a.json': '1', 'store/deep/c.json': '3' }, [recorded]);
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, grown)]),
    {
      outcome: 'grown',
    },
  );
  assert.deepEqual(
    await checkStoreTips(s.git, [tip(approvals, recorded)], [tip(approvals, dropped)]),
    { outcome: 'rewritten', ref: approvals, reason: 'entry_dropped' },
  );
});

test('store tips: a ref the donor did not record is new and checks nothing', async (context) => {
  const s = stores(context);
  const recorded = s.commit({ 'a.json': '1' }, []);
  const grown = s.commit({ 'a.json': '1', 'b.json': '2' }, [recorded]);
  const unrelated = s.commit({ 'x.json': '9' }, [], 'unrelated');
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, recorded)],
      [tip(approvals, grown), tip(contracts, unrelated)],
    ),
    { outcome: 'grown' },
  );
  // Recorded as absent: a store that appears since is new as well.
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, recorded), tip(contracts, null)],
      [tip(approvals, grown), tip(contracts, unrelated)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(await checkStoreTips(s.git, [tip(contracts, null)], [tip(contracts, null)]), {
    outcome: 'grown',
  });
});

test('store tips: one store rewritten among grown ones names that store', async (context) => {
  const s = stores(context);
  const a1 = s.commit({ 'a.json': '1' }, [], 'approvals');
  const a2 = s.commit({ 'a.json': '1', 'b.json': '2' }, [a1], 'approvals 2');
  const c1 = s.commit({ 'c.json': '1' }, [], 'contracts');
  const c2 = s.commit({ 'c.json': '1', 'd.json': '2' }, [c1], 'contracts 2');
  const cSibling = s.commit({ 'c.json': '1', 'd.json': '2' }, [], 'contracts rewritten');
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, a1), tip(contracts, c1)],
      [tip(approvals, a2), tip(contracts, c2)],
    ),
    { outcome: 'grown' },
  );
  assert.deepEqual(
    await checkStoreTips(
      s.git,
      [tip(approvals, a1), tip(contracts, c1)],
      [tip(approvals, a2), tip(contracts, cSibling)],
    ),
    { outcome: 'rewritten', ref: contracts, reason: 'not_descendant' },
  );
});
