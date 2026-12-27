// The free check of an API key: one call to the fixed address of the vendor, with the network rules
// of the router. The vendor is a stand-in and every value is invented.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { checkConnection, Secret } from '@temrax/router';
import type { ConnectionProvider } from '@temrax/router';

const VALUE = 'invented-key-value-4815162342-never-real';
const ADDRESSES = {
  anthropic: ['https://api.anthropic.com/v1/models?limit=1', 'x-api-key', VALUE],
  google: [
    'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1',
    'x-goog-api-key',
    VALUE,
  ],
  openai: ['https://api.openai.com/v1/models', 'authorization', ['Bearer', VALUE].join(' ')],
} as const;
/** What a vendor wants beside the key. Without its version Anthropic refuses every key. */
const BESIDE = {
  anthropic: [['anthropic-version', '2026-10-21']],
  google: [],
  openai: [],
} as const;
const vendors = Object.keys(ADDRESSES) as ConnectionProvider[];

test('each vendor gets one call at its own address, with the key in its header alone', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  for (const vendor of vendors) {
    const calls: { url: string; init: RequestInit }[] = [];
    const answer = await checkConnection(vendor, new Secret(VALUE), async (url, init) => {
      calls.push({ url, init });
      return new Response(vendor === 'google' ? '{"models":[]}' : '{"data":[]}');
    });
    const [address, header, value] = ADDRESSES[vendor];
    assert.deepEqual(answer, { state: 'connected', host: new URL(address).host, status: 200 });
    assert.equal(calls.length, 1);
    const [{ url, init }] = calls as [(typeof calls)[number]];
    assert.equal(url, address);
    assert.deepEqual([init.method, init.redirect, init.body], ['GET', 'error', undefined]);
    assert.deepEqual([...new Headers(init.headers)].sort(), [...BESIDE[vendor], [header, value]]);
    // It ends after 15 seconds.
    assert.equal(init.signal, timeout.mock.calls.at(-1)!.result);
    assert.deepEqual(timeout.mock.calls.at(-1)!.arguments, [15_000]);
  }
});

test('only an answer about the key counts as its refusal', async () => {
  const answers = {
    // This text is no list of models.
    unconfirmed: [200, 204, 404, 408, 429, 500, 503],
    refused: [400, 401, 403],
  } as const;
  for (const vendor of vendors)
    for (const [state, list] of Object.entries(answers))
      for (const status of list) {
        const text = status === 204 ? null : `the key ${VALUE}`;
        const transport = async () => new Response(text, { status });
        const answer = await checkConnection(vendor, new Secret(VALUE), transport);
        assert.deepEqual([answer.state, answer.status], [state, status], vendor);
        assert.ok(!JSON.stringify(answer).includes(VALUE));
      }
});

test('no answer, a late one and one that leads elsewhere confirm nothing', async (t) => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(request.url!);
    if (request.url === '/late') return;
    response.writeHead(302, { location: '/elsewhere' }).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const nothing = { state: 'unconfirmed', host: 'api.openai.com', status: null };
  const check = (path: string, answerMs?: number) =>
    checkConnection('openai', new Secret(VALUE), (_url, init) => fetch(at + path, init), answerMs);
  assert.deepEqual(await check('/moved'), nothing);
  assert.deepEqual(await check('/late', 50), nothing);
  assert.deepEqual(seen, ['/moved', '/late']);
  // The answer begins and never ends.
  const endless = async (_url: string, { signal }: RequestInit) => {
    const start = (body: ReadableStreamDefaultController) =>
      signal!.addEventListener('abort', () => body.error(signal!.reason));
    return new Response(new ReadableStream({ start }));
  };
  assert.deepEqual(await checkConnection('openai', new Secret(VALUE), endless, 50), {
    ...nothing,
    status: 200,
  });
  const broken = async () => assert.fail(`the line broke with ${VALUE}`);
  assert.deepEqual(await checkConnection('openai', new Secret(VALUE), broken), nothing);
});

test('J5: only the vendor own model list shape and valid entries confirm a key', async () => {
  const badBodies: Record<ConnectionProvider, readonly string[]> = {
    openai: ['{"models":[]}', '{"models":[false]}', '{"data":[false]}', '{"data":[{"id":""}]}'],
    anthropic: ['{"models":[]}', '{"data":[null]}', '{"data":[{}]}', '{"data":[{"id":"  "}]}'],
    google: [
      '{"data":[]}',
      '{"models":[false]}',
      '{"models":[{"id":"x"}]}',
      '{"models":[{"name":""}]}',
    ],
  };
  for (const vendor of vendors) {
    for (const body of badBodies[vendor]) {
      const answer = await checkConnection(
        vendor,
        new Secret(VALUE),
        async () => new Response(body),
      );
      assert.equal(answer.state, 'unconfirmed', `${vendor}: ${body}`);
      assert.equal(answer.status, 200, `${vendor}: ${body}`);
    }
    const goodBody =
      vendor === 'google'
        ? '{"models":[{"name":"models/gemini-2.5-pro"}]}'
        : '{"data":[{"id":"model-1"}]}';
    const good = await checkConnection(
      vendor,
      new Secret(VALUE),
      async () => new Response(goodBody),
    );
    assert.equal(good.state, 'connected', vendor);
  }
});
