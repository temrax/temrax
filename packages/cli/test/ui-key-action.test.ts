// Tests for V1.370 Part d (`handleKeyAction` & `storePersonalKey`): byte-for-byte `~/.temrax/keys.env`
// parity with `temrax keys set` preserving other lines (TR-11 K1), zero secret/substring/length
// leakage (K2), `"works"` only on vendor confirmation vs `"set"` on no answer vs unstored on refusal
// (K4), exact CLI refusal parity on bad vendor/whitespace/newline/empty/prefix without repeating the
// value (K5), and refusal under CI or coding agents (V1).
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import type { Host } from '../src/host.ts';
import { keys } from '../src/keys-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { handleKeyAction } from '../src/ui/key-action.ts';
import { KEY_VALUE, makeHost as baseHost } from './support/world.ts';

function makeTestHost(
  t: TestContext,
  options: {
    readonly environment?: Record<string, string | undefined>;
    readonly transportStatus?: number | 'network-error';
    readonly askHidden?: string | null;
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
      if (options.transportStatus === 'network-error') throw new Error('offline');
      const status = options.transportStatus ?? 200;
      return new Response('{"data":[],"models":[]}', { status });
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
  assert.ok(!serialized.includes(String(secret.length)), 'secret length leaked');
}

test('K1 & K2: handleKeyAction writes byte-for-byte identical keys.env to temrax keys set and leaks nothing', async (t) => {
  const canary = `${KEY_VALUE}-CANARY-ALPHA-7391`;
  const cli = makeTestHost(t, { askHidden: canary, transportStatus: 200 });
  const ui = makeTestHost(t, { transportStatus: 200 });
  const seed = '# personal keys\nTEMRAX_ANTHROPIC_API_KEY=keep-this-line-unchanged\n';
  writeFileSync(placesOf(cli.home).keyFile, seed, 'latin1');
  writeFileSync(placesOf(ui.home).keyFile, seed, 'latin1');

  const exit = await keys(['set', 'openai'], cli.host);
  assert.equal(exit, EXIT.passed, cli.lines.join('\n'));

  const verifiedNames = new Set<string>();
  const res = await handleKeyAction(
    { kind: 'set', vendor: 'openai', key: canary },
    { repository: null, host: ui.host, verifiedNames },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.state, 'works');
  assert.equal(res.body.name, 'TEMRAX_OPENAI_API_KEY');
  assert.ok(verifiedNames.has('TEMRAX_OPENAI_API_KEY'));

  const cliBytes = readFileSync(placesOf(cli.home).keyFile, 'latin1');
  const uiBytes = readFileSync(placesOf(ui.home).keyFile, 'latin1');
  assert.equal(uiBytes, cliBytes, 'keys.env must match temrax keys set byte for byte');
  assert.ok(uiBytes.includes('TEMRAX_ANTHROPIC_API_KEY=keep-this-line-unchanged'));

  assertNoSecretLeak(JSON.stringify(res), canary);
  assert.equal(ui.lines.length, 0);
});

test('K4: Works only when vendor confirms, Set when vendor does not answer, unstored when vendor refuses', async (t) => {
  const canary = `${KEY_VALUE}-CHECK-4829`;

  // 1. Vendor does not answer -> stored as "set", NOT "works".
  const offline = makeTestHost(t, { transportStatus: 'network-error' });
  const offlineVerified = new Set<string>();
  const offlineRes = await handleKeyAction(
    { kind: 'set', vendor: 'google', key: canary },
    { repository: null, host: offline.host, verifiedNames: offlineVerified },
  );
  assert.equal(offlineRes.status, 200);
  assert.equal(offlineRes.body.ok, true);
  assert.equal(offlineRes.body.state, 'set');
  assert.ok(!offlineVerified.has('TEMRAX_GOOGLE_API_KEY'));
  assert.ok(
    readFileSync(placesOf(offline.home).keyFile, 'latin1').includes(
      `TEMRAX_GOOGLE_API_KEY=${canary}`,
    ),
  );
  assertNoSecretLeak(JSON.stringify(offlineRes), canary);

  // 2. Vendor refuses (401) -> nothing stored.
  const refused = makeTestHost(t, { transportStatus: 401 });
  const refusedVerified = new Set<string>();
  const refusedRes = await handleKeyAction(
    { kind: 'set', vendor: 'openai', key: canary },
    { repository: null, host: refused.host, verifiedNames: refusedVerified },
  );
  assert.equal(refusedRes.status, 422);
  assert.equal(refusedRes.body.ok, false);
  assert.equal(refusedRes.body.code, 'key_refused');
  assert.ok(!existsSync(placesOf(refused.home).keyFile));
  assert.ok(!refusedVerified.has('TEMRAX_OPENAI_API_KEY'));
  assertNoSecretLeak(JSON.stringify(refusedRes), canary);
});

test('K5 & V1: rejects bad vendor, whitespace, newline, empty, prefix and coding agent without leaking or writing', async (t) => {
  const ui = makeTestHost(t, { transportStatus: 200 });
  const verifiedNames = new Set<string>();
  const secretToken = `${KEY_VALUE}-NEVER-ECHO-9182`;

  const badInputs: readonly { readonly payload: unknown; readonly expectedCode: string }[] = [
    {
      payload: { kind: 'set', vendor: secretToken, key: secretToken },
      expectedCode: 'invalid_option',
    },
    { payload: { kind: 'set', vendor: 'openai', key: '' }, expectedCode: 'key_missing' },
    {
      payload: { kind: 'set', vendor: 'openai', key: `${secretToken} extra` },
      expectedCode: 'key_unreadable',
    },
    {
      payload: { kind: 'set', vendor: 'openai', key: `${secretToken}\nTEMRAX_GOOGLE_API_KEY=evil` },
      expectedCode: 'key_unreadable',
    },
    {
      payload: { kind: 'set', vendor: 'openai', key: `TEMRAX_OPENAI_API_KEY=${secretToken}` },
      expectedCode: 'key_unreadable',
    },
    {
      payload: { kind: 'set', vendor: 'openai', key: secretToken, [secretToken]: true },
      expectedCode: 'invalid_option',
    },
  ];

  for (const { payload, expectedCode } of badInputs) {
    const res = await handleKeyAction(payload, { repository: null, host: ui.host, verifiedNames });
    assert.equal(res.status, 400, expectedCode);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, expectedCode);
    assertNoSecretLeak(JSON.stringify(res), secretToken);
    assert.ok(!existsSync(placesOf(ui.home).keyFile));
  }

  // V1 & M4: coding agent, Codex sandbox, CI, or SSH environment is refused with terminal_required.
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
      { kind: 'set', vendor: 'openai', key: secretToken },
      { repository: null, host: agent.host, verifiedNames },
    );
    assert.equal(res.status, 403);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.code, 'terminal_required');
    assertNoSecretLeak(JSON.stringify(res), secretToken);
    assert.ok(!existsSync(placesOf(agent.home).keyFile));
  }
});

