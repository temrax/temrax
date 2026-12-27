// The gate's judgement (claims 1, 5 and 6; REQ-GATE-002, -003, -006, -007, -016): a hand-written
// truth table over the required set and the received records, each row with the reasons it must
// give, beside the all-valid twin that opens the gate.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import type { EffectiveConfig } from '@temrax/core/config';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import * as gate from '../src/index.ts';
import { deriveRequired, judgeDelivery, reasonCodes } from '../src/index.ts';
import type { GateReason, Judgement, JudgementInput, ReasonCode } from '../src/index.ts';
import {
  configOf,
  contractDigest,
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  firstReview,
  greenVerify,
  received,
  reviewsFor,
  roleResult,
  secondReview,
  stale,
  verdict,
  versionOneHead,
  standard,
} from './support/world.ts';

type Expected = readonly [ReasonCode, string | null, string | null, string | null][];

const reasonsOf = (judgement: Judgement) =>
  judgement.reasons.map((entry) => [entry.code, entry.role, entry.surface, entry.record]);

function assertJudgement(
  input: JudgementInput,
  config: EffectiveConfig,
  expected: Expected,
): Judgement {
  const judgement = judgeDelivery(input, config);
  assert.deepEqual(reasonsOf(judgement), expected);
  assert.equal(judgement.open, expected.length === 0);
  // The required set never depends on what was received.
  const usable = input.contract.authorized ? input.contract.head : null;
  assert.deepEqual(
    judgement.required,
    deriveRequired({ contract: usable, config, changed: input.changed }),
  );
  return judgement;
}

const config = configOf();
const first = firstReview.digest;
const second = secondReview.digest;

test('the all-valid delivery opens the gate and counts both verdicts', () => {
  const judgement = assertJudgement(deliveryOf(), config, []);
  assert.deepEqual(judgement.required.assignments, [
    { role: 'review', paths: true, tags: [] },
    { role: 'second-review', paths: false, tags: ['security'] },
  ]);
  assert.deepEqual(judgement.counted, {
    verdicts: [first, second].sort(),
    results: [],
    acceptances: [],
  });
  assert.equal(judgement.verify, greenVerify.digest);
  assert.deepEqual(judgement.disclosures, []);
});

interface Row {
  readonly name: string;
  readonly input: Partial<JudgementInput>;
  readonly config?: EffectiveConfig;
  readonly expected: Expected;
}

const changesRequested = received(verdict({ line: 'VERDICT: REQUEST_CHANGES' }));
const sameFamily = received(verdict({ used: 'fable' }));
const nonStrict = received(verdict({ readProfile: 'non-strict' }), {
  standing: { counts: false, reason: 'non_strict_unaccepted' },
});
const nonStrictAllowed = received(verdict({ readProfile: 'non-strict' }), {
  standing: { counts: true, disclosure: 'non-strict-read-review' },
});
const staleFirst = received(verdict(), { validity: stale });
const secondOnFirstModel = received(verdict({ role: 'second-review', used: 'sol' }));
const otherPullRequest = received(verdict({ pullRequest: 8 }));
const otherRepository = received(verdict({ repository: 'temrax/other' }));
const misspeltAuthor = received(
  verdict({ authors: [{ kind: 'author', family: 'claud', model: 'claude-opus-5-5' }] }),
);
const omittedFile = received(
  verdict({ omissions: [{ item: 'candidate:src/a.ts', reason: 'excluded' }] }),
);
const omittedFolder = received(
  verdict({ omissions: [{ item: 'base:src/', reason: 'unreadable' }] }),
);
const omittedElsewhere = received(
  verdict({ omissions: [{ item: 'candidate:vendor/', reason: 'excluded' }] }),
);

