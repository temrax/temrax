import assert from 'node:assert/strict';
import test from 'node:test';
import { geminiApiProvider } from '../src/index.ts';
import { matched } from '../src/providers/gemini-tools.ts';
import {
  call,
  carbon,
  exercise,
  first,
  google,
  neon,
  reply,
  usage,
  verdict,
} from './support/google.ts';
import { LIMITS } from './support/jobs.ts';

for (const [model, level] of [
  [neon, 'low'],
  [neon, 'medium'],
  [neon, 'high'],
  [neon, 'xhigh'],
  [carbon, 'low'],
  [carbon, 'medium'],
  [carbon, 'high'],
] as const) {
  test('counts the full unstored request for ' + model + ' at ' + level, async () => {
    const response = reply([verdict], 'STOP', usage, model);
    const { result, requests } = await exercise([() => Response.json(response)], {
      request: { profiles: [google(model, level)] },
    });
    assert.equal(result.status, 'finished', JSON.stringify(result));
    const base = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':';
    assert.deepEqual(
      requests.map((r) => r.url),
      [base + 'countTokens', base + 'generateContent'],
    );
    for (const { init } of requests) {
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'invented-for-the-stub');
    }
    const body = requests[1]!.body;
    assert.deepEqual(requests[0]!.body, { generateContentRequest: body });
    assert.deepEqual(Object.keys(body).sort(), [
      'contents',
      'generationConfig',
      'model',
      'serviceTier',
      'store',
      'systemInstruction',
      'tools',
    ]);
    assert.deepEqual(
      [body.store, body.serviceTier, body.model],
      [false, 'standard', 'models/' + model],
    );
    assert.deepEqual(body.generationConfig, {
      thinkingConfig: { thinkingLevel: level.toUpperCase() },
      maxOutputTokens: 32768,
    });
    const tools = body.tools as {
      functionDeclarations: { name: string; parametersJsonSchema: { type: string } }[];
    }[];
    assert.equal(tools.length, 1);
    assert.deepEqual(Object.keys(tools[0]!), ['functionDeclarations']);
    const declarations = tools[0]!.functionDeclarations;
    assert.deepEqual(declarations.map((d) => d.name).sort(), [
      'list_files',
      'read_diff',
      'read_file',
      'search_code',
    ]);
    assert.ok(declarations.every((d) => d.parametersJsonSchema.type === 'object'));
  });
}

test('an invalid effort or unlisted model never reaches the counter', async () => {
  for (const profile of [google(carbon, 'xhigh'), google(neon, 'unknown'), google('unlisted')]) {
    const { requests, result } = await exercise([], { request: { profiles: [profile] } });
    assert.deepEqual(requests, []);
    assert.equal(result.status, 'blocked');
  }
  assert.throws(() =>
    geminiApiProvider({ baseUrl: 'http://stub.invalid', transport: async () => Response.json({}) }),
  );
});

test('preserve parallel calls in order, send each result once, keep thoughts out of the verdict and records', async () => {
  const parts = [{ thought: true, text: 'internal' }, first('a'), call('b')];
  const { requests, result, answer } = await exercise([
    () => Response.json(reply(parts)),
    () => Response.json(reply([{ thought: true, text: 'VERDICT: REQUEST_CHANGES' }, verdict])),
  ]);
  assert.equal(result.status, 'finished');
  assert.equal(answer.text, 'VERDICT: APPROVE');
  assert.equal(requests.length, 4);
  const second = requests[3]!.body;
  assert.deepEqual(requests[2]!.body, { generateContentRequest: second });
  const messages = second.contents as {
    role: string;
    parts: { functionResponse: { id: string; name: string; response: { output: string } } }[];
  }[];
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'model', 'user'],
  );
  assert.deepEqual(messages[1]!.parts, parts);
  const sent = messages[2]!.parts.map((p) => p.functionResponse);
  assert.deepEqual(
    sent.map((p) => [p.id, p.name]),
    [
      ['a', 'read_diff'],
      ['b', 'read_diff'],
    ],
  );
  assert.ok(sent.every((p) => p.response.output.length > 0));
  assert.doesNotMatch(JSON.stringify(answer), /private-signature|internal|invented-for-the-stub/);
  const expected = parts.slice(1).map((_, i) => ({ name: 'read_diff', id: i ? 'b' : 'a' }));
  assert.ok(matched(expected, messages[2]!.parts));
  sent[1]!.id = 'unknown';
  assert.ok(!matched(expected, messages[2]!.parts));
});

test('invalid parts, missing signature, duplicate ids and unsupported tools never cause a second request', async () => {
  for (const parts of [
    [call('a')],
    [first('a'), call('a')],
    [first('')],
    [{ ...first('a'), functionCall: { id: 'a', name: 'search_web', args: {} } }],
    [{ functionResponse: { id: 'unknown' } }],
    [{ thought: true, text: 'VERDICT: APPROVE' }],
    [{ fileData: {} }, verdict],
    [],
  ]) {
    const { result, requests } = await exercise([() => Response.json(reply(parts))]);
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, 'invalid_response');
    assert.equal(requests.length, 2);
  }
  const { requests, result } = await exercise([
    () => Response.json(reply([first('a')])),
    () => Response.json(reply([first('a')])),
  ]);
  assert.equal(result.status, 'blocked');
  assert.equal(requests.length, 4);
});

test('exact model evidence and a bounded number of calls', async () => {
  for (const model of [neon + '-preview', carbon, '']) {
    const { result } = await exercise([
      () => Response.json(reply([verdict], 'STOP', usage, model)),
    ]);
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, 'model_mismatch');
  }
  const { result, requests } = await exercise(
    [() => Response.json(reply([first('a'), call('b')]))],
    { limits: { functionCalls: 1 } },
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.cause, 'limit_exceeded');
  assert.equal(requests.length, 2);
});

test('all three halt sources preserve the first round and forbid a further request', async () => {
  for (const [kind, cause] of [
    ['abort', 'interrupted'],
    ['deadline', 'time_limit_exceeded'],
    ['turn', 'limit_exceeded'],
  ]) {
    let time = 0;
    const controller = new AbortController();
    const { result, requests } = await exercise(
      [
        () => Response.json(reply([first('a')])),
        () => {
          if (kind === 'abort') controller.abort();
          else time = kind === 'turn' ? 20 : LIMITS.limits.jobTimeoutMs + 1;
          throw new Error('halt');
        },
      ],
      { request: { signal: controller.signal }, clock: () => time, limits: { turnMs: 20 } },
    );
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, cause);
    assert.equal(result.schemaVersion, 3);
    assert.equal(result.attempts[0]?.costCoverage, 'partial');
    assert.equal(result.attempts[0]?.apiEquivalentCostUsd, 0.000417);
    assert.equal(requests.length, 4);
  }
});
