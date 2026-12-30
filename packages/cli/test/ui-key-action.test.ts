// Tests for `handleKeyAction` & `storePersonalKey`: byte-for-byte `~/.temrax/keys.env`
// parity with `temrax keys set` preserving other lines, zero secret/substring/length
// leakage, `"works"` bound to exact value in RAM, exact entry-name binding
// (`409 key_name_changed`), cross-vendor ownership (`key_name_shared`), exact CLI
// refusal parity on bad inputs without repeating the value, and refusal under CI/agents.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { Host } from '../src/host.ts';
import { keys } from '../src/keys-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { handleKeyAction } from '../src/ui/key-action.ts';
import { createVerifiedKeyStore } from '../src/ui/verified-keys.ts';
import { makeProject, verifyOnly } from './support/agents-world.ts';
import { KEY_VALUE, makeHost as baseHost } from './support/world.ts';

function makeTestHost(
  t: TestContext,
  options: {
    readonly environment?: Record<string, string | undefined>;
    readonly transportStatus?: number | 'network-error';
    readonly askHidden?: string | null;
    readonly onTransport?: () => void;
  } = {},
): { readonly home: string; readonly host: Host; readonly lines: string[] } {
  const { home, host: base, lines } = baseHost(t);
  const host: Host = {
    ...base,
    environment: { ...base.environment, ...(options.environment ?? {}) },
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => options.askHidden ?? null,
    }),
    transport: async () => {
      options.onTransport?.();
      if (options.transportStatus === 'network-error') throw new Error('offline');
      const status = options.transportStatus ?? 200;
      return new Response('{"data":[],"has_more":false,"models":[]}', { status });
    },
  };
  return { home, host, lines };
}

function assertNoSecretLeak(serialized: string, secret: string): void {
  assert.ok(!serialized.includes(secret), 'full secret leaked');
  for (let i = 0; i + 8 <= secret.length; i += 4) {
    const slice = secret.slice(i, i + 8);
    assert.ok(!serialized.includes(slice), `secret slice "${slice}" leaked`);
  }
  const parsed = JSON.parse(serialized) as { body?: { message?: unknown } };
  if (typeof parsed.body?.message === 'string') {
    assert.ok(!parsed.body.message.includes(String(secret.length)), 'secret length leaked');
  }
}

test('handleKeyAction writes byte-for-byte identical keys.env to temrax keys set and leaks nothing', async (t) => {
  const canary = `${KEY_VALUE}-CANARY-ALPHA-7391`;
  const cli = makeTestHost(t, { askHidden: canary, transportStatus: 200 });
  const ui = makeTestHost(t, { transportStatus: 200 });
  const seed = '# personal keys\nTEMRAX_ANTHROPIC_API_KEY=keep-this-line-unchanged\n';
  writeFileSync(placesOf(cli.home).keyFile, seed, 'latin1');
  writeFileSync(placesOf(ui.home).keyFile, seed, 'latin1');

  const exit = await keys(['set', 'openai'], cli.host);
  assert.equal(exit, EXIT.passed, cli.lines.join('\n'));

  const verifiedKeys = createVerifiedKeyStore();
  const res = await handleKeyAction(
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: canary },
    { repository: null, host: ui.host, verifiedKeys },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.state, 'works');
  assert.equal(res.body.name, 'TEMRAX_OPENAI_API_KEY');
  assert.deepEqual(
    verifiedKeys.currentMatches(ui.host, [{ vendor: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }]),
    ['TEMRAX_OPENAI_API_KEY'],
  );

  const cliBytes = readFileSync(placesOf(cli.home).keyFile, 'latin1');
  const uiBytes = readFileSync(placesOf(ui.home).keyFile, 'latin1');
  assert.equal(uiBytes, cliBytes, 'keys.env must match temrax keys set byte for byte');
  assert.ok(uiBytes.includes('TEMRAX_ANTHROPIC_API_KEY=keep-this-line-unchanged'));

  assertNoSecretLeak(JSON.stringify(res), canary);
  assert.equal(ui.lines.length, 0);
});

