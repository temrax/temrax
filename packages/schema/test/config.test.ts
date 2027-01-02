import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ConfigRefusal, parseConfig } from '@temrax/schema/config';

const example = readFileSync(new URL('./fixtures/config-v1/router.json', import.meta.url), 'utf8');
const toyToken = ['sk', 'invented'.repeat(5)].join('-');
function refused(text: string, code: string): void {
  assert.throws(
    () => parseConfig(text),
    (error) =>
      error instanceof ConfigRefusal &&
      error.code === code &&
      !error.message.includes(toyToken) &&
      error.cause === undefined,
  );
}

test('claim 8: the frozen router-only example remains readable and future versions refuse', () => {
  assert.deepEqual(parseConfig(example), JSON.parse(example));
  refused(example.replace('"schemaVersion": 1', '"schemaVersion": 13'), 'unsupported_version');
});

test('only a single-user project from version 11 can choose who merges', () => {
  const text = (schemaVersion: number, mode: string, merge?: string) =>
    JSON.stringify({ schemaVersion, operation: { mode, merge } });
  for (const merge of ['owner', 'default']) {
    const valid = text(11, 'single-user', merge);
    assert.deepEqual(parseConfig(valid), JSON.parse(valid));
    refused(text(10, 'single-user', merge), 'invalid_document');
    refused(text(11, 'team', merge), 'invalid_document');
  }
  refused(text(11, 'single-user', 'auto'), 'invalid_document');
  for (const valid of [text(10, 'single-user'), text(11, 'single-user'), text(11, 'team')])
    assert.deepEqual(parseConfig(valid), JSON.parse(valid));
});

test('only a single-user project from version 12 can share its results', () => {
  const text = (schemaVersion: number, shareResults?: unknown, mode = 'single-user') =>
    JSON.stringify({ schemaVersion, operation: { mode }, observation: { shareResults } });
  for (const valid of [text(12, true), text(12, false), text(12), text(12, false, 'team')])
    assert.deepEqual(parseConfig(valid), JSON.parse(valid));
  refused(text(11, true), 'invalid_document');
  refused(text(12, 'yes'), 'invalid_document');
  refused(text(12, true, 'team'), 'invalid_document');
  // What version 11 added holds in version 12 as well.
  const merge = (mode: string) =>
    JSON.stringify({ schemaVersion: 12, operation: { mode, merge: 'owner' } });
  assert.deepEqual(parseConfig(merge('single-user')), JSON.parse(merge('single-user')));
  refused(merge('team'), 'invalid_document');
});

test('shared results need their ref for themselves, and only under the switch', () => {
  const taken = (config: object, shareResults = true, schemaVersion = 12) =>
    JSON.stringify({
      schemaVersion,
      ...config,
      observation: {
        ...('observation' in config ? (config.observation as object) : {}),
        ...(schemaVersion === 12 ? { shareResults } : {}),
      },
    });
  for (const config of [
    { observation: { namespace: 'shared' } },
    { evidence: { git: { approvalRef: 'refs/temrax/shared' } } },
    { evidence: { git: { contractRef: 'refs/temrax/shared/sub' } } },
  ]) {
    assert.throws(
      () => parseConfig(taken(config)),
      (error) =>
        error instanceof ConfigRefusal &&
        error.code === 'invalid_document' &&
        error.message.includes('observation.shareResults needs the ref refs/temrax/shared'),
    );
    // A project that never switched it on keeps its refs.
    for (const text of [taken(config, false), taken(config, false, 11)])
      assert.deepEqual(parseConfig(text), JSON.parse(text));
  }
  const near = taken({ evidence: { git: { approvalRef: 'refs/temrax/shared-two' } } });
  assert.deepEqual(parseConfig(near), JSON.parse(near));
});

test('claim 8: a unique key is accepted and every decoded duplicate is refused', () => {
  assert.equal(parseConfig('{"schemaVersion":1,"security":{"exclude":[]}}').schemaVersion, 1);
  for (const text of [
    '{"schemaVersion":1,"schemaVersion":1}',
    '{"schemaVersion":1,"security":{"exclude":[],"exclude":[]}}',
    '{"schemaVersion":1,"security":{},"securi\\u0074y":{}}',
    '{"schemaVersion":1,"router":{"route":"api-first","route":"subscription-only"}}',
    '{"schemaVersion":1,"router":{"unknown":true},"router":{}}',
  ])
    refused(text, 'invalid_document');
});

test('claim 8: nested unknown and prototype keys cannot enter any object', () => {
  for (const text of [
    '{"schemaVersion":1,"unknown":true}',
    '{"schemaVersion":1,"security":{"readProfile":{"unknown":[]}}}',
    '{"schemaVersion":1,"__proto__":{}}',
    '{"schemaVersion":1,"\\u005f_proto__":{}}',
    '{"schemaVersion":1,"router":{"constructor":{}}}',
    '{"schemaVersion":1,"security":{"prototype":{}}}',
    '{"schemaVersion":1,"models":[{"id":"toy","provider":"toy","family":"toy","model":"toy","effort":"high","extra":1}]}',
  ])
    refused(text, 'invalid_document');
  assert.equal(Object.hasOwn({}, 'polluted'), false);
});

