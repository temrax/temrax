import '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';
import {
  billingRoute,
  decide,
  dispatch,
  environmentCredentials,
  keyFileCredentials,
  ProviderRegistry,
  redactor,
  RouterRefusal,
  Secret,
  SWITCHABLE,
} from '../src/index.ts';
import type { AttemptRequest, DispatchRequest, Outcome, ProviderAdapter } from '../src/index.ts';
import { catalog, config, OPENAI_KEY, OPENAI_KEY_NAME, profile } from './support/fixtures.ts';
import { personalHost } from './support/personal-host.ts';
import { bound } from './support/view.ts';

// ---- Billing rule and decision ----

test('the billing rule depends on the caller provider only for the own provider', () => {
  const route = (configured: 'api-first' | 'subscription-only', callerProvider: string | null) =>
    billingRoute({ configured, callerProvider, modelProvider: 'openai' });
  assert.equal(route('api-first', 'openai'), 'subscription-only');
  assert.equal(route('subscription-only', 'openai'), 'subscription-only');
  assert.equal(route('api-first', 'anthropic'), 'api-first');
  assert.equal(route('subscription-only', 'anthropic'), 'subscription-only');
  assert.equal(route('api-first', null), 'api-first');
  assert.throws(() =>
    billingRoute({
      configured: 'api-only' as 'api-first',
      callerProvider: null,
      modelProvider: 'openai',
    }),
  );
});

test('decide: switch reasons can only narrow the switchable outcomes', () => {
  const base = {
    operation: 'review',
    route: 'api-first',
    billing: 'api',
    subscriptionAvailable: true,
    fallbackAvailable: true,
  } as const;
  assert.equal(
    decide({ ...base, outcome: 'model_refused', switchReasons: ['model_refused' as Outcome] }),
    'stop',
  );
  assert.equal(decide({ ...base, outcome: 'credit_exhausted', switchReasons: [] }), 'stop');
  assert.equal(
    decide({ ...base, outcome: 'credit_exhausted', switchReasons: SWITCHABLE }),
    'switch_billing',
  );
  assert.equal(
    decide({
      ...base,
      outcome: 'credit_exhausted',
      switchReasons: SWITCHABLE,
      subscriptionAvailable: false,
    }),
    'stop',
  );
  assert.equal(
    decide({ ...base, outcome: 'unavailable', switchReasons: [], fallbackAvailable: true }),
    'fallback_model',
  );
  assert.equal(
    decide({
      ...base,
      billing: 'subscription',
      outcome: 'credit_exhausted',
      switchReasons: SWITCHABLE,
    }),
    'stop',
  );
  assert.throws(() =>
    decide({ ...base, route: 'subscription-only', outcome: 'completed', switchReasons: [] }),
  );
});

// ---- Registry: a stub provider without changing the router ----

function stub(
  fields: Partial<ProviderAdapter>,
  outcomes: Outcome[],
  calls: AttemptRequest[] = [],
): ProviderAdapter {
  return {
    execution: {
      read: true,
      write: true,
      workLocation: { kind: 'native', path: 'fixture-workspace' },
      providerSession: 'custom',
      confirmedEnd: true,
    },
    id: 'stub-channel',
    provider: 'stub',
    billing: 'api',
    operations: ['review'],
    usageFormat: 'stub-usage',
    readsView: 'functions',
    attempt: async (request) => {
      calls.push(request);
      const outcome = outcomes.shift()!;
      return {
        outcome,
        evidencedModel: request.model,
        usage: { input_tokens: 1000, output_tokens: 100 },
        text: outcome === 'completed' ? 'answer' : null,
        detail: `saw ${request.credential?.reveal() ?? 'no key'}`,
      };
    },
    ...fields,
  };
}

