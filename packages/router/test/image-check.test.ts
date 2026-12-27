import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import {
  ProviderRegistry,
  bindRequest,
  codexArgs,
  codexConfig,
  emptyView,
  imagePrompt,
  readImageAnswer,
  responsesApiProvider,
  runJob,
  type JobRequest,
} from '../src/index.ts';
import { sessionEvidence } from '../src/launchers/evidence.ts';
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
import { call, json, message, response, transport } from './support/openai.ts';
import { writing, jpeg, webp, yes, evidenceRule } from './support/pictures.ts';
import { checkoutRoot } from './support/view.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const originals = [webp, writing, jpeg];
const no = { ...yes, decision: 'no', reason: 'The bar is red, not blue.' };

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

function makePng(width: number, height: number, idat: Buffer, extraChunks: Buffer[] = []): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor RGB
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    ...extraChunks,
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function check(pictures = originals): JobRequest {
  const prompt = imagePrompt(['Picture 2 shows a blue bar.'], pictures.length - 1, true);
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

test('B1, B4, Major 1: typed bytes are immutable, PNG pixels and checksums are validated', () => {
  assert.throws(() => bindPictures([Buffer.alloc(5 * 1024 * 1024 + 1)]), {
    code: 'image_too_large',
  });
  const copy = Buffer.from(writing);
  const bound = check([jpeg, copy, copy, webp]).bound;
  copy.fill(0);
  assert.deepEqual(bound.binding.attachments, [jpeg, writing, writing, webp].map(digest));
  const pictures = bound.imageCheck!.pictures;
  assert.equal(pictures[1]!.base64, writing.toString('base64'));
  assert.deepEqual([pictures[1]!.width, pictures[1]!.height], [216, 78]);
  assert.ok(Object.isFrozen(pictures) && pictures.every(Object.isFrozen));
  // Valid PNG with right CRC32 but corrupted / truncated IDAT pixel stream must be refused.
  const validScanline = Buffer.alloc(1 + 2 * 3);
  const goodPng = makePng(2, 1, deflateSync(validScanline));
  assert.deepEqual([bindPictures([goodPng])[0]!.width, bindPictures([goodPng])[0]!.height], [2, 1]);
  const badCrcPng = Buffer.from(goodPng);
  badCrcPng[badCrcPng.length - 17]! ^= 0xff;
  const cutIdatPng = makePng(2, 1, deflateSync(validScanline).subarray(0, 4));
  const shortPixelPng = makePng(2, 2, deflateSync(validScanline));
  const badFilterRow = Buffer.from(validScanline);
  badFilterRow[0] = 9;
  const badFilterPng = makePng(2, 1, deflateSync(badFilterRow));
  const apng = makePng(2, 1, deflateSync(validScanline), [pngChunk('acTL', Buffer.alloc(8))]);
  // Animated WebP (VP8X with animation flag 0x02) must be refused.
  const vp8xPayload = Buffer.alloc(10);
  vp8xPayload[0] = 0x02;
  const animWebpBody = Buffer.concat([
    Buffer.from('WEBP', 'latin1'),
    Buffer.from('VP8X', 'latin1'),
    Buffer.from([10, 0, 0, 0]),
    vp8xPayload,
    webp.subarray(12),
  ]);
  const animWebp = Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), animWebpBody]);
  animWebp.writeUInt32LE(animWebpBody.length, 4);

  for (const bytes of [
    Buffer.alloc(0),
    Buffer.from('GIF89a'),
    Buffer.from('plain text'),
    ...originals.map((b) => b.subarray(0, -1)),
    badCrcPng,
    cutIdatPng,
    shortPixelPng,
    badFilterPng,
    apng,
    animWebp,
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

test('D2, Major 4: image checks emit a role result (never review approval) and refuse code verdicts', async () => {
  for (const [text, expected] of [
    [JSON.stringify([yes]), 'finished'],
    [JSON.stringify([no]), 'blocked'],
    ['VERDICT: APPROVE', 'image_answer_invalid'],
  ] as const) {
    const { registry } = scripted({ openaiApi: [answer(text)] });
    const { result } = await runJob(check(), context(registry));
    assert.equal(result.operation, 'role');
    assert.equal(
      result.status === 'finished' && result.operation === 'role'
        ? result.reportState
        : result.status === 'blocked' && result.cause,
      expected,
    );
  }
});

test('Minor 7: --before numbering puts reference as Picture 1 and current pictures from 2', () => {
  const single = imagePrompt(['Claim'], 1, true);
  assert.match(single, /Picture 1 is the earlier reference\. Picture 2 is the current picture\./u);
  const multi = imagePrompt(['Claim'], 2, true);
  assert.match(
    multi,
    /Picture 1 is the earlier reference\. Pictures 2 to 3 are the current pictures\./u,
  );
  const plain = imagePrompt(['Claim'], 2, false);
  assert.match(plain, /Number the pictures from 1 to 2/u);
  assert.doesNotMatch(plain, /earlier reference/u);
});

test('Minor 10: emptyView builds without Git reads and OpenAI Responses API exposes no tools for pictures', async () => {
  const view = emptyView('a'.repeat(40), 'b'.repeat(40), config.security);
  assert.deepEqual(view.files, { base: [], candidate: [] });
  assert.deepEqual(view.changes, []);
  assert.deepEqual(view.omissions, []);
  const prompt = imagePrompt(['Picture 1 shows a red bar.'], 1, false);
  const bound = bindRequest(view, {
    operation: 'review',
    prompt,
    imageCheck: { pictures: [writing], count: 1 },
  });
  const baseJob = job({ operation: 'review', prompt });
  const req: JobRequest = {
    ...baseJob,
    bound,
    binding: { ...baseJob.binding, ...bound.binding, diffSha256: 'c'.repeat(64) },
  };
  // A response attempting to invoke read_file on a picture check must be refused.
  const toolAttempt = transport((body) => {
    assert.deepEqual(body.tools, []);
    assert.equal('tool_choice' in body, false);
    return json(response(String(body.model), [call('c1', 'read_file', '{}')], { tools: [] }));
  });
  const blocked = await runJob(
    req,
    context(new ProviderRegistry([responsesApiProvider({ transport: toolAttempt.handler })])),
  );
  assert.equal(blocked.result.status, 'blocked');
  assert.equal(blocked.result.cause, 'invalid_response');
  // A response claiming tools were active must also be refused.
  const unexpectedTools = transport((body) =>
    json(response(String(body.model), [message(JSON.stringify([yes]))])),
  );
  const refusedTools = await runJob(
    req,
    context(new ProviderRegistry([responsesApiProvider({ transport: unexpectedTools.handler })])),
  );
  assert.equal(refusedTools.result.status, 'blocked');
  assert.equal(refusedTools.result.cause, 'invalid_response');
});

test('Major 1: Codex session evidence counts input_image parts and rejects omitted pictures', async () => {
  const thread = '11111111-2222-3333-4444-555555555555';
  const session = (parts: unknown[]) =>
    [
      JSON.stringify({ type: 'session_meta', payload: { id: thread } }),
      JSON.stringify({
        type: 'turn_context',
        payload: { model: openaiPrimary.model, effort: openaiPrimary.effort },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: parts },
      }),
    ].join('\n');
  const omitted = sessionEvidence(
    thread,
    [
      session([
        { type: 'input_text', text: 'image content omitted because it could not be processed' },
      ]),
    ],
    'posix',
  );
  assert.equal(omitted?.inputImages, 0);
  const full = sessionEvidence(
    thread,
    [
      session([
        { type: 'input_text', text: 'check' },
        { type: 'input_image', image_url: 'data:image/png;base64,abc' },
        { type: 'input_image', image_url: 'data:image/jpeg;base64,def' },
      ]),
    ],
    'posix',
  );
  assert.equal(full?.inputImages, 2);

  for (const reportedCount of [0, originals.length - 1, originals.length + 1, undefined]) {
    const cli = fixtureCodexProvider({
      executable: EXECUTABLE,
      environment: {},
      launch: supervisedFixture(async (command) => {
        if (command.args[0] === 'login') return ran('Logged in using ChatGPT');
        return ran(
          codexStream('success').replace(
            'VERDICT: APPROVE',
            JSON.stringify(JSON.stringify([yes])).slice(1, -1),
          ),
        );
      }),
      modelEvidence: async () => ({
        model: openaiPrimary.model,
        effort: openaiPrimary.effort,
        commands: [],
        ...(reportedCount === undefined ? {} : { inputImages: reportedCount }),
      }),
    });
    const { result } = await runJob(
      { ...check(), configuredRoute: 'subscription-only' },
      context(new ProviderRegistry([cli]), {
        cli: { checkoutRoot: checkoutRoot(), probe: async () => true },
      }),
    );
    assert.equal(result.status, 'blocked', String(reportedCount));
    assert.equal(result.cause, 'invalid_response', String(reportedCount));
  }
});

test('Test Gap 3: Codex picture checks refuse failed reads, sandbox launcher failures, and unread image probes', async () => {
  const checkout = checkoutRoot();
  const makeCli = (
    commands: readonly { cwd: string | null; exitCode: number | null; output: string }[],
  ) =>
    fixtureCodexProvider({
      executable: EXECUTABLE,
      environment: {},
      launch: supervisedFixture(async (command) => {
        if (command.args[0] === 'login') return ran('Logged in using ChatGPT');
        return ran(
          codexStream('success').replace(
            'VERDICT: APPROVE',
            JSON.stringify(JSON.stringify([yes])).slice(1, -1),
          ),
        );
      }),
      modelEvidence: async () => ({
        model: openaiPrimary.model,
        effort: openaiPrimary.effort,
        commands,
        inputImages: originals.length,
      }),
    });

  // 1. A failed command during a picture check must never be accepted.
  const failedRead = await runJob(
    { ...check(), configuredRoute: 'subscription-only' },
    context(
      new ProviderRegistry([
        makeCli([{ cwd: checkout, exitCode: 1, output: 'Permission denied' }]),
      ]),
      { cli: { checkoutRoot: checkout, probe: async () => true } },
    ),
  );
  assert.equal(failedRead.result.status, 'blocked');
  assert.equal(failedRead.result.cause, 'view_unread');

  // 2. A sandbox launcher failure during a picture check must be refused as sandbox_unavailable.
  const sandboxFail = await runJob(
    { ...check(), configuredRoute: 'subscription-only' },
    context(
      new ProviderRegistry([
        makeCli([
          {
            cwd: checkout,
            exitCode: 1,
            output: 'MXC launcher: CreateProcessSecurityEnvironment failed',
          },
        ]),
      ]),
      { cli: { checkoutRoot: checkout, probe: async () => true } },
    ),
  );
  assert.equal(sandboxFail.result.status, 'blocked');
  assert.equal(sandboxFail.result.cause, 'sandbox_unavailable');

  // 3. An image probe (with probeTargets) must never be exempted from reading the checkout.
  const probeCli = makeCli([]);
  const probeAttempt = await probeCli.attempt({
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    credential: null,
    prompt: 'probe',
    pictures: bindPictures(originals),
    probeTargets: { denied: '/tmp/denied', outside: '/tmp/outside', temp: '/tmp/temp' },
    release: {
      viewSha256: 'a'.repeat(64),
      requestSha256: 'b'.repeat(64),
      functions: {
        definitions: [],
        call: () => 'unused',
      },
      checkout,
      profiles: {
        tools: ['read', 'list', 'search'],
        functions: [],
        denyPaths: [],
        claude: { tools: [], deny: [] },
        codex: { deny: [], denyNames: [] },
      },
    },
  });
  assert.equal(probeAttempt.outcome, 'view_unread');
  assert.equal(probeAttempt.text, null);
});

test('Test Gap 4: a WSL Codex adapter refuses pictures before probing or launching', async () => {
  let launches = 0;
  let probes = 0;
  const native = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: supervisedFixture(async () => {
      launches++;
      return ran('');
    }),
    modelEvidence: async () => null,
  });
  const wslAdapter = {
    ...native,
    execution: {
      ...native.execution!,
      workLocation: { kind: 'wsl' as const, path: null },
    },
  };
  const { result } = await runJob(
    { ...check(), configuredRoute: 'subscription-only' },
    context(new ProviderRegistry([wslAdapter]), {
      cli: {
        checkoutRoot: checkoutRoot(),
        probe: async () => {
          probes++;
          return true;
        },
      },
    }),
  );
  assert.equal(result.status, 'blocked');
  assert.equal(result.cause, 'route_unsupported');
  assert.equal(launches + probes, 0);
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
      inputImages: originals.length,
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
  assert.equal(result.operation, 'role');
  if (route === 'api-first') {
    assert.equal(api.requests.length, 2);
    const [count, inference] = api.requests;
    assert.ok(count!.url.endsWith('/responses/input_tokens'));
    assert.ok(inference!.url.endsWith('/responses'));
    assert.deepEqual((inference!.body as { tools: unknown[] }).tools, []);
    const input = (inference!.body as { input: unknown }).input;
    assert.deepEqual((count!.body as { input: unknown }).input, input);
    const [first, ...parts] = (input as { content: { text: string }[] }[])[0]!.content;
    assert.ok(first!.text.includes(evidenceRule));
    assert.ok(first!.text.includes('Picture 1 is the earlier reference.'));
    assert.ok(first!.text.includes('Picture 2 shows a blue bar.'));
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
    assert.ok(prompt.includes('Picture 1 is the earlier reference.'));
    assert.ok(launched[1]!.includes('default_permissions="temrax_review"'));
    // Minor 6: --json comes after all --image pairs and right before -.
    assert.ok(launched[1]!.indexOf('--json') > launched[1]!.lastIndexOf('--image') + 1);
    assert.equal(launched[1]![launched[1]!.indexOf('--json') + 1], '-');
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

test('codexArgs with no pictures stays compatible with codexConfig', () => {
  const args = codexArgs('/work', 'gpt-5', 'high', codexConfig({ deny: [], denyNames: [] }));
  assert.equal(args.at(-2), '--json');
  assert.equal(args.at(-1), '-');
});

test('Minor 6: variadic --image parsing leaves - as the positional stdin prompt', () => {
  // Mirrors clap num_args=1.. for `codex exec -i/--image <FILE>... [PROMPT]`: every non-flag
  // token following `--image` is consumed as a picture path until the next `--flag`.
  const parseExec = (argv: readonly string[]) => {
    const images: string[] = [];
    const positionals: string[] = [];
    let i = 1; // skip 'exec'
    while (i < argv.length) {
      const token = argv[i++]!;
      if (token === '--image' || token === '-i') {
        while (i < argv.length && !argv[i]!.startsWith('--') && !/^-[a-zA-Z]$/u.test(argv[i]!))
          images.push(argv[i++]!);
      } else if (token === '-C' || token === '-m' || token === '-c') {
        i += 1;
      } else if (token.startsWith('--')) {
        continue;
      } else {
        positionals.push(token);
      }
    }
    return { images, positionals };
  };
  const parsed = parseExec(
    codexArgs('/work', 'gpt-5', 'high', codexConfig({ deny: [], denyNames: [] }), [
      '/work/image-1.png',
      '/work/image-2.jpg',
    ]),
  );
  assert.deepEqual(parsed.images, ['/work/image-1.png', '/work/image-2.jpg']);
  assert.deepEqual(parsed.positionals, ['-']);
});
