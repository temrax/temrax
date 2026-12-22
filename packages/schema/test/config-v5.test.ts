import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ConfigRefusal,
  contractRefDefault,
  evidenceDefaults,
  mergeGovernanceDefaults,
  operationDefaults,
  parseConfig,
  reviewDefaults,
} from '@temrax/schema/config';
import schemaV4 from '@temrax/schema/config-v4.schema.json' with { type: 'json' };
import schemaV5 from '@temrax/schema/config-v5.schema.json' with { type: 'json' };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionFour = read('./fixtures/config-v4/evidence.json');
const versionFive = read('./fixtures/config-v5/governance.json');
const json = JSON.stringify;
function refused(text: string, code: string): void {
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text.slice(0, 200),
  );
}
const five = (fields: Record<string, unknown>) => json({ schemaVersion: 5, ...fields });

test('T2: the version-4 schema stays byte-identical and its example reads unchanged', () => {
  const bytes = read('../config-v4.schema.json').replaceAll('\r\n', '\n');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '012d3da3786af4aa4c51899dad74aff2ab10b8420a11a4d7b57827135f33d2d4',
  );
  assert.deepEqual(parseConfig(versionFour), JSON.parse(versionFour));
});

test('version 5 is version 4 plus operation, review, merge governance and the contract ref, nothing else', () => {
  const opened = structuredClone(schemaV5) as any;
  const frozen = structuredClone(schemaV4) as any;
  assert.equal(opened.properties.schemaVersion.const, 5);
  assert.equal(frozen.$defs.review, false);
  assert.equal(frozen.$defs.mergeGovernance, false);
  assert.equal(opened.$defs.review.additionalProperties, false);
  assert.equal(opened.$defs.mergeGovernance.additionalProperties, false);
  assert.deepEqual(opened.$defs.gitSettings.properties.contractRef, { $ref: '#/$defs/ref' });
  // The sections a later version may open stay reserved.
  assert.equal(opened.$defs.evaluation, false);
  assert.equal(opened.$defs.pricing, false);
  delete opened.$defs.gitSettings.properties.contractRef;
  delete opened.properties.operation;
  for (const document of [opened, frozen]) {
    delete document.title;
    delete document.properties.schemaVersion;
    delete document.$defs.review;
    delete document.$defs.mergeGovernance;
  }
  for (const name of [
    'account',
    'pathPrefix',
    'operation',
    'familyPolicy',
    'requiredReview',
    'secondReview',
    'effectSetting',
  ])
    delete opened.$defs[name];
  assert.deepEqual(opened, frozen);
});

test('claim 8: version 5 reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(parseConfig(versionFive), JSON.parse(versionFive));
  refused(versionFive.replace('"schemaVersion": 5', '"schemaVersion": 11'), 'unsupported_version');
  refused(versionFive.replace('"schemaVersion": 5', '"schemaVersion": 5.5'), 'invalid_document');
  assert.equal(
    parseConfig(versionFive.replace('"schemaVersion": 5', '"schemaVersion": 50e-1')).schemaVersion,
    5,
  );
  assert.equal(parseConfig('{"schemaVersion":5}').schemaVersion, 5);
  for (const section of ['operation', 'review', 'mergeGovernance'])
    assert.doesNotThrow(() => parseConfig(five({ [section]: {} })));
  // A version-4 document is also a valid version-5 document once its token says 5.
  assert.equal(
    parseConfig(versionFour.replace('"schemaVersion": 4', '"schemaVersion": 5')).schemaVersion,
    5,
  );
});

test('T2: the new sections and the contract ref stay refused in versions 1 to 4', () => {
  for (const version of [1, 2, 3, 4]) {
    refused(json({ schemaVersion: version, operation: { mode: 'team' } }), 'invalid_document');
    refused(json({ schemaVersion: version, review: { rounds: 2 } }), 'invalid_document');
    refused(
      json({ schemaVersion: version, mergeGovernance: { approvers: [] } }),
      'invalid_document',
    );
  }
  refused(
    json({ schemaVersion: 4, evidence: { git: { contractRef: 'refs/toy/contracts' } } }),
    'invalid_document',
  );
  for (const context of ['evaluation', 'pricing'])
    refused(five({ [context]: {} }), 'invalid_document');
  for (const value of ['[]', 'null', '"team"'])
    for (const section of ['operation', 'review', 'mergeGovernance'])
      refused(`{"schemaVersion":5,${json(section)}:${value}}`, 'invalid_document');
});

