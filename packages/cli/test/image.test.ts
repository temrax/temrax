import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import {
  analyze,
  buildReport,
  defaultPredicate,
  mergedWithRouterApprovalPredicate,
  renderReport,
  type UsageMeasurement,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { parseResult } from '@temrax/schema';
import { readRouterJobRecord } from '@temrax/schema/router-job-record';
import { bindPictures, bindRequest, ProviderRegistry, runJob, dispatch } from '@temrax/router';
import { readTelemetryRecord } from '@temrax/telemetry';
import { jobAdapters } from '../src/providers.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { anthropicPrimary, answer, job, openaiPrimary } from '../../router/test/support/jobs.ts';
import { config } from '../../router/test/support/fixtures.ts';
import { google } from '../../router/test/support/google.ts';
import { run } from '../src/cli.ts';
import { imageFiles } from '../src/commands/image-input.ts';
import { resultSources } from '../src/observe-sources.ts';
import { placesOf } from '../src/places.ts';
import { costModel } from '../src/ui/cost-model.ts';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import { journal } from '../../observer/test/support/events.ts';
import { apiHost, reviewOnly } from './support/review.ts';
import { makeWorld, gitPath, type World } from './support/world.ts';
import { writing, jpeg, webp, yes } from '../../router/test/support/pictures.ts';

test('R4: every shipped text-only review route refuses pictures before probes and attempts', (t) =>
  checkProviders(t));

async function checkProviders(t: test.TestContext) {
  const world = makeWorld(t);
  const allowance = personalHost(['anthropic', 'google', 'openai']);
  const profiles = [google(), openaiPrimary, anthropicPrimary];
  const { adapters } = jobAdapters({
    profiles,
    nativeJobDirectory: world.temporary,
    personalHost: allowance,
    environment: {},
    transport: world.host.transport,
    maxBudgetUsd: 5,
    codexConfinement: { kind: 'strict' },
    settings: {
      launcher: 'native',
      codexHome: world.home,
      claude: process.execPath,
      agy: process.execPath,
      codex: process.execPath,
    },
  });
  const unsupported = adapters.filter(
    (adapter) =>
      adapter.operations.includes('review') &&
      !['codex-cli', 'openai-agents-api'].includes(adapter.id),
  );
  assert.deepEqual(unsupported.map((a) => a.id).sort(), [
    'agy-cli',
    'claude-cli',
    'claude-cli',
    'gemini-api',
  ]);
  for (const adapter of unsupported) {
    const events: string[] = [];
    const registry = new ProviderRegistry([
      {
        ...adapter,
        attempt: async (request) => {
          events.push('attempt');
          return answer('VERDICT: APPROVE')(request);
        },
      },
    ]);
    const profile = profiles.find((entry) => entry.provider === adapter.provider)!;
    const context = {
      registry,
      personalHost: allowance,
      priceCatalog: 'test',
      config: {
        ...config,
        credentials: { names: [{ provider: profile.provider, name: 'TEMRAX_TEST' }] },
      },
      credentials: { read: () => 'invented-for-this-test' },
      cli: {
        checkoutRoot: world.temporary,
        probe: async () => {
          events.push('probe');
          return true as const;
        },
      },
    };
    const ordinary = job({
      operation: 'review',
      profiles: [profile],
      configuredRoute: adapter.billing === 'api' ? 'api-first' : 'subscription-only',
    });
    const bound = bindRequest(ordinary.bound.view, {
      operation: 'review',
      prompt: ordinary.prompt,
      imageCheck: { pictures: [writing], count: 1 },
    });
    const blocked = await runJob(
      {
        ...ordinary,
        bound,
        binding: { ...ordinary.binding, attachments: [...bound.binding.attachments] },
      },
      context,
    );
    assert.equal(
      blocked.result.status === 'blocked' && blocked.result.cause,
      'route_unsupported',
      adapter.id,
    );
    assert.deepEqual(events, []);
    await dispatch(ordinary, context);
    assert.deepEqual(
      events,
      adapter.readsView === 'checkout' ? ['probe', 'attempt'] : ['attempt'],
      adapter.id,
    );
  }
}

function project(attachments: boolean) {
  const config = reviewOnly('required');
  config.router.assignments.push({ role: 'image-checker', profiles: ['sol'] });
  return {
    ...config,
    security: {
      providerData: [
        { provider: 'openai', operations: ['review'], sides: ['base', 'candidate'], attachments },
      ],
    },
  };
}

const git = (world: World, ...args: string[]) =>
  execFileSync(gitPath(), args, { cwd: world.repository, encoding: 'utf8', windowsHide: true });
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const args = (world: World) => [
  'image',
  'check',
  '--git',
  gitPath(),
  '--repository',
  world.repository,
];
const second = { ...yes, position: '2' };
const at = (world: World, job: string, file: string) =>
  readFileSync(join(placesOf(world.home).routerResults, job, file), 'utf8');

test('R1, R2, B1, D2, E1, E2: untracked inputs and retained evidence without review credit', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  git(world, 'remote', 'add', 'origin', 'https://github.com/Example-Org/Image-Check.git');
  const a = join(world.repository, 'first.jpg');
  const b = join(world.repository, 'second.png');
  const c = join(world.repository, 'before.bin');
  writeFileSync(a, writing);
  writeFileSync(b, jpeg);
  writeFileSync(c, webp);
  const refs = () => git(world, 'for-each-ref');
  const index = () => git(world, 'ls-files', '--stage');
  const before = [refs(), index()];
  const expectations = world.file('claims.txt', 'Red bar\r\n\r\n Red square \n');
  const base = [
    ...args(world),
    '--base',
    world.base,
    '--expect',
    '@' + expectations,
    '--before',
    c,
  ];
  for (const [exit, answer] of [
    [0, [yes, second]],
    [1, [yes, { ...second, decision: 'cannot_be_seen' }]],
    [2, [yes]],
  ] as const) {
    const paths = exit === 1 ? [b, a] : [a, b];
    const host = apiHost(world, () => JSON.stringify(answer));
    let sends = 0;
    const inferenceBodies: {
      input?: { content?: { type?: string; text?: string; image_url?: string }[] }[];
    }[] = [];
    const code = await run([...base, ...paths.flatMap((path) => ['--image', path])], {
      ...host,
      transport: async (url, request) => {
        sends++;
        if (url.endsWith('/responses')) inferenceBodies.push(JSON.parse(String(request.body)));
        return host.transport(url, request);
      },
    });
    const line = JSON.parse(world.lines.at(-1)!);
    assert.equal(code, exit, JSON.stringify(line));
    assert.equal(sends, 2);
    // Test Gap 2: --before must be Picture 1 and current pictures 2..N in both prompt and payload.
    const parts = inferenceBodies.at(-1)?.input?.[0]?.content ?? [];
    assert.match(
      parts[0]?.text ?? '',
      /Picture 1 is the earlier reference\. Pictures 2 to 3 are the current pictures\./u,
    );
    const expectedUrls = [c, ...paths].map((file) => {
      const bytes = readFileSync(file);
      const mime = bytes[0] === 0x89 ? 'png' : bytes[0] === 0xff ? 'jpeg' : 'webp';
      return `data:image/${mime};base64,${bytes.toString('base64')}`;
    });
    assert.deepEqual(
      parts.slice(1).map((part) => part.image_url),
      expectedUrls,
    );
    assert.equal(line.role, 'image-checker');
    assert.equal(line.answer?.model, 'gpt-6.1-sol');
    assert.equal(line.answer?.effort, 'high');
    assert.equal(line.answer?.channel, 'openai-agents-api');
    assert.deepEqual(line.answer?.usage, { inputTokens: 1000, outputTokens: 200 });
    assert.equal(typeof line.answer?.apiEquivalentCostUsd, 'number');
    assert.deepEqual(line.warnings, []);
    assert.deepEqual(readdirSync(join(placesOf(world.home).routerResults, line.job)).sort(), [
      'job-record.json',
      'project.json',
      'result.json',
    ]);
    assert.deepEqual(JSON.parse(at(world, line.job, 'project.json')), {
      schemaVersion: 1,
      name: digest('example-org/image-check'),
      folder: digest(realpathSync.native(join(world.repository, '.git'))),
    });
    assert.deepEqual(line.decisions, exit === 2 ? undefined : answer);
    if (exit === 2) assert.equal(line.cause, 'image_answer_invalid');
    const raw = at(world, line.job, 'result.json');
    const result = parseResult(raw);
    assert.equal(result.operation, 'role');
    assert.equal(result.status, exit === 2 ? 'blocked' : 'finished');
    if (result.status === 'finished' && result.operation === 'role')
      assert.equal(result.reportState, exit === 0 ? 'finished' : 'blocked');
    assert.equal(result.attempts.length, 1);
    assert.equal(result.attempts[0]!.channel, 'openai-agents-api');
    assert.equal(result.attempts[0]!.usage?.inputTokens, 1000);
    assert.equal(result.attempts[0]!.usage?.outputTokens, 200);
    assert.deepEqual(
      result.binding?.attachments,
      [c, ...paths].map((path) => digest(readFileSync(path))),
    );
    assert.ok(!raw.includes(world.root) && !raw.includes(writing.toString('base64')));
    const kept = readRouterJobRecord(at(world, line.job, 'job-record.json'));
    assert.equal(kept.schemaVersion, 3);
    assert.equal(kept.record.result, digest(raw));
    assert.equal(kept.record.attempts?.length, 1);
    assert.deepEqual(kept.record.switches, []);
    assert.ok(kept.timing.startedAt <= kept.timing.endedAt);
    assert.deepEqual([refs(), index()], before);
    assert.equal(existsSync(join(placesOf(world.home).state, 'verify')), false);
  }
});

