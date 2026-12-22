import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigRefusal, evidenceDefaults, parseConfig } from '@temrax/schema/config';
import schemaV3 from '@temrax/schema/config-v3.schema.json' with { type: 'json' };
import schemaV4 from '@temrax/schema/config-v4.schema.json' with { type: 'json' };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const versionThree = read('./fixtures/config-v3/execution.json');
const versionFour = read('./fixtures/config-v4/evidence.json');
const json = JSON.stringify;
function refused(text: string, code: string): void {
  assert.throws(
    () => parseConfig(text),
    (error) => error instanceof ConfigRefusal && error.code === code,
    text.slice(0, 200),
  );
}
const evidence = (section: Record<string, unknown>) =>
  json({ schemaVersion: 4, evidence: section });

test('T2: the version-3 schema stays byte-identical and its example reads unchanged', () => {
  const bytes = read('../config-v3.schema.json').replaceAll('\r\n', '\n');
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    '2e0d6cea46194ae15ec53cdb1b6b8f7a843bb5834731191896aa102a383e2815',
  );
  assert.deepEqual(parseConfig(versionThree), JSON.parse(versionThree));
});

test('version 4 is version 3 plus the evidence section and the two router read fields, nothing else', () => {
  const opened = structuredClone(schemaV4) as any;
  const frozen = structuredClone(schemaV3) as any;
  assert.equal(opened.properties.schemaVersion.const, 4);
  assert.equal(frozen.$defs.evidence, false);
  assert.equal(opened.$defs.evidence.additionalProperties, false);
  assert.deepEqual(opened.$defs.router.properties.readConfinement, {
    enum: ['strict', 'non-strict'],
  });
  assert.deepEqual(opened.$defs.router.properties.qualificationMaxAgeDays, {
    type: 'integer',
    minimum: 1,
    maximum: 365,
  });
  delete opened.$defs.router.properties.readConfinement;
  delete opened.$defs.router.properties.qualificationMaxAgeDays;
  for (const document of [opened, frozen]) {
    delete document.title;
    delete document.properties.schemaVersion;
    delete document.$defs.evidence;
  }
  for (const name of [
    'ref',
    'verifySettings',
    'gitSettings',
    'collectionSettings',
    'storeSettings',
    'stackSettings',
  ])
    delete opened.$defs[name];
  assert.deepEqual(opened, frozen);
});

test('claim 8: version 4 reads its example and refuses an unknown version beside it', () => {
  assert.deepEqual(parseConfig(versionFour), JSON.parse(versionFour));
  refused(versionFour.replace('"schemaVersion": 4', '"schemaVersion": 11'), 'unsupported_version');
  refused(versionFour.replace('"schemaVersion": 4', '"schemaVersion": 4.5'), 'invalid_document');
  refused(
    versionFour.replace('"schemaVersion": 4', '"schemaVersion": 4.00000000000000001'),
    'invalid_document',
  );
  assert.equal(
    parseConfig(versionFour.replace('"schemaVersion": 4', '"schemaVersion": 40e-1')).schemaVersion,
    4,
  );
  assert.equal(parseConfig('{"schemaVersion":4}').schemaVersion, 4);
  assert.equal(parseConfig('{"schemaVersion":4,"evidence":{}}').schemaVersion, 4);
  // A version-3 document is also a valid version-4 document once its token says 4.
  assert.equal(
    parseConfig(versionThree.replace('"schemaVersion": 3', '"schemaVersion": 4')).schemaVersion,
    4,
  );
});

test('T2: the evidence section stays refused in versions 1 to 3 and opens only in version 4', () => {
  for (const version of [1, 2, 3]) {
    refused(json({ schemaVersion: version, evidence: {} }), 'invalid_document');
    refused(
      json({ schemaVersion: version, evidence: { verify: { unknown: 'block' } } }),
      'invalid_document',
    );
  }
  assert.deepEqual(parseConfig(evidence({ verify: { unknown: 'block' } })), {
    schemaVersion: 4,
    evidence: { verify: { unknown: 'block' } },
  });
  for (const context of ['review', 'mergeGovernance', 'evaluation', 'pricing'])
    refused(json({ schemaVersion: 4, [context]: {} }), 'invalid_document');
  for (const section of ['observation', 'execution'])
    assert.doesNotThrow(() => parseConfig(json({ schemaVersion: 4, [section]: {} })));
  refused('{"schemaVersion":4,"evidence":{"unknown":"block"}}', 'invalid_document');
  refused('{"schemaVersion":4,"evidence":[]}', 'invalid_document');
  refused('{"schemaVersion":4,"evidence":null}', 'invalid_document');
});

