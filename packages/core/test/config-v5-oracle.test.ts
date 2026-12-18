// Counter-test for configuration version 5. Every expected outcome below comes only from
// docs/design/config-v5-contract-head-v2.md ("Configuration version 5", its field table,
// "Effect levels" and "Presets and the team refusal"); the implementation was not read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigRefusal as LayerRefusal, parseConfig } from '@temrax/schema/config';
import {
  ConfigRefusal,
  mergeGovernanceSettings,
  operationSettings,
  resolveConfig,
  reviewSettings,
} from '@temrax/core/config';
import teamProject from './fixtures/team-project.json' with { type: 'json' };

const json = JSON.stringify;
const layer = (sections: Record<string, unknown>, version = 5): string =>
  json({ schemaVersion: version, ...sections });
const review = (fields: Record<string, unknown>) => layer({ review: fields });
const governance = (fields: Record<string, unknown>) => layer({ mergeGovernance: fields });
const git = (fields: Record<string, unknown>, namespace?: string) =>
  layer({
    ...(namespace === undefined ? {} : { observation: { namespace } }),
    evidence: { git: fields },
  });

// The defaults column of the note's table.
const operationDefaults = { mode: 'single-user' };
const reviewDefaults = {
  familyPolicy: [],
  familyMode: 'cross-family',
  required: [],
  rounds: 2,
  shortCheck: true,
  fixLevels: ['blocker', 'major'],
  second: { role: 'second-review', tags: [] },
  acceptNonStrict: false,
};
const mergeGovernanceDefaults = {
  approvers: [],
  gate: { effectLevel: 'observing' },
  verdict: { effectLevel: 'observing' },
};
const defaultContractRef = 'refs/temrax/contracts';

type Expectation = 'accept' | 'invalid_document' | 'unsupported_version';
type LayerCase = [name: string, text: string, expected: Expectation];