test('a failed private copy warns without changing the image decision or disclosing the folder', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  const { routerResults } = placesOf(world.home);
  mkdirSync(dirname(routerResults), { recursive: true });
  writeFileSync(routerResults, 'occupied');
  const path = join(world.root, 'capture.png');
  writeFileSync(path, writing);
  const exit = await run(
    [...args(world), '--base', world.base, '--image', path, '--expect', 'Red bar'],
    apiHost(world, () => JSON.stringify([yes])),
  );
  const line = JSON.parse(world.lines.at(-1)!);
  assert.equal(exit, 0, JSON.stringify(line));
  assert.deepEqual(line.decisions, [yes]);
  assert.deepEqual(line.warnings, [{ code: 'result_not_kept' }]);
  assert.equal(readFileSync(routerResults, 'utf8'), 'occupied');
});

test('P2, P3: a releasing head and working tree cannot release a picture', async (t) => {
  for (const [config, reason] of [
    [project(false), 'attachments_unreleased'],
    [null, 'provider_data_missing'],
    [{ ...project(true), security: {} }, 'provider_data_missing'],
  ] as const) {
    const world = makeWorld(t, {
      config,
      candidateFiles: { 'temrax.config.json': JSON.stringify(project(true)) },
    });
    git(world, 'update-ref', 'refs/remotes/origin/main', world.base);
    const path = join(world.root, 'valid.png');
    writeFileSync(path, writing);
    let calls = 0;
    const exit = await run([...args(world), '--image', path, '--expect', 'Red bar'], {
      ...world.host,
      transport: async () => {
        calls++;
        throw new Error('unexpected send');
      },
      execution: () => {
        calls++;
        throw new Error('unexpected launch');
      },
    });
    const line = JSON.parse(world.lines.at(-1)!);
    assert.deepEqual([exit, line.refusal, calls], [3, reason, 0], JSON.stringify(line));
    // The caller chose the picture. Without a checker the work goes on.
    assert.match(line.message, /Nothing here requires this check\. .* go on\./u);
  }
});

