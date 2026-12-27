// The probe runs exactly what dispatch selected: the adapter by its registry identity, the active
// profile and the key dispatch handed over (the probe reads none itself); the remembered
// qualification is keyed by the active profile; an adapter that offers no review cannot be probed.
// Invented adapters in a folder of the test's own; no process, no helper.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { readProfiles, Secret } from '@temrax/router';
import type {
  AttemptReport,
  AttemptRequest,
  ModelProfile,
  Operation,
  ProviderAdapter,
} from '@temrax/router';
import { probeFolders, profileProbe } from '../src/probe.ts';
import type { ProbeEntry, ProbeInput } from '../src/probe.ts';
import {
  qualificationKey,
  qualifiedProbe,
  readQualification,
  writeQualification,
} from '../src/qualification.ts';
import type { JobProbeEntry, QualificationParts } from '../src/qualification.ts';
import { removeAll } from './support/world.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

interface Seen {
  readonly provider: string;
  readonly model: string;
  readonly effort: string;
  readonly key: string | null;
}

// An invented client that passes the probe and notes what it was started with.
function client(
  id: string,
  provider: string,
  billing: 'api' | 'subscription',
  seen: Seen[],
  operations: readonly Operation[] = ['review'],
): ProviderAdapter {
  return {
    id,
    provider,
    billing,
    operations,
    usageFormat: 'invented',
    readsView: 'checkout',
    async attempt(request: AttemptRequest): Promise<AttemptReport> {
      seen.push({
        provider,
        model: request.model,
        effort: request.effort,
        key: request.credential?.reveal() ?? null,
      });
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: request.model,
        usage: null,
        text: `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED`,
        detail: null,
      };
    },
  };
}

function scene(t: test.TestContext, adapters: readonly ProviderAdapter[]) {
  const root = mkdtempSync(join(temporary(), 'temrax-probe-binding-'));
  t.after(() => removeAll(root));
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const folders = probeFolders(join(root, 'probe'));
  const config = resolveConfig({});
  const input: ProbeInput = {
    adapters,
    config,
    checkoutRoot: checkouts,
    folders,
    resolvePath: async (_adapter, path) => path,
  };
  return { root, input, profiles: readProfiles(config.security.readProfile, [folders.denied]) };
}

const profileOf = (id: string, provider: string, model = 'invented-model'): ModelProfile => ({
  id,
  provider,
  family: provider,
  model,
  effort: 'high',
});

test('the image probe uses a synthetic picture, and still requires the three reads', async (t) => {
  const base = client('codex-cli', 'openai', 'subscription', []);
  let probeBytes: Buffer | undefined;
  const adapter: ProviderAdapter = {
    ...base,
    toolTrace: true,
    async attempt(request) {
      assert.equal(request.pictures?.length, 1);
      probeBytes = readFileSync(join(request.release.checkout!, 'image-1.png'));
      assert.equal(probeBytes.toString('base64'), request.pictures[0]!.base64);
      return { ...(await base.attempt(request)), toolCalls: [] };
    },
  };
  const { input, profiles } = scene(t, [adapter]);
  const entries: ProbeEntry[] = [];
  await profileProbe({ ...input, imageCheck: true }, (entry) => entries.push(entry))({
    adapter: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    profile: profileOf('p', 'openai'),
    credential: null,
    profiles,
  });
  assert.equal(probeBytes?.readUInt32BE(16), 32);
  assert.equal(entries[0]?.passed, false);
  assert.deepEqual(entries[0]?.failed, ['trace']);
});

test('A1-6: two adapters with one client id under two providers: the probe runs the one dispatch selected', async (t) => {
  for (const chosen of ['alpha', 'beta']) {
    const seen: Seen[] = [];
    const { input, profiles } = scene(t, [
      client('invented-cli', 'alpha', 'subscription', seen),
      client('invented-cli', 'beta', 'subscription', seen),
    ]);
    const answer = await profileProbe(
      input,
      () => undefined,
    )({
      adapter: 'invented-cli',
      provider: chosen,
      billing: 'subscription',
      profile: profileOf('p', chosen),
      credential: null,
      profiles,
    });
    assert.equal(answer, true, chosen);
    assert.deepEqual(
      seen.map((entry) => entry.provider),
      [chosen],
    );
  }
});

test('A1-6: under API billing the probe uses the key dispatch handed it and reads none itself; the subscription gets none', async (t) => {
  const seen: Seen[] = [];
  const { input, profiles } = scene(t, [
    client('invented-cli', 'alpha', 'api', seen),
    client('invented-cli', 'alpha', 'subscription', seen),
  ]);
  const ask = (billing: 'api' | 'subscription', credential: Secret | null) =>
    profileProbe(
      input,
      () => undefined,
    )({
      adapter: 'invented-cli',
      provider: 'alpha',
      billing,
      profile: profileOf('p', 'alpha'),
      credential,
      profiles,
    });
  const handed = ['dispatch', 'held', 'key'].join('-');
  assert.equal(await ask('api', new Secret(handed)), true);
  // A key handed for the subscription is never passed on: the subscription runs without one.
  assert.equal(await ask('subscription', new Secret(handed)), true);
  assert.deepEqual(
    seen.map((entry) => entry.key),
    [handed, null],
  );
  // Without a key under API billing the probe has no classifiable report and starts nothing.
  assert.equal(await ask('api', null), false);
  assert.equal(seen.length, 2);
});

