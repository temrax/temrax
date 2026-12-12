import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { project, removeWorkFixtures } from './support/work.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';

after(removeWorkFixtures);

const base = project();
const refused: readonly Refusal[] = [
  [
    'unrepresentable effort',
    'config_refused',
    { models: [{ ...base.models[0], effort: 'bad/effort' }, base.models[1]] },
  ],
  [
    'unsupported effort',
    'invalid_request',
    { models: [{ ...base.models[0], effort: 'unsupported' }, base.models[1]] },
  ],
  [
    'unrepresentable model',
    'invalid_request',
    { models: [{ ...base.models[0], model: 'bad/model' }, base.models[1]] },
  ],
  [
    'no prior job',
    'continuation_invalid',
    {},
    ({ options }) => {
      options['--conversation'] = randomUUID();
    },
  ],
  [
    'answer in worktree',
    'invalid_option',
    {},
    ({ options, f }) => {
      options['--answer'] = join(f.tree, 'answer');
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));