test('claim 8: each new field accepts its values and refuses an invalid twin', () => {
  const cases: [string, boolean][] = [
    ['{"operation":{"mode":"single-user"}}', true],
    ['{"operation":{"mode":"team","mode2":1}}', false],
    ['{"operation":{"mode":"Team"}}', false],
    ['{"operation":{"mode":"server"}}', false],
    ['{"operation":{"mode":null}}', false],
    ['{"review":{"familyMode":"cross-family"}}', true],
    ['{"review":{"familyMode":"single-family"}}', true],
    ['{"review":{"familyMode":"single"}}', false],
    ['{"review":{"familyMode":true}}', false],
    ['{"review":{"familyPolicy":[]}}', true],
    ['{"review":{"familyPolicy":[{"role":"toy-review","policy":"other-family"}]}}', true],
    ['{"review":{"familyPolicy":[{"role":"toy-review","policy":"other-model"}]}}', true],
    ['{"review":{"familyPolicy":[{"role":"toy-review","policy":"any"}]}}', true],
    ['{"review":{"familyPolicy":[{"role":"toy-review","policy":"same-family"}]}}', false],
    ['{"review":{"familyPolicy":[{"role":"Toy","policy":"any"}]}}', false],
    ['{"review":{"familyPolicy":[{"role":"toy-review"}]}}', false],
    ['{"review":{"familyPolicy":[{"policy":"any"}]}}', false],
    ['{"review":{"familyPolicy":[{"role":"toy","policy":"any","model":"x"}]}}', false],
    ['{"review":{"familyPolicy":{"toy":"any"}}}', false],
    ['{"review":{"required":[]}}', true],
    ['{"review":{"required":[{"role":"toy-review","paths":"repository"}]}}', true],
    ['{"review":{"required":[{"role":"toy-review","paths":["docs/","src/a.ts"]}]}}', true],
    ['{"review":{"required":[{"role":"toy-review","paths":[]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":"all"}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["../x/"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["/abs/"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["C:/x"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["a\\\\b"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["src/b","src/a"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review","paths":["src/a","src/a"]}]}}', false],
    ['{"review":{"required":[{"role":"toy-review"}]}}', false],
    ['{"review":{"rounds":1}}', true],
    ['{"review":{"rounds":10}}', true],
    ['{"review":{"rounds":2.0}}', true],
    ['{"review":{"rounds":0}}', false],
    ['{"review":{"rounds":11}}', false],
    ['{"review":{"rounds":1.5}}', false],
    ['{"review":{"rounds":"2"}}', false],
    ['{"review":{"shortCheck":false}}', true],
    ['{"review":{"shortCheck":"no"}}', false],
    ['{"review":{"fixLevels":["blocker"]}}', true],
    ['{"review":{"fixLevels":["minor","blocker","major"]}}', true],
    ['{"review":{"fixLevels":[]}}', false],
    ['{"review":{"fixLevels":["critical"]}}', false],
    ['{"review":{"fixLevels":["major","major"]}}', false],
    ['{"review":{"fixLevels":"major"}}', false],
    ['{"review":{"second":{"role":"toy-second","tags":["toy-risk"]}}}', true],
    ['{"review":{"second":{}}}', true],
    ['{"review":{"second":{"tags":["Toy"]}}}', false],
    ['{"review":{"second":{"tags":["toy","toy"]}}}', false],
    ['{"review":{"second":{"role":"toy","maxWait":60}}}', false],
    ['{"review":{"acceptNonStrict":true}}', true],
    ['{"review":{"acceptNonStrict":false}}', true],
    ['{"review":{"acceptNonStrict":"yes"}}', false],
    ['{"review":{"acceptNonStrict":null}}', false],
    ['{"review":{"verdictPattern":"x"}}', false],
    ['{"mergeGovernance":{"approvers":[]}}', true],
    ['{"mergeGovernance":{"approvers":["toy-owner","toy.second","toy_third","T0y"]}}', true],
    ['{"mergeGovernance":{"approvers":["' + 'a'.repeat(100) + '"]}}', true],
    ['{"mergeGovernance":{"approvers":["' + 'a'.repeat(101) + '"]}}', false],
    ['{"mergeGovernance":{"approvers":["-toy"]}}', false],
    ['{"mergeGovernance":{"approvers":["@toy"]}}', false],
    ['{"mergeGovernance":{"approvers":["toy owner"]}}', false],
    ['{"mergeGovernance":{"approvers":["toy/owner"]}}', false],
    ['{"mergeGovernance":{"approvers":[""]}}', false],
    ['{"mergeGovernance":{"approvers":["toy","toy"]}}', false],
    ['{"mergeGovernance":{"approvers":["Toy-Owner","toy-owner"]}}', false],
    ['{"mergeGovernance":{"approvers":"toy"}}', false],
    ['{"mergeGovernance":{"gate":{"effectLevel":"required"}}}', true],
    ['{"mergeGovernance":{"gate":{"effectLevel":"blocking"}}}', false],
    ['{"mergeGovernance":{"gate":{"mode":"server"}}}', false],
    ['{"mergeGovernance":{"verdict":{"effectLevel":"observing"}}}', true],
    ['{"mergeGovernance":{"verdict":{"effectLevel":"off"}}}', false],
    ['{"mergeGovernance":{"verdict":"required"}}', false],
    ['{"mergeGovernance":{"paths":[]}}', false],
    ['{"evidence":{"git":{"contractRef":"refs/toy/contracts"}}}', true],
    ['{"evidence":{"git":{"contractRef":"refs/heads/contracts"}}}', false],
    ['{"evidence":{"git":{"contractRef":"refs/toy/x.lock"}}}', false],
    ['{"evidence":{"git":{"contractRef":"contracts"}}}', false],
    ['{"evidence":{"git":{"contractRef":""}}}', false],
  ];
  for (const [fields, valid] of cases) {
    const text = `{"schemaVersion":5,${fields.slice(1)}`;
    if (valid) assert.doesNotThrow(() => parseConfig(text), text);
    else refused(text, 'invalid_document');
  }
  refused(
    '{"schemaVersion":5,"review":{"familyPolicy":[{"role":"toy","policy":"any"},{"role":"toy","policy":"other-family"}]}}',
    'invalid_document',
  );
  refused(
    '{"schemaVersion":5,"review":{"required":[{"role":"toy","paths":"repository"},{"role":"toy","paths":["a"]}]}}',
    'invalid_document',
  );
  refused('{"schemaVersion":5,"review":{"rounds":2,"rounds":3}}', 'invalid_document');
});