const layerCases: LayerCase[] = [
  // operation.mode
  ['operation.mode single-user', layer({ operation: { mode: 'single-user' } }), 'accept'],
  [
    'operation.mode team alone (no level stated observing)',
    layer({ operation: { mode: 'team' } }),
    'accept',
  ],
  ['operation.mode Team', layer({ operation: { mode: 'Team' } }), 'invalid_document'],
  ['operation.mode solo', layer({ operation: { mode: 'solo' } }), 'invalid_document'],
  ['operation.mode null', layer({ operation: { mode: null } }), 'invalid_document'],
  ['operation with an unknown field', layer({ operation: { lanes: 2 } }), 'invalid_document'],
  // review.familyPolicy
  [
    'familyPolicy other-family',
    review({ familyPolicy: [{ role: 'reviewer', policy: 'other-family' }] }),
    'accept',
  ],
  [
    'familyPolicy other-model',
    review({ familyPolicy: [{ role: 'reviewer', policy: 'other-model' }] }),
    'accept',
  ],
  ['familyPolicy any', review({ familyPolicy: [{ role: 'reviewer', policy: 'any' }] }), 'accept'],
  ['familyPolicy empty', review({ familyPolicy: [] }), 'accept'],
  [
    'familyPolicy two distinct roles',
    review({
      familyPolicy: [
        { role: 'reviewer', policy: 'other-family' },
        { role: 'second-review', policy: 'other-model' },
      ],
    }),
    'accept',
  ],
  [
    'familyPolicy same-family',
    review({ familyPolicy: [{ role: 'reviewer', policy: 'same-family' }] }),
    'invalid_document',
  ],
  [
    'familyPolicy with a repeated role',
    review({
      familyPolicy: [
        { role: 'reviewer', policy: 'other-family' },
        { role: 'reviewer', policy: 'any' },
      ],
    }),
    'invalid_document',
  ],
  [
    'familyPolicy entry without a policy',
    review({ familyPolicy: [{ role: 'reviewer' }] }),
    'invalid_document',
  ],
  // review.familyMode
  ['familyMode cross-family', review({ familyMode: 'cross-family' }), 'accept'],
  ['familyMode single-family', review({ familyMode: 'single-family' }), 'accept'],
  ['familyMode same-family', review({ familyMode: 'same-family' }), 'invalid_document'],
  // review.required
  [
    'required with repository',
    review({ required: [{ role: 'reviewer', paths: 'repository' }] }),
    'accept',
  ],
  [
    'required with sorted unique prefixes',
    review({ required: [{ role: 'reviewer', paths: ['docs/', 'packages/core/'] }] }),
    'accept',
  ],
  [
    'required with unsorted prefixes',
    review({ required: [{ role: 'reviewer', paths: ['packages/core/', 'docs/'] }] }),
    'invalid_document',
  ],
  [
    'required with a repeated prefix',
    review({ required: [{ role: 'reviewer', paths: ['docs/', 'docs/'] }] }),
    'invalid_document',
  ],
  [
    'required with a repeated role',
    review({
      required: [
        { role: 'reviewer', paths: 'repository' },
        { role: 'reviewer', paths: ['docs/'] },
      ],
    }),
    'invalid_document',
  ],
  [
    'required with Repository',
    review({ required: [{ role: 'reviewer', paths: 'Repository' }] }),
    'invalid_document',
  ],
  [
    'required with all',
    review({ required: [{ role: 'reviewer', paths: 'all' }] }),
    'invalid_document',
  ],
  // review.rounds
  ['rounds 1', review({ rounds: 1 }), 'accept'],
  ['rounds 10', review({ rounds: 10 }), 'accept'],
  ['rounds 0', review({ rounds: 0 }), 'invalid_document'],
  ['rounds 11', review({ rounds: 11 }), 'invalid_document'],
  ['rounds 2.5', review({ rounds: 2.5 }), 'invalid_document'],
  ['rounds "2"', review({ rounds: '2' }), 'invalid_document'],
  // review.shortCheck
  ['shortCheck false', review({ shortCheck: false }), 'accept'],
  ['shortCheck "false"', review({ shortCheck: 'false' }), 'invalid_document'],
  // review.fixLevels
  ['fixLevels blocker', review({ fixLevels: ['blocker'] }), 'accept'],
  ['fixLevels all three', review({ fixLevels: ['blocker', 'major', 'minor'] }), 'accept'],
  // The note asks unique and non-empty, not sorted.
  ['fixLevels in another order', review({ fixLevels: ['major', 'blocker'] }), 'accept'],
  ['fixLevels empty', review({ fixLevels: [] }), 'invalid_document'],
  ['fixLevels repeated', review({ fixLevels: ['major', 'major'] }), 'invalid_document'],
  ['fixLevels critical', review({ fixLevels: ['critical'] }), 'invalid_document'],
  // review.second
  ['second as the default', review({ second: { role: 'second-review', tags: [] } }), 'accept'],
  [
    'second with tags',
    review({ second: { role: 'security-review', tags: ['toy-auth', 'toy-risk'] } }),
    'accept',
  ],
  // The note asks unique tags, not sorted ones.
  [
    'second with tags in another order',
    review({ second: { role: 'security-review', tags: ['toy-risk', 'toy-auth'] } }),
    'accept',
  ],
  [
    'second with a repeated tag',
    review({ second: { role: 'security-review', tags: ['toy-risk', 'toy-risk'] } }),
    'invalid_document',
  ],
  [
    'second with tags as a string',
    review({ second: { role: 'security-review', tags: 'toy-risk' } }),
    'invalid_document',
  ],
  // review.acceptNonStrict
  ['acceptNonStrict true', review({ acceptNonStrict: true }), 'accept'],
  ['acceptNonStrict "yes"', review({ acceptNonStrict: 'yes' }), 'invalid_document'],
  ['review with an unknown field', review({ quorum: 2 }), 'invalid_document'],
  // mergeGovernance.approvers
  ['approvers one account', governance({ approvers: ['toy-owner'] }), 'accept'],
  [
    'approvers with dot and underscore',
    governance({ approvers: ['toy-owner', 'toy.second_1'] }),
    'accept',
  ],
  ['approvers starting with a digit', governance({ approvers: ['9toy'] }), 'accept'],
  ['approvers of 100 characters', governance({ approvers: ['a' + 'b'.repeat(99)] }), 'accept'],
  [
    'approvers of 101 characters',
    governance({ approvers: ['a' + 'b'.repeat(100)] }),
    'invalid_document',
  ],
  ['approvers repeated', governance({ approvers: ['toy-owner', 'toy-owner'] }), 'invalid_document'],
  [
    'approvers repeated in another case',
    governance({ approvers: ['Toy-Owner', 'toy-owner'] }),
    'invalid_document',
  ],
  ['approvers starting with a hyphen', governance({ approvers: ['-toy'] }), 'invalid_document'],
  [
    'approvers starting with an underscore',
    governance({ approvers: ['_toy'] }),
    'invalid_document',
  ],
  ['approvers with a space', governance({ approvers: ['toy owner'] }), 'invalid_document'],
  ['approvers with an at sign', governance({ approvers: ['toy@owner'] }), 'invalid_document'],
  ['approvers empty name', governance({ approvers: [''] }), 'invalid_document'],
  // mergeGovernance effect levels
  ['gate required', governance({ gate: { effectLevel: 'required' } }), 'accept'],
  ['gate observing', governance({ gate: { effectLevel: 'observing' } }), 'accept'],
  ['gate blocking', governance({ gate: { effectLevel: 'blocking' } }), 'invalid_document'],
  ['verdict required', governance({ verdict: { effectLevel: 'required' } }), 'accept'],
  ['verdict Required', governance({ verdict: { effectLevel: 'Required' } }), 'invalid_document'],
  ['mergeGovernance with an unknown field', governance({ owners: [] }), 'invalid_document'],
  // evidence.git.contractRef
  ['contractRef default', git({ contractRef: defaultContractRef }), 'accept'],
  ['contractRef elsewhere', git({ contractRef: 'refs/toy/contracts' }), 'accept'],
  [
    'contractRef under refs/heads',
    git({ contractRef: 'refs/heads/contracts' }),
    'invalid_document',
  ],
  ['contractRef ending in .lock', git({ contractRef: 'refs/toy/x.lock' }), 'invalid_document'],
  ['contractRef empty', git({ contractRef: '' }), 'invalid_document'],
  ['contractRef without refs/', git({ contractRef: 'contracts' }), 'invalid_document'],
  // contractRef never equals or contains the approval ref, the marker ref or the observation root.
  [
    'contractRef equal to the approval ref',
    git({ contractRef: 'refs/toy/shared', approvalRef: 'refs/toy/shared' }),
    'invalid_document',
  ],
  [
    'contractRef containing the approval ref',
    git({ contractRef: 'refs/toy', approvalRef: 'refs/toy/approvals' }),
    'invalid_document',
  ],
  [
    'contractRef below the approval ref',
    git({ contractRef: 'refs/toy/approvals/contracts', approvalRef: 'refs/toy/approvals' }),
    'invalid_document',
  ],
  [
    'contractRef equal to the marker ref',
    git({ contractRef: 'refs/toy/shared', markerRef: 'refs/toy/shared' }),
    'invalid_document',
  ],
  [
    'contractRef containing the marker ref',
    git({ contractRef: 'refs/toy', markerRef: 'refs/toy/marker' }),
    'invalid_document',
  ],
  [
    'contractRef equal to the observation root',
    git({ contractRef: 'refs/temrax/toy-obs' }, 'toy-obs'),
    'invalid_document',
  ],
  [
    'contractRef containing the observation root',
    git({ contractRef: 'refs/temrax' }, 'toy-obs'),
    'invalid_document',
  ],
  [
    'contractRef below the observation root',
    git({ contractRef: 'refs/temrax/toy-obs/contracts' }, 'toy-obs'),
    'invalid_document',
  ],
  [
    'contractRef apart from approval ref, marker ref and observation root',
    git(
      {
        contractRef: 'refs/toy/contracts',
        approvalRef: 'refs/toy/approvals',
        markerRef: 'refs/toy/marker',
      },
      'toy-obs',
    ),
    'accept',
  ],
  // Versions.
  ['version 5 bare', '{"schemaVersion":5}', 'accept'],
  [
    'version 5 with empty new sections',
    layer({ operation: {}, review: {}, mergeGovernance: {} }),
    'accept',
  ],
  ['version 5 knows no evaluation section', layer({ evaluation: {} }), 'invalid_document'],
  ['version 5 knows no pricing section', layer({ pricing: {} }), 'invalid_document'],
  ['version 10 is unsupported', '{"schemaVersion":10}', 'unsupported_version'],
  [
    'version 4 knows no contractRef',
    layer({ evidence: { git: { contractRef: defaultContractRef } } }, 4),
    'invalid_document',
  ],
  ...[1, 2, 3, 4].flatMap((version): LayerCase[] =>
    ['operation', 'review', 'mergeGovernance'].map((section): LayerCase => [
      `version ${version} knows no ${section} section`,
      layer({ [section]: {} }, version),
      'invalid_document',
    ]),
  ),
  // The team refusal in a single layer.
  [
    'team with the gate stated observing',
    layer({ operation: { mode: 'team' }, mergeGovernance: { gate: { effectLevel: 'observing' } } }),
    'invalid_document',
  ],
  [
    'team with the verdict stated observing',
    layer({
      operation: { mode: 'team' },
      mergeGovernance: { verdict: { effectLevel: 'observing' } },
    }),
    'invalid_document',
  ],
  [
    'team with the plan stated observing',
    layer({ operation: { mode: 'team' }, evidence: { verify: { effectLevel: 'observing' } } }),
    'invalid_document',
  ],
  [
    'team with all three stated required',
    layer({
      operation: { mode: 'team' },
      mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
      evidence: { verify: { effectLevel: 'required' } },
    }),
    'accept',
  ],
  [
    'single-user with all three stated observing',
    layer({
      operation: { mode: 'single-user' },
      mergeGovernance: {
        gate: { effectLevel: 'observing' },
        verdict: { effectLevel: 'observing' },
      },
      evidence: { verify: { effectLevel: 'observing' } },
    }),
    'accept',
  ],
];

