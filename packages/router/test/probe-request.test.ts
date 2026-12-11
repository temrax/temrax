// What dispatch hands the probe gate: the selected adapter's identity, the active profile, the key it
// read once for that profile (null on the subscription), and the job's controls; the gate's memory
// of passes is kept per provider, billing and profile. Fixture launchers only: no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bindRequest,
  buildView,
  claudeCliProvider,
  dispatch,
  ProviderRegistry,
} from '../src/index.ts';
import type { DispatchRequest, ProfileProbe, ReviewView } from '../src/index.ts';
import {
  ANTHROPIC_KEY_NAME,
  anthropicFallback,
  anthropicPrimary,
  catalog,
  claudeStatus,
  claudeStream,
  config,
  EXECUTABLE,
  launcher,
  openaiPrimary,
  ran,
} from './support/fixtures.ts';
import { memoryObjects } from './support/objects.ts';
import { receiver } from './support/receiver.ts';
import { checkoutRoot } from './support/view.ts';

async function view(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ 'src/app.ts': 'export const answer = 41;\n' }),
    candidate: objects.commit({ 'src/app.ts': 'export const answer = 42;\n' }),
    security: config.security,
  });
}

type Asked = Parameters<ProfileProbe>[0];

test('A1-6: the probe gets the key dispatch read once; a source that changes later does not change it', async () => {
  const review = await view();
  // A key source that answers another value on every read after the first.
  let reads = 0;
  const credentials = {
    read: (name: string) =>
      name === ANTHROPIC_KEY_NAME ? ['invented', 'key', String(++reads)].join('-') : undefined,
  };
  const h = launcher([
    ran(JSON.stringify(claudeStatus.api)),
    ran(claudeStream(anthropicPrimary.model, 'success')),
  ]);
  const asked: Asked[] = [];
  const result = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'api-first',
      callerProvider: null,
      profiles: [anthropicPrimary],
      bound: bindRequest(review, { operation: 'review', prompt: 'Review the change.' }),
    },
    {
      registry: new ProviderRegistry([
        claudeCliProvider({
          billing: 'api',
          executable: EXECUTABLE,
          environment: { PATH: '/usr/bin' },
          launch: h.launch,
          maxBudgetUsd: 5,
        }),
      ]),
      credentials,
      config,
      catalog,
      cli: {
        checkoutRoot: checkoutRoot(),
        probe: async (input) => {
          asked.push(input);
          return true;
        },
      },
    },
  );
  assert.equal(result.status, 'finished');
  assert.equal(asked.length, 1);
  const [probe] = asked;
  assert.deepEqual(
    [probe!.adapter, probe!.provider, probe!.billing, probe!.profile.id],
    ['claude-cli', 'anthropic', 'api', anthropicPrimary.id],
  );
  // The probe's key and the attempt's key are the one value read before any call.
  assert.equal(probe!.credential?.reveal(), 'invented-key-1');
  assert.ok(h.commands.every((command) => command.env.ANTHROPIC_API_KEY === 'invented-key-1'));
  assert.equal(reads, 1);
});

test('A1-6 twin, A1-7: on the subscription the probe gets no key; a fallback profile is probed with its own model and effort', async () => {
  const review = await view();
  const asked: Asked[] = [];
  const h = receiver(review, {
    claudeSubscription: ['unavailable', 'complete'],
    probe: async (input) => {
      asked.push(input);
      return true;
    },
  });
  const request: DispatchRequest = {
    operation: 'review',
    configuredRoute: 'subscription-only',
    callerProvider: null,
    profiles: [anthropicPrimary, anthropicFallback],
    bound: bindRequest(review, { operation: 'review', prompt: 'Review the change.' }),
  };
  const result = await h.run(request);
  assert.equal(result.status, 'finished');
  assert.deepEqual(
    result.switches.map((change) => change.kind),
    ['model'],
  );
  // One probe per profile: the memory of a pass is the profile's, not the adapter's alone.
  assert.deepEqual(
    asked.map((input) => [
      input.profile.id,
      input.profile.model,
      input.profile.effort,
      input.credential,
    ]),
    [
      [anthropicPrimary.id, anthropicPrimary.model, anthropicPrimary.effort, null],
      [anthropicFallback.id, anthropicFallback.model, anthropicFallback.effort, null],
    ],
  );
  // Twin: a job of one profile is probed once.
  const single: Asked[] = [];
  const one = receiver(review, {
    claudeSubscription: ['complete'],
    probe: async (input) => {
      single.push(input);
      return true;
    },
  });
  assert.equal((await one.run({ ...request, profiles: [anthropicPrimary] })).status, 'finished');
  assert.equal(single.length, 1);
});

test('the probe gets the job signal and deadline', async () => {
  const review = await view();
  const asked: Asked[] = [];
  const h = receiver(review, {
    codex: ['complete'],
    probe: async (input) => {
      asked.push(input);
      return true;
    },
  });
  const controller = new AbortController();
  const deadline = Date.now() + 600_000;
  await h.run({
    operation: 'review',
    configuredRoute: 'subscription-only',
    callerProvider: null,
    profiles: [openaiPrimary],
    bound: bindRequest(review, { operation: 'review', prompt: 'Review the change.' }),
    signal: controller.signal,
    deadline,
  });
  assert.equal(asked[0]!.signal, controller.signal);
  assert.equal(asked[0]!.deadline, deadline);
});
