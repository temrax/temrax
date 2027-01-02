// A role can list models of several providers, as `temrax agents set` writes them. `temrax route`
// takes one provider for one call and `--profile` reaches the others. Invented client and models.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { claudeStub } from './support/stub-cli.ts';
import { CONFIG, gitPath, makeWorld, MODEL, RELEASE } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

const profile = (id: string, provider: string, family: string, model: string) => ({
  id,
  provider,
  family,
  model,
  effort: 'high',
});
const MODELS = [
  profile('gpt', 'openai', 'gpt', 'gpt-6.1-sol'),
  profile('claude', 'anthropic', 'claude', MODEL),
  profile('gemini', 'google', 'gemini', 'gemini-4-neon'),
  profile('claude-next', 'anthropic', 'claude', 'claude-sonnet-5-6'),
];

// One job of the role `reviewer` on the subscription. Only Anthropic's client is there, and the
// base releases data to the named providers only.
async function job(
  t: TestContext,
  listed: readonly string[],
  { released = ['openai', 'anthropic'], extra = [] as string[] } = {},
) {
  const world = makeWorld(t, {
    config: {
      ...CONFIG,
      router: { ...CONFIG.router, assignments: [{ role: 'reviewer', profiles: listed }] },
      models: MODELS,
      security: { providerData: RELEASE.filter(({ provider }) => released.includes(provider)) },
    },
    personal: ['openai', 'anthropic', 'google'],
  });
  const stub = claudeStub(join(world.root, 'claude'), {
    billing: 'subscription',
    answer: 'VERDICT: APPROVE',
  });
  const result = join(world.root, 'result.json');
  const exit = await run(
    [
      'route',
      '--repository',
      world.repository,
      '--base',
      world.base,
      '--candidate',
      world.candidate,
      '--role',
      'reviewer',
      '--route',
      'subscription-only',
      '--prompt-file',
      world.file('prompt.txt', 'Review the change.'),
      '--result',
      result,
      '--git',
      gitPath(),
      '--claude',
      stub.executable,
      ...extra,
    ],
    world.host,
  );
  const answer = JSON.parse(world.lines.at(-1)!) as {
    readonly cause?: string;
    readonly refusal?: string;
    readonly message?: string;
    readonly otherProfiles?: readonly string[];
    readonly probes?: readonly { readonly profile: string }[];
  };
  return { exit, answer, written: existsSync(result), calls: stub.calls().length };
}

const ran = (answer: { readonly probes?: readonly { readonly profile: string }[] }) =>
  answer.probes?.map((probe) => probe.profile);

test(
  'a role of three providers runs its first model and names the others',
  compiledToyOptions(),
  async (t) => {
    const first = await job(t, ['claude', 'gpt', 'gemini']);
    assert.equal(first.exit, EXIT.passed);
    assert.deepEqual(ran(first.answer), ['claude']);
    assert.deepEqual(first.answer.otherProfiles, ['gpt', 'gemini']);

    // A second model of the first provider is the fallback of this call, so it is not one of the rest.
    const pair = await job(t, ['claude', 'gpt', 'claude-next']);
    assert.equal(pair.exit, EXIT.passed);
    assert.deepEqual(pair.answer.otherProfiles, ['gpt']);

    // One model alone: the answer is as it was.
    const alone = await job(t, ['claude']);
    assert.equal(alone.exit, EXIT.passed);
    assert.equal(alone.answer.otherProfiles, undefined);
  },
);

test(
  '--profile runs the named model where the first one of the role may not',
  compiledToyOptions(),
  async (t) => {
    const released = ['anthropic'];
    const blocked = await job(t, ['gpt', 'claude'], { released });
    assert.equal(blocked.exit, EXIT.jobBlocked);
    assert.equal(blocked.answer.cause, 'provider_data_unreleased');
    assert.deepEqual(blocked.answer.otherProfiles, ['claude']);
    assert.equal(blocked.calls, 0);

    const named = await job(t, ['gpt', 'claude'], { released, extra: ['--profile', 'claude'] });
    assert.equal(named.exit, EXIT.passed);
    assert.deepEqual(ran(named.answer), ['claude']);

    // A name outside the role is refused before any job, with the names the role has.
    const unknown = await job(t, ['gpt', 'claude'], { released, extra: ['--profile', 'gemini'] });
    assert.equal(unknown.exit, EXIT.refused);
    assert.equal(unknown.answer.refusal, 'profile_not_eligible');
    assert.match(unknown.answer.message!, /it lists gpt, claude$/u);
    assert.equal(unknown.written, false);
    assert.equal(unknown.calls, 0);
  },
);
