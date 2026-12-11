// The project's data release (REQ-SEC-003) at the test receiver (ZU5): without a release, or for a
// provider or operation it does not name, nothing leaves the host, no probe and no launch; a
// provider's own exclusions and released sides decide the bytes it receives, on the API route and
// the CLI route alike; attachments only where released; a view built under other rules is refused.
// Each case with its twin. Fixture adapters and stubs: no process, no network.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bindRequest, buildView, releasedSecurity, RouterRefusal } from '../src/index.ts';
import type { DispatchRequest, Operation, ReviewView } from '../src/index.ts';
import type { ProviderRelease } from '@temrax/schema/config';
import { anthropicPrimary, config, openaiPrimary } from './support/fixtures.ts';
import { memoryObjects } from './support/objects.ts';
import { receiver } from './support/receiver.ts';

const BASE_CANARY = 'base-only-canary-7c1e4a9f2d';
const PRIVATE_CANARY = 'private-notes-canary-3b8d6e0a51';

const objects = memoryObjects();
const base = objects.commit({
  'src/app.ts': 'export const answer = 41;\n',
  'src/removed.ts': `export const removed = '${BASE_CANARY}';\n`,
});
const candidate = objects.commit({
  'src/app.ts': 'export const answer = 42;\n',
  'private/notes.md': `${PRIVATE_CANARY}\n`,
});

type Release = ProviderRelease;
const release = (provider: string, fields: Partial<Release> = {}): Release => ({
  provider,
  operations: ['review', 'qa', 'role'],
  sides: ['base', 'candidate'],
  attachments: false,
  ...fields,
});

const viewUnder = (entry: Release | null): Promise<ReviewView> =>
  buildView({
    objects,
    base,
    candidate,
    security: entry === null ? config.security : releasedSecurity(config.security, entry),
  });

interface Job {
  readonly providerData: readonly Release[] | undefined;
  readonly view: ReviewView;
  readonly channel?: 'api' | 'cli';
  readonly operation?: Operation;
  readonly attachments?: readonly { readonly name: string; readonly text: string }[];
}

async function send(job: Job) {
  const cli = job.channel === 'cli';
  const h = receiver(job.view, {
    api: ['complete'],
    claudeSubscription: ['complete'],
    security: {
      ...config.security,
      providerData: job.providerData as typeof config.security.providerData,
    },
  });
  const operation = job.operation ?? 'review';
  const request: DispatchRequest = {
    operation,
    configuredRoute: cli ? 'subscription-only' : 'api-first',
    callerProvider: null,
    profiles: [cli ? anthropicPrimary : openaiPrimary],
    bound: bindRequest(job.view, {
      operation,
      prompt: 'Review the change.',
      ...(job.attachments === undefined ? {} : { attachments: [...job.attachments] }),
    }),
  };
  let refusal: string | null = null;
  try {
    await h.run(request);
  } catch (error) {
    if (!(error instanceof RouterRefusal)) throw error;
    refusal = error.code;
  }
  return {
    refusal,
    sends: h.apiRequests.length + h.launches.length + h.probes.length,
    received: h.everything(),
  };
}

const full = await viewUnder(null);

test('no release: nothing leaves the host, no probe and no launch; its twin with a release sends', async () => {
  for (const channel of ['api', 'cli'] as const) {
    const refused = await send({ providerData: undefined, view: full, channel });
    assert.deepEqual([refused.refusal, refused.sends], ['provider_data_missing', 0], channel);
    const twin = await send({
      providerData: [release(channel === 'cli' ? 'anthropic' : 'openai')],
      view: full,
      channel,
    });
    assert.equal(twin.refusal, null, channel);
    assert.ok(twin.sends > 0, channel);
  }
  // An empty release names no provider.
  const empty = await send({ providerData: [], view: full });
  assert.deepEqual([empty.refusal, empty.sends], ['provider_data_unreleased', 0]);
});