test('claim 8: the contract ref never meets the approval ref, the marker ref or the observation refs', () => {
  const layer = (git: Readonly<Record<string, string>>, namespace?: string) =>
    five({
      ...(namespace === undefined ? {} : { observation: { namespace } }),
      evidence: { git },
    });
  assert.doesNotThrow(() =>
    parseConfig(
      layer({
        approvalRef: 'refs/toy/approvals',
        markerRef: 'refs/toy/marker',
        contractRef: 'refs/toy/contracts',
      }),
    ),
  );
  for (const git of [
    { approvalRef: 'refs/toy/x', contractRef: 'refs/toy/x' },
    { markerRef: 'refs/toy/marker', contractRef: 'refs/toy/marker/contracts' },
    { approvalRef: 'refs/toy/contracts/approvals', contractRef: 'refs/toy/contracts' },
    { contractRef: 'refs/toy', markerRef: 'refs/toy/marker' },
  ] as Record<string, string>[])
    refused(layer(git), 'invalid_document');
  for (const contractRef of ['refs/temrax/toy-obs', 'refs/temrax/toy-obs/contracts', 'refs/temrax'])
    refused(layer({ contractRef }, 'toy-obs'), 'invalid_document');
  assert.doesNotThrow(() => parseConfig(layer({ contractRef: 'refs/temrax/toy-obs2' }, 'toy-obs')));
});