test('B2 to B4: eight images pass, excess count, unsupported and oversize inputs send nothing', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  const path = join(world.root, 'capture.jpg');
  const oversized = join(world.root, 'oversize.png');
  const invalid = world.file('wrong.png', 'GIF89a');
  writeFileSync(path, writing);
  const size = 5 * 1024 * 1024;
  const chunk = Buffer.alloc(size - writing.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('teSt', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const full = Buffer.concat([writing.subarray(0, -12), chunk, writing.subarray(-12)]);
  const files = imageFiles(world.repository, { exclude: [], secretPatterns: [] });
  writeFileSync(oversized, full);
  assert.equal(files.picture(oversized).length, size);
  assert.equal(bindPictures([files.picture(oversized)])[0]!.digest, digest(full));
  writeFileSync(oversized, Buffer.concat([full, Buffer.alloc(1)]));
  const base = [...args(world), '--base', world.base, '--expect', 'Red bar'];
  const eight = Array.from({ length: 8 }, () => ['--image', path]).flat();
  let sends = 0;
  const api = apiHost(world, () => JSON.stringify([yes]));
  const host = {
    ...api,
    transport: ((url, init) => {
      sends++;
      return api.transport(url, init);
    }) as typeof api.transport,
  };
  for (const [options, reason] of [
    [[...eight, '--before', path], 'image_limit_exceeded'],
    [['--image', oversized], 'image_too_large'],
    [['--image', invalid], 'image_invalid'],
    [['--image', join(world.root, 'absent.png')], 'image_unreadable'],
  ] as const) {
    const exit = await run([...base, ...options], host);
    const raw = world.lines.at(-1)!;
    assert.deepEqual([exit, JSON.parse(raw).refusal, sends], [3, reason, 0], raw);
    assert.ok(!raw.includes(world.root));
  }
  assert.equal(await run([...base, ...eight], host), 0, world.lines.at(-1));
  assert.equal(sends, 2);
  const result = parseResult(at(world, JSON.parse(world.lines.at(-1)!).job, 'result.json'));
  assert.deepEqual(result.binding?.attachments, Array(8).fill(digest(writing)));
});

test('D3: nonblank claims keep their order and a missing file never becomes text', (t) => {
  const world = makeWorld(t);
  const files = imageFiles(world.repository, { exclude: ['private.txt'], secretPatterns: [] });
  const lines = ' first\r\n  \r\nsecond\n\n';
  const expected = ['first', 'second'];
  assert.deepEqual(files.expectations(lines), expected);
  assert.deepEqual(files.expectations('@' + world.file('list.txt', lines)), expected);
  assert.throws(() => files.expectations(' \r\n\t'), { code: 'expectation_invalid' });
  assert.throws(() => files.expectations('@' + join(world.root, 'missing')), {
    code: 'expectation_unreadable',
  });
  assert.throws(() => files.expectations('@' + world.file('private.txt', lines)), {
    code: 'expectation_unreadable',
  });
});

test('Minor 11, Gaps 3–6 & 10: secrets in --expect, WSL, links into excluded folders, unreadable inputs and mixed --from-tests are refused', async (t) => {
  const cfg = {
    ...project(true),
    security: {
      ...project(true).security,
      exclude: ['secrets/**'],
      secretPatterns: ['^TOPSECRET:'],
    },
  };
  const world = makeWorld(t, { config: cfg });
  const good = join(world.root, 'ok.png');
  writeFileSync(good, writing);
  const secretDir = join(world.repository, 'secrets');
  mkdirSync(secretDir, { recursive: true });
  const excludedImg = join(secretDir, 'hidden.png');
  writeFileSync(excludedImg, writing);
  const linkToExcluded = join(world.root, 'link.png');
  try {
    symlinkSync(excludedImg, linkToExcluded);
  } catch {
    // Windows without symlink privilege: still test direct excluded folder & directory read.
  }
  const dirAsImg = join(world.root, 'folder.png');
  mkdirSync(dirAsImg);
  const badUtf8 = join(world.root, 'bad.txt');
  writeFileSync(badUtf8, Buffer.from([0xff, 0xfe]));
  const secretFile = world.file('secret-claims.txt', 'TOPSECRET:token-123\n');
  const fakeToken = ['ghp', '_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('');

  let sends = 0;
  const api = apiHost(world, () => JSON.stringify([yes]));
  const host = {
    ...api,
    transport: ((url, init) => {
      sends++;
      return api.transport(url, init);
    }) as typeof api.transport,
  };
  const base = [...args(world), '--base', world.base];
  const cases: readonly (readonly [readonly string[], string])[] = [
    [['--launcher', 'wsl', '--image', good, '--expect', 'Red bar'], 'route_unsupported'],
    [['--from-tests', '--image', good], 'invalid_option'],
    [['--from-tests', '--before', good], 'invalid_option'],
    [['--from-tests', '--expect', 'Red bar'], 'invalid_option'],
    [['--image', good, '--expect', 'TOPSECRET:value'], 'expectation_secret'],
    [['--image', good, '--expect', `Check ${fakeToken}`], 'expectation_secret'],
    [['--image', good, '--expect', '@' + secretFile], 'expectation_secret'],
    [['--image', good, '--expect', '@' + badUtf8], 'expectation_unreadable'],
    [['--image', excludedImg, '--expect', 'Red bar'], 'image_unreadable'],
    [['--image', dirAsImg, '--expect', 'Red bar'], 'image_unreadable'],
    ...(existsSync(linkToExcluded)
      ? [[['--image', linkToExcluded, '--expect', 'Red bar'], 'image_unreadable'] as const]
      : []),
  ];
  for (const [extra, refusal] of cases) {
    const exit = await run([...base, ...extra], host);
    const line = JSON.parse(world.lines.at(-1)!);
    assert.deepEqual([exit, line.refusal, sends], [3, refusal, 0], JSON.stringify([extra, line]));
  }
});

test('Minor 9 & A10: exact 2048 px emits no warning while 2049 px emits non-blocking tall_picture on yes and no', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const makeSizedPng = (height: number) => {
    const width = 4;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 3)))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  };
  const exact = join(world.root, 'exact-2048.png');
  const tall = join(world.root, 'tall-2049.png');
  writeFileSync(exact, makeSizedPng(2048));
  writeFileSync(tall, makeSizedPng(2049));

  const atLimitExit = await run(
    [...args(world), '--base', world.base, '--image', exact, '--expect', 'Header is visible'],
    apiHost(world, () => JSON.stringify([yes])),
  );
  const atLimit = JSON.parse(world.lines.at(-1)!);
  assert.equal(atLimitExit, 0, JSON.stringify(atLimit));
  assert.deepEqual(atLimit.warnings, []);

  const tallYesExit = await run(
    [
      ...args(world),
      '--base',
      world.base,
      '--before',
      tall,
      '--image',
      exact,
      '--expect',
      'Header is visible',
    ],
    apiHost(world, () => JSON.stringify([yes])),
  );
  const tallYes = JSON.parse(world.lines.at(-1)!);
  assert.equal(tallYesExit, 0, JSON.stringify(tallYes));
  assert.equal(tallYes.warnings.length, 1);
  assert.equal(tallYes.warnings[0].code, 'tall_picture');
  assert.equal(tallYes.warnings[0].picture, 1);
  assert.equal(tallYes.warnings[0].height, 2049);

  const tallNoExit = await run(
    [...args(world), '--base', world.base, '--image', tall, '--expect', 'Header is visible'],
    apiHost(world, () => JSON.stringify([{ ...yes, decision: 'no', reason: 'Clipped' }])),
  );
  const tallNo = JSON.parse(world.lines.at(-1)!);
  assert.equal(tallNoExit, 1, JSON.stringify(tallNo));
  assert.equal(tallNo.warnings.length, 1);
  assert.equal(tallNo.warnings[0].code, 'tall_picture');
  assert.equal(tallNo.warnings[0].height, 2049);
});

