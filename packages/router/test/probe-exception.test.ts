// A profile probe that throws: the job stops `probe_failed` as for a failed probe, no CLI starts,
// and the record keeps a `probe_exception` entry with the redacted, bounded message.
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindRequest, buildView, PROBE_MESSAGE_LIMIT } from '../src/index.ts';
import type {
  DispatchRequest,
  ModelProfile,
  ProfileProbe,
  ReviewView,
  Route,
} from '../src/index.ts';
import { ANTHROPIC_KEY, anthropicPrimary, config, openaiPrimary } from './support/fixtures.ts';
import { memoryObjects } from './support/objects.ts';
import { receiver } from './support/receiver.ts';
import type { ReceiverScript } from './support/receiver.ts';

async function view(): Promise<ReviewView> {
  const objects = memoryObjects();
  return buildView({
    objects,
    base: objects.commit({ 'src/app.ts': 'export const answer = 41;\n' }),
    candidate: objects.commit({ 'src/app.ts': 'export const answer = 42;\n' }),
    security: config.security,
  });
}

function request(review: ReviewView, route: Route, profile: ModelProfile): DispatchRequest {
  return {
    operation: 'review',
    configuredRoute: route,
    callerProvider: null,
    profiles: [profile],
    bound: bindRequest(review, { operation: 'review', prompt: 'Review the change.' }),
  };
}

const CHANNELS: readonly {
  readonly name: string;
  readonly route: Route;
  readonly profile: ModelProfile;
  readonly script: ReceiverScript;
  readonly adapter: string;
  readonly billing: 'api' | 'subscription';
}[] = [
  {
    name: 'Codex CLI on the subscription',
    route: 'subscription-only',
    profile: openaiPrimary,
    script: { codex: ['complete'] },
    adapter: 'codex-cli',
    billing: 'subscription',
  },
  {
    name: 'Claude CLI on the key',
    route: 'api-first',
    profile: anthropicPrimary,
    script: { claudeApi: ['complete'] },
    adapter: 'claude-cli',
    billing: 'api',
  },
];

for (const channel of CHANNELS) {
  test(`${channel.name}: a probe that throws stops the job probe_failed and records its message`, async () => {
    const review = await view();
    const throwing: ProfileProbe = async () => {
      throw new TypeError('the probe broke on its version call');
    };
    const h = receiver(review, { ...channel.script, probe: throwing });
    const result = await h.run(request(review, channel.route, channel.profile));
    assert.equal(result.status, 'stopped');
    assert.equal(result.cause, 'probe_failed');
    assert.equal(h.launches.length, 0);
    assert.equal(h.cliCalls.length, 0);
    assert.deepEqual(result.probeExceptions, [
      {
        kind: 'probe_exception',
        adapter: channel.adapter,
        billing: channel.billing,
        message: 'TypeError: the probe broke on its version call',
      },
    ]);
  });

  test(`${channel.name}: a failed probe and a passing one record no probe exception`, async () => {
    const review = await view();
    const failed = receiver(review, { ...channel.script, probe: async () => false });
    const stopped = await failed.run(request(review, channel.route, channel.profile));
    assert.equal(stopped.cause, 'probe_failed');
    assert.deepEqual(stopped.probeExceptions, []);
    const passing = receiver(review, channel.script);
    const finished = await passing.run(request(review, channel.route, channel.profile));
    assert.equal(finished.status, 'finished');
    assert.deepEqual(finished.probeExceptions, []);
  });
}

test('a probe exception message is redacted, bounded, and named for a thrown value that is no error', async () => {
  const review = await view();
  const keyed = CHANNELS[1]!;
  const leaking = receiver(review, {
    ...keyed.script,
    probe: async () => {
      throw new Error(`refused with ${ANTHROPIC_KEY} ${'x'.repeat(2 * PROBE_MESSAGE_LIMIT)}`);
    },
  });
  const [entry] = (await leaking.run(request(review, keyed.route, keyed.profile))).probeExceptions;
  assert.ok(entry !== undefined);
  assert.ok(!entry.message.includes(ANTHROPIC_KEY));
  assert.ok(entry.message.startsWith('Error: refused with '));
  assert.equal(entry.message.length, PROBE_MESSAGE_LIMIT);
  const plain = CHANNELS[0]!;
  const odd = receiver(review, {
    ...plain.script,
    probe: async () => {
      throw 'not an error';
    },
  });
  const result = await odd.run(request(review, plain.route, plain.profile));
  assert.equal(result.cause, 'probe_failed');
  assert.deepEqual(
    result.probeExceptions.map((exception) => exception.message),
    ['thrown string'],
  );
});