test('REQ-TEAM-006: a layer stating team and an observing gate, verdict or plan is refused', () => {
  const team = (levels: { gate?: string; verdict?: string; verify?: string }) =>
    five({
      operation: { mode: 'team' },
      mergeGovernance: {
        ...(levels.gate === undefined ? {} : { gate: { effectLevel: levels.gate } }),
        ...(levels.verdict === undefined ? {} : { verdict: { effectLevel: levels.verdict } }),
      },
      ...(levels.verify === undefined
        ? {}
        : { evidence: { verify: { effectLevel: levels.verify } } }),
    });
  for (const levels of [
    { gate: 'observing' },
    { verdict: 'observing' },
    { verify: 'observing' },
    { gate: 'required', verdict: 'required', verify: 'observing' },
    { gate: 'observing', verdict: 'required', verify: 'required' },
  ])
    refused(team(levels), 'invalid_document');
  // A layer that states the mode without a level, or every level `required`, reads; the effective
  // result is checked again with the preset below it.
  assert.doesNotThrow(() => parseConfig(team({})));
  assert.doesNotThrow(() =>
    parseConfig(team({ gate: 'required', verdict: 'required', verify: 'required' })),
  );
  // Single-user keeps any level.
  assert.doesNotThrow(() =>
    parseConfig(
      five({
        operation: { mode: 'single-user' },
        mergeGovernance: { gate: { effectLevel: 'observing' } },
      }),
    ),
  );
  // Without a stated mode the layer cannot know the mode: the effective result decides.
  assert.doesNotThrow(() =>
    parseConfig(five({ mergeGovernance: { gate: { effectLevel: 'observing' } } })),
  );
});

test('the version-5 defaults are complete, frozen and valid', () => {
  assert.equal(contractRefDefault, 'refs/temrax/contracts');
  assert.deepEqual(operationDefaults, { mode: 'single-user' });
  assert.deepEqual(reviewDefaults, {
    familyMode: 'cross-family',
    familyPolicy: [],
    required: [],
    rounds: 2,
    shortCheck: true,
    fixLevels: ['blocker', 'major'],
    second: { role: 'second-review', tags: [] },
    acceptNonStrict: false,
  });
  assert.deepEqual(mergeGovernanceDefaults, {
    approvers: [],
    gate: { effectLevel: 'observing' },
    verdict: { effectLevel: 'observing' },
  });
  const frozen = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) frozen(child);
  };
  for (const defaults of [operationDefaults, reviewDefaults, mergeGovernanceDefaults])
    frozen(defaults);
  assert.doesNotThrow(() =>
    parseConfig(
      five({
        observation: { namespace: 'observation' },
        evidence: {
          ...evidenceDefaults,
          git: { ...evidenceDefaults.git, contractRef: contractRefDefault },
        },
        operation: operationDefaults,
        review: reviewDefaults,
        mergeGovernance: mergeGovernanceDefaults,
      }),
    ),
  );
});

test('version 5 keeps every version-4 rule and scans the new sections for secrets', () => {
  const layer = JSON.parse(versionFive);
  const lanes = structuredClone(layer);
  lanes.execution.slots.lanes = 4;
  refused(json(lanes), 'invalid_document');
  const checks = structuredClone(layer);
  checks.evidence.stack.checks = ['lint', 'lint'];
  refused(json(checks), 'invalid_document');
  const prefixed = structuredClone(layer);
  prefixed.credentials.names[0].name = 'TEMRAX_OBS_TOY';
  prefixed.models[0].credentialName = 'TEMRAX_OBS_TOY';
  refused(json(prefixed), 'invalid_document');
  const secret = structuredClone(layer);
  secret.mergeGovernance.approvers = ['TOY_SECRET_ABCDEFGH'];
  refused(json(secret), 'secret_value');
  secret.mergeGovernance.approvers = ['toy-owner'];
  secret.review.second.tags = ['toy-risk'];
  assert.doesNotThrow(() => parseConfig(json(secret)));
});
