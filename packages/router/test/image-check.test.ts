import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import {
  ProviderRegistry,
  bindRequest,
  imagePrompt,
  readImageAnswer,
  responsesApiProvider,
  runJob,
  type JobRequest,
} from '../src/index.ts';
import { bindPictures } from '../src/view/pictures.ts';
import {
  codexStream,
  config,
  EXECUTABLE,
  fixtureCodexProvider,
  openaiPrimary,
  ran,
  supervisedFixture,
} from './support/fixtures.ts';
import { answer, context, job, scripted } from './support/jobs.ts';
import { json, message, response, transport } from './support/openai.ts';
import { writing, jpeg, webp, yes, evidenceRule } from './support/pictures.ts';
import { checkoutRoot } from './support/view.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const originals = [webp, writing, jpeg];
const no = { ...yes, decision: 'no', reason: 'The bar is red, not blue.' };

function check(pictures = originals): JobRequest {
  const prompt = imagePrompt(['Image 1 shows a blue bar.'], pictures.length - 1, true);
  const ordinary = job({ operation: 'review', prompt });
  const bound = bindRequest(ordinary.bound.view, {
    operation: 'review',
    prompt,
    imageCheck: { pictures, count: 1 },
  });
  return {
    ...ordinary,
    bound,
    binding: { ...ordinary.binding, attachments: [...bound.binding.attachments] },
  };
}

test('B1, B4: typed bytes are immutable and their order and duplicates matter', () => {
  assert.throws(() => bindPictures([Buffer.alloc(5 * 1024 * 1024 + 1)]), {
    code: 'image_too_large',
  });
  const copy = Buffer.from(writing);
  const bound = check([jpeg, copy, copy, webp]).bound;
  copy.fill(0);
  assert.deepEqual(bound.binding.attachments, [jpeg, writing, writing, webp].map(digest));
  const pictures = bound.imageCheck!.pictures;
  assert.equal(pictures[1]!.base64, writing.toString('base64'));
  assert.ok(Object.isFrozen(pictures) && pictures.every(Object.isFrozen));
  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from('GIF89a'),
    Buffer.from('plain text'),
    ...originals.map((b) => b.subarray(0, -1)),
  ])
    assert.throws(() => bindPictures([bytes]), { code: 'image_invalid' });
});

test('D1: the entire answer must have one closed decision in each requested position', () => {
  const second = { ...no, position: '2', reason: JSON.stringify(yes) };
  const third = { ...yes, position: '3', decision: 'cannot_be_seen' };
  const complete = [yes, second, third];
  assert.deepEqual(readImageAnswer(JSON.stringify(complete), 3), complete);
  for (const bad of [
    'VERDICT: APPROVE',
    'junk',
    JSON.stringify(complete) + ' trailing',
    JSON.stringify(complete).replace('"decision":', '"decision":"no","decision":'),
    ...[
      [yes, second],
      [yes, second, second],
      [second, yes, third],
      [...complete, { ...yes, position: '4' }],
      ...[
        { decision: 'maybe' },
        { reason: undefined },
        { location: ' ' },
        { reason: 'a\nb' },
        { decision: 'YES' },
        { extra: true },
        { position: 1 },
        { position: '0' },
      ].map((change) => [{ ...yes, ...change }, second, third]),
    ].map((value) => JSON.stringify(value)),
  ])
    assert.equal(readImageAnswer(bad, 3), null, bad);
  assert.equal(readImageAnswer('[]', 0), null);
});

test('D2: a no requests changes and a code verdict cannot answer an image check', async () => {
  for (const [text, expected] of [
    [JSON.stringify([no]), 'VERDICT: REQUEST_CHANGES'],
    ['VERDICT: APPROVE', 'image_answer_invalid'],
  ] as const) {
    const { registry } = scripted({ openaiApi: [answer(text)] });
    const { result } = await runJob(check(), context(registry));
    assert.equal(
      result.status === 'finished' && result.operation === 'review'
        ? result.verdictLine
        : result.status === 'blocked' && result.cause,
      expected,
    );
  }
});

test('B1, B2: an invented binding or count cannot hide the released pictures', async () => {
  const request = check();
  const { registry, calls } = scripted({});
  for (const [input, cause] of [
    [{ ...request, binding: { ...request.binding, attachments: [] } }, 'view_unbound'],
    [
      { ...request, images: 0, limits: { ...request.limits, imageLimit: 2 } },
      'image_limit_exceeded',
    ],
  ] as const) {
    const { result } = await runJob(input, context(registry));
    assert.equal(result.status === 'blocked' && result.cause, cause);
  }
  assert.deepEqual(calls, []);
});