test('claim 8: each evidence field accepts its values and refuses an invalid twin', () => {
  const cases: [string, string, string, boolean][] = [
    ['verify', 'unknown', '"broad"', true],
    ['verify', 'unknown', '"block"', true],
    ['verify', 'unknown', '"skip"', false],
    ['verify', 'unknown', '"Broad"', false],
    ['verify', 'unknown', 'null', false],
    ['verify', 'growthApproval', '0', true],
    ['verify', 'growthApproval', '100000', true],
    ['verify', 'growthApproval', '20.0', true],
    ['verify', 'growthApproval', '-1', false],
    ['verify', 'growthApproval', '100001', false],
    ['verify', 'growthApproval', '20.5', false],
    ['verify', 'growthApproval', '"20"', false],
    ['verify', 'effectLevel', '"observing"', true],
    ['verify', 'effectLevel', '"required"', true],
    ['verify', 'effectLevel', '"blocking"', false],
    // The slot state folder of verify runs: one lowercase name by the rule of execution.slots.
    ['verify', 'stateDir', '"verify-runs"', true],
    ['verify', 'stateDir', '"default"', true],
    ['verify', 'stateDir', '"v"', true],
    ['verify', 'stateDir', '"com10"', true],
    ['verify', 'stateDir', json('v' + 'a'.repeat(31)), true],
    ['verify', 'stateDir', json('v' + 'a'.repeat(32)), false],
    ['verify', 'stateDir', '""', false],
    ['verify', 'stateDir', '"Verify"', false],
    ['verify', 'stateDir', '"verify_runs"', false],
    ['verify', 'stateDir', '"verify--runs"', false],
    ['verify', 'stateDir', '"-verify"', false],
    ['verify', 'stateDir', '"verify-"', false],
    ['verify', 'stateDir', '"1verify"', false],
    ['verify', 'stateDir', '"."', false],
    ['verify', 'stateDir', '".."', false],
    ['verify', 'stateDir', '"../verify"', false],
    ['verify', 'stateDir', '"verify/runs"', false],
    ['verify', 'stateDir', '"verify\\\\runs"', false],
    ['verify', 'stateDir', '"/verify"', false],
    ['verify', 'stateDir', '"C:/verify"', false],
    ['verify', 'stateDir', '"c:"', false],
    ['verify', 'stateDir', '"verify.runs"', false],
    ['verify', 'stateDir', '"verify "', false],
    ['verify', 'stateDir', '"nul"', false],
    ['verify', 'stateDir', '"con"', false],
    ['verify', 'stateDir', '"com1"', false],
    ['verify', 'stateDir', '"lpt9"', false],
    ['verify', 'stateDir', '1', false],
    ['verify', 'stateDir', 'null', false],
    ['verify', 'stateDir', '["verify"]', false],
    ['verify', 'extra', 'true', false],
    ['git', 'approvalRef', '"refs/temrax/approvals"', true],
    ['git', 'approvalRef', '"refs/toy/plan.approvals"', true],
    ['git', 'approvalRef', '"refs/x"', true],
    ['git', 'approvalRef', json('refs/' + 'a'.repeat(250)), true],
    ['git', 'approvalRef', json('refs/' + 'a'.repeat(251)), false],
    ['git', 'approvalRef', '"refs/heads/main"', false],
    ['git', 'approvalRef', '"refs/tags/approvals"', false],
    ['git', 'approvalRef', '"refs/remotes/origin/x"', false],
    ['git', 'approvalRef', '"refs/notes/approvals"', false],
    ['git', 'approvalRef', '"refs/toy/x.lock"', false],
    ['git', 'approvalRef', '"refs/toy/x.lock/y"', false],
    ['git', 'approvalRef', '"refs/toy/a..b"', false],
    ['git', 'approvalRef', '"refs/toy/.hidden"', false],
    ['git', 'approvalRef', '"refs/toy/end."', false],
    ['git', 'approvalRef', '"refs/toy//x"', false],
    ['git', 'approvalRef', '"refs/toy/"', false],
    ['git', 'approvalRef', '"refs/Toy"', false],
    ['git', 'approvalRef', '"refs/toy x"', false],
    ['git', 'approvalRef', '"refs/toy@{1}"', false],
    ['git', 'approvalRef', '"refs/toy~1"', false],
    ['git', 'approvalRef', '"refs/"', false],
    ['git', 'approvalRef', '"approvals"', false],
    ['git', 'approvalRef', '"/refs/toy"', false],
    ['git', 'approvalRef', '"refs\\\\toy"', false],
    ['git', 'markerRef', '"refs/temrax/marker"', true],
    ['git', 'markerRef', '"refs/heads/marker"', false],
    ['git', 'markerRef', '""', false],
    ['collection', 'recommendAfter', '1', true],
    ['collection', 'recommendAfter', '10000', true],
    ['collection', 'recommendAfter', '0', false],
    ['collection', 'recommendAfter', '10001', false],
    ['collection', 'recommendAfter', '1.5', false],
    ['store', 'destination', '"local"', true],
    ['store', 'destination', '"ci-artifact"', true],
    ['store', 'destination', '"http"', false],
    ['store', 'destination', '"ci_artifact"', false],
    ['stack', 'adapter', '"node"', true],
    ['stack', 'adapter', '"python"', true],
    ['stack', 'adapter', '"toy-stack_2"', true],
    ['stack', 'adapter', '"Node"', false],
    ['stack', 'adapter', '"./adapter.js"', false],
    ['stack', 'adapter', '"C:/tools/adapter.exe"', false],
    ['stack', 'adapter', '"node --inspect"', false],
    ['stack', 'adapter', '""', false],
    ['stack', 'command', '["node"]', false],
    ['stack', 'checks', '[]', true],
    ['stack', 'checks', '["typecheck"]', true],
    ['stack', 'checks', '["build","format","lint","typecheck"]', true],
    ['stack', 'checks', '["lint","build"]', true],
    ['stack', 'checks', '["test"]', false],
    ['stack', 'checks', '["Build"]', false],
    ['stack', 'checks', '["prettier --check ."]', false],
    ['stack', 'checks', '[{"tool":"eslint"}]', false],
    ['stack', 'checks', '"build"', false],
    ['stack', 'checks', '["build","format","lint","typecheck","build"]', false],
    ['stack', 'checks', '["lint","lint"]', false],
    ['git', 'extra', '"refs/toy/x"', false],
    ['collection', 'extra', '1', false],
    ['store', 'extra', '"local"', false],
  ];
  for (const [part, field, token, valid] of cases) {
    const text = `{"schemaVersion":4,"evidence":{${json(part)}:{${json(field)}:${token}}}}`;
    if (valid) assert.doesNotThrow(() => parseConfig(text), text);
    else refused(text, 'invalid_document');
  }
  refused(
    '{"schemaVersion":4,"evidence":{"verify":{"unknown":"block","unknown":"broad"}}}',
    'invalid_document',
  );
  refused('{"schemaVersion":4,"evidence":{"git":[]}}', 'invalid_document');
});