test('a stub provider registers and runs without a change to the router', async () => {
  const apiCalls: AttemptRequest[] = [];
  const subscriptionCalls: AttemptRequest[] = [];
  const registry = new ProviderRegistry([
    stub({ switchReasons: { review: ['credit_exhausted'] } }, ['credit_exhausted'], apiCalls),
    stub({ id: 'stub-cli', billing: 'subscription' }, ['completed'], subscriptionCalls),
  ]);
  const result = await dispatch(
    {
      operation: 'review',
      configuredRoute: 'api-first',
      callerProvider: null,
      profiles: [
        {
          ...profile('stub-profile', 'stub', 'example-stub-model'),
          credentialName: 'TEMRAX_EXAMPLE_STUB_KEY',
        },
      ],
      bound: bound('review', 'p'),
    },
    {
      registry,
      credentials: environmentCredentials({ TEMRAX_EXAMPLE_STUB_KEY: 'invented-stub-key-value' }),
      config,
      catalog,
      // The mark names the stub's provider id like any other: no provider is named in the router.
      personalHost: personalHost(['stub']),
    },
  );
  assert.equal(result.status, 'finished');
  assert.equal(apiCalls.length, 1);
  assert.equal(subscriptionCalls[0]!.credential, null);
  // The adapter echoed the key into its detail; the router redacts it.
  assert.equal(result.attempts[0]!.detail, 'saw [REDACTED]');
  assert.ok(!JSON.stringify(result).includes('invented-stub-key-value'));
});

test('registration refuses switch reasons outside the switchable outcomes and duplicate billings', () => {
  assert.throws(
    () => new ProviderRegistry([stub({ switchReasons: { review: ['model_refused'] } }, [])]),
    /switch reasons/u,
  );
  assert.throws(
    () =>
      new ProviderRegistry([stub({ switchReasons: { review: ['authentication_failed'] } }, [])]),
    /switch reasons/u,
  );
  assert.throws(
    () =>
      new ProviderRegistry([
        stub({ billing: 'subscription', switchReasons: { review: ['unavailable'] } }, []),
      ]),
    /only an API adapter/u,
  );
  assert.throws(
    () => new ProviderRegistry([stub({ switchReasons: { qa: ['unavailable'] } }, [])]),
    /switch operation/u,
  );
  assert.throws(
    () => new ProviderRegistry([stub({}, []), stub({ id: 'other' }, [])]),
    /duplicate/u,
  );
  assert.throws(
    () => new ProviderRegistry([stub({ operations: ['merge' as 'review'] }, [])]),
    /operations/u,
  );
});

// ---- Dispatch guards ----

const dispatchOf = (
  adapters: ProviderAdapter[],
  request: Partial<DispatchRequest>,
  keys: Record<string, string> = { [OPENAI_KEY_NAME]: OPENAI_KEY },
) =>
  dispatch(
    {
      operation: 'review',
      configuredRoute: 'api-first',
      callerProvider: null,
      profiles: [profile('p1', 'openai', 'example-gpt-large')],
      bound: bound(request.operation ?? 'review', 'p'),
      ...request,
    },
    {
      registry: new ProviderRegistry(adapters),
      credentials: environmentCredentials(keys),
      config,
      catalog,
    },
  );

test('a completed answer from another model than requested is a model mismatch that stops', async () => {
  const adapter = stub(
    {
      provider: 'openai',
      attempt: async () => ({
        outcome: 'completed',
        evidencedModel: 'example-gpt-small',
        usage: null,
        text: 'x',
        detail: null,
      }),
    },
    [],
  );
  const result = await dispatchOf([adapter], {
    profiles: [
      profile('p1', 'openai', 'example-gpt-large'),
      profile('p2', 'openai', 'example-gpt-small'),
    ],
  });
  assert.equal(result.status, 'stopped');
  assert.equal(result.outcome, 'model_mismatch');
  assert.equal(result.attempts.length, 1);
});

test('an adapter that throws or reports an unknown outcome stops; it is never unavailability', async () => {
  const thrower = stub(
    {
      provider: 'openai',
      attempt: async () => {
        throw new Error(`boom ${OPENAI_KEY}`);
      },
    },
    [],
  );
  const thrown = await dispatchOf([thrower], {
    profiles: [
      profile('p1', 'openai', 'example-gpt-large'),
      profile('p2', 'openai', 'example-gpt-small'),
    ],
  });
  assert.equal(thrown.outcome, 'invalid_response');
  assert.equal(thrown.attempts.length, 1);
  assert.equal(thrown.attempts[0]!.detail, 'adapter error: boom [REDACTED]');
  const odd = stub(
    {
      provider: 'openai',
      attempt: async () => ({
        outcome: 'gone' as Outcome,
        evidencedModel: null,
        usage: null,
        text: null,
        detail: null,
      }),
    },
    [],
  );
  assert.equal((await dispatchOf([odd], {})).outcome, 'invalid_response');
});

