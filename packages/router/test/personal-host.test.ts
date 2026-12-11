// Subscription routes stay personal (REQ-SEC-006): the personal-host mark, the allowance only the
// router makes, and its three places of enforcement in the public API. Every case is a pair: a
// refusal and its permitted twin, differing in one condition. Every name, model and key is
// invented.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  claudeCliProvider,
  coversSubscription,
  dispatch,
  environmentCredentials,
  inspectPersonalHost,
  isCiEnvironment,
  PERSONAL_HOST_FILE,
  personalHostLocation,
  ProviderRegistry,
  readPersonalHost,
  RouterRefusal,
  runJob,
} from '../src/index.ts';
import type {
  AttemptRequest,
  DispatchRequest,
  ModelProfile,
  PersonalHostAllowance,
  PersonalHostPlace,
  ProviderAdapter,
  Route,
} from '../src/index.ts';
import { report } from '../src/types.ts';
import {
  catalog,
  claudeStatus,
  config,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  profile,
  ran,
  WORKDIR,
} from './support/fixtures.ts';
import { answer, context, ended, job, scripted } from './support/jobs.ts';
import type { Script } from './support/jobs.ts';
import {
  freshPlace,
  markedPlace,
  markText,
  personalHost,
  writeMark,
} from './support/personal-host.ts';
import { bound, releaseFor } from './support/view.ts';

const attemptRequest = (): AttemptRequest => ({
  operation: 'review',
  model: 'example-claude-large',
  effort: 'high',
  prompt: 'Review the change.',
  credential: null,
  release: releaseFor(WORKDIR),
});

const notPersonal = (error: unknown) =>
  error instanceof RouterRefusal && error.code === 'subscription_not_personal';

const record = (fields: Record<string, unknown> = {}) => ({
  ...(JSON.parse(markText()) as Record<string, unknown>),
  ...fields,
});

const reading = (place: PersonalHostPlace) => {
  const read = inspectPersonalHost(place);
  return read.state === 'refused' ? `refused:${read.reason}` : read.state;
};

// ---- The mark is read exactly (A0-6) ----

test('a valid record is a mark; its allowance covers exactly the listed providers', () => {
  const place = markedPlace(['openai']);
  const read = inspectPersonalHost(place);
  assert.equal(read.state, 'marked');
  assert.equal(read.state === 'marked' && read.file, personalHostLocation(place)!.file);
  const allowance = readPersonalHost(place);
  assert.ok(allowance);
  assert.equal(coversSubscription(allowance, 'openai'), true);
  assert.equal(coversSubscription(allowance, 'anthropic'), false);
});

test('no record at the place is no mark', () => {
  const place = freshPlace();
  assert.equal(reading(place), 'missing');
  assert.equal(readPersonalHost(place), null);
});

const refusedRecords: readonly (readonly [string, string, string])[] = [
  ['text that is not JSON', '{"schemaVersion": 1,', 'malformed'],
  ['a duplicate key', '{"schemaVersion": 1, "schemaVersion": 1}', 'malformed'],
  ['another version', JSON.stringify(record({ schemaVersion: 2 })), 'version'],
  ['another kind', JSON.stringify(record({ kind: 'personal-server' })), 'kind'],
  ['another host binding', JSON.stringify(record({ host: 'a'.repeat(64) })), 'binding'],
  ['a binding outside its form', JSON.stringify(record({ host: 'example-host' })), 'malformed'],
  ['an extra field', JSON.stringify(record({ note: 'invented' })), 'malformed'],
  [
    'a missing field',
    JSON.stringify(Object.fromEntries(Object.entries(record()).filter(([k]) => k !== 'markedAt'))),
    'malformed',
  ],
  ['an empty provider list', JSON.stringify(record({ subscription: [] })), 'malformed'],
  [
    'a repeated provider id',
    JSON.stringify(record({ subscription: ['openai', 'openai'] })),
    'malformed',
  ],
  ['a provider id that is no string', JSON.stringify(record({ subscription: [7] })), 'malformed'],
  [
    'a time not as Temrax writes it',
    JSON.stringify(record({ markedAt: '2026-12-11T10:00:00Z' })),
    'malformed',
  ],
];

for (const [name, text, reason] of refusedRecords)
  test(`a record with ${name} is no mark`, () => {
    const place = freshPlace();
    writeMark(place, text);
    assert.equal(reading(place), `refused:${reason}`);
    assert.equal(readPersonalHost(place), null);
    // Twin: the valid record at the same place.
    writeMark(place, markText());
    assert.equal(reading(place), 'marked');
  });