test("A1-7: the probe asks the active profile's model and effort; two profiles of one model are told apart by profile", async (t) => {
  const seen: Seen[] = [];
  const entries: ProbeEntry[] = [];
  const { input, profiles } = scene(t, [client('invented-cli', 'alpha', 'subscription', seen)]);
  const gate = profileProbe(input, (entry) => entries.push(entry));
  for (const profile of [
    profileOf('primary', 'alpha', 'model-a'),
    { ...profileOf('fallback', 'alpha', 'model-b'), effort: 'low' },
    profileOf('twin', 'alpha', 'model-a'),
  ])
    await gate({
      adapter: 'invented-cli',
      provider: 'alpha',
      billing: 'subscription',
      profile,
      credential: null,
      profiles,
    });
  assert.deepEqual(
    seen.map((entry) => [entry.model, entry.effort]),
    [
      ['model-a', 'high'],
      ['model-b', 'low'],
      ['model-a', 'high'],
    ],
  );
  assert.deepEqual(
    entries.map((entry) => [entry.profile, entry.model]),
    [
      ['primary', 'model-a'],
      ['fallback', 'model-b'],
      ['twin', 'model-a'],
    ],
  );
});

test('A1-7: the remembered qualification is looked up, written and forgotten under the active profile', async (t) => {
  const seen: Seen[] = [];
  const codex = client('codex-cli', 'openai', 'subscription', seen);
  const { root, input, profiles } = scene(t, [codex]);
  const store = join(root, 'qualifications');
  const partsOf = (profile: Pick<ModelProfile, 'model' | 'effort'>): QualificationParts => ({
    client: 'codex-cli',
    launcher: 'native',
    distribution: null,
    backend: 'linux',
    version: 'codex-cli 0.0.1',
    installationSha256: 'b'.repeat(64),
    model: profile.model,
    effort: profile.effort,
    builder: 'c'.repeat(64),
  });
  const now = Date.now();
  const entries: JobProbeEntry[] = [];
  const gate = qualifiedProbe(
    {
      probe: input,
      folder: store,
      maxAgeDays: 7,
      now: () => now,
      parts: async (_adapter, profile) => ({ parts: partsOf(profile), gap: null }),
    },
    (entry) => entries.push(entry),
  );
  const primary = profileOf('primary', 'openai', 'model-a');
  const fallback = profileOf('fallback', 'openai', 'model-b');
  const ask = (profile: ModelProfile) =>
    gate({
      adapter: 'codex-cli',
      provider: 'openai',
      billing: 'subscription',
      profile,
      credential: null,
      profiles,
    });
  // The fallback's pass is remembered under the fallback's key only.
  assert.equal(await ask(fallback), true);
  assert.equal(
    (await readQualification(store, qualificationKey(partsOf(fallback)), now, 7)).state,
    'valid',
  );
  assert.equal(
    (await readQualification(store, qualificationKey(partsOf(primary)), now, 7)).state,
    'missing',
  );
  // The primary probes for itself; then both are remembered and neither probes again.
  assert.equal(await ask(primary), true);
  assert.equal(seen.length, 2);
  assert.equal(await ask(primary), true);
  assert.equal(await ask(fallback), true);
  assert.equal(seen.length, 2);
  assert.deepEqual(
    entries.map((entry) => [entry.profile, entry.qualification]),
    [
      ['fallback', 'qualified'],
      ['primary', 'qualified'],
      ['primary', 'remembered'],
      ['fallback', 'remembered'],
    ],
  );
  // A failure forgets the failing profile's pass only.
  await writeQualification(store, partsOf(primary), now);
  const failing = {
    ...codex,
    attempt: async () =>
      ({
        outcome: 'unavailable',
        evidencedModel: null,
        usage: null,
        text: null,
        detail: null,
      }) as AttemptReport,
  };
  const failingGate = qualifiedProbe(
    {
      probe: { ...input, adapters: [failing] },
      folder: store,
      maxAgeDays: 7,
      now: () => now + 8 * 86_400_000,
      parts: async (_adapter, profile) => ({ parts: partsOf(profile), gap: null }),
    },
    () => undefined,
  );
  assert.deepEqual(
    await failingGate({
      adapter: 'codex-cli',
      provider: 'openai',
      billing: 'subscription',
      profile: fallback,
      credential: null,
      profiles,
    }),
    { passed: false, outcome: 'unavailable' },
  );
  assert.equal(
    (await readQualification(store, qualificationKey(partsOf(fallback)), now, 7)).state,
    'missing',
  );
  assert.equal(
    (await readQualification(store, qualificationKey(partsOf(primary)), now, 7)).state,
    'valid',
  );
});

test('A1-9: an adapter that offers only qa cannot be probed, so its job stops; its twin offering review is probed', async (t) => {
  for (const operations of [['qa'], ['qa', 'review']] as const) {
    const seen: Seen[] = [];
    const entries: ProbeEntry[] = [];
    const { input, profiles } = scene(t, [
      client('invented-cli', 'alpha', 'subscription', seen, operations),
    ]);
    const answer = await profileProbe(input, (entry) => entries.push(entry))({
      adapter: 'invented-cli',
      provider: 'alpha',
      billing: 'subscription',
      profile: profileOf('p', 'alpha'),
      credential: null,
      profiles,
    });
    const reviewable = operations.length === 2;
    assert.equal(answer, reviewable, operations.join());
    assert.equal(seen.length, reviewable ? 1 : 0);
    assert.deepEqual(entries[0]!.failed, reviewable ? [] : ['adapter']);
  }
});
