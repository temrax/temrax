// Counter-test of the gate's judgement: generated matrices of configurations, contract heads,
// verify results, diffs and received records run `judgeDelivery` against an oracle written by a
// separate author from docs/design/gate.md alone (`support/gate-oracle.ts`).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { EffectiveConfig } from '@temrax/core/config';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { judgeDelivery } from '../src/index.ts';
import type { JudgementInput, Received, VerifyInput } from '../src/index.ts';
import { expectJudgement } from './support/gate-oracle.ts';
import type { OracleInput, OracleReceived } from './support/gate-oracle.ts';
import {
  configOf,
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  greenVerify,
  received,
  roleResult,
  stale,
  verdict,
  versionOneHead,
} from './support/world.ts';
import type { ConfigOptions } from './support/world.ts';

type Verdicts = readonly Received<Verdict>[];
type Results = readonly Received<RoleResult>[];

const misspelt = [{ kind: 'author' as const, family: 'claud', model: 'claude-opus-5-5' }];
const nonStrictOut = { standing: { counts: false, reason: 'non_strict_unaccepted' } as const };
const nonStrictIn = { standing: { counts: true, disclosure: 'non-strict-read-review' } as const };

// The first review's role `review`: absent, approving, and each way of failing.
const firstReviews: Readonly<Record<string, Verdicts>> = {
  none: [],
  sol: [received(verdict())],
  fable: [received(verdict({ used: 'fable' }))],
  astra: [received(verdict({ used: 'astra' }))],
  changes: [received(verdict({ line: 'VERDICT: REQUEST_CHANGES' }))],
  stale: [received(verdict(), { validity: stale })],
  nonStrictOut: [received(verdict({ readProfile: 'non-strict' }), nonStrictOut)],
  nonStrictIn: [received(verdict({ readProfile: 'non-strict' }), nonStrictIn)],
  otherPull: [received(verdict({ pullRequest: 9 }))],
  omitted: [received(verdict({ omissions: [{ item: 'candidate:src/', reason: 'excluded' }] }))],
  omittedTests: [
    received(verdict({ omissions: [{ item: 'base:tests/e2e.ts', reason: 'redacted' }] })),
  ],
  misspelt: [received(verdict({ authors: misspelt }))],
  roundsUp: [
    received(verdict({ round: 1, line: 'VERDICT: REQUEST_CHANGES' })),
    received(verdict({ round: 2 })),
  ],
  roundsDown: [
    received(verdict({ round: 1 })),
    received(verdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES' })),
  ],
  staleTop: [received(verdict({ round: 1 })), received(verdict({ round: 2 }), { validity: stale })],
  conflict: [received(verdict({ job: 'a' })), received(verdict({ job: 'b' }))],
  conflictEarly: [
    received(verdict({ round: 1, job: 'a' })),
    received(verdict({ round: 1, job: 'b' })),
    received(verdict({ round: 2 })),
  ],
  twice: [received(verdict()), received(verdict())],
  unknownLine: [received({ ...verdict(), verdictLine: 'VERDICT: MAYBE' } as unknown as Verdict)],
};

// The second review's role `second-review`.
const secondReviews: Readonly<Record<string, Verdicts>> = {
  none: [],
  astra: [received(verdict({ role: 'second-review', used: 'astra' }))],
  sol: [received(verdict({ role: 'second-review', used: 'sol' }))],
  staleAstra: [received(verdict({ role: 'second-review', used: 'astra' }), { validity: stale })],
  omittedAstra: [
    received(
      verdict({
        role: 'second-review',
        used: 'astra',
        omissions: [{ item: 'candidate:src/b.ts', reason: 'redacted' }],
      }),
    ),
  ],
};

const qa = (state: string, role = 'qa') =>
  received({ ...roleResult({ role }), state } as unknown as RoleResult);

// QA results, results under a review role, and records outside the required set.
const others: Readonly<Record<string, { verdicts: Verdicts; results: Results }>> = {
  none: { verdicts: [], results: [] },
  qaFinished: { verdicts: [], results: [qa('finished')] },
  qaBlocked: { verdicts: [], results: [qa('blocked')] },
  qaOwner: { verdicts: [], results: [qa('owner_needed')] },
  qaUnknown: { verdicts: [], results: [qa('paused')] },
  qaAsVerdict: { verdicts: [received(verdict({ role: 'qa', used: 'opus' }))], results: [] },
  reviewAsResult: { verdicts: [], results: [qa('finished', 'review')] },
  outside: {
    verdicts: [received(verdict({ role: 'docs', line: 'VERDICT: REQUEST_CHANGES' }))],
    results: [qa('blocked', 'audit')],
  },
};

const configs: Readonly<Record<string, ConfigOptions>> = {
  standard: {},
  version4: { version: 4 },
  singleFamily: { familyMode: 'single-family' },
  noReviewPolicy: { policies: { 'second-review': 'other-model', qa: 'any' } },
  secondOtherFamily: {
    policies: { review: 'other-family', 'second-review': 'other-family', qa: 'any' },
  },
  fableOnly: {
    assignments: { review: ['fable'], 'second-review': ['sol', 'astra'], qa: ['opus'] },
  },
  untaggedSecond: { second: { role: 'second-review', tags: [] } },
  secondOnReview: { second: { role: 'review', tags: ['security'] } },
  twoFirstRoles: {
    assignments: {
      review: ['sol', 'fable'],
      audit: ['astra', 'sol'],
      'second-review': ['sol', 'astra'],
      qa: ['opus'],
    },
    policies: {
      review: 'other-family',
      audit: 'other-family',
      'second-review': 'other-model',
      qa: 'any',
    },
    required: [
      { role: 'audit', paths: ['src/'] },
      { role: 'qa', paths: ['tests/'] },
      { role: 'review', paths: 'repository' },
    ],
  },
};
const builtConfigs: readonly [string, EffectiveConfig][] = Object.entries(configs).map(
  ([name, options]) => [name, configOf(options)],
);

const diffs: Readonly<Record<string, readonly string[]>> = {
  source: ['src/a.ts', 'src/b.ts'],
  tests: ['src/a.ts', 'tests/e2e.ts'],
  testsOnly: ['tests/e2e.ts'],
  screens: ['ui/screen.ts'],
  chartImage: ['baselines/charts/line.png', 'charts/line.ts'],
  chartSource: ['charts/line.ts', 'src/chart.ts'],
  empty: [],
};

const verifies: Readonly<Record<string, VerifyInput | null>> = {
  green: greenVerify,
  none: null,
  observing: { ...greenVerify, mode: 'observing' },
  stale: { ...greenVerify, recheck: { outcome: 'stale', reason: 'moved_own_path' } },
  otherContract: { ...greenVerify, contract: digestOf('another contract') },
};

const contracts = {
  tagged: contractInput(),
  untagged: contractInput(contractHead({ risks: [] })),
  noSurfaces: contractInput(contractHead({ surfaces: [] })),
  unauthorized: contractInput(contractHead(), false),
  versionOne: contractInput(versionOneHead),
  versionOneAuthorized: contractInput(versionOneHead, true),
  none: contractInput(null),
};

// Every disagreement is collected, so one run names them all; the first one is shown in full.
// The matrices never hold an unknown validity; the oracle of M5.5a knows only the other two.
function oracleInput(input: JudgementInput): OracleInput {
  const known = <R>(entry: Received<R>): OracleReceived<R> => {
    if (entry.validity.status === 'unknown') throw new Error('an unknown validity in the matrix');
    return { ...entry, validity: entry.validity };
  };
  return { ...input, verdicts: input.verdicts.map(known), results: input.results.map(known) };
}

interface Disagreement {
  readonly label: string;
  readonly actual: unknown;
  readonly expected: unknown;
}

function compare(
  disagreements: Disagreement[],
  label: string,
  input: JudgementInput,
  config: EffectiveConfig,
): void {
  const judged = judgeDelivery(input, config);
  // This oracle predates acceptances: these matrices receive none, so none counts.
  assert.deepEqual(judged.counted.acceptances, []);
  const counted = { verdicts: judged.counted.verdicts, results: judged.counted.results };
  const actual = JSON.parse(JSON.stringify({ ...judged, counted }));
  const expected = JSON.parse(JSON.stringify(expectJudgement(oracleInput(input), config)));
  if (!isDeepStrictEqual(actual, expected)) disagreements.push({ label, actual, expected });
}

function assertAgreement(disagreements: readonly Disagreement[]): void {
  const [first] = disagreements;
  if (first === undefined) return;
  assert.deepEqual(
    first.actual,
    first.expected,
    `${disagreements.length} disagreements, the first at ${first.label}; also at ${disagreements
      .slice(1, 8)
      .map((entry) => entry.label)
      .join(', ')}`,
  );
}

test('the received records: every role outcome under every configuration and diff', () => {
  let cases = 0;
  const disagreements: Disagreement[] = [];
  for (const [configName, config] of builtConfigs)
    for (const [diffName, changed] of Object.entries(diffs))
      for (const [firstName, first] of Object.entries(firstReviews))
        for (const [secondName, second] of Object.entries(secondReviews))
          for (const [otherName, other] of Object.entries(others)) {
            const input = deliveryOf({
              changed,
              verdicts: [...first, ...second, ...other.verdicts],
              results: other.results,
            });
            compare(
              disagreements,
              `${configName}/${diffName}/${firstName}/${secondName}/${otherName}`,
              input,
              config,
            );
            cases += 1;
          }
  assertAgreement(disagreements);
  assert.ok(cases > 30_000, `${cases} cases`);
});

test('the delivery: contract, verify and diff under every configuration', () => {
  let cases = 0;
  const disagreements: Disagreement[] = [];
  const records = {
    full: deliveryOf().verdicts,
    firstOnly: deliveryOf().verdicts.slice(0, 1),
  };
  for (const [configName, config] of builtConfigs)
    for (const [diffName, changed] of Object.entries(diffs))
      for (const [verifyName, verify] of Object.entries(verifies))
        for (const [contractName, contract] of Object.entries(contracts))
          for (const [recordName, verdicts] of Object.entries(records)) {
            compare(
              disagreements,
              `${configName}/${diffName}/${verifyName}/${contractName}/${recordName}`,
              deliveryOf({ changed, verify, contract, verdicts }),
              config,
            );
            cases += 1;
          }
  assertAgreement(disagreements);
  assert.ok(cases > 3_000, `${cases} cases`);
});
