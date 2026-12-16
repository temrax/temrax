// Only the repository supplying the commit pair may release its data. An installation
// or candidate that permits access cannot authorize even the count request.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { PROMPT, reviewOnly } from './support/review.ts';
import { gitPath, makeWorld } from './support/world.ts';

const release = [
  { provider: 'google', operations: ['review'], sides: ['base', 'candidate'], attachments: false },
];
const model = 'gemini-4-neon';
const project = (providerData: unknown) => ({ schemaVersion: 6, security: { providerData } });
const original = reviewOnly('required');
const installation = {
  ...original,
  ...project(release),
  models: [
    ...original.models.filter((p) => p.id !== 'sol'),
    { id: 'sol', provider: 'google', model, family: 'gemini', effort: 'high' },
  ],
  credentials: {
    names: [...original.credentials.names, { provider: 'google', name: 'TEMRAX_TEST_GOOGLE' }],
  },
};

for (const scenario of ['foreign release', 'no key', 'released']) {
  test('Google route with ' + scenario, async (t) => {
    const settings = makeWorld(t, { config: installation });
    const work = makeWorld(t, {
      config: project(scenario === 'foreign release' ? [] : release),
      candidateFiles: { 'temrax.config.json': JSON.stringify(project(release)) },
    });
    const file = join(work.root, 'result.json');
    const requests: string[] = [];
    const exit = await run(
      [
        'route',
        '--repository',
        work.repository,
        '--base',
        work.base,
        '--candidate',
        work.candidate,
        '--config-dir',
        settings.repository,
        '--role',
        'qa-check',
        '--operation',
        'review',
        '--prompt-file',
        work.file('prompt.txt', PROMPT),
        '--result',
        file,
        '--git',
        gitPath(),
      ],
      {
        ...work.host,
        environment: {
          ...work.host.environment,
          ...(scenario === 'no key' ? {} : { TEMRAX_TEST_GOOGLE: 'invented-for-this-test' }),
        },
        transport: async (url) => {
          requests.push(url);
          return Response.json(
            url.endsWith(':countTokens')
              ? { totalTokens: 120 }
              : {
                  modelVersion: model,
                  candidates: [
                    {
                      finishReason: 'STOP',
                      content: { role: 'model', parts: [{ text: 'VERDICT: APPROVE' }] },
                    },
                  ],
                  usageMetadata: {
                    promptTokenCount: 128,
                    cachedContentTokenCount: 20,
                    candidatesTokenCount: 8,
                    totalTokenCount: 136,
                  },
                },
          );
        },
      },
    );
    const line = work.lines.at(-1);
    assert.equal(exit, scenario === 'released' ? EXIT.passed : EXIT.jobBlocked, line);
    const result = parseResult(readFileSync(file, 'utf8'));
    const trace = file + '.requests.jsonl';
    if (scenario !== 'released') {
      assert.deepEqual(requests, []);
      assert.equal(result.status, 'blocked');
      assert.equal(
        result.cause,
        scenario === 'no key' ? 'key_missing' : 'provider_data_unreleased',
      );
      assert.equal(existsSync(trace), false);
      return;
    }
    const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/' + model;
    assert.deepEqual(requests, [endpoint + ':countTokens', endpoint + ':generateContent']);
    assert.equal(result.schemaVersion, 3);
    assert.equal(result.status, 'finished');
    const receipt = JSON.parse(readFileSync(trace, 'utf8'));
    assert.deepEqual(receipt, {
      attempt: 0,
      request: 0,
      countedInput: 120,
      billableInput: 128,
      reservationUsd: 0.49197,
      accountBeforeUsd: 0,
      cachedInput: 20,
      exceeded: true,
    });
  });
}

test('the subscription command never counts tokens and needs both host permission and a working client', async (t) => {
  for (const personal of [null, ['google']]) {
    const work = makeWorld(t, { config: installation, personal });
    const file = join(work.root, 'result.json');
    let requests = 0;
    const exit = await run(
      [
        'route',
        '--repository',
        work.repository,
        '--base',
        work.base,
        '--candidate',
        work.candidate,
        '--role',
        'qa-check',
        '--operation',
        'review',
        '--route',
        'subscription-only',
        '--prompt-file',
        work.file('prompt.txt', PROMPT),
        '--result',
        file,
        '--git',
        gitPath(),
        '--agy',
        join(work.root, 'missing-client.exe'),
      ],
      {
        ...work.host,
        transport: async () => {
          requests++;
          throw new Error('unexpected API');
        },
      },
    );
    assert.equal(exit, EXIT.jobBlocked, work.lines.at(-1));
    assert.equal(requests, 0);
    const result = parseResult(readFileSync(file, 'utf8'));
    assert.equal(result.status, 'blocked');
    assert.equal(result.cause, personal ? 'probe_failed' : 'subscription_not_personal');
    assert.deepEqual(result.attempts, []);
  }
});
