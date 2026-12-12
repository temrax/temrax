import test, { after } from 'node:test';
import { personalHost } from './support/personal-host.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

const refusals: readonly Refusal[] = [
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
];

const checkRefusal = refusalOracle();
for (const row of refusals)
  test('work refuses before any start and admits the twin: ' + row[0], () => checkRefusal(row));
