// Two repositories. A supplies the installation settings, B supplies the commit pair. The
// transport records even input counts, so a refusal must leave it completely empty.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { STATE_FORMAT } from '@temrax/router';
import { parseResult } from '@temrax/schema';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import {
  call,
  functionResults,
  json,
  message,
  reasoning,
  response,
  responseRequests,
  transport,
} from '../../router/test/support/openai.ts';
import { PROMPT, reviewOnly } from './support/review.ts';
import { gitPath, makeWorld, type World } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const review = {
  provider: 'openai',
  operations: ['review'],
  sides: ['base', 'candidate'],
  attachments: false,
};
const both = [{ ...review, operations: ['review', 'role'] }];
const project = (providerData: unknown) => ({ schemaVersion: 6, security: { providerData } });
const installation = (providerData: unknown) => ({
  ...reviewOnly('required'),
  security: { providerData },
});

interface Scenario {
  readonly installation: unknown;
  readonly base: unknown;
  readonly operation: 'review' | 'role';
  readonly reads?: readonly ReturnType<typeof call>[];
}

function routeArgs(work: World) {
  return [
    'route',
    '--repository',
    work.repository,
    '--base',
    work.base,
    '--candidate',
    work.candidate,
    '--role',
    'qa-check',
    '--prompt-file',
    work.file('prompt.txt', PROMPT),
    '--result',
    join(work.root, 'result.json'),
    '--git',
    gitPath(),
  ];
}

async function runRoute(t: test.TestContext, scenario: Scenario) {
  const settings = makeWorld(t, { config: scenario.installation });
  const work = makeWorld(t, {
    config: scenario.base,
    // Both the candidate and the working tree would grant everything.
    candidateFiles: {
      'temrax.config.json': JSON.stringify(project(both)),
      'private.md': 'withheld-by-provider',
    },
  });
  const answer = scenario.operation === 'review' ? 'VERDICT: APPROVE' : 'finished';
  let reads = scenario.reads;
  const api = transport((body) => {
    const output = reads ?? [message(answer)];
    reads = undefined;
    return json(
      response(String(body.model), [reasoning, ...output], { tools: body.tools as unknown[] }),
    );
  });
  const exit = await run(
    [...routeArgs(work), '--config-dir', settings.repository, '--operation', scenario.operation],
    {
      ...work.host,
      environment: { ...work.host.environment, TEMRAX_EXAMPLE_OPENAI_KEY: 'invented-for-the-test' },
      transport: api.handler,
    },
  );
  const line = JSON.parse(work.lines.at(-1)!);
  assert.ok(exit === EXIT.passed || exit === EXIT.jobBlocked, JSON.stringify(line));
  const result = parseResult(readFileSync(join(work.root, 'result.json'), 'utf8'));
  assert.equal(result.binding?.base, work.base);
  return { exit, result, line, requests: api.requests };
}

const missing = 'provider_data_missing';
const refused = 'provider_data_unreleased';
const cases = [
  ['no base file', installation(both), null, 'review', missing],
  ['no base release', installation(both), project(undefined), 'review', missing],
  ['both release review', installation(both), project([review]), 'review', 'send'],
  ['only the base releases review', installation([]), project([review]), 'review', 'send'],
  [
    'another provider only',
    installation([]),
    project([{ ...review, provider: 'anthropic' }]),
    'review',
    refused,
  ],
  ['role outside the base release', installation(both), project([review]), 'role', refused],
  ['empty base release', installation(both), project([]), 'review', refused],
  ['older base', installation(both), { schemaVersion: 5 }, 'review', missing],
  ['version 7 base', installation(both), { ...project(both), schemaVersion: 7 }, 'review', 'send'],
  [
    'only work released by the base',
    installation(both),
    { ...project([{ ...review, operations: ['work'] }]), schemaVersion: 7 },
    'review',
    refused,
  ],
  [
    'unknown version',
    installation(both),
    { ...project(both), schemaVersion: 13 },
    'review',
    missing,
  ],
  ['invalid release', installation(both), project([review, review]), 'review', missing],
  [
    'older installation',
    { ...installation(undefined), schemaVersion: 5 },
    project(both),
    'role',
    'send',
  ],
] as const;