test('Works only when vendor confirms, Set when vendor does not answer, unstored when vendor refuses', async (t) => {
  const canary = `${KEY_VALUE}-CHECK-4829`;

  // 1. Vendor does not answer -> stored as "set", NOT "works".
  const offline = makeTestHost(t, { transportStatus: 'network-error' });
  const offlineVerified = createVerifiedKeyStore();
  const offlineRes = await handleKeyAction(
    { kind: 'set', vendor: 'google', expectedName: 'TEMRAX_GOOGLE_API_KEY', key: canary },
    { repository: null, host: offline.host, verifiedKeys: offlineVerified },
  );
  assert.equal(offlineRes.status, 200);
  assert.equal(offlineRes.body.ok, true);
  assert.equal(offlineRes.body.state, 'set');
  assert.deepEqual(
    offlineVerified.currentMatches(offline.host, [
      { vendor: 'google', name: 'TEMRAX_GOOGLE_API_KEY' },
    ]),
    [],
  );
  assert.ok(
    readFileSync(placesOf(offline.home).keyFile, 'latin1').includes(
      `TEMRAX_GOOGLE_API_KEY=${canary}`,
    ),
  );
  assertNoSecretLeak(JSON.stringify(offlineRes), canary);

  // 2. Vendor refuses (401) -> nothing stored.
  const refused = makeTestHost(t, { transportStatus: 401 });
  const refusedVerified = createVerifiedKeyStore();
  const refusedRes = await handleKeyAction(
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: canary },
    { repository: null, host: refused.host, verifiedKeys: refusedVerified },
  );
  assert.equal(refusedRes.status, 422);
  assert.equal(refusedRes.body.ok, false);
  assert.equal(refusedRes.body.code, 'key_refused');
  assert.ok(!existsSync(placesOf(refused.home).keyFile));
  assert.deepEqual(
    refusedVerified.currentMatches(refused.host, [
      { vendor: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
    ]),
    [],
  );
  assertNoSecretLeak(JSON.stringify(refusedRes), canary);
});

test('mismatched expectedName refuses set and remove with 409 key_name_changed without network calls or disk writes', async (t) => {
  const project = makeProject(t, verifyOnly);
  const cfgPath = join(project.folder, 'temrax.config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_TEAM_OPENAI_KEY' }] };
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

  let transportCalls = 0;
  const host: Host = {
    ...project.host,
    transport: async () => {
      transportCalls += 1;
      return new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
    },
  };
  const verifiedKeys = createVerifiedKeyStore();
  const canary = `${KEY_VALUE}-MISMATCH-9041`;
  const seed = 'TEMRAX_TEAM_OPENAI_KEY=keep-new-entry\nTEMRAX_OPENAI_API_KEY=keep-old-entry\n';
  writeFileSync(placesOf(project.home).keyFile, seed, 'latin1');

  // 1. Set with stale expectedName -> 409 key_name_changed, zero network calls, zero writes, zero key leak.
  const setMismatch = await handleKeyAction(
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: canary },
    { repository: project.folder, host, verifiedKeys },
  );
  assert.equal(setMismatch.status, 409);
  assert.equal(setMismatch.body.ok, false);
  if (!setMismatch.body.ok) {
    assert.equal(setMismatch.body.code, 'key_name_changed');
    assert.match(setMismatch.body.message, /TEMRAX_TEAM_OPENAI_KEY/u);
    assert.match(setMismatch.body.message, /TEMRAX_OPENAI_API_KEY/u);
  }
  assertNoSecretLeak(JSON.stringify(setMismatch), canary);
  assert.equal(transportCalls, 0);
  assert.equal(readFileSync(placesOf(project.home).keyFile, 'latin1'), seed);

  // 2. Remove with stale expectedName -> 409 key_name_changed, zero writes.
  const rmMismatch = await handleKeyAction(
    { kind: 'remove', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY' },
    { repository: project.folder, host, verifiedKeys },
  );
  assert.equal(rmMismatch.status, 409);
  assert.equal(rmMismatch.body.ok, false);
  if (!rmMismatch.body.ok) assert.equal(rmMismatch.body.code, 'key_name_changed');
  assert.equal(readFileSync(placesOf(project.home).keyFile, 'latin1'), seed);

  // 3. Matching expectedName succeeds and writes only TEMRAX_TEAM_OPENAI_KEY.
  const setOk = await handleKeyAction(
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_TEAM_OPENAI_KEY', key: canary },
    { repository: project.folder, host, verifiedKeys },
  );
  assert.equal(setOk.status, 200);
  assert.equal(transportCalls, 1);
  const after = readFileSync(placesOf(project.home).keyFile, 'latin1');
  assert.ok(after.includes(`TEMRAX_TEAM_OPENAI_KEY=${canary}`));
  assert.ok(after.includes('TEMRAX_OPENAI_API_KEY=keep-old-entry'));
});

