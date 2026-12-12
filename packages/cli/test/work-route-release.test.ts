import test, { after } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { project, removeWorkFixtures } from './support/work.ts';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';

after(removeWorkFixtures);

const base = project();
const [release] = base.security.providerData;
const review = { providerData: [{ ...release, operations: ['review'] }] };
const refused: readonly Refusal[] = [
  ['review only', 'provider_data_unreleased', { security: review }],
  ['no release', 'provider_data_missing', { security: {} }],
  [
    'base side only',
    'provider_data_unreleased',
    { security: { providerData: [{ ...release, sides: ['base'] }] } },
  ],
  ['version six', 'role_unassigned', { schemaVersion: 6, work: undefined, security: review }],
  ['role ineligible', 'role_unassigned', { work: { roles: [] } }],
];

const checkRefusal = refusalOracle();
for (const row of refused)
  test('public refusal and twin: ' + row[0], compiledToyOptions(), (t) => checkRefusal(t, row));
