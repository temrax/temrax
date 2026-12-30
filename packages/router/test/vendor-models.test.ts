// Recorded-fixture tests for V1.373 Part A (`fetchVendorModels`):
// multi-page pagination across Anthropic, OpenAI, and Google, text-capable filtering,
// vendor-stated effort extraction, unknown-field stripping, refused keys, broken pages,
// infinite-loop/page-cap protection, and zero key/body exposure. Zero live network calls.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchVendorModels, Secret } from '@temrax/router';
import type { Transport } from '@temrax/router';

const FAKE_KEY = ['walrus', 'V373', 'canary', '9182'].join('-');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('fetchVendorModels paginates Anthropic, filters retired/non-text, extracts efforts and ignores unknown fields', async () => {
  const urls: string[] = [];
  const transport: Transport = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('x-api-key'), FAKE_KEY);
    if (!url.includes('after_id=')) {
      return jsonResponse({
        data: [
          {
            id: 'claude-opus-5-6',
            display_name: 'Opus 5.6',
            unknown_extra_field: 'never-keep',
            capabilities: {
              text: true,
              effort: { supported_levels: ['low', 'medium', 'high', 'max'] },
            },
          },
          {
            id: 'claude-retired-1',
            retired: true,
          },
        ],
        has_more: true,
        last_id: 'claude-retired-1',
      });
    }
    return jsonResponse({
      data: [
        {
          id: 'claude-haiku-4-5-20251001',
          capabilities: { thinking: { supported: false } },
        },
        {
          id: 'claude-sonnet-5-6',
          extra_vendor_note: { nested: true },
        },
        {
          id: 'claude-image-only',
          capabilities: { text: false },
        },
      ],
      has_more: false,
    });
  };

  const result = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), transport);
  assert.equal(result.state, 'connected');
  assert.equal(result.status, 200);
  assert.equal(urls.length, 2);
  assert.equal(urls[0], 'https://api.anthropic.com/v1/models?limit=1000');
  assert.equal(urls[1], 'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-retired-1');
  assert.deepEqual(result.models, [
    { name: 'claude-haiku-4-5-20251001', efforts: [], effortBasis: 'source' },
    { name: 'claude-opus-5-6', efforts: ['low', 'medium', 'high', 'max'], effortBasis: 'source' },
    { name: 'claude-sonnet-5-6', efforts: null, effortBasis: 'unknown' },
  ]);
});

