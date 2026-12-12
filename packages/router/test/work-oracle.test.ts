// The admission table in docs/design/work-path.md, with one fact changed per case.
// The receiver counts starts independently of any result the router might report.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { workFixture } from './support/work.ts';
import type { WorkFixture } from './support/work.ts';
import { personalHost } from './support/personal-host.ts';

type Change = (fixture: WorkFixture) => void;
const refusals: readonly [string, string, Change][] = [
  [
    'no release',
    'provider_data_missing',
    (f) => {
      f.releases = null;
    },
  ],
  [
    'review only',
    'provider_data_unreleased',
    (f) => {
      f.releases = ['review'];
    },
  ],
  [
    'no personal allowance',
    'subscription_not_personal',
    (f) => {
      f.host = null;
    },
  ],
  [
    'an allowance for another provider',
    'subscription_not_personal',
    (f) => {
      f.host = personalHost(['anthropic']);
    },
  ],
  [
    'read only',
    'route_unsupported',
    (f) => {
      f.write = false;
    },
  ],
  [
    'remote',
    'route_unsupported',
    (f) => {
      f.location = 'remote';
    },
  ],
  [
    'no end proof',
    'route_unsupported',
    (f) => {
      f.confirmed = false;
    },
  ],
  [
    'main checkout',
    'worktree_invalid',
    (f) => {
      f.tree = f.main;
    },
  ],
  [
    'unregistered',
    'worktree_invalid',
    (f) => {
      f.tree = join(f.root, 'loose');
      mkdirSync(f.tree);
    },
  ],
  [
    'foreign branch',
    'branch_invalid',
    (f) => {
      f.git('switch', '-c', 'other/package');
    },
  ],
  [
    'detached',
    'branch_invalid',
    (f) => {
      f.git('switch', '--detach');
    },
  ],
  [
    'unrelated history',
    'base_unrelated',
    (f) => {
      f.base = f.git('commit-tree', 'HEAD^{tree}', '-m', 'Independent root');
    },
  ],
  [
    'different hooks',
    'hooks_invalid',
    (f) => {
      f.git('config', 'core.hooksPath', f.root);
    },
  ],
];

for (const [fact, code, change] of refusals) {
  test('work refuses before any start and admits the twin: ' + fact, async (t) => {
    const refused = workFixture(t);
    change(refused);
    await assert.rejects(runWorkTurn(refused.request()), { code });
    assert.equal(refused.starts, 0);
    const allowed = workFixture(t);
    await runWorkTurn(allowed.request());
    assert.equal(allowed.starts, 1);
  });
}

test('a second job cannot enter the same worktree while the first is live', async (t) => {
  const f = workFixture(t);
  const entered = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  f.onStart = async () => {
    if (f.starts > 1) return;
    entered.resolve();
    await leave.promise;
  };
  const first = runWorkTurn(f.request());
  await Promise.race([entered.promise, first.then(() => assert.fail('no start'))]);
  try {
    await assert.rejects(runWorkTurn(f.request()), { code: 'worktree_busy' });
    assert.equal(f.starts, 1);
  } finally {
    leave.resolve();
    await first;
  }
  await runWorkTurn(f.request());
  assert.equal(f.starts, 2);
});

test('two project slots admit two trees, another project is independent, and one freed slot admits the third', async (t) => {
  const f = workFixture(t);
  const other = workFixture(t);
  const trees = ['one', 'two'].map((name) => {
    const path = join(f.root, name);
    f.git('worktree', 'add', '-b', 'codex/' + name, path);
    return path;
  });
  const enter = Promise.withResolvers<void>();
  const leave = Promise.withResolvers<void>();
  const run = (worktree: string) =>
    runWorkTurn({ ...f.request(), worktree, maxConcurrentTurns: 2 });
  f.onStart = async () => {
    if (f.starts !== 1) return;
    enter.resolve();
    await leave.promise;
  };
  const first = run(f.tree);
  try {
    await Promise.race([enter.promise, first.then(() => assert.fail('no first start'))]);
    const two = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    f.onStart = async () => {
      if (f.starts !== 2) return;
      two.resolve();
      await done.promise;
    };
    const second = run(trees[0]!);
    try {
      await Promise.race([two.promise, second.then(() => assert.fail('no second start'))]);
      await assert.rejects(run(trees[1]!), { code: 'work_limit' });
      assert.equal(f.starts, 2);
      assert.equal((await runWorkTurn({ ...other.request(), state: f.state })).cause, null);
    } finally {
      done.resolve();
      await second;
    }
    assert.equal((await run(trees[1]!)).cause, null);
    assert.equal(f.starts, 3);
  } finally {
    leave.resolve();
    await first;
  }
});