test('a record longer than any mark is no mark', () => {
  const place = freshPlace();
  writeMark(place, `${markText()}${' '.repeat(5000)}`);
  assert.equal(reading(place), 'refused:malformed');
});

test('a record whose place is a folder, or whose folder is a file, is no mark', () => {
  const place = freshPlace();
  const location = personalHostLocation(place)!;
  mkdirSync(location.file, { recursive: true });
  assert.equal(reading(place), 'refused:not_file');
  rmSync(location.folders.at(-1)!, { recursive: true });
  writeFileSync(location.folders.at(-1)!, 'invented');
  assert.equal(reading(place), 'refused:folder');
  rmSync(location.folders.at(-1)!);
  writeMark(place, markText());
  assert.equal(reading(place), 'marked');
});

test('a record that is a link to a valid record is no mark', (t) => {
  const elsewhere = markedPlace();
  const place = freshPlace();
  const location = personalHostLocation(place)!;
  mkdirSync(location.folders.at(-1)!, { recursive: true });
  try {
    symlinkSync(personalHostLocation(elsewhere)!.file, location.file, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM')
      return t.skip('this host may not create file links');
    throw error;
  }
  assert.equal(reading(place), 'refused:link');
  assert.equal(reading(elsewhere), 'marked');
});

test('a mark whose folder is a link to a folder elsewhere is no mark', () => {
  const elsewhere = markedPlace();
  const place = freshPlace();
  const location = personalHostLocation(place)!;
  const host = location.folders.at(-1)!;
  mkdirSync(join(host, '..'), { recursive: true });
  symlinkSync(
    join(personalHostLocation(elsewhere)!.file, '..'),
    host,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal(reading(place), 'refused:link');
  assert.equal(reading(elsewhere), 'marked');
});

test('a valid record in a folder at another place is no mark', () => {
  const place = freshPlace();
  // The other platform's folder names below this platform's base, and the home on Windows.
  const wrong =
    place.platform === 'win32'
      ? [join(place.home, '.temrax', 'state', 'host'), join(place.home, 'Temrax', 'host')]
      : [join(place.home, 'Temrax', 'host'), join(place.home, '.temrax', 'host')];
  for (const folder of wrong) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, PERSONAL_HOST_FILE), markText(), { mode: 0o600 });
  }
  assert.equal(reading(place), 'missing');
  writeMark(place, markText());
  assert.equal(reading(place), 'marked');
});

test('a place without an absolute base folder has no mark', () => {
  const place = markedPlace();
  const unplaced: PersonalHostPlace =
    place.platform === 'win32' ? { ...place, environment: {} } : { ...place, home: 'relative' };
  assert.equal(reading(unplaced), 'refused:place_unknown');
  assert.equal(reading(place), 'marked');
});

test('on POSIX a record or folder that others may write is no mark', (t) => {
  if (process.platform === 'win32') return t.skip('Windows access lists are not checked');
  const place = markedPlace();
  const location = personalHostLocation(place)!;
  chmodSync(location.file, 0o620);
  assert.equal(reading(place), 'refused:writable');
  chmodSync(location.file, 0o600);
  chmodSync(location.folders.at(-1)!, 0o777);
  assert.equal(reading(place), 'refused:writable');
  chmodSync(location.folders.at(-1)!, 0o700);
  assert.equal(reading(place), 'marked');
});

// ---- In CI there is no allowance, mark or not (A0-5) ----

const CI_MARKERS: readonly Record<string, string>[] = [
  { CI: 'true' },
  { CI: '1' },
  { ci: 'true' },
  { GITHUB_ACTIONS: 'true' },
  { GITLAB_CI: '' },
  { BUILDKITE: 'true' },
  { JENKINS_URL: 'https://ci.example.invalid/' },
  { TF_BUILD: 'True' },
];

for (const marker of CI_MARKERS)
  test(`a marked host in CI (${Object.keys(marker)[0]}) has no allowance`, () => {
    const place = markedPlace();
    const ci = { ...place, environment: { ...place.environment, ...marker } };
    assert.equal(isCiEnvironment(ci.environment), true);
    assert.equal(reading(ci), 'ci');
    assert.equal(readPersonalHost(ci), null);
    // Twin: the same marked host outside CI.
    assert.notEqual(readPersonalHost(place), null);
  });

test('CI switched off by an empty, 0 or false value is no CI', () => {
  const place = markedPlace();
  for (const value of ['', '0', 'false']) {
    const environment = { ...place.environment, CI: value };
    assert.equal(isCiEnvironment(environment), false);
    assert.notEqual(readPersonalHost({ ...place, environment }), null);
  }
});