test('a provider the release does not name, or an operation it does not list, receives nothing; the twins are named', async () => {
  const other = await send({ providerData: [release('anthropic')], view: full });
  assert.deepEqual([other.refusal, other.sends], ['provider_data_unreleased', 0]);
  const roleOnly = await send({
    providerData: [release('openai', { operations: ['role'] })],
    view: full,
  });
  assert.deepEqual([roleOnly.refusal, roleOnly.sends], ['provider_data_unreleased', 0]);
  const named = await send({
    providerData: [release('openai', { operations: ['review'] })],
    view: full,
  });
  assert.equal(named.refusal, null);
});

test("a provider's own exclusion withholds the file from it on both routes; its twin without one receives it", async () => {
  for (const channel of ['api', 'cli'] as const) {
    const provider = channel === 'cli' ? 'anthropic' : 'openai';
    const narrowed = release(provider, { exclude: ['private/**'] });
    const view = await viewUnder(narrowed);
    assert.ok(view.omissions.some((omission) => omission.item.startsWith('candidate:private/')));
    const withheld = await send({ providerData: [narrowed], view, channel });
    assert.equal(withheld.refusal, null, channel);
    assert.ok(!withheld.received.includes(PRIVATE_CANARY), channel);
    const twin = await send({ providerData: [release(provider)], view: full, channel });
    assert.ok(twin.received.includes(PRIVATE_CANARY), `${channel}: ${twin.refusal} ${twin.sends}`);
  }
});

test('a candidate-only release withholds every base file and every diff that shows base lines; its twin releases both sides', async () => {
  for (const channel of ['api', 'cli'] as const) {
    const provider = channel === 'cli' ? 'anthropic' : 'openai';
    const candidateOnly = release(provider, { sides: ['candidate'] });
    const view = await viewUnder(candidateOnly);
    assert.deepEqual(view.files.base, []);
    // A change with a base side shows no diff; an added file's diff holds candidate lines only.
    assert.ok(
      view.changes.filter((change) => change.base !== null).every((change) => change.diff === null),
    );
    const withheld = await send({ providerData: [candidateOnly], view, channel });
    assert.equal(withheld.refusal, null, channel);
    assert.ok(!withheld.received.includes(BASE_CANARY), channel);
    const twin = await send({ providerData: [release(provider)], view: full, channel });
    assert.ok(twin.received.includes(BASE_CANARY), channel);
  }
});

test('attachments go only where the release allows them; the twin allows them', async () => {
  const attachments = [{ name: 'notes.txt', text: 'An attached note.' }];
  const refused = await send({ providerData: [release('openai')], view: full, attachments });
  assert.deepEqual([refused.refusal, refused.sends], ['attachments_unreleased', 0]);
  const twin = await send({
    providerData: [release('openai', { attachments: true })],
    view: full,
    attachments,
  });
  assert.equal(twin.refusal, null);
});

test("a view built under other rules than the provider's release is refused; its twin is built under it", async () => {
  const narrowed = release('openai', { exclude: ['private/**'] });
  const unbound = await send({ providerData: [narrowed], view: full });
  assert.deepEqual([unbound.refusal, unbound.sends], ['view_unbound', 0]);
  const twin = await send({ providerData: [narrowed], view: await viewUnder(narrowed) });
  assert.equal(twin.refusal, null);
  // A full release changes nothing: its view is the one the global rules build, with the same hash.
  assert.equal((await viewUnder(release('openai'))).sha256, full.sha256);
});