const rows: readonly Row[] = [
  {
    name: 'a missing first review; the second review then has no first review',
    input: { verdicts: [secondReview] },
    expected: [
      ['assignment_missing', 'review', null, null],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'a stale first review',
    input: { verdicts: [staleFirst, secondReview] },
    expected: [
      ['first_review_missing', 'second-review', null, second],
      ['record_stale', 'review', null, staleFirst.digest],
    ],
  },
  {
    name: 'a request for changes',
    input: { verdicts: [changesRequested, secondReview] },
    expected: [
      ['changes_requested', 'review', null, changesRequested.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'a reviewer from the author family without the single-family mode',
    input: { verdicts: [sameFamily, secondReview] },
    expected: [
      ['family_ineligible', 'review', null, sameFamily.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'a misspelt author family never passes as another family',
    input: { verdicts: [misspeltAuthor, secondReview] },
    expected: [
      ['family_ineligible', 'review', null, misspeltAuthor.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'a non-strict review without the allowance',
    input: { verdicts: [nonStrict, secondReview] },
    expected: [
      ['first_review_missing', 'second-review', null, second],
      ['non_strict_review', 'review', null, nonStrict.digest],
    ],
  },
  {
    name: 'a second review on the first review model',
    input: { verdicts: [firstReview, secondOnFirstModel] },
    expected: [['family_ineligible', 'second-review', null, secondOnFirstModel.digest]],
  },
  {
    name: 'a missing second review for a risk tag',
    input: { verdicts: [firstReview] },
    expected: [['assignment_missing', 'second-review', null, null]],
  },
  {
    name: 'a review bound to another pull request or repository',
    input: { verdicts: [otherPullRequest, secondReview] },
    expected: [
      ['binding_mismatch', 'review', null, otherPullRequest.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'a review bound to another repository',
    input: { verdicts: [otherRepository, secondReview] },
    expected: [
      ['binding_mismatch', 'review', null, otherRepository.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'an omitted mandatory file',
    input: { verdicts: [omittedFile, secondReview] },
    expected: [
      ['content_omitted', 'review', null, omittedFile.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'an omitted folder above a changed path',
    input: { verdicts: [omittedFolder, secondReview] },
    expected: [
      ['content_omitted', 'review', null, omittedFolder.digest],
      ['first_review_missing', 'second-review', null, second],
    ],
  },
  {
    name: 'no green record',
    input: { verify: null },
    expected: [['verify_missing', null, null, null]],
  },
  {
    name: 'a green record of an observing run (gateValid null)',
    input: { verify: { ...greenVerify, mode: 'observing' } },
    expected: [['verify_observing', null, null, greenVerify.digest]],
  },
  {
    name: 'a green record whose recheck on the merge commit does not hold',
    input: { verify: { ...greenVerify, recheck: { outcome: 'stale', reason: 'test_impact' } } },
    expected: [['verify_stale', null, null, greenVerify.digest]],
  },
  {
    name: 'a green record bound to another contract',
    input: { verify: { ...greenVerify, contract: digestOf('other contract') } },
    expected: [['verify_contract_mismatch', null, null, greenVerify.digest]],
  },
  {
    name: 'a version-1 contract head: unknown state, and no risk tag applies',
    input: { contract: contractInput(versionOneHead) },
    expected: [['contract_unknown', null, null, contractDigest]],
  },
  {
    name: 'no readable contract head',
    input: { contract: contractInput(null) },
    expected: [['contract_unknown', null, null, contractDigest]],
  },
  {
    name: 'a contract head the store does not authorize',
    input: { contract: contractInput(contractHead(), false) },
    expected: [['contract_unauthorized', null, null, contractDigest]],
  },
  {
    name: 'a base configuration before version 5',
    input: {},
    config: configOf({ version: 4 }),
    expected: [['gate_unconfigured', null, null, null]],
  },
  {
    name: 'an owner surface whose paths change',
    input: { changed: ['src/a.ts', 'ui/screen.ts'] },
    expected: [['acceptance_missing', null, 'screens', null]],
  },
  {
    name: 'a regression surface whose accepted image changes',
    input: {
      changed: ['baselines/charts/line.png', 'src/a.ts'],
      verdicts: reviewsFor(['baselines/charts/line.png', 'src/a.ts']),
    },
    expected: [['acceptance_missing', null, 'charts', null]],
  },
];

for (const row of rows)
  test(`blocked: ${row.name}`, () => {
    const judgement = assertJudgement(deliveryOf(row.input), row.config ?? config, row.expected);
    assert.ok(judgement.counted.verdicts.every((digest) => digest !== null));
  });

test('a round-two approval cannot cover a hidden needed path, while its plain twin counts', () => {
  const contract = contractInput(contractHead({ risks: [] }));
  const name = 'sk-' + 'abcdefghijklmnop';
  const hidden = [
    { path: `src/${name}.ts`, item: 'candidate:src/[secret-like name aff526ad166da804]' },
    { path: `src/${name}/x.ts`, item: 'candidate:src/[secret-like name 8e93bcd296f957e2]/' },
  ];
  for (const [index, { path, item }] of hidden.entries()) {
    const approval = received(verdict({ round: 2, omissions: [{ item, reason: 'redacted' }] }));
    const changed = ['src/a.ts', path];
    const delivery = deliveryOf({ changed, contract, verdicts: [firstReview, approval] });
    assertJudgement(delivery, config, [['content_omitted', 'review', null, approval.digest]]);
    assert.deepEqual(judgeDelivery(delivery, config).counted.verdicts, []);

    // A record that drops the path without even listing an omission must also close.
    const unlisted = received(verdict({ round: 2, job: `unlisted-${index}` }));
    assertJudgement(deliveryOf({ changed, contract, verdicts: [firstReview, unlisted] }), config, [
      ['content_omitted', 'review', null, unlisted.digest],
    ]);

    const twin = assertJudgement(
      deliveryOf({ changed: ['src/a.ts'], contract, verdicts: [firstReview, approval] }),
      config,
      [],
    );
    assert.deepEqual(twin.counted.verdicts, [approval.digest]);
  }
});

test('a role needed by a risk tag needs every changed path, also outside any path class', () => {
  // `qa` needs only `tests/`; the tagged second review needs `src/b.ts` too.
  const omitting = (item: string) =>
    received(
      verdict({ role: 'second-review', used: 'astra', omissions: [{ item, reason: 'redacted' }] }),
    );
  const omitted = omitting('candidate:src/b.ts');
  assertJudgement(deliveryOf({ verdicts: [firstReview, omitted] }), config, [
    ['content_omitted', 'second-review', null, omitted.digest],
  ]);
  assertJudgement(
    deliveryOf({ verdicts: [firstReview, omitting('candidate:docs/b.md')] }),
    config,
    [],
  );
  // A path class alone needs only its covered paths.
  const qaOmitting = received({
    ...roleResult({ omissions: [{ item: 'candidate:src/b.ts', reason: 'excluded' }] }),
  });
  assertJudgement(
    deliveryOf({ changed: ['src/b.ts', 'tests/e2e.ts'], results: [qaOmitting] }),
    config,
    [],
  );
  const qaOmittingTests = received(
    roleResult({ omissions: [{ item: 'candidate:tests/', reason: 'excluded' }] }),
  );
  assertJudgement(
    deliveryOf({ changed: ['src/b.ts', 'tests/e2e.ts'], results: [qaOmittingTests] }),
    config,
    [['content_omitted', 'qa', null, qaOmittingTests.digest]],
  );
});

test('the twins: a change elsewhere, an omission outside the needed paths, a regression path', () => {
  assertJudgement(deliveryOf({ verdicts: [omittedElsewhere, secondReview] }), config, []);
  // A regression surface's own paths are verify's (its criterion), not an acceptance.
  assertJudgement(
    deliveryOf({
      changed: ['charts/line.ts', 'src/chart.ts'],
      verdicts: reviewsFor(['charts/line.ts', 'src/chart.ts']),
    }),
    config,
    [],
  );
});

test('a risk tag with and without its second assignment', () => {
  const untagged = contractInput(contractHead({ risks: ['performance'] }));
  const judgement = assertJudgement(
    deliveryOf({ contract: untagged, verdicts: [firstReview] }),
    config,
    [],
  );
  assert.deepEqual(judgement.required.assignments, [{ role: 'review', paths: true, tags: [] }]);
  // The tag needs the role only while the configuration lists it.
  assertJudgement(
    deliveryOf({ verdicts: [firstReview] }),
    configOf({ second: { role: 'second-review', tags: [] } }),
    [],
  );
  assertJudgement(deliveryOf({ verdicts: [firstReview] }), config, [
    ['assignment_missing', 'second-review', null, null],
  ]);
});

test('the explicit single-family mode counts a same-family review and discloses it', () => {
  const judgement = assertJudgement(
    deliveryOf({ verdicts: [sameFamily, secondReview] }),
    configOf({ familyMode: 'single-family' }),
    [],
  );
  assert.deepEqual(judgement.disclosures, ['same-family-review']);
  assert.ok(judgement.counted.verdicts.includes(sameFamily.digest));
});

test('a non-strict review counts only with its standing, and is disclosed', () => {
  const judgement = assertJudgement(
    deliveryOf({ verdicts: [nonStrictAllowed, secondReview] }),
    configOf({ acceptNonStrict: true }),
    [],
  );
  assert.deepEqual(judgement.disclosures, ['non-strict-read-review']);
});

const qaChange = ['src/a.ts', 'tests/e2e.ts'];
const qa = (state: 'finished' | 'owner_needed' | 'blocked') => received(roleResult({ state }));

test('QA by domain state: a technically finished job with a blocked domain result blocks', () => {
  assertJudgement(deliveryOf({ changed: qaChange, results: [qa('finished')] }), config, []);
  assertJudgement(deliveryOf({ changed: qaChange, results: [qa('blocked')] }), config, [
    ['result_blocked', 'qa', null, qa('blocked').digest],
  ]);
  assertJudgement(deliveryOf({ changed: qaChange, results: [qa('owner_needed')] }), config, [
    ['result_owner_needed', 'qa', null, qa('owner_needed').digest],
  ]);
  assertJudgement(deliveryOf({ changed: qaChange }), config, [
    ['assignment_missing', 'qa', null, null],
  ]);
});

test('an unknown domain state or verdict line blocks with a reason', () => {
  const state = { ...roleResult(), state: 'paused' } as unknown as RoleResult;
  const result = received(state);
  assertJudgement(deliveryOf({ changed: qaChange, results: [result] }), config, [
    ['state_unknown', 'qa', null, result.digest],
  ]);
  const line = { ...verdict(), verdictLine: 'VERDICT: LGTM' } as unknown as Verdict;
  const review = received(line);
  assertJudgement(deliveryOf({ verdicts: [review, secondReview] }), config, [
    ['first_review_missing', 'second-review', null, second],
    ['state_unknown', 'review', null, review.digest],
  ]);
});

test('the highest round decides and an earlier round never revives', () => {
  const approve = received(verdict({ round: 1 }));
  const requestChanges = received(verdict({ round: 2, line: 'VERDICT: REQUEST_CHANGES' }));
  assertJudgement(deliveryOf({ verdicts: [approve, requestChanges, secondReview] }), config, [
    ['changes_requested', 'review', null, requestChanges.digest],
    ['first_review_missing', 'second-review', null, second],
  ]);
  const staleRound2 = received(verdict({ round: 2 }), { validity: stale });
  assertJudgement(deliveryOf({ verdicts: [approve, staleRound2, secondReview] }), config, [
    ['first_review_missing', 'second-review', null, second],
    ['record_stale', 'review', null, staleRound2.digest],
  ]);
  const requestedFirst = received(verdict({ round: 1, line: 'VERDICT: REQUEST_CHANGES' }));
  const approvedLater = received(verdict({ round: 2 }));
  const judgement = assertJudgement(
    deliveryOf({ verdicts: [requestedFirst, approvedLater, secondReview] }),
    config,
    [],
  );
  assert.deepEqual(judgement.counted.verdicts, [approvedLater.digest, second].sort());
});

test('records sharing a round conflict, and one role never mixes verdicts and results', () => {
  const one = received(verdict({ job: 'job-a' }));
  const other = received(verdict({ job: 'job-b' }));
  const [low, high] = [one.digest, other.digest].sort();
  assertJudgement(deliveryOf({ verdicts: [one, other, secondReview] }), config, [
    ['first_review_missing', 'second-review', null, second],
    ['round_conflict', 'review', null, low!],
    ['round_conflict', 'review', null, high!],
  ]);
  const asResult = received(roleResult({ role: 'review', used: 'sol', operation: 'role' }));
  assertJudgement(deliveryOf({ results: [asResult] }), config, [
    ['first_review_missing', 'second-review', null, second],
    ['kinds_mixed', 'review', null, null],
  ]);
  // The same record received twice is one record.
  assertJudgement(deliveryOf({ verdicts: [firstReview, firstReview, secondReview] }), config, []);
});

test('a role without a family policy cannot be satisfied by a verdict', () => {
  const noPolicy = configOf({ policies: { 'second-review': 'other-model', qa: 'any' } });
  assertJudgement(deliveryOf({ verdicts: [firstReview] }), noPolicy, [
    ['assignment_missing', 'second-review', null, null],
    ['role_unconfigured', 'review', null, first],
  ]);
});

test('a verdict counts by the list of its author, whatever changes in the others', () => {
  const judge = (own: string[], others = ['fable'], general: ('fable' | 'sol')[] = ['fable']) =>
    configOf({
      version: 10,
      assignments: { ...standard.assignments, review: general },
      second: { role: 'second-review', tags: [] },
      writtenBy: [
        { role: 'review', family: 'claude', profiles: own },
        { role: 'review', family: 'gpt', profiles: others },
        { role: 'review', model: 'claude-fable-5-2', profiles: others },
      ],
    });
  const delivery = deliveryOf({ verdicts: [firstReview] });
  // The general list does not name the reviewer. The list of the author does.
  assertJudgement(delivery, judge(['sol']), []);
  assertJudgement(delivery, judge(['astra', 'sol'], ['opus']), []);
  for (const general of [['fable'], ['sol', 'fable']] as ('fable' | 'sol')[][])
    assertJudgement(delivery, judge(['astra'], ['fable'], general), [
      ['family_ineligible', 'review', null, first],
    ]);
});

test('a received record outside the required set changes nothing', () => {
  const outside = [
    received(verdict({ role: 'docs', line: 'VERDICT: REQUEST_CHANGES' }), { validity: stale }),
    received(roleResult({ role: 'audit', state: 'blocked' })),
  ];
  const results = outside.slice(1) as ReturnType<typeof received<RoleResult>>[];
  const verdicts = [firstReview, secondReview, outside[0] as ReturnType<typeof received<Verdict>>];
  const judgement = assertJudgement(deliveryOf({ verdicts, results }), config, []);
  assert.deepEqual(judgement, judgeDelivery(deliveryOf(), config));
  // QA results outside a QA change are outside the set too.
  assertJudgement(deliveryOf({ results: [qa('blocked')] }), config, []);
});

test('the required set comes only from contract, configuration and diff', () => {
  const required = deriveRequired({ contract: contractHead(), config, changed: qaChange });
  for (const verdicts of [[], [firstReview], [firstReview, secondReview]])
    for (const results of [[], [qa('finished')], [qa('blocked')]])
      assert.deepEqual(
        judgeDelivery(deliveryOf({ changed: qaChange, verdicts, results }), config).required,
        required,
      );
});

test('no force switch exists', () => {
  // The package exports these functions and the code and kind lists; none of them skips a check.
  assert.deepEqual(Object.keys(gate).sort(), [
    'QUEUE_GATE_COMPONENT',
    'QueueRunSeamRefusal',
    'ValidityFailureError',
    'admitVerifyRun',
    'checkGrowth',
    'checkPublishedRecords',
    'classifyChange',
    'decisionRecord',
    'deriveRequired',
    'diffDigest',
    'imageOf',
    'judgeAcceptances',
    'judgeDelivery',
    'judgeGate',
    'judgePreliminary',
    'judgeQueueRun',
    'judgeServerVerify',
    'judgeVerifyRun',
    'planArtifactName',
    'preliminaryAnswer',
    'publishedKinds',
    'publishedRefs',
    'qaBaseMoved',
    'qaResults',
    'queueGateStage',
    'queueRunReads',
    'queueSubjectWith',
    'reasonClass',
    'reasonClasses',
    'reasonCodes',
    'recordTipsOf',
    'recordValidity',
    'refCollisions',
    'renderGateReport',
    'resolveQueueSubject',
    'reviewContent',
    'snapshotRefs',
    'surfaceImages',
    'verifyArtifactName',
    'verifyInputOf',
    'writeAcceptance',
    'writeContractChoice',
  ]);
  // Unknown input keys are never read.
  const blocked = deliveryOf({ verify: null });
  const forced = {
    ...blocked,
    force: true,
    bypass: true,
    override: true,
    skip: ['verify'],
    admin: true,
  } as JudgementInput;
  assert.deepEqual(judgeDelivery(forced, config), judgeDelivery(blocked, config));
  assert.equal(judgeDelivery(forced, config).open, false);
  // The configuration has no such key: its exact reader refuses one.
  for (const section of [
    { mergeGovernance: { gate: { effectLevel: 'required', force: true } } },
    { mergeGovernance: { bypass: true } },
    { review: { skipGate: true } },
  ])
    assert.throws(
      () => parseConfig(JSON.stringify({ schemaVersion: 5, ...section })),
      (error: Error & { code?: string }) => error.code === 'invalid_document',
    );
});

test('reasons are unique and sorted, with codes of the gate only', () => {
  const judgement = judgeDelivery(
    deliveryOf({
      verify: null,
      contract: contractInput(contractHead(), false),
      changed: ['baselines/charts/x.png', 'tests/e2e.ts', 'ui/a.ts'],
      verdicts: [staleFirst],
    }),
    config,
  );
  const keys = judgement.reasons.map((entry) =>
    JSON.stringify([entry.code, entry.role, entry.surface, entry.record]),
  );
  assert.equal(new Set(keys).size, keys.length);
  const codes = judgement.reasons.map((entry: GateReason) => entry.code);
  assert.deepEqual(codes, [...codes].sort());
  for (const code of codes) assert.match(code, /^[a-z][a-z0-9_]{0,63}$/u);
  assert.ok(codes.every((code) => (reasonCodes as readonly string[]).includes(code)));
  assert.equal(reasonCodes.length, 27);
  assert.deepEqual([...reasonCodes], [...reasonCodes].sort());
});

test('a base configuration of version 6 opens the gate as version 5 does; version 4 is unconfigured', () => {
  assertJudgement(deliveryOf(), configOf({ version: 6 }), []);
  assertJudgement(deliveryOf(), configOf({ version: 4 }), [
    ['gate_unconfigured', null, null, null],
  ]);
});

test('only the latest applicable QA result satisfies a QA assignment', () => {
  const required = configOf({
    version: 8,
    policies: { review: 'other-family', 'second-review': 'other-model', qa: 'any' },
    extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
  });
  const check = (results: JudgementInput['results'], expected: Expected) =>
    assertJudgement(deliveryOf({ changed: ['src/a.ts'], results }), required, expected);
  const pass = qa('finished'),
    blocked = qa('blocked'),
    owner = qa('owner_needed');
  const laterBlock = received(roleResult({ round: 2, state: 'blocked' }));
  const laterPass = received(roleResult({ round: 2, state: 'finished' }));
  check([pass], []);
  check([], [['assignment_missing', 'qa', null, null]]);
  check([received(roleResult(), { validity: stale })], [['record_stale', 'qa', null, pass.digest]]);
  check([blocked], [['result_blocked', 'qa', null, blocked.digest]]);
  check([owner], [['result_owner_needed', 'qa', null, owner.digest]]);
  const [low, high] = [pass.digest, blocked.digest].sort();
  for (const tied of [
    [pass, blocked],
    [blocked, pass],
  ])
    check(tied, [
      ['round_conflict', 'qa', null, low!],
      ['round_conflict', 'qa', null, high!],
    ]);
  check([pass, pass], []);
  check([laterBlock, pass], [['result_blocked', 'qa', null, laterBlock.digest]]);
  check([blocked, laterPass], []);
  check([pass, { ...laterBlock, validity: stale }], []);
  const laterUnknown = received(roleResult({ round: 2, state: 'finished' }), {
    validity: { status: 'unknown' },
  });
  const unknown = check(
    [pass, laterUnknown],
    [['validity_unknown', 'qa', null, laterUnknown.digest]],
  );
  assert.deepEqual(unknown.counted.results, []);
  check([received(roleResult({ operation: 'role' }))], [['assignment_missing', 'qa', null, null]]);
});

test('refCollisions catches an observation namespace that collides with a governance ref', () => {
  const colliding = configOf({
    version: 5,
    extra: { observation: { namespace: 'verdicts' } },
  });
  const separate = configOf({
    version: 5,
    extra: { observation: { namespace: 'observations' } },
  });
  assert.deepEqual(gate.refCollisions(colliding), ['verdict']);
  assert.deepEqual(gate.refCollisions(separate), []);
});
