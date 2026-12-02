import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CatalogRefusal,
  bundledCatalog,
  modelProvider,
  parseCatalog,
  priceEntry,
  turnCost,
} from '../src/index.ts';

// Invented entries. Model ids and the source host are visibly made up; the rates are round numbers
// chosen for hand calculation.
const source = 'https://example.com/pricing';
const openai = {
  provider: 'openai',
  inputPerMillion: 10,
  outputPerMillion: 50,
  reasoningPerMillion: 50,
  containerSmallPerSession: 0,
  cachedInputPerMillion: 1,
  cacheWrite30mPerMillion: 12.5,
  cacheWrite12hPerMillion: 25,
  longContext: {
    thresholdInputTokens: 272000,
    inputPerMillion: 20,
    cachedInputPerMillion: 2,
    cacheWrite30mPerMillion: 25,
    cacheWrite12hPerMillion: 50,
    outputPerMillion: 75,
  },
  source,
  retrievedAt: '2026-01-02',
};
const anthropic = {
  provider: 'anthropic',
  inputPerMillion: 4,
  outputPerMillion: 20,
  reasoningPerMillion: 20,
  cachedInputPerMillion: 0.2,
  cacheWrite5mPerMillion: 5,
  cacheWrite1hPerMillion: 8,
  source,
  retrievedAt: '2026-01-03',
};
// A copy without the named keys.
const without = (object: object, ...names: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(object).filter(([name]) => !names.includes(name)));
const text = (models: object, head: object = { schemaVersion: 1 }) =>
  JSON.stringify({ ...head, models });
const one = (entry: object, model = 'example-model-a') =>
  priceEntry(parseCatalog(text({ [model]: entry })), model);
const refused =
  (code: string) =>
  (error: unknown): boolean =>
    error instanceof CatalogRefusal && error.code === code;
const invalid = refused('invalid_document');

test('an Anthropic entry has its own optional, complete cache group', () => {
  const cache = without(anthropic, 'provider', 'inputPerMillion', 'outputPerMillion');
  const group = {
    cachedInputPerMillion: 0.2,
    cacheWrite5mPerMillion: 5,
    cacheWrite1hPerMillion: 8,
  };
  const base = without(anthropic, ...Object.keys(group));
  const read = (values: object) => one({ ...base, ...values });
  assert.equal(read({})!.cachedInputPerMillion, undefined);
  assert.ok(Object.keys(cache).length > 0);
  for (const [key, value] of Object.entries(group)) {
    assert.equal((read(group) as unknown as Record<string, unknown>)[key], value);
    assert.throws(() => read(without(group, key)), invalid);
    for (const wrong of [-1, '1', null, NaN, Infinity])
      assert.throws(() => read({ ...group, [key]: wrong }), invalid);
  }
  const zero = Object.fromEntries(Object.keys(group).map((key) => [key, 0]));
  assert.equal((read(zero) as typeof anthropic).cacheWrite1hPerMillion, 0);
  // The OpenAI write tiers and the long-context group do not belong to an Anthropic entry.
  assert.throws(() => read({ ...group, cacheWrite30mPerMillion: 1 }), invalid);
  assert.throws(() => read({ ...group, longContext: openai.longContext }), invalid);
});

test('the bundled Anthropic cache rates match the provider price table', () => {
  // Independent values in cache-read, 5-minute-write, 1-hour-write order (Haiku: prompts up to
  // 100,000 tokens), read from the provider's published per-million table.
  const expected = {
    'claude-fable-5-2': [0.2, 10, 16],
    'claude-fable-5-1': [0.25, 12.5, 20],
    'claude-opus-5-5': [0.2, 5, 8],
    'claude-sonnet-5-5': [0.1, 2.5, 4],
    'claude-haiku-5-5': [0.01, 0.125, 0.2],
  };
  for (const [model, rates] of Object.entries(expected)) {
    const entry = priceEntry(bundledCatalog, model);
    assert.equal(entry?.provider, 'anthropic');
    if (entry?.provider !== 'anthropic') continue;
    assert.deepEqual(
      [entry.cachedInputPerMillion, entry.cacheWrite5mPerMillion, entry.cacheWrite1hPerMillion],
      rates,
    );
    assert.equal('longContext' in entry, false);
    assert.equal('cacheWrite30mPerMillion' in entry, false);
  }
});