test('claim 8: approval ref, marker ref and observation refs never meet (REQ-VERIFY-021)', () => {
  const layer = (git: Record<string, string>, namespace?: string) =>
    json({
      schemaVersion: 4,
      ...(namespace === undefined ? {} : { observation: { namespace } }),
      evidence: { git },
    });
  assert.doesNotThrow(() =>
    parseConfig(layer({ approvalRef: 'refs/toy/approvals', markerRef: 'refs/toy/marker' })),
  );
  for (const git of [
    { approvalRef: 'refs/toy/x', markerRef: 'refs/toy/x' },
    { approvalRef: 'refs/toy', markerRef: 'refs/toy/marker' },
    { approvalRef: 'refs/toy/approvals/one', markerRef: 'refs/toy/approvals' },
  ])
    refused(layer(git), 'invalid_document');
  assert.doesNotThrow(() =>
    parseConfig(layer({ approvalRef: 'refs/toy/approvals-old', markerRef: 'refs/toy/approvals' })),
  );
  for (const approvalRef of ['refs/temrax/toy-obs', 'refs/temrax/toy-obs/approvals', 'refs/temrax'])
    refused(layer({ approvalRef }, 'toy-obs'), 'invalid_document');
  refused(
    layer({ markerRef: 'refs/temrax/toy-obs/operational/marker' }, 'toy-obs'),
    'invalid_document',
  );
  assert.doesNotThrow(() => parseConfig(layer({ approvalRef: 'refs/temrax/toy-obs2' }, 'toy-obs')));
  // A layer that states only one side is checked again in the effective result.
  assert.doesNotThrow(() => parseConfig(layer({ approvalRef: 'refs/temrax/observation/x' })));
  assert.doesNotThrow(() => parseConfig(layer({}, 'approvals')));
});

