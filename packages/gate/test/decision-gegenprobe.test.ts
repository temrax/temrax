// Counter-test of the gate's acceptances, decision and record: generated matrices of approver lists,
// effect levels, diffs, contracts, verify results, review records, acceptances and landing images run
// `judgeDelivery` and `decisionRecord` against an oracle written by a separate author from
// docs/design/gate.md alone (`support/decision-oracle.ts`), and `imageOf` against its image.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { EffectiveConfig } from '@temrax/core/config';
import { decisionRecord, diffDigest, imageOf, judgeDelivery } from '../src/index.ts';
import type {
  EffectLevel,
  JudgementInput,
  Landing,
  ReceivedAcceptance,
  VerifyInput,
} from '../src/index.ts';
import { expectGate, expectImage } from './support/decision-oracle.ts';
import {
  accepted,
  configOf,
  contractDigest,
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  firstReview,
  greenVerify,
  headTree,
  images,
  landingOf,
  received,
  secondReview,
  stale,
  subject,
  verdict,
  versionOneHead,
} from './support/world.ts';

const configuration = digestOf('configuration bytes');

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
  effectLevel: EffectLevel,
): void {
  const judgement = judgeDelivery(input, config);
  const record = decisionRecord({
    judgement,
    effectLevel,
    subject: input.subject,
    inputs: { contract: input.contract.digest, configuration, diff: diffDigest(input.changed) },
  });
  const actual = JSON.parse(
    JSON.stringify({
      open: judgement.open,
      counted: judgement.counted,
      disclosures: judgement.disclosures,
      reasons: judgement.reasons,
      record,
    }),
  );
  const expected = JSON.parse(
    JSON.stringify(
      expectGate(input, config, effectLevel, { contract: input.contract.digest, configuration }),
    ),
  );
  if (!isDeepStrictEqual(actual, expected)) disagreements.push({ label, actual, expected });
}