// ---- Only the router makes an allowance ----

test('an object shaped like an allowance covers nothing; an issued one cannot be widened', () => {
  const lookalike = { kind: 'personal-host-allowance', subscription: ['openai', 'anthropic'] };
  assert.equal(coversSubscription(lookalike, 'openai'), false);
  assert.equal(coversSubscription(null, 'openai'), false);
  const issued = personalHost(['openai']);
  assert.throws(() => (issued.subscription as string[]).push('anthropic'));
  assert.equal(coversSubscription({ ...issued }, 'openai'), false);
  assert.equal(coversSubscription(issued, 'anthropic'), false);
  assert.equal(coversSubscription(issued, 'openai'), true);
});

// ---- The subscription factories (A0-1, A0-3) ----

const claudeSubscription = (allowance: unknown) =>
  claudeCliProvider({
    billing: 'subscription',
    executable: EXECUTABLE,
    environment: {},
    launch: launcher([]).launch,
    maxBudgetUsd: 1,
    personalHost: allowance as PersonalHostAllowance | null,
  });

const codex = (allowance: unknown) =>
  fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: {},
    launch: launcher([]).launch,
    modelEvidence: async () => null,
    personalHost: allowance as PersonalHostAllowance | null,
  });

test('the Claude subscription adapter needs an allowance that covers Anthropic', () => {
  assert.throws(() => claudeSubscription(null), notPersonal);
  assert.throws(() => claudeSubscription(undefined), notPersonal);
  assert.throws(
    () => claudeSubscription({ kind: 'personal-host-allowance', subscription: ['anthropic'] }),
    notPersonal,
  );
  assert.throws(() => claudeSubscription(personalHost(['openai'])), notPersonal);
  assert.equal(claudeSubscription(personalHost(['anthropic'])).billing, 'subscription');
  // API billing reads no allowance.
  const api = claudeCliProvider({
    billing: 'api',
    executable: EXECUTABLE,
    environment: {},
    launch: launcher([]).launch,
    maxBudgetUsd: 1,
    personalHost: null,
  });
  assert.equal(api.billing, 'api');
});

test('the Codex CLI adapter needs an allowance that covers OpenAI', () => {
  assert.throws(() => codex(null), notPersonal);
  assert.throws(() => codex(personalHost(['anthropic'])), notPersonal);
  assert.equal(codex(personalHost(['openai'])).id, 'codex-cli');
});

// ---- dispatch and runJob with adapters the caller registered (A0-2, A0-3) ----

const request = (
  fields: Partial<DispatchRequest> & Pick<DispatchRequest, 'profiles'>,
): DispatchRequest => ({
  operation: 'review',
  configuredRoute: 'api-first',
  callerProvider: null,
  bound: bound('review', 'Review the bound view.'),
  ...fields,
});

const openai = profile('openai-primary', 'openai', 'example-gpt-large');
const anthropic = profile('anthropic-primary', 'anthropic', 'example-claude-large');

// A subscription-only route, explicit or derived from a caller of the reviewer's own provider.
interface RouteCase {
  readonly name: string;
  readonly configuredRoute: Route;
  readonly callerProvider: string | null;
}
const subscriptionRoutes = (provider: string): readonly RouteCase[] => [
  { name: 'explicit', configuredRoute: 'subscription-only', callerProvider: null },
  { name: 'caller-derived', configuredRoute: 'api-first', callerProvider: provider },
];

const subscriptionCases: readonly (readonly [string, ModelProfile, () => Script])[] = [
  ['openai', openai, () => ({ openaiSubscription: [answer('VERDICT: APPROVE')] })],
  ['anthropic', anthropic, () => ({ anthropicSubscription: [answer('VERDICT: APPROVE')] })],
];

for (const [provider, primary, script] of subscriptionCases)
  for (const { name, configuredRoute, callerProvider } of subscriptionRoutes(provider))
    test(`${name} subscription-only of ${provider} without an allowance is refused before any call; with one it runs`, async () => {
      const fields = { profiles: [primary], configuredRoute, callerProvider };
      const refused = scripted(script());
      await assert.rejects(
        dispatch(request(fields), context(refused.registry, { personalHost: null })),
        notPersonal,
      );
      assert.deepEqual(refused.calls, []);
      const blocked = await runJob(
        job({ operation: 'review', ...fields }),
        context(refused.registry, { personalHost: null }),
      );
      assert.equal(blocked.result.status, 'blocked');
      assert.equal(blocked.result.cause, 'subscription_not_personal');
      assert.deepEqual(blocked.result.attempts, []);
      assert.deepEqual(refused.calls, []);
      // Twin: the same job on a host marked for the provider.
      const allowed = scripted(script());
      const finished = await runJob(
        job({ operation: 'review', ...fields }),
        context(allowed.registry, { personalHost: personalHost([provider]) }),
      );
      assert.equal(finished.result.status, 'finished');
      assert.deepEqual(allowed.calls, [`${provider}/subscription:${primary.model}`]);
    });