async function receive(
  route: 'api-first' | 'subscription-only',
  allowed: boolean,
  switchBilling = false,
) {
  const text = JSON.stringify([no]);
  const api = transport((body) =>
    switchBilling
      ? json({ error: { code: 'credit_balance_exhausted' } }, 429)
      : json(response(String(body.model), [message(text)], { tools: body.tools as unknown[] })),
  );
  const launched: string[][] = [];
  const files: Buffer[] = [];
  const paths: string[] = [];
  let prompt = '';
  let probes = 0;
  const cli = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: supervisedFixture(async (command) => {
      launched.push([...command.args]);
      if (launched.length === 1) return ran('Logged in using ChatGPT');
      prompt = command.input;
      for (const [index, arg] of command.args.entries())
        if (arg === '--image') {
          const path = command.args[index + 1]!;
          assert.equal(dirname(path), command.cwd);
          paths.push(path);
          files.push(readFileSync(path));
        }
      return ran(
        codexStream('success').replace('VERDICT: APPROVE', JSON.stringify(text).slice(1, -1)),
      );
    }),
    modelEvidence: async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: [],
    }),
  });
  const registry = new ProviderRegistry([responsesApiProvider({ transport: api.handler }), cli]);
  const security = {
    ...config.security,
    providerData: config.security.providerData.map((r) => ({ ...r, attachments: allowed })),
  };
  const { result } = await runJob(
    { ...check(), configuredRoute: route },
    context(registry, {
      config: { ...config, security },
      cli: {
        checkoutRoot: checkoutRoot(),
        probe: async () => {
          probes++;
          return true;
        },
      },
    }),
  );
  assert.deepEqual(result.binding?.attachments, originals.map(digest));
  if (!allowed) {
    assert.equal(result.status === 'blocked' && result.cause, 'attachments_unreleased');
    assert.equal(api.requests.length + launched.length + probes, 0);
    return;
  }
  assert.equal(result.status, 'finished', JSON.stringify(result));
  if (route === 'api-first') {
    assert.equal(api.requests.length, 2);
    const [count, inference] = api.requests;
    assert.ok(count!.url.endsWith('/responses/input_tokens'));
    assert.ok(inference!.url.endsWith('/responses'));
    const input = (inference!.body as { input: unknown }).input;
    assert.deepEqual((count!.body as { input: unknown }).input, input);
    const [first, ...parts] = (input as { content: { text: string }[] }[])[0]!.content;
    assert.ok(first!.text.includes(evidenceRule));
    assert.ok(first!.text.includes('Image 1 shows a blue bar.'));
    assert.deepEqual(
      parts,
      originals.map((bytes, i) => ({
        type: 'input_image',
        image_url:
          'data:image/' + ['webp', 'png', 'jpeg'][i] + ';base64,' + bytes.toString('base64'),
      })),
    );
  } else assert.equal(api.requests.length, 0);
  if (route === 'subscription-only' || switchBilling) {
    assert.equal(probes, 1);
    assert.equal(launched.length, 2);
    assert.deepEqual(files, originals);
    assert.ok(paths.every((path) => !existsSync(path)));
    assert.ok(prompt.includes(evidenceRule));
    assert.ok(launched[1]!.includes('default_permissions="temrax_review"'));
    const permissions = launched[1]!.find((arg) => arg.startsWith('permissions.temrax_review='))!;
    assert.match(permissions, /network=\{enabled=false\},filesystem=\{":minimal"="read"/u);
    assert.ok(
      permissions.includes('":workspace_roots"={"."="read"') && !permissions.includes('":root"'),
    );
    assert.ok(
      launched[1]!.some((arg) => arg.startsWith('features={') && arg.includes('view_image=false')),
    );
  } else assert.equal(launched.length + probes, 0);
  if (switchBilling)
    assert.deepEqual(
      result.attempts.map((a) => a.channel),
      ['openai-agents-api', 'codex-cli'],
    );
}

for (const route of ['api-first', 'subscription-only'] as const)
  test('P1, R2, R3, V2: release gates pictures and their instruction on ' + route, async () => {
    await receive(route, false);
    await receive(route, true);
  });
test('R5: a clean credit rejection carries the same pictures to the native client', () =>
  receive('api-first', true, true));