test('planning refusals: catalog provider, missing adapter, duplicate profile, abort and deadline', async () => {
  await assert.rejects(
    dispatchOf([stub({ provider: 'anthropic' }, [])], {
      profiles: [profile('p1', 'anthropic', 'example-gpt-large')],
    }),
    /provider_mismatch/u,
  );
  await assert.rejects(dispatchOf([], {}), /route_unsupported/u);
  await assert.rejects(
    dispatchOf([stub({ provider: 'openai' }, [])], {
      profiles: [
        profile('p1', 'openai', 'example-gpt-large'),
        profile('p1', 'openai', 'example-gpt-small'),
      ],
    }),
    /invalid_request/u,
  );
  await assert.rejects(
    dispatchOf([stub({ provider: 'openai' }, [])], { profiles: [] }),
    /invalid_request/u,
  );
  const calls: AttemptRequest[] = [];
  const aborted = await dispatchOf([stub({ provider: 'openai' }, ['completed'], calls)], {
    signal: AbortSignal.abort(),
  });
  assert.deepEqual([aborted.status, aborted.cause, calls.length], ['stopped', 'aborted', 0]);
  const late = await dispatchOf([stub({ provider: 'openai' }, ['completed'], calls)], {
    deadline: 0,
  });
  assert.deepEqual([late.status, late.cause, calls.length], ['stopped', 'deadline', 0]);
  await assert.rejects(
    dispatchOf([stub({ provider: 'openai' }, [])], {
      operation: 'qa',
      guard: {
        save: () => {
          throw new Error('x');
        },
        restore: () => {},
      },
    }),
    /route_unsupported/u,
  );
});

test('each attempt carries its usage and its catalog cost (hand-calculated)', async () => {
  const result = await dispatchOf([stub({ provider: 'openai' }, ['completed'])], {});
  // 1,000 input tokens at 2 USD and 100 output tokens at 10 USD per million.
  assert.deepEqual(result.attempts[0]!.cost, {
    apiEquivalentUsd: 0.003,
    apiEquivalentMethod: 'no-cache',
    amountPaidUsd: null,
    note: null,
  });
  const unknown = await dispatchOf([stub({ provider: 'openai' }, ['completed'])], {
    profiles: [profile('p1', 'openai', 'example-unlisted-model')],
  });
  assert.equal(unknown.attempts[0]!.cost.note, 'MODEL_NOT_IN_CATALOG');
});

// ---- Keys ----

test('a key is read from exactly its TEMRAX_ variable; other forms are refused', () => {
  const source = environmentCredentials({
    TEMRAX_EXAMPLE_OPENAI_KEY: 'v',
    temrax_example_openai_key: 'w',
  });
  assert.equal(source.read('TEMRAX_EXAMPLE_OPENAI_KEY'), 'v');
  assert.equal(source.read('TEMRAX_EXAMPLE_OTHER_KEY'), undefined);
  for (const name of ['OPENAI_API_KEY', 'temrax_example_openai_key', 'TEMRAX_', 'TEMRAX_1X'])
    assert.throws(() => source.read(name), RouterRefusal);
});