for (const [name, text, expected] of layerCases)
  test(`parseConfig: ${name} -> ${expected}`, () => {
    if (expected === 'accept') assert.doesNotThrow(() => parseConfig(text), text);
    else
      assert.throws(
        () => parseConfig(text),
        (error) => error instanceof LayerRefusal && error.code === expected,
        text.slice(0, 300),
      );
  });

// A loose view of the effective result, so the test reads only what the note names.
type EffectiveView = {
  schemaVersion: number;
  operation?: unknown;
  review?: unknown;
  mergeGovernance?: unknown;
  evidence?: { verify?: { effectLevel?: string }; git?: { contractRef?: string } };
};
const viewOf = (effective: unknown): EffectiveView => effective as EffectiveView;
function refusedIn(code: string, layers: readonly string[]): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal && error.code === code && layers.includes(String(error.layer));
}

test('resolveConfig: a bare version-5 project holds the three sections complete with the defaults', () => {
  const effective = resolveConfig({ project: '{"schemaVersion":5}' });
  const view = viewOf(effective);
  assert.equal(view.schemaVersion, 5);
  assert.deepEqual(view.operation, operationDefaults);
  assert.deepEqual(view.review, reviewDefaults);
  assert.deepEqual(view.mergeGovernance, mergeGovernanceDefaults);
  assert.equal(view.evidence?.verify?.effectLevel ?? 'observing', 'observing');
  assert.equal(view.evidence?.git?.contractRef ?? defaultContractRef, defaultContractRef);
});