test('shared key names across credentials.names or models[].credentialName refuse before any network call or write', async (t) => {
  const canary = `${KEY_VALUE}-OWNERSHIP-6612`;
  const cases = [
    {
      label: 'usual name of another vendor',
      expectedName: 'TEMRAX_ANTHROPIC_API_KEY',
      expectedCode: 'key_name_shared',
      mutate: (cfg: Record<string, unknown>) => {
        cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_ANTHROPIC_API_KEY' }] };
      },
    },
    {
      label: 'two vendors sharing a custom name in credentials.names',
      expectedName: 'TEMRAX_SHARED_VENDOR_KEY',
      expectedCode: 'configuration_refused',
      mutate: (cfg: Record<string, unknown>) => {
        cfg.credentials = {
          names: [
            { provider: 'openai', name: 'TEMRAX_SHARED_VENDOR_KEY' },
            { provider: 'google', name: 'TEMRAX_SHARED_VENDOR_KEY' },
          ],
        };
      },
    },
    {
      label: 'model of another vendor sharing credentialName',
      expectedName: 'TEMRAX_MODEL_SHARED_KEY',
      expectedCode: 'configuration_refused',
      mutate: (cfg: Record<string, unknown>) => {
        cfg.credentials = { names: [{ provider: 'openai', name: 'TEMRAX_MODEL_SHARED_KEY' }] };
        cfg.models = [
          {
            id: 'claude-owned',
            provider: 'anthropic',
            family: 'claude',
            model: 'claude-opus-5-6',
            effort: 'high',
            credentialName: 'TEMRAX_MODEL_SHARED_KEY',
          },
        ];
      },
    },
  ];

  for (const scenario of cases) {
    const project = makeProject(t, verifyOnly);
    const cfgPath = join(project.folder, 'temrax.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
    scenario.mutate(cfg);
    writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    let transportCalls = 0;
    const host: Host = {
      ...project.host,
      transport: async () => {
        transportCalls += 1;
        return new Response('{"data":[],"has_more":false,"models":[]}', { status: 200 });
      },
    };
    const verifiedKeys = createVerifiedKeyStore();

    const setRes = await handleKeyAction(
      { kind: 'set', vendor: 'openai', expectedName: scenario.expectedName, key: canary },
      { repository: project.folder, host, verifiedKeys },
    );
    assert.equal(setRes.status, 400, scenario.label);
    assert.equal(setRes.body.ok, false);
    if (!setRes.body.ok) assert.equal(setRes.body.code, scenario.expectedCode, scenario.label);
    assertNoSecretLeak(JSON.stringify(setRes), canary);
    assert.equal(transportCalls, 0, scenario.label);
    assert.equal(existsSync(placesOf(project.home).keyFile), false, scenario.label);

    const rmRes = await handleKeyAction(
      { kind: 'remove', vendor: 'openai', expectedName: scenario.expectedName },
      { repository: project.folder, host, verifiedKeys },
    );
    assert.equal(rmRes.status, 400, scenario.label);
    assert.equal(rmRes.body.ok, false);
    if (!rmRes.body.ok) assert.equal(rmRes.body.code, scenario.expectedCode, scenario.label);
  }
});

test('rejects bad vendor, missing/invalid expectedName, whitespace, newline, empty, prefix and coding agent without leaking or writing', async (t) => {
  const ui = makeTestHost(t, { transportStatus: 200 });
  const verifiedKeys = createVerifiedKeyStore();
  const secretToken = `${KEY_VALUE}-NEVER-ECHO-9182`;

  const badInputs: readonly { readonly payload: unknown; readonly expectedCode: string }[] = [
    {
      payload: {
        kind: 'set',
        vendor: secretToken,
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: secretToken,
      },
      expectedCode: 'invalid_option',
    },
    {
      payload: { kind: 'set', vendor: 'openai', key: secretToken },
      expectedCode: 'invalid_option',
    },
    {
      payload: { kind: 'set', vendor: 'openai', expectedName: secretToken, key: secretToken },
      expectedCode: 'invalid_option',
    },
    {
      payload: { kind: 'remove', vendor: 'openai' },
      expectedCode: 'invalid_option',
    },
    {
      payload: { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: '' },
      expectedCode: 'key_missing',
    },
    {
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: `${secretToken} extra`,
      },
      expectedCode: 'key_unreadable',
    },
    {
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: `${secretToken}\nTEMRAX_GOOGLE_API_KEY=evil`,
      },
      expectedCode: 'key_unreadable',
    },
    {
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: `TEMRAX_OPENAI_API_KEY=${secretToken}`,
      },
      expectedCode: 'key_unreadable',
    },
    {
      payload: {
        kind: 'set',
        vendor: 'openai',
        expectedName: 'TEMRAX_OPENAI_API_KEY',
        key: secretToken,
        [secretToken]: true,
      },
      expectedCode: 'invalid_option',
    },
  ];

  for (const { payload, expectedCode } of badInputs) {
    const res = await handleKeyAction(payload, { repository: null, host: ui.host, verifiedKeys });
    assert.equal(res.status, 400, expectedCode);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, expectedCode);
    assertNoSecretLeak(JSON.stringify(res), secretToken);
    assert.ok(!existsSync(placesOf(ui.home).keyFile));
  }

  // Coding agent, sandbox, CI, or SSH environment is refused with terminal_required.
  for (const env of [
    { CI: 'true' },
    { CLAUDE_CODE_SESSION_ID: '00000000' },
    { CODEX_THREAD_ID: '00000000' },
    { CODEX_SANDBOX: '1' },
    { ANTIGRAVITY_CONVERSATION_ID: '00000000' },
    { ROUTED_BY_TEMRAX: '1' },
    { SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
  ]) {
    const agent = makeTestHost(t, { environment: env, transportStatus: 200 });
    const res = await handleKeyAction(
      { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: secretToken },
      { repository: null, host: agent.host, verifiedKeys },
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'terminal_required');
    assertNoSecretLeak(JSON.stringify(res), secretToken);
    assert.ok(!existsSync(placesOf(agent.home).keyFile));
  }
});