test('a key file holds key names only, opens lazily and never names a value', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'router-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = join(root, 'shared', 'keys.env');
  const second = join(root, 'checkout', 'keys.env');
  mkdirSync(join(root, 'checkout'));
  writeFileSync(second, `${OPENAI_KEY_NAME}=second-value\n`);
  const source = keyFileCredentials([first, second], [OPENAI_KEY_NAME]);
  assert.equal(source.read(OPENAI_KEY_NAME), 'second-value');
  assert.equal(source.read('TEMRAX_EXAMPLE_UNLISTED'), undefined);
  mkdirSync(join(root, 'shared'));
  // The key of another project beside it is passed over.
  const key = `${OPENAI_KEY_NAME}=first-value\n`;
  writeFileSync(first, `${key}TEMRAX_EXAMPLE_EXTRA=extra-value\n`);
  const shared = keyFileCredentials([first, second], [OPENAI_KEY_NAME]);
  assert.equal(shared.read('TEMRAX_EXAMPLE_EXTRA'), undefined);
  assert.equal(shared.read(OPENAI_KEY_NAME), 'first-value');
  for (const name of ['EXTRA', 'OPENAI_API_KEY', 'temrax_example_extra', 'TEMRAX_', 'TEMRAX_1X']) {
    writeFileSync(first, `${key}${name}=extra-value\n`);
    assert.throws(
      () => keyFileCredentials([first, second], [OPENAI_KEY_NAME]).read(OPENAI_KEY_NAME),
      (error: unknown) => {
        assert.ok(error instanceof RouterRefusal && error.code === 'key_file_refused', name);
        assert.ok(!error.message.includes('first-value') && !error.message.includes('extra-value'));
        return true;
      },
    );
  }
  // A directory in place of a file is skipped, never opened.
  const dir = join(root, 'dir.env');
  mkdirSync(dir);
  assert.equal(keyFileCredentials([dir], [OPENAI_KEY_NAME]).read(OPENAI_KEY_NAME), undefined);
});

test('a job refuses a key name owned by or shared with another vendor before reading the key file', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'router-vendor-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyFile = join(root, 'keys.env');
  writeFileSync(
    keyFile,
    [
      'TEMRAX_OPENAI_API_KEY=openai-secret-value',
      'TEMRAX_GOOGLE_API_KEY=google-secret-value',
      'TEMRAX_SHARED_KEY=shared-secret-value',
    ].join('\n') + '\n',
  );
  const runWith = async (
    names: { readonly provider: string; readonly name: string }[],
    models: ReturnType<typeof profile>[],
    selected: ReturnType<typeof profile>[],
    allowedNames: readonly string[],
  ) => {
    const calls: AttemptRequest[] = [];
    const adapters = [
      stub({ id: 'google-api', provider: 'google', billing: 'api' }, ['completed'], calls),
      stub({ id: 'openai-api', provider: 'openai', billing: 'api' }, ['completed'], calls),
    ];
    const result = await dispatch(
      {
        operation: 'review',
        configuredRoute: 'api-first',
        callerProvider: null,
        profiles: selected,
        bound: bound('review', 'p'),
      },
      {
        registry: new ProviderRegistry(adapters),
        credentials: keyFileCredentials([keyFile], allowedNames),
        config: {
          ...config,
          credentials: { names },
          models,
        },
        catalog,
      },
    );
    return { result, calls };
  };

  const google = profile('g1', 'google', 'gemini-4-neon');
  const openai = profile('o1', 'openai', 'gpt-6.1-sol');

  // 1) google configured with OpenAI's usual key name via credentials.names.
  await assert.rejects(
    runWith(
      [{ provider: 'google', name: 'TEMRAX_OPENAI_API_KEY' }],
      [google],
      [google],
      ['TEMRAX_OPENAI_API_KEY'],
    ),
    (error: unknown) => {
      assert.ok(error instanceof RouterRefusal && error.code === 'key_name_shared');
      assert.ok(!error.message.includes('openai-secret-value'));
      return true;
    },
  );

  // 2) google profile overriding credentialName with OpenAI's usual key name.
  const hijacked = { ...google, credentialName: 'TEMRAX_OPENAI_API_KEY' };
  await assert.rejects(
    runWith(
      [{ provider: 'google', name: 'TEMRAX_GOOGLE_API_KEY' }],
      [hijacked],
      [hijacked],
      ['TEMRAX_GOOGLE_API_KEY', 'TEMRAX_OPENAI_API_KEY'],
    ),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'key_name_shared',
  );

  // 3) two vendors sharing the same custom key name in credentials.names.
  await assert.rejects(
    runWith(
      [
        { provider: 'openai', name: 'TEMRAX_SHARED_KEY' },
        { provider: 'google', name: 'TEMRAX_SHARED_KEY' },
      ],
      [openai, google],
      [google],
      ['TEMRAX_SHARED_KEY'],
    ),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'key_name_shared',
  );

  // 4) google profile using a custom key name owned by an openai model in the same config.
  const openaiCustom = { ...openai, credentialName: 'TEMRAX_SHARED_KEY' };
  const googleCustom = { ...google, credentialName: 'TEMRAX_SHARED_KEY' };
  await assert.rejects(
    runWith([], [openaiCustom, googleCustom], [googleCustom], ['TEMRAX_SHARED_KEY']),
    (error: unknown) => error instanceof RouterRefusal && error.code === 'key_name_shared',
  );

  // Valid control: google reads its own key from the shared file while OpenAI's key sits beside it.
  const googleSecond = profile('g2', 'google', 'gemini-4-carbon');
  const { calls } = await runWith(
    [
      { provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
      { provider: 'google', name: 'TEMRAX_GOOGLE_API_KEY' },
    ],
    [openai, google, googleSecond],
    [google, googleSecond],
    ['TEMRAX_OPENAI_API_KEY', 'TEMRAX_GOOGLE_API_KEY'],
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.credential?.reveal(), 'google-secret-value');
});