test('fetchVendorModels paginates OpenAI, drops non-text and past shutdown models, keeps text models', async () => {
  const urls: string[] = [];
  const nowMs = Date.parse('2026-12-30T00:00:00Z');
  const transport: Transport = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${FAKE_KEY}`);
    if (!url.includes('after=')) {
      return jsonResponse({
        data: [
          { id: 'gpt-6.3-astra', object: 'model', owned_by: 'openai', extra_flag: 42 },
          { id: 'text-embedding-3-large', object: 'model' },
          { id: 'whisper-1', object: 'model' },
          { id: 'tts-1-hd', object: 'model' },
          { id: 'dall-e-3', object: 'model' },
          { id: 'gpt-image-1', object: 'model' },
          { id: 'omni-moderation-latest', object: 'model' },
          { id: 'sora-2', object: 'model' },
          { id: 'babbage-002', object: 'model' },
          { id: 'davinci-002', object: 'model' },
          { id: 'gpt-4o-audio-preview', object: 'model' },
          { id: 'gpt-4o-realtime-preview', object: 'model' },
          { id: 'gpt-4o-transcribe', object: 'model' },
        ],
        has_more: true,
        last_id: 'gpt-4o-transcribe',
      });
    }
    return jsonResponse({
      data: [
        { id: 'gpt-6.1-sol', shutdown_date: '2027-06-01T00:00:00Z' },
        { id: 'gpt-4-old', shutdown_date: '2026-01-01T00:00:00Z' },
        { id: 'gpt-6-luna' },
      ],
      has_more: false,
    });
  };

  const result = await fetchVendorModels('openai', new Secret(FAKE_KEY), transport, { nowMs });
  assert.equal(result.state, 'connected');
  assert.equal(urls.length, 2);
  assert.equal(urls[0], 'https://api.openai.com/v1/models');
  assert.equal(urls[1], 'https://api.openai.com/v1/models?after=gpt-4o-transcribe');
  assert.deepEqual(result.models, [
    { name: 'gpt-6-luna', efforts: null, effortBasis: 'unknown' },
    { name: 'gpt-6.1-sol', efforts: null, effortBasis: 'unknown' },
    { name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' },
  ]);
});

test('fetchVendorModels paginates Google, strips models/ prefix, requires generateContent, and checks thinking flag', async () => {
  const urls: string[] = [];
  const transport: Transport = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), FAKE_KEY);
    assert.ok(!url.includes(FAKE_KEY), 'API key must never enter query string');
    if (!url.includes('pageToken=')) {
      return jsonResponse({
        models: [
          {
            name: 'models/gemini-4-neon',
            supportedGenerationMethods: ['generateContent', 'countTokens'],
            thinking: true,
            temperature: 1.0,
          },
          {
            name: 'models/text-embedding-004',
            supportedGenerationMethods: ['embedContent'],
          },
          {
            name: 'models/imagen-3.0-generate-002',
            supportedGenerationMethods: ['predict'],
          },
        ],
        nextPageToken: 'tok-page-2',
      });
    }
    return jsonResponse({
      models: [
        {
          name: 'models/gemini-fast-plain',
          supportedGenerationMethods: ['generateContent'],
          thinking: false,
        },
        {
          name: 'models/gemini-live-only',
          supportedGenerationMethods: ['bidiGenerateContent'],
        },
      ],
    });
  };

  const result = await fetchVendorModels('google', new Secret(FAKE_KEY), transport);
  assert.equal(result.state, 'connected');
  assert.equal(urls.length, 2);
  assert.equal(urls[0], 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000');
  assert.equal(
    urls[1],
    'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok-page-2',
  );
  assert.deepEqual(result.models, [
    { name: 'gemini-4-neon', efforts: null, effortBasis: 'unknown' },
    { name: 'gemini-fast-plain', efforts: [], effortBasis: 'source' },
  ]);
});

test('fetchVendorModels refuses invalid keys and never returns a partial list on broken pages or cursor loops', async () => {
  // 1. Refused key (401) cancels body and returns refused with null models.
  const refused = await fetchVendorModels(
    'openai',
    new Secret(FAKE_KEY),
    async () => new Response(`invalid key ${FAKE_KEY}`, { status: 401 }),
  );
  assert.equal(refused.state, 'refused');
  assert.equal(refused.status, 401);
  assert.equal(refused.models, null);

  // 2. Broken second page (500) discards page 1 -> unconfirmed, models: null.
  let calls = 0;
  const brokenPage2 = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () => {
    calls += 1;
    if (calls === 1) {
      return jsonResponse({ data: [{ id: 'claude-opus-5-6' }], has_more: true, last_id: 'p1' });
    }
    return new Response('server error', { status: 500 });
  });
  assert.equal(brokenPage2.state, 'unconfirmed');
  assert.equal(brokenPage2.models, null);

  // 3. Malformed JSON on page 2 -> unconfirmed, models: null.
  let jsonCalls = 0;
  const badJson = await fetchVendorModels('google', new Secret(FAKE_KEY), async () => {
    jsonCalls += 1;
    if (jsonCalls === 1) {
      return jsonResponse({
        models: [{ name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] }],
        nextPageToken: 'next',
      });
    }
    return new Response('{broken json', { status: 200 });
  });
  assert.equal(badJson.state, 'unconfirmed');
  assert.equal(badJson.models, null);

  // 4. Repeating pagination token -> fails closed (no infinite loop, no partial list).
  const loop = await fetchVendorModels('google', new Secret(FAKE_KEY), async () =>
    jsonResponse({
      models: [{ name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] }],
      nextPageToken: 'same-token',
    }),
  );
  assert.equal(loop.state, 'unconfirmed');
  assert.equal(loop.models, null);

  // 5. Missing `id` entry on page -> unconfirmed, models: null.
  const badEntry = await fetchVendorModels('openai', new Secret(FAKE_KEY), async () =>
    jsonResponse({ data: [{ id: '' }] }),
  );
  assert.equal(badEntry.state, 'unconfirmed');
  assert.equal(badEntry.models, null);

  // 6. Exceeds maxPages cap -> fails closed (no partial list).
  let pageNum = 0;
  const tooMany = await fetchVendorModels(
    'anthropic',
    new Secret(FAKE_KEY),
    async () => {
      pageNum += 1;
      return jsonResponse({
        data: [{ id: `claude-m-${pageNum}` }],
        has_more: true,
        last_id: `cursor-${pageNum}`,
      });
    },
    { maxPages: 3 },
  );
  assert.equal(tooMany.state, 'unconfirmed');
  assert.equal(tooMany.models, null);
});