test('accessors: a bare version-5 project gives the defaults', () => {
  const effective = resolveConfig({ project: '{"schemaVersion":5}' });
  assert.deepEqual(operationSettings(effective), operationDefaults);
  assert.deepEqual(reviewSettings(effective), reviewDefaults);
  assert.deepEqual(mergeGovernanceSettings(effective), mergeGovernanceDefaults);
});

for (const version of [1, 2, 3, 4])
  test(`resolveConfig: a version-${version} project holds none of the sections and the accessors give the defaults`, () => {
    const effective = resolveConfig({ project: `{"schemaVersion":${version}}` });
    const view = viewOf(effective);
    assert.equal(view.schemaVersion, version);
    for (const section of ['operation', 'review', 'mergeGovernance'])
      assert.equal(section in (effective as object), false, section);
    // "A base configuration before version 5 names no contract store."
    assert.equal(view.evidence?.git?.contractRef, undefined);
    assert.deepEqual(operationSettings(effective), operationDefaults);
    assert.deepEqual(reviewSettings(effective), reviewDefaults);
    assert.deepEqual(mergeGovernanceSettings(effective), mergeGovernanceDefaults);
  });

test('resolveConfig: project values of version 5 merge over the defaults and the accessors return them', () => {
  const effective = resolveConfig({
    project: layer({
      review: { rounds: 3, familyPolicy: [{ role: 'reviewer', policy: 'other-family' }] },
      mergeGovernance: { approvers: ['toy-owner'] },
    }),
  });
  const expectedReview = {
    ...reviewDefaults,
    rounds: 3,
    familyPolicy: [{ role: 'reviewer', policy: 'other-family' }],
  };
  const expectedGovernance = { ...mergeGovernanceDefaults, approvers: ['toy-owner'] };
  assert.deepEqual(viewOf(effective).review, expectedReview);
  assert.deepEqual(viewOf(effective).mergeGovernance, expectedGovernance);
  assert.deepEqual(reviewSettings(effective), expectedReview);
  assert.deepEqual(mergeGovernanceSettings(effective), expectedGovernance);
  assert.deepEqual(operationSettings(effective), operationDefaults);
});

