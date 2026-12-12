import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

const refusals: readonly Refusal[] = [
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
];

const checkRefusal = refusalOracle();
for (const row of refusals)
  test('work refuses before any start and admits the twin: ' + row[0], () => checkRefusal(row));
