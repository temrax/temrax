import { join } from 'node:path';
import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

const refused: readonly Refusal[] = [
  [
    'base missing',
    'base_unrelated',
    {},
    ({ options }) => {
      options['--base'] = '0'.repeat(40);
    },
  ],
  [
    'base without configuration',
    'config_refused',
    {},
    ({ options, f }) => {
      options['--base'] = f.git('rev-parse', 'HEAD^');
    },
  ],
  [
    'Git inside the tree',
    'invalid_request',
    {},
    ({ options, f }) => {
      options['--git'] = join(f.tree, 'original');
    },
  ],
  [
    'unrelated',
    'base_unrelated',
    {},
    ({ f, options }) => {
      options['--base'] = f.git('commit-tree', 'HEAD^{tree}', '-m', 'Unrelated');
    },
  ],
  [
    'installation override',
    'invalid_option',
    {},
    ({ options, f }) => {
      options['--config-dir'] = f.root;
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));