test('the OpenAI cache group is optional but all or nothing', async (t) => {
  const plain = without(openai, 'cachedInputPerMillion', 'cacheWrite30mPerMillion');
  const old = without(plain, 'cacheWrite12hPerMillion', 'longContext');
  await t.test('(a) the rates without the group: accepted', () => {
    const entry = one(old)!;
    assert.equal(entry.inputPerMillion, 10);
    assert.equal('longContext' in entry, false);
  });
  await t.test('(b) the full entry: accepted, with its model id', () => {
    assert.deepEqual(one(openai), { ...openai, model: 'example-model-a' });
  });
  await t.test('(c) only cachedInputPerMillion: refused', () => {
    assert.throws(() => one({ ...old, cachedInputPerMillion: 1 }), invalid);
  });
  await t.test('(d) longContext.outputPerMillion -1: refused', () => {
    const longContext = { ...openai.longContext, outputPerMillion: -1 };
    assert.throws(() => one({ ...openai, longContext }), invalid);
  });
  await t.test('(e) thresholdInputTokens 272000.5: refused', () => {
    const longContext = { ...openai.longContext, thresholdInputTokens: 272000.5 };
    assert.throws(() => one({ ...openai, longContext }), invalid);
  });
  await t.test('supplementary: three of four keys, a missing sub-key, a text value', () => {
    assert.throws(() => one(without(openai, 'longContext')), invalid);
    const longContext = without(openai.longContext, 'cacheWrite12hPerMillion');
    assert.throws(() => one({ ...openai, longContext }), invalid);
    assert.throws(() => one({ ...openai, cachedInputPerMillion: '1' }), invalid);
    assert.throws(
      () => one({ ...openai, longContext: { ...openai.longContext, extra: 1 } }),
      invalid,
    );
  });
});

test('entries per model', async (t) => {
  const both = {
    'example-model-a': openai,
    'example-model-b': {
      ...openai,
      inputPerMillion: 1,
      outputPerMillion: 5,
      retrievedAt: '2026-01-04',
    },
  };
  await t.test('each model reads its own entry, with its model id', () => {
    const catalog = parseCatalog(text(both));
    const a = priceEntry(catalog, 'example-model-a');
    const b = priceEntry(catalog, 'example-model-b')!;
    assert.deepEqual(a, { ...openai, model: 'example-model-a' });
    assert.deepEqual(
      [b.model, b.inputPerMillion, b.retrievedAt],
      ['example-model-b', 1, '2026-01-04'],
    );
    assert.equal(turnCost({ input_tokens: 1000000, output_tokens: 0 }, b), 1);
    assert.equal(modelProvider(catalog, 'example-model-b'), 'openai');
  });
  // Changed from the source: a missing model gave a refusal; now it has no entry and no price.
  await t.test('a model without an entry has no entry and no provider', () => {
    const catalog = parseCatalog(text(both));
    assert.equal(priceEntry(catalog, 'example-model-c'), null);
    assert.equal(modelProvider(catalog, 'example-model-c'), null);
    for (const name of ['__proto__', 'constructor', 'toString', 'hasOwnProperty'])
      assert.equal(priceEntry(catalog, name), null);
  });
  await t.test('a negative price, a model field in the entry, models as a list: refused', () => {
    assert.throws(() => one({ ...openai, outputPerMillion: -1 }), invalid);
    assert.throws(() => one({ ...openai, model: 'example-model-a' }), invalid);
    assert.throws(() => parseCatalog(text([])), invalid);
    assert.throws(() => parseCatalog(text({})), invalid);
  });
  // Changed from the source: every entry is checked, not only the requested one.
  await t.test('one broken entry refuses the whole catalog', () => {
    const broken = { ...both, 'example-model-c': { ...openai, inputPerMillion: -1 } };
    assert.throws(() => parseCatalog(text(broken)), invalid);
  });
  // Changed from the source: the flat single-model form without a version is refused.
  await t.test('the flat form without models is refused', () => {
    assert.throws(
      () => parseCatalog(JSON.stringify({ ...openai, model: 'example-model-a' })),
      invalid,
    );
  });
});