test('api-first: a credit failure without an allowance does not switch; its outcome stands', async () => {
  const script = {
    openaiApi: [ended('credit_exhausted')],
    openaiSubscription: [answer('VERDICT: APPROVE')],
  };
  const unmarked = scripted(script);
  const stopped = await dispatch(
    request({ profiles: [openai] }),
    context(unmarked.registry, { personalHost: null }),
  );
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.outcome, 'credit_exhausted');
  assert.deepEqual(stopped.switches, []);
  assert.deepEqual(unmarked.calls, ['openai/api:example-gpt-large']);
  // Twin: the same scripts with the allowance switch to the subscription.
  const marked = scripted(script);
  const finished = await dispatch(request({ profiles: [openai] }), context(marked.registry));
  assert.equal(finished.status, 'finished');
  assert.equal(finished.switches[0]?.kind, 'billing');
  assert.deepEqual(marked.calls, [
    'openai/api:example-gpt-large',
    'openai/subscription:example-gpt-large',
  ]);
});

test('per provider: an allowance for OpenAI only leaves the Claude subscription unavailable', async () => {
  const onlyOpenai = personalHost(['openai']);
  const openaiJob = scripted({
    openaiApi: [ended('credit_exhausted')],
    openaiSubscription: [answer('VERDICT: APPROVE')],
  });
  const switched = await dispatch(
    request({ profiles: [openai] }),
    context(openaiJob.registry, { personalHost: onlyOpenai }),
  );
  assert.equal(switched.status, 'finished');
  const script = {
    anthropicApi: [ended('credit_exhausted')],
    anthropicSubscription: [answer('VERDICT: APPROVE')],
  };
  const anthropicJob = scripted(script);
  const kept = await dispatch(
    request({ profiles: [anthropic] }),
    context(anthropicJob.registry, { personalHost: onlyOpenai }),
  );
  assert.equal(kept.outcome, 'credit_exhausted');
  assert.deepEqual(anthropicJob.calls, ['anthropic/api:example-claude-large']);
  await assert.rejects(
    dispatch(
      request({ profiles: [anthropic], configuredRoute: 'subscription-only' }),
      context(scripted(script).registry, { personalHost: onlyOpenai }),
    ),
    notPersonal,
  );
  // Twin: both providers allowed.
  const both = scripted(script);
  const finished = await dispatch(
    request({ profiles: [anthropic] }),
    context(both.registry, { personalHost: personalHost(['openai', 'anthropic']) }),
  );
  assert.equal(finished.status, 'finished');
  assert.deepEqual(both.calls, [
    'anthropic/api:example-claude-large',
    'anthropic/subscription:example-claude-large',
  ]);
});

// ---- Generic provider ids (A0-3a) ----

const GOOGLE_KEY_NAME = 'TEMRAX_EXAMPLE_GOOGLE_KEY';
const google: ModelProfile = {
  ...profile('google-primary', 'google', 'example-gemini-large'),
  credentialName: GOOGLE_KEY_NAME,
};

function googleRegistry(calls: string[]): ProviderRegistry {
  const adapter = (billing: 'api' | 'subscription', outcome: 'credit_exhausted' | 'completed') =>
    ({
      id: `google-${billing}`,
      provider: 'google',
      billing,
      operations: ['review'],
      usageFormat: 'invented',
      readsView: 'functions',
      ...(billing === 'api' && { switchReasons: { review: ['credit_exhausted'] } }),
      async attempt(attempt) {
        calls.push(`google/${billing}`);
        return report(outcome, { evidencedModel: attempt.model, text: 'VERDICT: APPROVE' });
      },
    }) satisfies ProviderAdapter;
  return new ProviderRegistry([
    adapter('api', 'credit_exhausted'),
    adapter('subscription', 'completed'),
  ]);
}

const googleContext = (registry: ProviderRegistry, allowance: PersonalHostAllowance | null) => ({
  registry,
  credentials: environmentCredentials({ [GOOGLE_KEY_NAME]: 'invented-google-key-value' }),
  config,
  catalog,
  personalHost: allowance,
});

