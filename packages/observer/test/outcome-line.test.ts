// The sentence `temrax observe` ends with, for figures a real run rarely shows. Values are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  outcomeLine,
  undecidableLine,
  type ObservationReport,
  type OutcomeLevels,
} from '../src/index.ts';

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
    lost = [] as readonly Amount[],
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
    deliveries: [
      ...names.map((delivery, index) => ({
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
      ...lost.map(([min, max, method = 'exact']) => ({
        delivery: 'lost',
        state: 'not_checked',
        reasons: [],
        cost: { valued: min === null ? 0 : 1, minUsd: min, maxUsd: max, method, gaps },
        coverage: { sources: {}, gapEvents: {}, sessionGapEvents: {} },
      })),
    ],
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

test('a positive minimum below one cent stays positive without promising a maximum', () => {
  const cases = [
    ['0.000000001', '0.000000001'],
    ['0.000900000', '0.0009'],
    ['0.009999999', '0.009999999'],
    ['0.010000000', '0.01'],
    ['0.012300500', '0.01'],
  ] as const;
  for (const [min, expected] of cases) {
    const lower: Amount = [min, null, 'lower'];
    const report = sentence([null, null, 'lower'], [], {
      lost: [lower],
      gaps: { missing_usage: 1 },
    });
    assert.equal(
      report.slice(report.lastIndexOf('At least')),
      `At least ${expected} USD went into 1 change that did not land verified.`,
    );
    assert.equal(sentence(lower, [1]), `at least ${expected} USD over 1 change (estimate)`);
  }
});

test('what went into changes that did not land verified stands beside the cost of those that did', () => {
  const review: Amount = ['0.012300500', '0.012300500'];
  const landed: Amount = ['0.012300500', '0.012300501'];
  const direct = '0.01 to 0.02 USD over 3 changes (estimate)';
  const beside = (...lost: readonly Amount[]) => sentence(landed, [1, 1, 1], { lost });
  // Three reviews of refused changes cost as much as the three that count.
  assert.equal(
    beside(review, review, review),
    `${direct}. 0.04 USD more went into 3 changes that did not land verified.`,
  );
  assert.equal(
    beside(review, ['0.500000000', '0.900000000', 'interval']),
    `${direct}. 0.51 to 0.92 USD more went into 2 changes that did not land verified.`,
  );
  assert.equal(
    beside(review, ['1.000000000', null, 'lower']),
    `${direct}. At least 1.01 USD more went into 2 changes that did not land verified.`,
  );
  // A change without a known cost says nothing here, and neither does a project without such a change.
  assert.equal(beside([null, null]), direct);
  assert.equal(beside(), direct);
  // Nothing landed verified, and the money is gone all the same.
  assert.match(
    sentence([null, null, 'lower'], [], { lost: [review] }),
    /^unknown\. .* stores that proof\. 0\.01 USD went into 1 change that did not land verified\.$/u,
  );
});

test('undecidable multi-project responses are named in one line without USD, and omitted at zero', () => {
  const report = (undecidableSharedUsage?: number) =>
    ({
      figures: {
        ...(undecidableSharedUsage === undefined ? {} : { undecidableSharedUsage }),
      },
    }) as Pick<ObservationReport, 'figures'>;
  assert.equal(undecidableLine(report()), null);
  assert.equal(undecidableLine(report(0)), null);
  assert.equal(
    undecidableLine(report(1)),
    'Not counted: 1 response from sessions used in other projects could not be assigned to this project.',
  );
  assert.equal(
    undecidableLine(report(5)),
    'Not counted: 5 responses from sessions used in other projects could not be assigned to this project.',
  );
  assert.ok(!undecidableLine(report(5))!.includes('USD'));
});