test('Major 4: image checks never attach to base, never count as review approval, and appear as image checker in report and UI', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  const path = join(world.root, 'shot.png');
  writeFileSync(path, writing);
  // 1. Run standalone on candidate branch (candidate !== base).
  const exit = await run(
    [...args(world), '--base', world.base, '--image', path, '--expect', 'Red bar'],
    apiHost(world, () => JSON.stringify([yes])),
  );
  const line = JSON.parse(world.lines.at(-1)!);
  assert.equal(exit, 0, JSON.stringify(line));
  const raw = at(world, line.job, 'result.json');
  const parsed = parseResult(raw);
  assert.equal(parsed.operation, 'role');
  assert.equal(parsed.binding?.base, world.base);
  assert.equal(parsed.binding?.candidate, world.candidate);

  const router = resultSources[0]!({
    routerResults: [],
    verifyResults: [],
    covered: new Map(),
    workTimes: () => null,
  });
  const record = { bytes: Buffer.from(raw, 'utf8') };
  const reading = router.inspect(record, digest(raw));
  assert.equal(reading.candidate, world.candidate);
  assert.equal(reading.review, undefined);
  assert.equal(reading.role, 'image-checker');

  // 2. When candidate === base (e.g. checked directly on main), candidate must be null so it never
  //    attaches to the previous delivery that landed at base.
  const onBaseRaw = JSON.stringify({
    ...parsed,
    binding: { ...parsed.binding!, candidate: world.base },
  });
  const onBaseReading = router.inspect(
    { bytes: Buffer.from(onBaseRaw, 'utf8') },
    digest(onBaseRaw),
  );
  assert.equal(onBaseReading.candidate, null);
  assert.equal(onBaseReading.review, undefined);
  assert.equal(onBaseReading.role, 'image-checker');

  // 3. Even a legacy operation:'review' result with candidate===base and attachments is excluded.
  const legacyRaw = JSON.stringify({
    ...parsed,
    operation: 'review',
    verdictLine: 'VERDICT: APPROVE',
    findings: { blocker: 0, major: 0, minor: 0 },
    reportState: undefined,
    binding: { ...parsed.binding!, candidate: world.base },
  });
  const legacyReading = router.inspect(
    { bytes: Buffer.from(legacyRaw, 'utf8') },
    digest(legacyRaw),
  );
  assert.equal(legacyReading.candidate, null);
  assert.equal(legacyReading.review, undefined);
  assert.equal(legacyReading.role, 'image-checker');

  // 4. Feed the image check events into observer + report + UI costModel for PR #2:
  //    it must NOT approve PR #2, must keep PR #2's review cost separate, and must name image checker.
  const events = reading.sources.flatMap((source) =>
    readTelemetryRecord(source, record, {
      stream: 'operational',
      observedAt: '2026-02-01T00:00:00.000Z',
      context: { delivery: 'PR.2', role: reading.role },
    }),
  );
  const parsedEvents = events.map((entry) => JSON.parse(entry));
  const lines = journal(parsedEvents);
  const deliveries = [
    {
      delivery: 'PR.2',
      merges: [
        {
          delivery: 'PR.2',
          commit: world.candidate,
          base: world.base,
          tree: 'd'.repeat(40),
          mergedAt: '2026-02-01T00:00:00.000Z',
          pullRequest: 2,
        },
      ],
    },
  ];
  assert.deepEqual(defaultPredicate.judge(deliveries[0]!, parsedEvents).reasons, [
    'verification_missing',
    'review_missing',
  ]);
  assert.deepEqual(mergedWithRouterApprovalPredicate.judge(deliveries[0]!, parsedEvents).reasons, [
    'pinned_approval_missing',
  ]);
  const measurements = new Map<string, UsageMeasurement>();
  const analysis = analyze(
    {
      journalLines: lines,
      attribution: { attributed: [] },
      deliveries,
      predicate: mergedWithRouterApprovalPredicate,
      catalog: bundledCatalog,
      expectedSources: [],
    },
    measurements,
  );
  assert.equal(analysis.deliveries[0]!.cost.valued, 1);
  assert.equal(analysis.deliveries[0]!.costByPart.review?.valued, 0);
  const report = buildReport({
    analysis,
    journalLines: lines,
    stream: 'operational',
    otherStreamEntries: 0,
    observedAt: '2026-02-01T00:00:02.000Z',
    run: null,
  });
  const markdown = renderReport(report);
  assert.match(markdown, /Role `image checker`/u);
  const loadedConfig = await loadConfig({
    source: {
      kind: 'base',
      repository: world.repository,
      gitExecutable: gitPath(),
      commit: world.base,
    },
  });
  const model = costModel({
    report,
    analysis,
    measurements,
    lines,
    deliveries,
    decisions: [],
    refused: [],
    runs: null,
    config: loadedConfig,
    landingProofs: new Map(),
    proofsSince: null,
    unfetched: 0,
    headless: new Set(),
    unnamed: [],
  });
  assert.equal(model.outcomes[0]!.evidence.reviews.length, 0);
  assert.equal(model.outcomes[0]!.work[0]?.name, 'image-checker');
  assert.equal(model.outcomes[0]!.work[0]?.role, 'other');
  assert.ok(model.matrix.some((entry) => entry.role === 'other' && entry.name === 'image-checker'));
  assert.ok(
    !model.matrix.some((entry) => entry.role === 'review' && entry.name === 'image-checker'),
  );
});