test('a third provider id is covered exactly when the mark lists it; no code names it', async () => {
  for (const [listed, switches] of [
    [['google'], true],
    [['openai', 'google'], true],
    [['openai', 'anthropic'], false],
  ] as const) {
    const calls: string[] = [];
    const result = await dispatch(
      request({ profiles: [google] }),
      googleContext(googleRegistry(calls), personalHost(listed)),
    );
    assert.equal(result.status, switches ? 'finished' : 'stopped', listed.join());
    assert.deepEqual(calls, switches ? ['google/api', 'google/subscription'] : ['google/api']);
  }
  const calls: string[] = [];
  await assert.rejects(
    dispatch(
      request({ profiles: [google], configuredRoute: 'subscription-only' }),
      googleContext(googleRegistry(calls), personalHost(['openai'])),
    ),
    notPersonal,
  );
  assert.deepEqual(calls, []);
});

test('a listed id no adapter carries is valid and changes nothing for the others', async () => {
  const allowance = readPersonalHost(markedPlace(['example-provider', 'openai']));
  assert.ok(allowance);
  const job = scripted({ openaiSubscription: [answer('VERDICT: APPROVE')] });
  const result = await dispatch(
    request({ profiles: [openai], configuredRoute: 'subscription-only' }),
    context(job.registry, { personalHost: allowance }),
  );
  assert.equal(result.status, 'finished');
  await assert.rejects(
    dispatch(
      request({ profiles: [anthropic], configuredRoute: 'subscription-only' }),
      context(scripted({}).registry, { personalHost: allowance }),
    ),
    notPersonal,
  );
});

test('a mark with an id outside the id form is malformed: no allowance at all', () => {
  for (const id of ['Google', 'open ai', '', '9provider']) {
    const place = freshPlace();
    writeMark(place, JSON.stringify(record({ subscription: ['openai', id] })));
    assert.equal(reading(place), 'refused:malformed', id);
    assert.equal(readPersonalHost(place), null);
  }
  // Twin: the same mark with the id in its form.
  const place = freshPlace();
  writeMark(place, JSON.stringify(record({ subscription: ['openai', 'google'] })));
  assert.equal(coversSubscription(readPersonalHost(place), 'google'), true);
});

// ---- Round 1 of the review: the options and the place cannot change under the router ----

test('a Claude adapter built for API billing stays API-billed when the caller changes its options', async () => {
  const options = {
    billing: 'api' as 'api' | 'subscription',
    executable: EXECUTABLE,
    environment: {},
    launch: launcher([]).launch,
    maxBudgetUsd: 1,
    personalHost: null,
  };
  const recorded = launcher([]);
  options.launch = recorded.launch;
  const adapter = claudeCliProvider(options);
  options.billing = 'subscription';
  const answer = await adapter.attempt(attemptRequest());
  assert.equal(answer.outcome, 'authentication_failed');
  assert.deepEqual(recorded.commands, []);
  assert.equal(adapter.billing, 'api');
  // Twin: an adapter built for the subscription on a host that allows it starts the client's
  // authentication check for the same request.
  const allowed = launcher([ran(JSON.stringify(claudeStatus.subscription)), ran('')]);
  const subscription = claudeCliProvider({
    ...options,
    billing: 'subscription',
    launch: allowed.launch,
    personalHost: personalHost(['anthropic']),
  });
  await subscription.attempt(attemptRequest());
  assert.ok(allowed.commands[0]?.args.includes('auth'));
});

test('a folder replaced by a link while the record is looked up is no mark', (t) => {
  const elsewhere = markedPlace();
  const place = freshPlace();
  const location = personalHostLocation(place)!;
  const host = location.folders.at(-1)!;
  mkdirSync(host, { recursive: true, mode: 0o700 });
  // The CommonJS face of the module, whose functions the ESM bindings follow after a sync.
  const writable = fs as { lstatSync: typeof fs.lstatSync };
  const original = fs.lstatSync;
  let swapped = false;
  // Between the folder check and the record's look-up, the checked empty folder becomes a link to
  // a folder that holds a valid record.
  writable.lstatSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    if (!swapped && String(path) === location.file) {
      swapped = true;
      rmSync(host, { recursive: true });
      symlinkSync(
        join(personalHostLocation(elsewhere)!.file, '..'),
        host,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.lstatSync;
  syncBuiltinESMExports();
  t.after(() => {
    writable.lstatSync = original;
    syncBuiltinESMExports();
  });
  assert.equal(reading(place), 'refused:changed');
  assert.ok(swapped);
  writable.lstatSync = original;
  syncBuiltinESMExports();
  // Twin: the same place with its own valid record and nothing replaced.
  rmSync(host, { recursive: true });
  writeMark(place, markText());
  assert.equal(reading(place), 'marked');
});