// Every source file of the router and the CLI.
function sources(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

test('every model call goes through dispatch or the probe: no other source calls an adapter', () => {
  const packages = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1');
  const callers = ['router', 'cli'].flatMap((name) =>
    sources(join(packages, name, 'src')).filter((file) =>
      /\.attempt\(/u.test(readFileSync(file, 'utf8')),
    ),
  );
  assert.deepEqual(callers.map((file) => file.split(/[\\/]/u).slice(-2).join('/')).sort(), [
    'src/dispatch.ts',
    'src/probe.ts',
  ]);
});

const COLLIDING_CANARY = 'colliding-file-canary-8e2f4c6a1b';

test("a provider's own exclusion never releases what the global rules withhold: a case collision stays withheld; the twin without the collision releases the file", async () => {
  const collision = memoryObjects();
  const twinObjects = memoryObjects();
  const empty = collision.commit({ 'README.md': 'Nothing here.\n' });
  const colliding = collision.commit({
    'src/a.ts': 'export const a = 1;\n',
    'Src/b.ts': `export const b = '${COLLIDING_CANARY}';\n`,
  });
  const twinBase = twinObjects.commit({ 'README.md': 'Nothing here.\n' });
  const alone = twinObjects.commit({ 'Src/b.ts': `export const b = '${COLLIDING_CANARY}';\n` });
  const narrowed = release('openai', { exclude: ['src/a.ts'] });
  const under = (objects: typeof collision, from: string, to: string, entry: Release | null) =>
    buildView({
      objects,
      base: from,
      candidate: to,
      security: entry === null ? config.security : releasedSecurity(config.security, entry),
    });
  // The global rules withhold both files of the collision.
  const globalView = await under(collision, empty, colliding, null);
  assert.ok(!globalView.files.candidate.some((file) => file.path === 'Src/b.ts'));
  // The provider's own exclusion of one of them does not release the other.
  const view = await under(collision, empty, colliding, narrowed);
  assert.ok(!view.files.candidate.some((file) => file.path === 'Src/b.ts'));
  const withheld = await send({ providerData: [narrowed], view });
  assert.equal(withheld.refusal, null);
  assert.ok(!withheld.received.includes(COLLIDING_CANARY));
  // Twin: without the collision the file is released and received.
  const twinView = await under(twinObjects, twinBase, alone, narrowed);
  assert.ok(twinView.files.candidate.some((file) => file.path === 'Src/b.ts'));
  const twin = await send({ providerData: [narrowed], view: twinView });
  assert.ok(twin.received.includes(COLLIDING_CANARY));
});

test("every file a provider's view releases is released by the global view, whatever the release", async () => {
  const objects = memoryObjects();
  const from = objects.commit({
    'src/old.ts': 'export const old = 1;\n',
    'docs/a.md': 'A.\n',
    'lib/x.ts': 'export const x = 1;\n',
  });
  const to = objects.commit({
    'src/a.ts': 'export const a = 1;\n',
    'Src/b.ts': 'export const b = 2;\n',
    'docs/a.md': 'A changed.\n',
    'LIB/y.ts': 'export const y = 1;\n',
    'lib/x.ts': 'export const x = 2;\n',
  });
  const releases: Release[] = [
    release('openai'),
    release('openai', { sides: ['candidate'] }),
    release('openai', { sides: ['base'] }),
    release('openai', { exclude: ['src/a.ts'] }),
    release('openai', { exclude: ['lib/**', 'docs'] }),
    release('openai', { exclude: ['**/x.ts'], sides: ['candidate'] }),
    release('openai', { exclude: ['nothing/**'] }),
  ];
  const globalView = await buildView({
    objects,
    base: from,
    candidate: to,
    security: config.security,
  });
  for (const entry of releases) {
    const view = await buildView({
      objects,
      base: from,
      candidate: to,
      security: releasedSecurity(config.security, entry),
    });
    for (const side of ['base', 'candidate'] as const) {
      const allowed = new Set(globalView.files[side].map((file) => `${file.path} ${file.sha256}`));
      for (const file of view.files[side])
        assert.ok(
          allowed.has(`${file.path} ${file.sha256}`),
          `${JSON.stringify(entry)}: ${side}:${file.path}`,
        );
    }
  }
});