test('resolveConfig: the team preset makes the gate, the verdict and the plan required', () => {
  const effective = resolveConfig({ project: layer(teamProject) });
  const view = viewOf(effective);
  assert.deepEqual(view.operation, { mode: 'team' });
  assert.deepEqual(view.mergeGovernance, {
    approvers: ['toy-owner'],
    gate: { effectLevel: 'required' },
    verdict: { effectLevel: 'required' },
  });
  // "the effective result states all of them"
  assert.equal(view.evidence?.verify?.effectLevel, 'required');
  assert.deepEqual(view.review, reviewDefaults);
  assert.deepEqual(operationSettings(effective), { mode: 'team' });
});

test('resolveConfig: the team preset holds beside other stated plan fields', () => {
  const view = viewOf(
    resolveConfig({
      project: layer({ ...teamProject, evidence: { verify: { unknown: 'block' } } }),
    }),
  );
  assert.equal(view.evidence?.verify?.effectLevel, 'required');
});

test('resolveConfig: team with all three stated required equals the preset', () => {
  const view = viewOf(
    resolveConfig({
      project: layer({
        ...teamProject,
        mergeGovernance: {
          ...teamProject.mergeGovernance,
          gate: { effectLevel: 'required' },
          verdict: { effectLevel: 'required' },
        },
        evidence: { verify: { effectLevel: 'required' } },
      }),
    }),
  );
  assert.equal(
    (view.mergeGovernance as typeof mergeGovernanceDefaults).gate.effectLevel,
    'required',
  );
  assert.equal(
    (view.mergeGovernance as typeof mergeGovernanceDefaults).verdict.effectLevel,
    'required',
  );
  assert.equal(view.evidence?.verify?.effectLevel, 'required');
});

for (const [name, sections] of [
  ['the gate', { mergeGovernance: { gate: { effectLevel: 'observing' } } }],
  ['the verdict', { mergeGovernance: { verdict: { effectLevel: 'observing' } } }],
  ['the plan', { evidence: { verify: { effectLevel: 'observing' } } }],
] as const)
  test(`resolveConfig: a team project that states ${name} observing is refused in the project layer`, () => {
    assert.throws(
      () => resolveConfig({ project: layer({ operation: { mode: 'team' }, ...sections }) }),
      refusedIn('invalid_document', ['project']),
    );
  });