for (const [name, settings, base, operation, expected] of cases) {
  test(`route with --config-dir and ${name}`, async (t) => {
    const { exit, result, line, requests } = await runRoute(t, {
      installation: settings,
      base,
      operation,
    });
    if (expected === 'send') {
      assert.equal(responseRequests(requests).length, 1);
      // A call that needs a state is asked for its form, a review is not.
      const sent = JSON.stringify(responseRequests(requests)[0]!.body);
      const asked = sent.includes(JSON.stringify(STATE_FORMAT.trim()).slice(1, -1));
      assert.equal(asked, operation === 'role');
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(result.status, 'finished');
    } else {
      assert.equal(requests.length, 0);
      assert.equal(exit, EXIT.jobBlocked);
      assert.equal(result.status === 'blocked' && result.cause, expected);
      assert.equal(line.cause, expected);
      assert.deepEqual(line.probes, []);
      assert.deepEqual(result.attempts, []);
    }
  });
}

for (const narrowed of [true, false]) {
  test(`the provider receives the released files under a ${narrowed ? 'narrow' : 'full'} base release`, async (t) => {
    const { exit, line, requests } = await runRoute(t, {
      installation: installation(both),
      base: project(
        narrowed ? [{ ...review, sides: ['candidate'], exclude: ['private.md'] }] : both,
      ),
      operation: 'review',
      reads: [
        call('old', 'read_file', JSON.stringify({ commit: 'base', path: 'example.ts' })),
        call('new', 'read_file', JSON.stringify({ commit: 'candidate', path: 'example.ts' })),
        call('private', 'read_file', JSON.stringify({ commit: 'candidate', path: 'private.md' })),
      ],
    });
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    const files = functionResults(requests);
    assert.equal(files.length, 3);
    assert.match(files[1]!, /export const example = 2/u);
    if (narrowed)
      assert.doesNotMatch(JSON.stringify(requests), /example = 1|withheld-by-provider/u);
    else {
      assert.match(files[0]!, /export const example = 1/u);
      assert.match(files[2]!, /withheld-by-provider/u);
    }
  });
}

test('standalone review binds scope to the project and withholds the excluded blob', async (t) => {
  const { exit, line, requests } = await runRoute(t, {
    installation: installation(both),
    base: {
      ...project([{ ...review, exclude: ['private.md'] }]),
      review: { required: [{ role: 'qa-check', paths: ['example.ts'] }] },
    },
    operation: 'review',
  });
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(responseRequests(requests).length, 1);
  const body = JSON.stringify(responseRequests(requests)[0]!.body);
  const scope = { kind: 'mixed', rule: ['temrax.config.json'], product: ['example.ts'] };
  const omitted = {
    path: 'private.md',
    status: 'added',
    base: null,
    candidate: { withheld: 'excluded' },
  };
  for (const expected of [scope, omitted])
    assert.ok(
      body.includes(JSON.stringify(JSON.stringify(expected)).slice(1, -1)),
      JSON.stringify(expected),
    );
  const id = execFileSync(gitPath(), ['hash-object', '--stdin'], {
    encoding: 'utf8',
    input: 'withheld-by-provider',
  }).trim();
  assert.ok(!JSON.stringify(requests).includes(id));
});

test('without --config-dir a missing base file leaves no release or settings for a job', async (t) => {
  const work = makeWorld(t, {
    config: null,
    candidateFiles: { 'temrax.config.json': JSON.stringify(installation(both)) },
  });
  const exit = await run(routeArgs(work), work.host);
  assert.equal(exit, EXIT.refused);
  assert.equal(JSON.parse(work.lines.at(-1)!).refusal, missing);
});