test('a user without an OpenAI key or personal mark gets one clear sentence before any call', async (t) => {
  const world = makeWorld(t, { config: project(true), personal: null });
  const shot = join(world.root, 'shot.png');
  writeFileSync(shot, writing);
  let calls = 0;
  const env = { ...world.host.environment };
  delete env.TEMRAX_EXAMPLE_OPENAI_KEY;
  const quietHost = {
    ...world.host,
    environment: env,
    transport: async () => {
      calls++;
      throw new Error('unexpected send');
    },
    execution: () => {
      calls++;
      throw new Error('unexpected launch');
    },
  };
  const missingKey = await run(
    [...args(world), '--base', world.base, '--image', shot, '--expect', 'Red bar'],
    quietHost,
  );
  const keyLine = JSON.parse(world.lines.at(-1)!);
  assert.equal(missingKey, 2, JSON.stringify(keyLine));
  assert.equal(keyLine.status, 'blocked');
  assert.equal(keyLine.cause, 'key_missing');
  assert.match(
    keyLine.message,
    /^No OpenAI API key is set \(TEMRAX_EXAMPLE_OPENAI_KEY\):.*~\/\.temrax\/keys\.env.*--route subscription-only/u,
  );
  assert.equal(calls, 0);

  const unmarked = await run(
    [
      ...args(world),
      '--base',
      world.base,
      '--route',
      'subscription-only',
      '--codex',
      process.execPath,
      '--image',
      shot,
      '--expect',
      'Red bar',
    ],
    quietHost,
  );
  const subLine = JSON.parse(world.lines.at(-1)!);
  assert.equal(unmarked, 2, JSON.stringify(subLine));
  assert.equal(subLine.status, 'blocked');
  assert.equal(subLine.cause, 'subscription_not_personal');
  assert.match(
    subLine.message,
    /^This computer is not marked for your OpenAI subscription:.*temrax host mark-personal --subscription openai.*--route api-first/u,
  );
  assert.equal(calls, 0);

  const markedWorld = makeWorld(t, { config: project(true) });
  const markedShot = join(markedWorld.root, 'shot.png');
  writeFileSync(markedShot, writing);
  const noClient = await run(
    [
      ...args(markedWorld),
      '--base',
      markedWorld.base,
      '--route',
      'subscription-only',
      '--image',
      markedShot,
      '--expect',
      'Red bar',
    ],
    {
      ...markedWorld.host,
      environment: { ...markedWorld.host.environment, PATH: '' },
      transport: quietHost.transport,
      execution: quietHost.execution,
    },
  );
  const routeLine = JSON.parse(markedWorld.lines.at(-1)!);
  assert.equal(noClient, 2, JSON.stringify(routeLine));
  assert.equal(routeLine.status, 'blocked');
  assert.equal(routeLine.cause, 'route_unsupported');
  assert.match(routeLine.message, /^Image checks need the OpenAI Responses API/u);
  assert.equal(calls, 0);
});