test('resolveConfig: single-user keeps every effect level observing', () => {
  const view = viewOf(resolveConfig({ project: layer({ operation: { mode: 'single-user' } }) }));
  assert.deepEqual(view.operation, operationDefaults);
  assert.deepEqual(view.mergeGovernance, mergeGovernanceDefaults);
  assert.equal(view.evidence?.verify?.effectLevel ?? 'observing', 'observing');
});

test('resolveConfig: single-user may raise one level without the others', () => {
  const view = viewOf(
    resolveConfig({
      project: layer({
        operation: { mode: 'single-user' },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }),
    }),
  );
  assert.deepEqual(view.mergeGovernance, {
    approvers: [],
    gate: { effectLevel: 'required' },
    verdict: { effectLevel: 'observing' },
  });
});

for (const [name, sections] of [
  ['operation.mode', { operation: { mode: 'team' } }],
  ['review.rounds', { review: { rounds: 3 } }],
  ['review.familyPolicy', { review: { familyPolicy: [{ role: 'reviewer', policy: 'any' }] } }],
  ['review.acceptNonStrict', { review: { acceptNonStrict: true } }],
  ['review.required', { review: { required: [{ role: 'reviewer', paths: 'repository' }] } }],
  ['mergeGovernance.approvers', { mergeGovernance: { approvers: ['toy-owner'] } }],
  ['mergeGovernance.gate', { mergeGovernance: { gate: { effectLevel: 'required' } } }],
  ['mergeGovernance.verdict', { mergeGovernance: { verdict: { effectLevel: 'observing' } } }],
  ['evidence.git.contractRef', { evidence: { git: { contractRef: 'refs/toy/contracts' } } }],
  ['evidence.verify.effectLevel', { evidence: { verify: { effectLevel: 'observing' } } }],
] as const)
  test(`resolveConfig: an override that sets ${name} is protected_override`, () => {
    assert.throws(
      () => resolveConfig({ project: '{"schemaVersion":5}', override: layer(sections) }),
      refusedIn('protected_override', ['override']),
    );
  });

test('resolveConfig: an override of router fields keeps the version-5 sections of the project', () => {
  const effective = resolveConfig({
    project: layer({ ...teamProject, review: { rounds: 4 } }),
    override: layer({ router: { readConfinement: 'non-strict', timeoutMs: 500 } }),
  });
  const view = viewOf(effective);
  assert.deepEqual(view.operation, { mode: 'team' });
  assert.deepEqual(view.review, { ...reviewDefaults, rounds: 4 });
  assert.equal(
    (view.mergeGovernance as typeof mergeGovernanceDefaults).gate.effectLevel,
    'required',
  );
  assert.equal(view.evidence?.verify?.effectLevel, 'required');
});

test('resolveConfig: a team project cannot be turned single-user by an override', () => {
  assert.throws(
    () =>
      resolveConfig({
        project: layer(teamProject),
        override: layer({ operation: { mode: 'single-user' } }),
      }),
    refusedIn('protected_override', ['override']),
  );
});

test('resolveConfig: the default contractRef meets an observation namespace named contracts in version 5', () => {
  assert.throws(
    () => resolveConfig({ project: layer({ observation: { namespace: 'contracts' } }) }),
    refusedIn('invalid_document', ['project', 'effective']),
  );
});

test('resolveConfig: version 4 has no contract store, so the same namespace stays valid there', () => {
  assert.doesNotThrow(() =>
    resolveConfig({ project: layer({ observation: { namespace: 'contracts' } }, 4) }),
  );
});

test('resolveConfig: a moved contractRef frees the namespace named contracts', () => {
  assert.doesNotThrow(() =>
    resolveConfig({
      project: layer({
        observation: { namespace: 'contracts' },
        evidence: { git: { contractRef: 'refs/toy/contracts' } },
      }),
    }),
  );
});

test('resolveConfig: an approval ref equal to the default contractRef is refused', () => {
  assert.throws(
    () => resolveConfig({ project: git({ approvalRef: defaultContractRef }) }),
    refusedIn('invalid_document', ['project', 'effective']),
  );
});