test('a missing key names the key, never a value, and an empty value counts as missing', async () => {
  for (const keys of [{}, { [OPENAI_KEY_NAME]: '   ' }] as Record<string, string>[]) {
    const calls: AttemptRequest[] = [];
    await assert.rejects(
      dispatchOf([stub({ provider: 'openai' }, ['completed'], calls)], {}, keys),
      (error: unknown) => {
        assert.ok(error instanceof RouterRefusal && error.code === 'key_missing');
        assert.match(error.message, /TEMRAX_EXAMPLE_OPENAI_KEY/u);
        return true;
      },
    );
    assert.equal(calls.length, 0);
  }
  await assert.rejects(
    dispatch(
      {
        operation: 'review',
        configuredRoute: 'api-first',
        callerProvider: null,
        profiles: [profile('p1', 'stub', 'example-stub-model')],
        bound: bound('review', 'p'),
      },
      {
        registry: new ProviderRegistry([stub({}, [])]),
        credentials: environmentCredentials({}),
        config,
        catalog,
      },
    ),
    /no key name configured/u,
  );
});

test('a secret never serializes, prints or inspects its value; redaction covers every value', () => {
  const secret = new Secret(OPENAI_KEY);
  assert.equal(JSON.stringify({ secret }), '{"secret":"[REDACTED]"}');
  assert.equal(`${secret}`, '[REDACTED]');
  assert.ok(!inspect(secret).includes(OPENAI_KEY));
  assert.ok(!inspect({ nested: [secret] }, { depth: 5, showHidden: true }).includes(OPENAI_KEY));
  assert.throws(() => new Secret(' '));
  const { redact } = redactor([new Secret('abc'), new Secret('abcdef')]);
  assert.equal(redact('x abcdef y abc'), 'x [REDACTED] y [REDACTED]');
});

// ---- Boundaries of the package ----

test('the router starts no process and opens no socket; only the declared packages are imported', () => {
  const root = new URL('../src/', import.meta.url);
  const files: string[] = [];
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir));
      else files.push(new URL(entry.name, dir).pathname);
  };
  walk(root);
  const allowed = new Set([
    'node:buffer',
    'node:crypto',
    'node:fs',
    'node:fs/promises',
    'node:os',
    '@temrax/core',
    '@temrax/supervisor/execution',
    '@temrax/supervisor/posix',
    '@temrax/supervisor/windows',
    'node:path',
    'node:timers',
    'node:timers/promises',
    'node:util',
    'node:zlib', // pictures.ts checks each PNG chunk with crc32.
    '@temrax/core',
    '@temrax/pricing',
    '@temrax/schema',
    '@temrax/schema/config',
    '@temrax/schema/json-text',
    '@temrax/schema/work-result',
  ]);
  for (const file of files) {
    const text = readFileSync(new URL(`file://${file}`), 'utf8');
    for (const [, specifier] of text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/gu))
      assert.ok(specifier!.startsWith('.') || allowed.has(specifier!), `${file}: ${specifier}`);
    assert.ok(!/child_process|node:net|node:http|require\(/u.test(text), file);
  }
});