test('fields and versions', async (t) => {
  await t.test('unknown and missing fields are refused', () => {
    assert.throws(() => one({ ...openai, extra: 1 }), invalid);
    assert.throws(() => one(without(openai, 'provider')), invalid);
    assert.throws(() => one({ ...openai, provider: 'example' }), invalid);
    assert.throws(() => one(without(openai, 'containerSmallPerSession')), invalid);
    assert.throws(() => one(without(openai, 'reasoningPerMillion')), invalid);
    assert.throws(
      () => parseCatalog(text({ 'example-model-a': openai }, { schemaVersion: 1, extra: 1 })),
      invalid,
    );
  });
  await t.test('source and date are checked', () => {
    assert.throws(() => one({ ...openai, source: 'http://example.com/pricing' }), invalid);
    // Joined at run time, so this file itself holds no URL with credentials.
    const withCredentials = ['https://user', 'secret@example.com/'].join(':');
    assert.throws(() => one({ ...openai, source: withCredentials }), invalid);
    assert.throws(() => one({ ...openai, retrievedAt: '2026-02-30' }), invalid);
    assert.throws(() => one({ ...openai, retrievedAt: '2026-1-02' }), invalid);
    assert.throws(() => one({ ...openai, notes: 'x'.repeat(1025) }), invalid);
    assert.equal(one({ ...openai, notes: 'x'.repeat(1024) })!.notes?.length, 1024);
  });
  await t.test('model ids follow one pattern', () => {
    for (const model of ['Example', '_example', 'example model', '', 'a'.repeat(129)])
      assert.throws(() => parseCatalog(text({ [model]: openai })), invalid);
    assert.ok(one(openai, 'example-1.2_b'));
  });
  await t.test('the version: missing or malformed is invalid, another integer unsupported', () => {
    const models = { 'example-model-a': openai };
    assert.throws(() => parseCatalog(text(models, {})), invalid);
    for (const version of ['1', 0, -1, 1.5, null])
      assert.throws(() => parseCatalog(text(models, { schemaVersion: version })), invalid);
    assert.throws(
      () => parseCatalog(text(models, { schemaVersion: 2 })),
      refused('unsupported_version'),
    );
  });
  await t.test('text that is not JSON is invalid_json', () => {
    assert.throws(() => parseCatalog('{'), refused('invalid_json'));
    assert.throws(() => parseCatalog(42 as unknown as string), refused('invalid_json'));
    assert.throws(() => parseCatalog(' '.repeat(1024 * 1024 + 1)), invalid);
  });
  await t.test('a prompt threshold is complete and positive', () => {
    const promptThreshold = { inputTokens: 100000, inputPerMillion: 0.5, outputPerMillion: 2.5 };
    assert.deepEqual(one({ ...anthropic, promptThreshold })!.promptThreshold, promptThreshold);
    assert.throws(
      () => one({ ...anthropic, promptThreshold: { ...promptThreshold, inputTokens: 0 } }),
      invalid,
    );
    assert.throws(
      () => one({ ...anthropic, promptThreshold: without(promptThreshold, 'outputPerMillion') }),
      invalid,
    );
    assert.throws(
      () => one({ ...anthropic, promptThreshold: { ...promptThreshold, extra: 1 } }),
      invalid,
    );
  });
  await t.test('a parsed catalog is frozen', () => {
    const catalog = parseCatalog(text({ 'example-model-a': openai }));
    assert.ok(Object.isFrozen(catalog) && Object.isFrozen(catalog.models));
    assert.ok(Object.isFrozen(catalog.models['example-model-a']));
  });
});