test('version 4 keeps every version-3 rule: execution, observation prefix, secrets', () => {
  const layer = JSON.parse(versionFour);
  assert.doesNotThrow(() => parseConfig(json(layer)));
  const prefixed = structuredClone(layer);
  prefixed.credentials.names[0].name = 'TEMRAX_OBS_TOY';
  prefixed.models[0].credentialName = 'TEMRAX_OBS_TOY';
  refused(json(prefixed), 'invalid_document');
  const lanes = structuredClone(layer);
  lanes.execution.slots.lanes = 4;
  refused(json(lanes), 'invalid_document');
  const twice = structuredClone(layer);
  twice.execution.resources[1].name = 'toy-db';
  refused(json(twice), 'invalid_document');
  const toyToken = ['sk', 'invented'.repeat(5)].join('-');
  const secret = structuredClone(layer);
  secret.evidence.git.approvalRef = 'refs/toy/' + toyToken;
  refused(json(secret), 'secret_value');
  secret.evidence.git.approvalRef = 'refs/toy/toy_secret_abcdefgh';
  assert.doesNotThrow(() => parseConfig(json(secret)));
  secret.security.secretPatterns = ['toy_secret_[a-z]{8}'];
  refused(json(secret), 'secret_value');
});

test('the evidence defaults are complete, frozen and valid in version 4', () => {
  assert.deepEqual(evidenceDefaults, {
    verify: { unknown: 'broad', growthApproval: 20, effectLevel: 'observing' },
    git: { approvalRef: 'refs/temrax/approvals', markerRef: 'refs/temrax/marker' },
    collection: { recommendAfter: 10 },
    store: { destination: 'local' },
    stack: { adapter: 'node' },
  });
  assert.ok(Object.isFrozen(evidenceDefaults));
  for (const part of Object.values(evidenceDefaults)) assert.ok(Object.isFrozen(part));
  assert.doesNotThrow(() =>
    parseConfig(json({ schemaVersion: 4, observation: {}, evidence: evidenceDefaults })),
  );
  // The defaults never meet the default observation namespace.
  assert.doesNotThrow(() =>
    parseConfig(
      json({
        schemaVersion: 4,
        observation: { namespace: 'observation' },
        evidence: evidenceDefaults,
      }),
    ),
  );
});

test('version 4 reads the read confinement and the qualification age of the router, and refuses other values', () => {
  const router = (fields: Record<string, unknown>) => json({ schemaVersion: 4, router: fields });
  for (const fields of [
    { readConfinement: 'strict' },
    { readConfinement: 'non-strict' },
    { qualificationMaxAgeDays: 1 },
    { qualificationMaxAgeDays: 365 },
    { readConfinement: 'non-strict', qualificationMaxAgeDays: 30 },
  ])
    assert.deepEqual(parseConfig(router(fields)), JSON.parse(router(fields)));
  for (const fields of [
    { readConfinement: 'loose' },
    { readConfinement: 'Strict' },
    { readConfinement: null },
    { qualificationMaxAgeDays: 0 },
    { qualificationMaxAgeDays: 366 },
    { qualificationMaxAgeDays: 1.5 },
    { qualificationMaxAgeDays: '7' },
  ])
    refused(router(fields), 'invalid_document');
  // Versions 1 to 3 know neither field.
  for (const version of [1, 2, 3])
    refused(
      json({ schemaVersion: version, router: { readConfinement: 'strict' } }),
      'invalid_document',
    );
});