test('trial QA A1, A2, A3, A5: origin/HEAD default branch, provider_data_unreleased, non-OpenAI role, count/base/hard-link/.env refusals', async (t) => {
  // A1: origin/HEAD pointing to non-main branch `develop` resolves trusted base without --base.
  const devWorld = makeWorld(t, { config: project(true) });
  git(devWorld, 'update-ref', 'refs/remotes/origin/develop', devWorld.base);
  git(devWorld, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const shot = join(devWorld.root, 'shot.png');
  writeFileSync(shot, writing);
  const devExit = await run(
    [...args(devWorld), '--image', shot, '--expect', 'Red bar'],
    apiHost(devWorld, () => JSON.stringify([yes])),
  );
  assert.equal(devExit, 0, devWorld.lines.at(-1));

  // A1: provider_data_unreleased (openai released only for qa, not review) and non-OpenAI image-checker role.
  const qaOnlyCfg = {
    ...project(true),
    security: {
      providerData: [
        { provider: 'openai', operations: ['qa'], sides: ['base'], attachments: true },
      ],
    },
  };
  const nonOpenAiCfg = {
    ...project(true),
    router: {
      ...project(true).router,
      assignments: [
        ...project(true).router.assignments.filter((a) => a.role !== 'image-checker'),
        { role: 'image-checker', profiles: ['claude-review'] },
      ],
    },
    security: {
      providerData: [
        {
          provider: 'anthropic',
          operations: ['review'],
          sides: ['base', 'candidate'],
          attachments: true,
        },
      ],
    },
  };
  for (const [cfg, expected] of [
    [qaOnlyCfg, 'provider_data_unreleased'],
    [nonOpenAiCfg, 'route_unsupported'],
  ] as const) {
    const w = makeWorld(t, { config: cfg });
    const img = join(w.root, 'x.png');
    writeFileSync(img, writing);
    let sends = 0;
    const exit = await run([...args(w), '--base', w.base, '--image', img, '--expect', 'Red bar'], {
      ...apiHost(w, () => JSON.stringify([yes])),
      transport: async () => {
        sends++;
        throw new Error('unexpected');
      },
    });
    assert.deepEqual([exit, JSON.parse(w.lines.at(-1)!).refusal, sends], [3, expected, 0]);
  }

  // A1/A3/A5: short --base, 0 images, 9 images without --before, hard-linked PNG (nlink === 2), and .env excluded PNG.
  const hard = join(devWorld.root, 'hard.png');
  linkSync(shot, hard);
  const envPng = join(devWorld.repository, '.env.png');
  writeFileSync(envPng, writing);
  const nine = Array.from({ length: 9 }, () => ['--image', shot]).flat();
  let sends = 0;
  const host = {
    ...apiHost(devWorld, () => JSON.stringify([yes])),
    transport: async () => {
      sends++;
      throw new Error('unexpected');
    },
  };
  for (const [extra, expected] of [
    [
      ['--base', devWorld.base.slice(0, 12), '--image', shot, '--expect', 'Red bar'],
      'invalid_option',
    ],
    [['--base', devWorld.base, '--expect', 'Red bar'], 'missing_option'],
    [['--base', devWorld.base, ...nine, '--expect', 'Red bar'], 'image_limit_exceeded'],
    [['--base', devWorld.base, '--image', hard, '--expect', 'Red bar'], 'image_unreadable'],
    [['--base', devWorld.base, '--image', envPng, '--expect', 'Red bar'], 'image_unreadable'],
  ] as const) {
    const exit = await run([...args(devWorld), ...extra], host);
    assert.deepEqual(
      [exit, JSON.parse(devWorld.lines.at(-1)!).refusal, sends],
      [3, expected, 0],
      JSON.stringify(extra),
    );
  }
});

test('independent reading cures F4 & F6: exact 1 MiB UTF-8 expectation limit holds for both @file and literal --expect', async (t) => {
  const world = makeWorld(t, { config: project(true) });
  const shot = join(world.root, 'shot.png');
  writeFileSync(shot, writing);
  const headText = 'Red bar.';
  const exact1MiB = headText + ' '.repeat(1024 * 1024 - Buffer.byteLength(headText, 'utf8'));
  const over1MiB = exact1MiB + ' ';
  assert.equal(Buffer.byteLength(exact1MiB, 'utf8'), 1024 * 1024);
  assert.equal(Buffer.byteLength(over1MiB, 'utf8'), 1024 * 1024 + 1);
  const exactFile = join(world.root, 'exact.txt');
  const overFile = join(world.root, 'over.txt');
  writeFileSync(exactFile, exact1MiB, 'utf8');
  writeFileSync(overFile, over1MiB, 'utf8');

  let calls = 0;
  const host = apiHost(world, () => {
    calls++;
    return JSON.stringify([yes]);
  });

  // 1,048,576 UTF-8 bytes passes for both @file and literal.
  assert.equal(
    await run(
      [...args(world), '--base', world.base, '--image', shot, '--expect', `@${exactFile}`],
      host,
    ),
    0,
  );
  assert.equal(
    await run([...args(world), '--base', world.base, '--image', shot, '--expect', exact1MiB], host),
    0,
  );
  assert.equal(calls, 2);

  // 1,048,577 UTF-8 bytes refuses expectation_too_large with zero model calls for both @file and literal.
  for (const expectArg of [`@${overFile}`, over1MiB]) {
    const exit = await run(
      [...args(world), '--base', world.base, '--image', shot, '--expect', expectArg],
      host,
    );
    const line = JSON.parse(world.lines.at(-1)!);
    assert.deepEqual([exit, line.refusal, calls], [3, 'expectation_too_large', 2]);
  }
});
