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

test('fetchVendorModels paginates Anthropic, filters retired entries, extracts efforts and ignores unknown fields', async () => {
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
              effort: {
                supported: true,
                high: { supported: true },
                low: { supported: true },
                max: { supported: true },
                medium: { supported: true },
                xhigh: null,
              },
            },
          },
          {
            id: 'claude-retired-1',
            lifecycle: 'retired',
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
          lifecycle: 'deprecated',
          retires_at: '2020-01-01T00:00:00Z',
          capabilities: { effort: { supported: false }, thinking: { supported: false } },
        },
        {
          id: 'claude-sonnet-5-6',
          lifecycle: 'active',
          capabilities: null,
          extra_vendor_note: { nested: true },
        },
        {
          id: 'claude-retired-2',
          lifecycle: 'retired',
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
          {
            id: 'gpt-6.3-astra',
            object: 'model',
            owned_by: 'openai',
            extra_flag: 42,
            shutdown_date: null,
          },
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
        { id: 'gpt-6.1-sol', shutdown_date: '2027-06-01' },
        { id: 'gpt-4-old', shutdown_date: '2026-01-01' },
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

test('fetchVendorModels refuses malformed model names and malformed record fields on page 2 across all three vendors', async () => {
  // 1. Two-page mock across all 3 vendors with 'broken name' on page 2 must fail closed.
  const anthropicBroken = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async (url) =>
    !url.includes('after_id=')
      ? jsonResponse({ data: [{ id: 'claude-opus-5-6' }], has_more: true, last_id: 'p1' })
      : jsonResponse({ data: [{ id: 'broken name' }], has_more: false }),
  );
  assert.equal(anthropicBroken.state, 'unconfirmed');
  assert.equal(anthropicBroken.models, null);

  const openaiBroken = await fetchVendorModels('openai', new Secret(FAKE_KEY), async (url) =>
    !url.includes('after=')
      ? jsonResponse({ data: [{ id: 'gpt-6.3-astra' }], has_more: true, last_id: 'p1' })
      : jsonResponse({ data: [{ id: 'broken name' }], has_more: false }),
  );
  assert.equal(openaiBroken.state, 'unconfirmed');
  assert.equal(openaiBroken.models, null);

  const googleBroken = await fetchVendorModels('google', new Secret(FAKE_KEY), async (url) =>
    !url.includes('pageToken=')
      ? jsonResponse({
          models: [
            { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
        })
      : jsonResponse({
          models: [{ name: 'models/broken name', supportedGenerationMethods: ['generateContent'] }],
        }),
  );
  assert.equal(googleBroken.state, 'unconfirmed');
  assert.equal(googleBroken.models, null);

  // Leading/trailing whitespace is also refused rather than silently trimmed.
  const padded = await fetchVendorModels('openai', new Secret(FAKE_KEY), async () =>
    jsonResponse({ data: [{ id: ' gpt-6.3-astra ' }], has_more: false }),
  );
  assert.equal(padded.state, 'unconfirmed');
  assert.equal(padded.models, null);

  // 2. Google supportedGenerationMethods: 42 or [123] on page 2 must fail closed (never drop page 2 silently).
  for (const badMethods of [42, ['generateContent', 123], 'generateContent']) {
    const res = await fetchVendorModels('google', new Secret(FAKE_KEY), async (url) =>
      !url.includes('pageToken=')
        ? jsonResponse({
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
            ],
            nextPageToken: 'p2',
          })
        : jsonResponse({
            models: [{ name: 'models/gemini-4-carbon', supportedGenerationMethods: badMethods }],
          }),
    );
    assert.equal(res.state, 'unconfirmed');
    assert.equal(res.models, null);
  }

  // 3. Valid explicit non-text models on page 2 are still filtered cleanly while returning connected.
  const googleFiltered = await fetchVendorModels('google', new Secret(FAKE_KEY), async (url) =>
    !url.includes('pageToken=')
      ? jsonResponse({
          models: [
            { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
        })
      : jsonResponse({
          models: [
            { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
          ],
        }),
  );
  assert.equal(googleFiltered.state, 'connected');
  assert.deepEqual(googleFiltered.models, [
    { name: 'gemini-4-neon', efforts: null, effortBasis: 'unknown' },
  ]);

  // 4. A deprecated model stays visible until retirement. A malformed lifecycle rejects the page.
  const anthropicCapObj = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () =>
    jsonResponse({
      data: [
        { id: 'claude-text-ok', lifecycle: 'deprecated' },
        { id: 'claude-retired', lifecycle: 'retired' },
      ],
      has_more: false,
    }),
  );
  assert.equal(anthropicCapObj.state, 'connected');
  assert.deepEqual(anthropicCapObj.models, [
    { name: 'claude-text-ok', efforts: null, effortBasis: 'unknown' },
  ]);

  const anthropicBadCap = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () =>
    jsonResponse({ data: [{ id: 'claude-bad', lifecycle: 42 }], has_more: false }),
  );
  assert.equal(anthropicBadCap.state, 'unconfirmed');
  assert.equal(anthropicBadCap.models, null);

  // 5. Google wrong envelopes without `models` fail closed on page 1 and page 2,
  // while legitimate `models: []` and `models` with additional fields stay connected.
  for (const wrongEnvelope of [{ error: { message: 'no list' } }, { data: [{ id: 'b' }] }, {}]) {
    const page1Wrong = await fetchVendorModels('google', new Secret(FAKE_KEY), async () =>
      jsonResponse(wrongEnvelope),
    );
    assert.equal(page1Wrong.state, 'unconfirmed');
    assert.equal(page1Wrong.models, null);

    const page2Wrong = await fetchVendorModels('google', new Secret(FAKE_KEY), async (url) =>
      !url.includes('pageToken=')
        ? jsonResponse({
            models: [
              { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
            ],
            nextPageToken: 'p2',
          })
        : jsonResponse(wrongEnvelope),
    );
    assert.equal(page2Wrong.state, 'unconfirmed');
    assert.equal(page2Wrong.models, null);
  }

  const googleEmpty = await fetchVendorModels('google', new Secret(FAKE_KEY), async () =>
    jsonResponse({ models: [] }),
  );
  assert.equal(googleEmpty.state, 'connected');
  assert.deepEqual(googleEmpty.models, []);

  const googleExtraFields = await fetchVendorModels('google', new Secret(FAKE_KEY), async (url) =>
    !url.includes('pageToken=')
      ? jsonResponse({
          models: [
            { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
          vendorMeta: { region: 'global' },
        })
      : jsonResponse({ models: [], extraFlag: true }),
  );
  assert.equal(googleExtraFields.state, 'connected');
  assert.deepEqual(googleExtraFields.models, [
    { name: 'gemini-4-neon', efforts: null, effortBasis: 'unknown' },
  ]);
});

test('fetchVendorModels keeps OpenAI ft: text models with non-text custom suffixes and requires Anthropic has_more', async () => {
  // 1. OpenAI fine-tuned text models keep custom suffixes like `my-image-assistant`, while non-text bases stay filtered.
  const openAiFt = await fetchVendorModels('openai', new Secret(FAKE_KEY), async () =>
    jsonResponse({
      data: [
        { id: 'ft:gpt-4.1:org:my-image-assistant:abc' },
        { id: 'ft:gpt-4o-mini:org:audio-notes:xyz' },
        { id: 'ft:babbage-002:org:chat-helper:111' },
        { id: 'ft:davinci-002:org:text-helper:222' },
        { id: 'ft:gpt-4o-audio-preview:org:voice:333' },
        { id: 'gpt-image-1' },
      ],
      has_more: false,
    }),
  );
  assert.equal(openAiFt.state, 'connected');
  assert.deepEqual(openAiFt.models, [
    { name: 'ft:gpt-4.1:org:my-image-assistant:abc', efforts: null, effortBasis: 'unknown' },
    { name: 'ft:gpt-4o-mini:org:audio-notes:xyz', efforts: null, effortBasis: 'unknown' },
  ]);

  // 2. Anthropic responses omitting `has_more` fail closed on page 1 (non-empty or empty) and page 2.
  for (const body of [{ data: [{ id: 'claude-opus-5-6' }] }, { data: [] }]) {
    const missing = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () =>
      jsonResponse(body),
    );
    assert.equal(missing.state, 'unconfirmed');
    assert.equal(missing.models, null);
  }
  const missingPage2 = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async (url) =>
    !url.includes('after_id=')
      ? jsonResponse({ data: [{ id: 'claude-opus-5-6' }], has_more: true, last_id: 'p1' })
      : jsonResponse({ data: [{ id: 'claude-sonnet-5-6' }] }),
  );
  assert.equal(missingPage2.state, 'unconfirmed');
  assert.equal(missingPage2.models, null);

  // Counterpart: explicit `has_more: false` confirms the complete Anthropic list.
  const complete = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () =>
    jsonResponse({ data: [{ id: 'claude-opus-5-6' }], has_more: false }),
  );
  assert.equal(complete.state, 'connected');
  assert.deepEqual(complete.models, [
    { name: 'claude-opus-5-6', efforts: null, effortBasis: 'unknown' },
  ]);
});

test('unknown capabilities and effort without levels do not confirm an empty effort list', async () => {
  for (const capabilities of [
    null,
    { effort: { supported: true }, thinking: { supported: false } },
  ]) {
    const result = await fetchVendorModels('anthropic', new Secret(FAKE_KEY), async () =>
      jsonResponse({
        data: [{ id: 'claude-text-ok', capabilities }],
        has_more: false,
      }),
    );
    assert.equal(result.state, 'connected');
    assert.deepEqual(result.models, [
      { name: 'claude-text-ok', efforts: null, effortBasis: 'unknown' },
    ]);
  }
});

test('per-level flags include new efforts and exclude unsupported levels, including on later pages', async () => {
  const fetchList = (effort: unknown) =>
    fetchVendorModels('anthropic', new Secret(FAKE_KEY), async (url) =>
      url.includes('after_id=')
        ? jsonResponse({
            data: [{ id: 'claude-future', capabilities: { effort } }],
            has_more: false,
          })
        : jsonResponse({
            data: [{ id: 'claude-base', capabilities: null }],
            has_more: true,
            last_id: 'claude-base',
          }),
    );
  const result = await fetchList({
    supported: true,
    low: { supported: true },
    medium: { supported: false },
    high: { supported: true },
    xhigh: { supported: false },
    max: { supported: true },
    future: { supported: true },
  });
  assert.equal(result.state, 'connected');
  assert.deepEqual(result.models, [
    { name: 'claude-base', efforts: null, effortBasis: 'unknown' },
    { name: 'claude-future', efforts: ['low', 'high', 'max', 'future'], effortBasis: 'source' },
  ]);
  for (const high of [true, {}, { supported: 'yes' }]) {
    const bad = await fetchList({ supported: true, high });
    assert.equal(bad.state, 'unconfirmed');
    assert.equal(bad.models, null);
  }
});

test('OpenAI must confirm completion or provide a cursor, including on a later page', async () => {
  for (const page of [
    { data: [{ id: 'gpt-new' }] },
    { data: [], has_more: true },
    { data: [{ id: 'gpt-new' }], has_more: true, last_id: null },
    { data: [{ id: 'gpt-new' }], has_more: true, last_id: ' ' },
  ]) {
    let requests = 0;
    const result = await fetchVendorModels('openai', new Secret(FAKE_KEY), async () => {
      requests++;
      if (requests === 1)
        return jsonResponse({ data: [{ id: 'gpt-first' }], has_more: true, last_id: 'gpt-first' });
      return jsonResponse(page);
    });
    assert.equal(requests, 2);
    assert.equal(result.state, 'unconfirmed');
    assert.equal(result.models, null);
  }
});

test('a malformed shutdown date or a doubled resource prefix cannot replace a complete list', async () => {
  for (const shutdown_date of ['', '2026-02-30', 'tomorrow']) {
    const invalid = await fetchVendorModels('openai', new Secret(FAKE_KEY), async () =>
      jsonResponse({
        data: [{ id: 'gpt-example', shutdown_date }],
        has_more: false,
      }),
    );
    assert.equal(invalid.state, 'unconfirmed');
    assert.equal(invalid.models, null);
  }
  const invalid = await fetchVendorModels('google', new Secret(FAKE_KEY), async () =>
    jsonResponse({
      models: [{ name: 'models/models/example', supportedGenerationMethods: ['generateContent'] }],
    }),
  );
  assert.equal(invalid.state, 'unconfirmed');
  assert.equal(invalid.models, null);
});
