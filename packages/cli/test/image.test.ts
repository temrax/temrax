import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { crc32 } from 'node:zlib';
import { parseResult } from '@temrax/schema';
import { readRouterJobRecord } from '@temrax/schema/router-job-record';
import { bindPictures, bindRequest, ProviderRegistry, runJob, dispatch } from '@temrax/router';
import { jobAdapters } from '../src/providers.ts';
import { personalHost } from '../../router/test/support/personal-host.ts';
import { anthropicPrimary, answer, job, openaiPrimary } from '../../router/test/support/jobs.ts';
import { config } from '../../router/test/support/fixtures.ts';
import { google } from '../../router/test/support/google.ts';
import { run } from '../src/cli.ts';
import { imageFiles } from '../src/commands/image-input.ts';
import { placesOf } from '../src/places.ts';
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
    const code = await run([...base, ...paths.flatMap((path) => ['--image', path])], {
      ...host,
      transport: async (url, request) => {
        sends++;
        return host.transport(url, request);
      },
    });
    const line = JSON.parse(world.lines.at(-1)!);
    assert.equal(code, exit, JSON.stringify(line));
    assert.equal(sends, 2);
    assert.equal(line.role, 'image-checker');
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
    assert.equal(result.operation, 'review');
    assert.equal(result.status, exit === 2 ? 'blocked' : 'finished');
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
