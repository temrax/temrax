import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { project, removeWorkFixtures } from './support/work.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';

after(removeWorkFixtures);

const base = project();
const [release] = base.security.providerData;
const refused: readonly Refusal[] = [
  ['unmarked', 'subscription_not_personal'],
  [
    'personal allowance on CI',
    'subscription_not_personal',
    {},
    ({ environment }) => {
      environment.CI = 'true';
    },
  ],
  [
    'remote launcher',
    'route_unsupported',
    {},
    ({ options }) => {
      options['--launcher'] = 'wsl';
    },
  ],
  [
    'read-only provider',
    'route_unsupported',
    {
      models: [{ ...base.models[0], provider: 'anthropic' }, base.models[1]],
      security: { providerData: [{ ...release, provider: 'anthropic' }] },
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));