test('claim 8: secret-shaped values refuse even in discarded, escaped or unknown fields', () => {
  const layer = JSON.parse(example);
  layer.models[0].model = toyToken;
  refused(JSON.stringify(layer), 'secret_value');
  refused(JSON.stringify(layer).replace('sk-', '\\u0073k-'), 'secret_value');
  refused(JSON.stringify({ schemaVersion: 1, extra: toyToken }), 'secret_value');
  refused(JSON.stringify({ schemaVersion: 1, [toyToken]: 'toy' }), 'secret_value');
  layer.models[0].model = 'toy-model';
  assert.doesNotThrow(() => parseConfig(JSON.stringify(layer)));
  refused('{"schemaVersion":1,"model":"' + toyToken, 'invalid_json');
});

test('claim 8: credentials contain configurable prefixed names and never values', () => {
  const layer = JSON.parse(example);
  layer.credentials.names[0].name = 'TEMRAX_ANOTHER_TOY_TOKEN';
  assert.doesNotThrow(() => parseConfig(JSON.stringify(layer)));
  layer.credentials.names[0].value = 'invented-value';
  refused(JSON.stringify(layer), 'invalid_document');
  delete layer.credentials.names[0].value;
  layer.credentials.names[0].name = 'OTHER_TOY_TOKEN';
  refused(JSON.stringify(layer), 'invalid_document');
});

test('fixed secret recognition cannot be disabled by the effect level or empty patterns', () => {
  for (const effectLevel of ['observing', 'required']) {
    const layer = JSON.parse(example);
    layer.router.effectLevel = effectLevel;
    layer.security.secretPatterns = [];
    assert.equal(parseConfig(JSON.stringify(layer)).router?.effectLevel, effectLevel);
    layer.models[0].model = toyToken;
    refused(JSON.stringify(layer), 'secret_value');
    layer.models[0].model = 'toy';
    layer.router.timeoutMs = 0;
    refused(JSON.stringify(layer), 'invalid_document');
  }
});

test('custom patterns compile with Unicode semantics and scan decoded values', () => {
  assert.doesNotThrow(() => parseConfig(example));
  const layer = JSON.parse(example);
  layer.security.secretPatterns = ['TOY_VALUE_[A-Z]{4}'];
  layer.models[0].model = 'TOY_VALUE_ABCD';
  refused(JSON.stringify(layer), 'secret_value');
  layer.security.secretPatterns = ['['];
  refused(JSON.stringify(layer), 'invalid_pattern');
});

test('exact decimal tokens guard versions, budgets and integer timeouts before rounding', () => {
  for (const [field, token, expected] of [
    ['schemaVersion', '1.00000000000000001', 'invalid_document'],
    ['schemaVersion', '1e-9999', 'invalid_document'],
    ['schemaVersion', '1e9999', 'unsupported_version'],
    ['schemaVersion', '10e-1', 'accept'],
    ['maxBudgetUsd', '-1e-9999', 'invalid_document'],
    ['maxBudgetUsd', '9007199254740991.01', 'invalid_document'],
    ['maxBudgetUsd', '0', 'accept'],
    ['timeoutMs', '1.00000000000000001', 'invalid_document'],
    ['timeoutMs', '2147483648', 'invalid_document'],
    ['timeoutMs', '1', 'accept'],
  ]) {
    const text =
      field === 'schemaVersion'
        ? '{"schemaVersion":' + token + '}'
        : '{"schemaVersion":1,"router":{"' + field + '":' + token + '}}';
    if (expected === 'accept') assert.doesNotThrow(() => parseConfig(text));
    else refused(text, expected!);
  }
});

test('context boundaries remain closed until their phases while stage records have fixed identifiers', () => {
  for (const context of [
    'evidence',
    'review',
    'mergeGovernance',
    'observation',
    'execution',
    'evaluation',
    'pricing',
  ])
    refused(JSON.stringify({ schemaVersion: 1, [context]: {} }), 'invalid_document');
  const document = {
    schemaVersion: 1,
    delivery: {
      stages: [
        {
          component: 'toy-router',
          stage: 'built',
          date: '2026-01-01',
          evidence: 'toy-evidence',
          decision: 'toy-decision',
        },
      ],
    },
  };
  assert.doesNotThrow(() => parseConfig(JSON.stringify(document)));
  document.delivery.stages[0]!.stage = 'unknown';
  refused(JSON.stringify(document), 'invalid_document');
  document.delivery.stages[0]!.stage = 'accepted';
  document.delivery.stages[0]!.date = '2026-02-30';
  refused(JSON.stringify(document), 'invalid_document');
});

test('identity duplicates and unsafe model endpoints are refused', () => {
  const layer = JSON.parse(example);
  layer.models.push({ ...layer.models[0] });
  refused(JSON.stringify(layer), 'invalid_document');
  layer.models.pop();
  for (const endpoint of [
    'http://provider.example.invalid',
    'https://user@provider.example.invalid',
    'https://provider.example.invalid/#fragment',
    'not a URL',
  ]) {
    layer.models[0].endpoint = endpoint;
    refused(JSON.stringify(layer), 'invalid_document');
  }
});

test('credential URLs refuse with or without a username while uncredentialed URLs remain allowed', () => {
  for (const user of ['', 'toy']) {
    const url = 'redis://' + user + ':sample@cache.example.invalid';
    refused(JSON.stringify({ schemaVersion: 1, security: { exclude: [url] } }), 'secret_value');
  }
  assert.doesNotThrow(() =>
    parseConfig('{"schemaVersion":1,"security":{"exclude":["redis://cache.example.invalid"]}}'),
  );
});
