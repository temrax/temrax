import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

const refused: readonly Refusal[] = [
  [
    'unregistered',
    'worktree_invalid',
    {},
    ({ options, f }) => {
      options['--worktree'] = f.state;
    },
  ],
  [
    'detached',
    'branch_invalid',
    {},
    ({ f }) => {
      f.git('switch', '--detach');
    },
  ],
  [
    'wrong hooks',
    'hooks_invalid',
    {},
    ({ f }) => {
      f.git('config', 'core.hooksPath', f.root);
    },
  ],
  [
    'main checkout',
    'worktree_invalid',
    {},
    ({ f, options }) => {
      options['--worktree'] = f.main;
    },
  ],
  [
    'foreign branch',
    'branch_invalid',
    {},
    ({ f }) => {
      f.git('switch', '-c', 'foreign/branch');
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));
