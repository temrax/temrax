import test, { after } from 'node:test';
import { refusalOracle, type Refusal } from './support/work-refusal.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

const refusals: readonly Refusal[] = [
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
    'different hooks',
    'hooks_invalid',
    (f) => {
      f.git('config', 'core.hooksPath', f.root);
    },
  ],
];

const checkRefusal = refusalOracle();
for (const row of refusals)
  test('work refuses before any start and admits the twin: ' + row[0], () => checkRefusal(row));