test('handleKeyAction remove clears stored key and live verified status while keeping other lines', async (t) => {
  const ui = makeTestHost(t);
  const { keyFile } = placesOf(ui.home);
  writeFileSync(
    keyFile,
    `TEMRAX_OPENAI_API_KEY=${KEY_VALUE}\nTEMRAX_GOOGLE_API_KEY=keep-google\n`,
    'latin1',
  );
  const verifiedKeys = createVerifiedKeyStore();
  verifiedKeys.remember('openai', 'TEMRAX_OPENAI_API_KEY', KEY_VALUE);

  const res = await handleKeyAction(
    { kind: 'remove', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY' },
    { repository: null, host: ui.host, verifiedKeys },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.state, 'not_set');
  assert.deepEqual(
    verifiedKeys.currentMatches(ui.host, [{ vendor: 'openai', name: 'TEMRAX_OPENAI_API_KEY' }]),
    [],
  );
  assert.equal(readFileSync(keyFile, 'latin1'), 'TEMRAX_GOOGLE_API_KEY=keep-google\n');
});

test('shell environment override never marks an unchecked env var as verified Works', async (t) => {
  const ui = makeTestHost(t, {
    environment: { TEMRAX_ANTHROPIC_API_KEY: `${KEY_VALUE}-ENV-OVERRIDE` },
    transportStatus: 200,
  });
  const verifiedKeys = createVerifiedKeyStore();
  const res = await handleKeyAction(
    {
      kind: 'set',
      vendor: 'anthropic',
      expectedName: 'TEMRAX_ANTHROPIC_API_KEY',
      key: `${KEY_VALUE}-VALID-FILE-KEY`,
    },
    { repository: null, host: ui.host, verifiedKeys },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.environmentOverrides, true);
  assert.deepEqual(
    verifiedKeys.currentMatches(ui.host, [
      { vendor: 'anthropic', name: 'TEMRAX_ANTHROPIC_API_KEY' },
    ]),
    [],
  );
});

test('unattended CI, agent, sandbox, and SSH sessions return 403 terminal_required before parsing payload', async (t) => {
  const verifiedKeys = createVerifiedKeyStore();
  const canary = `${KEY_VALUE}-UNATTENDED-403`;
  const badPayloads: readonly unknown[] = [
    null,
    { bad: canary },
    { kind: 'set', vendor: 'openai', expectedName: 'TEMRAX_OPENAI_API_KEY', key: '' },
    { kind: 'set', vendor: 'unknown-vendor', expectedName: 'TEMRAX_OPENAI_API_KEY', key: canary },
    { kind: 'remove', vendor: 'unknown-vendor' },
  ];
  for (const env of [
    { CI: 'true' },
    { CLAUDE_CODE_SESSION_ID: '00000000' },
    { CODEX_SANDBOX: '1' },
    { SSH_CONNECTION: '10.0.0.1 12345 10.0.0.2 22' },
  ]) {
    const host = makeTestHost(t, { environment: env, transportStatus: 200 });
    for (const payload of badPayloads) {
      const res = await handleKeyAction(payload, {
        repository: null,
        host: host.host,
        verifiedKeys,
      });
      assert.equal(res.status, 403, `${JSON.stringify(env)} / ${JSON.stringify(payload)}`);
      assert.equal(res.body.ok, false);
      if (!res.body.ok) {
        assert.equal(res.body.code, 'terminal_required');
        assert.doesNotMatch(res.body.message, /command line/iu);
      }
      assertNoSecretLeak(JSON.stringify(res), canary);
      assert.ok(!existsSync(placesOf(host.home).keyFile));
    }
  }
});