test('K1 remove: handleKeyAction remove clears stored key and live verified status while keeping other lines', async (t) => {
  const ui = makeTestHost(t);
  const { keyFile } = placesOf(ui.home);
  writeFileSync(
    keyFile,
    `TEMRAX_OPENAI_API_KEY=${KEY_VALUE}\nTEMRAX_GOOGLE_API_KEY=keep-google\n`,
    'latin1',
  );
  const verifiedNames = new Set<string>(['TEMRAX_OPENAI_API_KEY']);

  const res = await handleKeyAction(
    { kind: 'remove', vendor: 'openai' },
    { repository: null, host: ui.host, verifiedNames },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.state, 'not_set');
  assert.ok(!verifiedNames.has('TEMRAX_OPENAI_API_KEY'));
  assert.equal(readFileSync(keyFile, 'latin1'), 'TEMRAX_GOOGLE_API_KEY=keep-google\n');
});

test('M1: shell environment override never marks an unchecked env var as verified Works', async (t) => {
  const ui = makeTestHost(t, {
    environment: { TEMRAX_ANTHROPIC_API_KEY: `${KEY_VALUE}-ENV-OVERRIDE` },
    transportStatus: 200,
  });
  const verifiedNames = new Set<string>();
  const res = await handleKeyAction(
    { kind: 'set', vendor: 'anthropic', key: `${KEY_VALUE}-VALID-FILE-KEY` },
    { repository: null, host: ui.host, verifiedNames },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.environmentOverrides, true);
  assert.equal(verifiedNames.has('TEMRAX_ANTHROPIC_API_KEY'), false);
});