function assertAgreement(disagreements: readonly Disagreement[], cases: number): void {
  assert.ok(cases > 100, `only ${cases} cases`);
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

const oldHead = digestOf('older head').slice(0, 40);
const oldTree = digestOf('older tree').slice(0, 40);
const changedImage = digestOf('screens image, changed');

const acceptanceSets: Readonly<Record<string, readonly ReceivedAcceptance[]>> = {
  none: [],
  screens: [accepted()],
  screensLowerCase: [accepted({ account: 'owner-one' })],
  charts: [accepted({ surfaces: [{ id: 'charts', image: images.charts }] })],
  both: [
    accepted({
      surfaces: [
        { id: 'charts', image: images.charts },
        { id: 'screens', image: images.screens },
      ],
    }),
  ],
  unlisted: [accepted({ account: 'Someone-Else' })],
  oldHead: [accepted({ head: oldHead })],
  oldTree: [accepted({ tree: oldTree })],
  oldContract: [accepted({ contract: digestOf('older contract') })],
  oldImage: [accepted({ surfaces: [{ id: 'screens', image: changedImage }] })],
  otherRepository: [accepted({ repository: 'temrax/other' })],
  allWrong: [
    accepted({
      account: 'Someone-Else',
      head: oldHead,
      surfaces: [{ id: 'screens', image: digestOf('x') }],
    }),
  ],
  goodAndBad: [accepted({ account: 'Someone-Else' }), accepted()],
  twoBad: [accepted({ account: 'Someone-Else' }), accepted({ tree: oldTree })],
  twice: [accepted(), accepted()],
};

const landings: Readonly<Record<string, Landing>> = {
  standard: landingOf(),
  screensChanged: landingOf({ screens: changedImage }),
  chartsChanged: landingOf({ charts: digestOf('charts image, changed') }),
  noImages: { headTree, images: [] },
  otherTree: { ...landingOf(), headTree: oldTree },
};

const diffs: Readonly<Record<string, readonly string[]>> = {
  sources: ['src/a.ts'],
  screenPaths: ['src/a.ts', 'ui/screen.ts'],
  screenBaseline: ['baselines/ui/home.png'],
  chartPaths: ['charts/line.ts', 'src/chart.ts'],
  chartBaseline: ['baselines/charts/line.png'],
  bothBaselines: ['baselines/charts/line.png', 'baselines/ui/home.png', 'ui/screen.ts'],
  empty: [],
};

const approverLists: Readonly<Record<string, readonly string[]>> = {
  owner: ['Owner-One'],
  none: [],
  others: ['owner-one', 'Second-Approver'],
};

test('acceptances: every set against every diff, landing, approver list and effect level', () => {
  const disagreements: Disagreement[] = [];
  let cases = 0;
  for (const [approversName, approvers] of Object.entries(approverLists)) {
    const configs = {
      observing: configOf({ approvers, gateEffect: 'observing' }),
      required: configOf({ approvers, gateEffect: 'required' }),
    };
    for (const effect of ['observing', 'required'] as const)
      for (const [diffName, changed] of Object.entries(diffs))
        for (const [landingName, landing] of Object.entries(landings))
          for (const [setName, acceptances] of Object.entries(acceptanceSets)) {
            cases += 1;
            compare(
              disagreements,
              `${approversName}/${effect}/${diffName}/${landingName}/${setName}`,
              deliveryOf({ changed, landing, acceptances }),
              configs[effect],
              effect,
            );
          }
  }
  assertAgreement(disagreements, cases);
});

const contracts = {
  authorized: contractInput(),
  unauthorized: contractInput(contractHead(), false),
  versionOne: contractInput(versionOneHead),
  missing: contractInput(null),
};

const verifies: Readonly<Record<string, VerifyInput | null>> = {
  green: greenVerify,
  missing: null,
  observing: { ...greenVerify, mode: 'observing' },
  stale: { ...greenVerify, recheck: { outcome: 'stale', reason: 'tree_mismatch' } },
  mismatch: { ...greenVerify, contract: digestOf('another contract') },
};

const unknown = { validity: { status: 'unknown' } as const };
const reviewSets = {
  both: [firstReview, secondReview],
  firstUnknown: [received(verdict(), unknown), secondReview],
  bothUnknown: [
    received(verdict(), unknown),
    received(verdict({ role: 'second-review', used: 'astra' }), unknown),
  ],
  firstStale: [received(verdict(), { validity: stale }), secondReview],
  unknownEarlierRound: [
    received(verdict({ round: 1 }), unknown),
    received(verdict({ round: 2 })),
    secondReview,
  ],
  sameFamily: [received(verdict({ used: 'fable' })), secondReview],
  nonStrict: [
    received(verdict({ readProfile: 'non-strict' }), {
      standing: { counts: true, disclosure: 'non-strict-read-review' },
    }),
    secondReview,
  ],
  none: [],
};

test('decision: contracts, verify results and review records under both effect levels', () => {
  const disagreements: Disagreement[] = [];
  let cases = 0;
  const configs = {
    observing: configOf({ gateEffect: 'observing', familyMode: 'single-family' }),
    required: configOf({ gateEffect: 'required' }),
  };
  for (const effect of ['observing', 'required'] as const)
    for (const [contractName, contract] of Object.entries(contracts))
      for (const [verifyName, verify] of Object.entries(verifies))
        for (const [reviewName, verdicts] of Object.entries(reviewSets))
          for (const [diffName, changed] of Object.entries({
            sources: diffs.sources!,
            screenPaths: diffs.screenPaths!,
            empty: diffs.empty!,
          }))
            for (const acceptances of [[], [accepted()]]) {
              cases += 1;
              compare(
                disagreements,
                `${effect}/${contractName}/${verifyName}/${reviewName}/${diffName}/${acceptances.length}`,
                deliveryOf({ contract, verify, verdicts, changed, acceptances }),
                configs[effect],
                effect,
              );
            }
  assertAgreement(disagreements, cases);
  assert.equal(contractDigest, contracts.authorized.digest);
  assert.equal(subject.repository, 'temrax/demo');
});

test('image: every listing and baseline against the oracle', () => {
  const object = (seed: string) => digestOf(seed).slice(0, 40);
  const listings: Readonly<
    Record<string, readonly { path: string; mode: string; object: string }[]>
  > = {
    empty: [],
    files: [
      { path: 'baselines', mode: '040000', object: object('t1') },
      { path: 'baselines/ui', mode: '040000', object: object('t2') },
      { path: 'baselines/ui/b.png', mode: '100644', object: object('b') },
      { path: 'baselines/ui/a.png', mode: '100755', object: object('a') },
      { path: 'baselines/ui-old.png', mode: '100644', object: object('old') },
      { path: 'src/a.ts', mode: '100644', object: object('src') },
    ],
    special: [
      { path: 'baselines/ui/link', mode: '120000', object: object('link') },
      { path: 'baselines/ui/module', mode: '160000', object: object('module') },
      { path: 'baselines/ui/a-b.png', mode: '100644', object: object('ab') },
      { path: 'baselines/ui/a/b.png', mode: '100644', object: object('a/b') },
      { path: 'baselines/ui/é.png', mode: '100644', object: object('e') },
    ],
  };
  const baselines: readonly (readonly string[])[] = [
    ['baselines/ui/'],
    ['baselines/'],
    ['baselines/ui'],
    ['baselines/ui/a.png'],
    ['baselines/ui/a.png', 'src/'],
    ['missing/'],
  ];
  let cases = 0;
  for (const [name, entries] of Object.entries(listings))
    for (const baseline of baselines) {
      cases += 1;
      assert.equal(
        imageOf(entries, baseline),
        expectImage(entries, baseline),
        `${name} with ${baseline.join(', ')}`,
      );
      // The order Git lists entries in changes nothing.
      assert.equal(imageOf([...entries].reverse(), baseline), expectImage(entries, baseline));
    }
  assert.equal(cases, 18);
});
