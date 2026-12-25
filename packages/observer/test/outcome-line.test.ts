// The sentence `temrax observe` ends with, for figures a real run rarely shows. Values are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { outcomeLine, type ObservationReport, type OutcomeLevels } from '../src/index.ts';

type Amount = readonly [min: string | null, max: string | null, method?: string];

/** A report with one checked delivery per entry of `valued`; the figure is given as it stands. */
function sentence(
  [minUsd, maxUsd, method = 'interval']: Amount,
  valued: readonly number[],
  {
    levels = [] as readonly string[],
    gaps = {},
    missing = [] as readonly string[],
    reviews = 0,
  } = {},
) {
  const names = valued.map((_, index) => `${index + 1}`);
  const report = {
    figures: {
      costPerCheckedDelivery: {
        state: 'partial',
        perDelivery: { minUsd, maxUsd },
        total: { method, gaps },
      },
      unattributed: { valued: 0 },
    },
    deliveries: names.map((delivery, index) => ({
      delivery,
      state: 'checked',
      reasons: [],
      cost: { valued: valued[index], gaps },
      coverage: {
        sources: {},
        gapEvents: Object.fromEntries(missing.map((gap) => [gap, 1])),
        sessionGapEvents: {},
      },
      costByPart: { worker: { valued: valued[index]! - reviews }, architect: null },
    })),
  } as unknown as ObservationReport;
  const known = new Map(levels.map((level, index) => [names[index], level]));
  return outcomeLine(report, known as unknown as OutcomeLevels)
    .replace('Cost per verified outcome: ', '')
    .replace('estimate at API list prices', 'estimate');
}

test('the sentence rounds outward, says what is missing and never shows 0', () => {
  const cases = [
    [sentence(['0.436235200', '0.575735200'], [18]), '0.43 to 0.58 USD over 1 change (estimate)'],
    [sentence(['0.441112400', '0.441112400', 'exact'], [1]), '0.44 USD over 1 change (estimate)'],
    [
      sentence(['0.000900000', '0.000900000', 'exact'], [1]),
      'less than 0.01 USD over 1 change (estimate)',
    ],
    [sentence(['0.004000000', '0.012000000'], [1]), 'up to 0.02 USD over 1 change (estimate)'],
    [
      sentence(['1.239000000', null, 'lower'], [3], { gaps: { missing_usage: 1 } }),
      'at least 1.23 USD over 1 change (estimate; part of the usage has no known price or no token counts)',
    ],
    [
      sentence(['1.000000000', '1.000000000'], [1, 2, 0], {
        levels: ['tests', 'tests + review'],
        missing: ['source/invalid_record', 'time/missing_time'],
      }),
      '1.00 USD over 2 changes (1 verified by tests, 1 by tests and review) (estimate; the cost of 1 more verified change is unknown; part of the recorded data is missing)',
    ],
    // A pull request that was never a draft has no ready time, and a project without a workflow no
    // time of its CI. That says nothing about the cost.
    [
      sentence(['0.440000000', '0.440000000', 'exact'], [1], { missing: ['time/missing_time'] }),
      '0.44 USD over 1 change (estimate)',
    ],
    // One review of the first change is all that is known of it. The second has a writer, too.
    [
      sentence(['0.300000000', '0.300000000'], [1, 4], { reviews: 1 }),
      '0.30 USD over 2 changes (estimate; the cost of writing 1 change is unknown)',
    ],
    [
      sentence([null, null, 'lower'], [1], { gaps: { missing_usage: 1 } }),
      'unknown. The usage recorded for the verified change has no known price or no token counts.',
    ],
  ];
  for (const [actual, expected] of cases) assert.equal(actual, expected);
});
