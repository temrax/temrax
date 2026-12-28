// V1.154: rate-limit classification and bounded `--include` header handling in `@temrax/core`.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyGhResult, ghCommand } from '../src/gh.ts';

const NOW = Date.parse('2026-12-25T12:22:00Z');
const RESET_1300 = String(Date.parse('2026-12-25T13:00:00Z') / 1000);
const RESET_1225 = String(Date.parse('2026-12-25T12:25:00Z') / 1000);
const enc = (text: string) => new TextEncoder().encode(text);

test('classifyGhResult separates all four GitHub rate-limit forms from 401, plain 403, network and 200', () => {
  // 1. Primary 403 exhausted with x-ratelimit-remaining: 0 and x-ratelimit-reset.
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'API rate limit exceeded for user.' })),
      enc('gh: API rate limit exceeded for user. (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
  );

  // 2. Secondary 403 with Retry-After: 90 and remaining > 0 ignores non-exhausted reset and rounds up.
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' })),
      enc('gh: You have exceeded a secondary rate limit. (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 4950\r\nx-ratelimit-reset: ${RESET_1300}\r\nretry-after: 90`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T12:24:00Z' },
  );

  // 3. Secondary 403 without Retry-After and remaining > 0 omits retryAfter instead of blaming primary reset.
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' })),
      enc('gh: You have exceeded a secondary rate limit. (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 4950\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    { failure: 'rate_limit' },
  );

  // 4. When both primary exhausted reset and Retry-After constrain the call, pick the later deadline.
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'API rate limit exceeded.' })),
      enc('gh: API rate limit exceeded. (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}\r\nretry-after: 90`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
  );
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'API rate limit exceeded.' })),
      enc('gh: API rate limit exceeded. (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1225}\r\nretry-after: 600`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T12:32:00Z' },
  );

  // 5. HTTP 429 with HTTP-date Retry-After rounds up to the next whole UTC minute.
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'Too many requests', status: '429' })),
      enc('gh: Too many requests (HTTP 429)\n'),
      NOW,
      'HTTP/2 429\r\nretry-after: Fri, 25 Dec 2026 12:23:15 GMT',
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T12:24:00Z' },
  );

  // 6. GraphQL HTTP 200 with exit 0 and RATE_LIMITED error is still classified as rate_limit.
  assert.deepEqual(
    classifyGhResult(
      0,
      enc(
        JSON.stringify({
          errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user.' }],
        }),
      ),
      new Uint8Array(),
      NOW,
      `HTTP/2 200\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
  );
  assert.deepEqual(
    classifyGhResult(
      0,
      enc(JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'limit' }] })),
      new Uint8Array(),
      NOW,
    ),
    { failure: 'rate_limit' },
  );

  // Exact UTC rounding boundaries: exact minute stays, +1s rounds up, hour & midnight roll over.
  for (const [resetIso, expectedIso] of [
    ['2030-06-15T12:34:00Z', '2030-06-15T12:34:00Z'],
    ['2030-06-15T12:34:01Z', '2030-06-15T12:35:00Z'],
    ['2030-06-15T12:59:01Z', '2030-06-15T13:00:00Z'],
    ['2030-06-15T23:59:01Z', '2030-06-16T00:00:00Z'],
  ] as const) {
    const epoch = String(Date.parse(resetIso) / 1000);
    assert.deepEqual(
      classifyGhResult(
        1,
        enc(JSON.stringify({ message: 'API rate limit exceeded.' })),
        enc('gh: API rate limit exceeded (HTTP 403)\n'),
        Date.parse('2030-06-15T12:30:00Z'),
        `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${epoch}`,
      ),
      { failure: 'rate_limit', retryAfter: expectedIso },
      resetIso,
    );
  }

  // Valid controls: plain 403 permission error is NOT rate_limit and NOT auth; 401 is auth;
  // network is network; normal 200 (even with remaining: 0 or "RATE_LIMITED" in data) is {}.
  assert.deepEqual(
    classifyGhResult(
      0,
      enc(JSON.stringify({ data: { title: 'RATE_LIMITED' } })),
      new Uint8Array(),
      NOW,
      `HTTP/2 200\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    {},
  );
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'Resource not accessible by integration', status: '403' })),
      enc('gh: Resource not accessible by integration (HTTP 403)\n'),
      NOW,
      `HTTP/2 403\r\nx-ratelimit-remaining: 4950\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    {},
  );
  assert.deepEqual(
    classifyGhResult(
      1,
      enc(JSON.stringify({ message: 'Bad credentials', status: '401' })),
      enc('gh: Bad credentials (HTTP 401)\n'),
      NOW,
      'HTTP/2 401',
    ),
    { failure: 'auth' },
  );
  assert.deepEqual(
    classifyGhResult(1, new Uint8Array(), enc('error connecting to api.github.com\n'), NOW),
    { failure: 'network' },
  );
  assert.deepEqual(
    classifyGhResult(
      0,
      enc(JSON.stringify({ data: { repository: { id: 'R_1' } } })),
      new Uint8Array(),
      NOW,
      'HTTP/2 200\r\nx-ratelimit-remaining: 4999',
    ),
    {},
  );
  // Large (>16 KiB, up to 1 MiB) exit-0 GraphQL reply with RATE_LIMITED still classifies as rate_limit,
  // while an equally large normal reply stays clean.
  const largeRateLimited = JSON.stringify({
    data: { repository: { pullRequest: { body: 'x'.repeat(20_000) } } },
    errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }],
  });
  assert.ok(Buffer.byteLength(largeRateLimited) > 16_384);
  assert.deepEqual(
    classifyGhResult(
      0,
      enc(largeRateLimited),
      new Uint8Array(),
      NOW,
      `HTTP/2 200\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}`,
    ),
    { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
  );
  const largeNormal = JSON.stringify({
    data: { repository: { pullRequest: { body: 'x'.repeat(20_000) } } },
  });
  assert.deepEqual(classifyGhResult(0, enc(largeNormal), new Uint8Array(), NOW, 'HTTP/2 200'), {});
});

test('ghCommand strips bounded --include headers cleanly and surfaces rate_limit + retryAfter', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const standIn = join(dir, 'gh-standin.mjs');
  writeFileSync(
    standIn,
    [
      'const mode = process.argv[2];',
      'const args = process.argv.slice(3);',
      'const inc = args.includes("--include") || args.includes("-i");',
      'if (mode === "ok") {',
      '  if (inc) process.stdout.write("HTTP/2 200\\r\\nx-secret-header: CANARY-SECRET\\r\\nx-ratelimit-remaining: 4990\\r\\n\\r\\n");',
      '  process.stdout.write(JSON.stringify({ ok: true }));',
      '} else if (mode === "primary") {',
      `  if (inc) process.stdout.write("HTTP/2 403\\r\\nx-secret-header: CANARY-SECRET\\r\\nx-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: ${RESET_1300}\\r\\n\\r\\n");`,
      '  process.stdout.write(JSON.stringify({ message: "API rate limit exceeded" }));',
      '  process.stderr.write("gh: API rate limit exceeded (HTTP 403) CANARY-STDERR\\n");',
      '  process.exitCode = 1;',
      '} else if (mode === "graphql200") {',
      `  if (inc) process.stdout.write("HTTP/2 200\\r\\nx-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: ${RESET_1300}\\r\\n\\r\\n");`,
      '  process.stdout.write(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] }));',
      '  process.exitCode = 0;',
      '} else if (mode === "bigHeaders") {',
      '  process.stdout.write("HTTP/2 200\\r\\nx-pad: " + "a".repeat(20000) + "\\r\\n\\r\\n{}");',
      '} else if (mode === "bigBody") {',
      '  if (inc) process.stdout.write("HTTP/2 200\\r\\nx-ratelimit-remaining: 10\\r\\n\\r\\n");',
      '  process.stdout.write("x".repeat(500));',
      '} else if (mode === "noisyRateLimit") {',
      `  if (inc) process.stdout.write("HTTP/2 403\\r\\nx-secret-header: CANARY-SECRET\\r\\nx-ratelimit-remaining: 0\\r\\nx-ratelimit-reset: ${RESET_1300}\\r\\n\\r\\n");`,
      '  process.stdout.write(JSON.stringify({ message: "API rate limit exceeded" }));',
      '  process.stderr.write("gh: API rate limit exceeded (HTTP 403) CANARY-STDERR\\n" + "E".repeat(1_200_000));',
      '  process.exitCode = 1;',
      '}',
    ].join('\n'),
  );

  const runMode = (mode: string) =>
    ghCommand({ program: process.execPath, prefix: [standIn, mode], now: () => NOW });

  // Valid control: --include headers are stripped so callers still receive pure JSON.
  const ok = await runMode('ok').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(ok.exit, 0);
  assert.equal(ok.failure, undefined);
  assert.equal(ok.retryAfter, undefined);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(ok.stdout)), { ok: true });
  assert.equal(new TextDecoder().decode(ok.stdout).includes('CANARY-SECRET'), false);

  // Primary 403 with --include: stripped body + rate_limit + rounded UTC retryAfter.
  const primary = await runMode('primary').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(primary.exit, 1);
  assert.equal(primary.failure, 'rate_limit');
  assert.equal(primary.retryAfter, '2026-12-25T13:00:00Z');
  assert.equal(new TextDecoder().decode(primary.stdout).includes('CANARY-SECRET'), false);
  assert.equal(new TextDecoder().decode(primary.stdout).includes('CANARY-STDERR'), false);
  assert.equal(JSON.stringify(primary).includes('CANARY-SECRET'), false);
  assert.equal(JSON.stringify(primary).includes('CANARY-STDERR'), false);
  assert.equal('stderr' in primary, false);

  // GraphQL HTTP 200 exit 0 with RATE_LIMITED + --include headers.
  const gql = await runMode('graphql200').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(gql.exit, 0);
  assert.equal(gql.failure, 'rate_limit');
  assert.equal(gql.retryAfter, '2026-12-25T13:00:00Z');

  // Oversized stderr noise (>1 MiB) beside a rate limit settles cleanly without leaking or hanging.
  const noisy = await runMode('noisyRateLimit').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(noisy.exit, 1);
  assert.equal(noisy.failure, 'rate_limit');
  assert.equal(noisy.retryAfter, '2026-12-25T13:00:00Z');
  assert.equal(new TextDecoder().decode(noisy.stdout).includes('CANARY-SECRET'), false);
  assert.equal(new TextDecoder().decode(noisy.stdout).includes('CANARY-STDERR'), false);
  assert.equal(JSON.stringify(noisy).includes('CANARY-SECRET'), false);
  assert.equal(JSON.stringify(noisy).includes('CANARY-STDERR'), false);
  assert.equal('stderr' in noisy, false);

  // Refusals: oversized headers or oversized body settle as no answer (exit: null, oversized: true).
  const bigHeaders = await runMode('bigHeaders').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(bigHeaders.exit, null);
  assert.equal(bigHeaders.oversized, true);
  const bigBody = await runMode('bigBody').run(['api', 'graphql', '--include'], null, 256);
  assert.equal(bigBody.exit, null);
  assert.equal(bigBody.oversized, true);
});

test('V1.192 company: classifyGhResult separates proxy HTTP 407 and organization SSO 403 from auth, plain 403, and data', () => {
  const rows: ReadonlyArray<{
    readonly label: string;
    readonly exit: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly headers: string;
    readonly expected: ReturnType<typeof classifyGhResult>;
  }> = [
    {
      label: 'Go proxyconnect stderr Proxy Authentication Required',
      exit: 1,
      stdout: '',
      stderr:
        'Post "https://api.github.com/graphql": proxyconnect tcp: Proxy Authentication Required\n',
      headers: '',
      expected: { failure: 'proxy_auth' },
    },
    {
      label: 'gh stderr HTTP 407 Proxy Authentication Required',
      exit: 1,
      stdout: '',
      stderr: 'gh: Proxy Authentication Required (HTTP 407)\n',
      headers: '',
      expected: { failure: 'proxy_auth' },
    },
    {
      label: 'HTTP/1.1 407 header even with empty stderr',
      exit: 1,
      stdout: '',
      stderr: '',
      headers: 'HTTP/1.1 407 Proxy Authentication Required',
      expected: { failure: 'proxy_auth' },
    },
    {
      label: 'combined network + proxy auth stderr keeps proxy_auth',
      exit: 1,
      stdout: '',
      stderr:
        'error connecting to api.github.com: proxyconnect tcp: Proxy Authentication Required\n',
      headers: '',
      expected: { failure: 'proxy_auth' },
    },
    {
      label: 'REST 403 with X-GitHub-SSO header',
      exit: 1,
      stdout: JSON.stringify({ message: 'Forbidden', status: '403' }),
      stderr: 'gh: Forbidden (HTTP 403)\n',
      headers:
        'HTTP/2 403\r\nx-github-sso: required; url=https://github.com/orgs/example/sso?authorization_request=CANARY',
      expected: { failure: 'sso' },
    },
    {
      label: 'REST 403 with organization SAML enforcement JSON message',
      exit: 1,
      stdout: JSON.stringify({
        message:
          'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.',
      }),
      stderr: 'gh: Resource protected by organization SAML enforcement. (HTTP 403)\n',
      headers: 'HTTP/2 403\r\nx-ratelimit-remaining: 4990',
      expected: { failure: 'sso' },
    },
    {
      label: 'GraphQL exit 1 with SAML SSO error',
      exit: 1,
      stdout: JSON.stringify({
        errors: [
          {
            type: 'FORBIDDEN',
            message:
              'Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.',
          },
        ],
      }),
      stderr: 'gh: Resource protected by organization SAML enforcement.\n',
      headers: 'HTTP/2 200\r\nx-github-sso: required; url=https://github.com/orgs/example/sso',
      expected: { failure: 'sso' },
    },
    {
      label: 'GraphQL exit 0 with SAML SSO error in errors array',
      exit: 0,
      stdout: JSON.stringify({
        errors: [
          {
            type: 'FORBIDDEN',
            message: 'Resource protected by organization SAML enforcement.',
          },
        ],
      }),
      stderr: '',
      headers: 'HTTP/2 200',
      expected: { failure: 'sso' },
    },
    {
      label: 'GraphQL exit 0 FORBIDDEN with X-GitHub-SSO required header alone (generic message)',
      exit: 0,
      stdout: JSON.stringify({
        errors: [
          {
            type: 'FORBIDDEN',
            message: 'Resource not accessible by integration.',
          },
        ],
      }),
      stderr: '',
      headers:
        'HTTP/2 200\r\nx-github-sso: required; url=https://github.com/orgs/example/sso?authorization_request=CANARY',
      expected: { failure: 'sso' },
    },
    {
      label: 'control: GraphQL exit 0 FORBIDDEN without X-GitHub-SSO header stays unclassified',
      exit: 0,
      stdout: JSON.stringify({
        errors: [
          {
            type: 'FORBIDDEN',
            message: 'Resource not accessible by integration.',
          },
        ],
      }),
      stderr: '',
      headers: 'HTTP/2 200',
      expected: {},
    },
    {
      label:
        'control: GraphQL exit 0 successful data alone beside X-GitHub-SSO required stays clean',
      exit: 0,
      stdout: JSON.stringify({
        data: { repository: { defaultBranchRef: { name: 'main' } } },
      }),
      stderr: '',
      headers: 'HTTP/2 200\r\nx-github-sso: required; url=https://github.com/orgs/example/sso',
      expected: {},
    },
    {
      label:
        'control: GraphQL exit 0 RATE_LIMITED beside FORBIDDEN + X-GitHub-SSO keeps rate_limit priority',
      exit: 0,
      stdout: JSON.stringify({
        errors: [
          { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
          { type: 'FORBIDDEN', message: 'Resource not accessible by integration.' },
        ],
      }),
      stderr: '',
      headers: `HTTP/2 200\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}\r\nx-github-sso: required; url=https://github.com/orgs/example/sso`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
    },
    {
      label: 'control: regular GitHub authentication required stays auth',
      exit: 1,
      stdout: '',
      stderr: 'gh: authentication required (HTTP 401)\n',
      headers: 'HTTP/2 401',
      expected: { failure: 'auth' },
    },
    {
      label: 'control: plain 403 without SSO stays unclassified',
      exit: 1,
      stdout: JSON.stringify({ message: 'Resource not accessible by integration', status: '403' }),
      stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 4950\r\nx-ratelimit-reset: ${RESET_1300}`,
      expected: {},
    },
    {
      label: 'control: exit-0 GraphQL data mentioning SAML enforcement stays clean',
      exit: 0,
      stdout: JSON.stringify({
        data: { repository: { pullRequest: { title: 'organization SAML enforcement' } } },
      }),
      stderr: '',
      headers: 'HTTP/2 200',
      expected: {},
    },
    {
      label: 'control: rate limit keeps precedence over SSO text',
      exit: 1,
      stdout: JSON.stringify({ message: 'API rate limit exceeded' }),
      stderr: 'gh: API rate limit exceeded (HTTP 403)\n',
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${RESET_1300}\r\nx-github-sso: required; url=https://github.com/orgs/example/sso`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T13:00:00Z' },
    },
  ];

  for (const row of rows) {
    assert.deepEqual(
      classifyGhResult(row.exit, enc(row.stdout), enc(row.stderr), NOW, row.headers),
      row.expected,
      row.label,
    );
  }
});

test('QA Row I2: exact retry time table from 10:00:00 UTC', () => {
  const now10 = Date.parse('2026-12-25T10:00:00Z');
  const epoch = (iso: string) => String(Date.parse(iso) / 1000);
  const rows: ReadonlyArray<{
    readonly label: string;
    readonly now: number;
    readonly headers: string;
    readonly expected: ReturnType<typeof classifyGhResult>;
  }> = [
    {
      label: 'reset 10:07:01 -> 10:08',
      now: now10,
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${epoch('2026-12-25T10:07:01Z')}`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:08:00Z' },
    },
    {
      label: 'reset 10:07:00 -> 10:07',
      now: now10,
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${epoch('2026-12-25T10:07:00Z')}`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:07:00Z' },
    },
    {
      label: 'Retry-After 90 -> 10:02',
      now: now10,
      headers: 'HTTP/2 429\r\nretry-after: 90',
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:02:00Z' },
    },
    {
      label: 'both exhausted reset 10:07:01 and Retry-After 90 -> later (10:08)',
      now: now10,
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${epoch('2026-12-25T10:07:01Z')}\r\nretry-after: 90`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:08:00Z' },
    },
    {
      label: 'unexhausted reset ignored when secondary has Retry-After 90 -> 10:02',
      now: now10,
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 4999\r\nx-ratelimit-reset: ${epoch('2026-12-25T10:07:01Z')}\r\nretry-after: 90`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:02:00Z' },
    },
    {
      label: 'HTTP-date 10:15:20 -> 10:16',
      now: now10,
      headers: 'HTTP/2 429\r\nretry-after: Fri, 25 Dec 2026 10:15:20 GMT',
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T10:16:00Z' },
    },
    {
      label: '23:59:30 -> 00:00 next day',
      now: Date.parse('2026-12-25T23:55:00Z'),
      headers: `HTTP/2 403\r\nx-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${epoch('2026-12-25T23:59:30Z')}`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-26T00:00:00Z' },
    },
    {
      label: 'none -> no time',
      now: now10,
      headers: 'HTTP/2 429',
      expected: { failure: 'rate_limit' },
    },
    {
      label: 'RL-1/RL-2 mixed-case 12:00:00 + 60s -> 12:01',
      now: Date.parse('2026-12-25T12:00:00Z'),
      headers: 'HTTP/2 429\r\nReTrY-AfTeR: 60',
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T12:01:00Z' },
    },
    {
      label: 'RL-2 12:00:00 + 61s -> 12:02',
      now: Date.parse('2026-12-25T12:00:00Z'),
      headers: 'HTTP/2 429\r\nRETRY-AFTER: 61',
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T12:02:00Z' },
    },
    {
      label: 'RL-1/RL-2 mixed-case exhausted reset 12:03:30 + Retry-After 30s -> 12:04',
      now: Date.parse('2026-12-25T12:00:00Z'),
      headers: `HTTP/2 403\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${epoch('2026-12-25T12:03:30Z')}\r\nRetry-After: 30`,
      expected: { failure: 'rate_limit', retryAfter: '2026-12-25T12:04:00Z' },
    },
  ];
  for (const row of rows) {
    assert.deepEqual(
      classifyGhResult(
        1,
        enc(JSON.stringify({ message: 'You have exceeded a secondary rate limit.' })),
        enc('gh: rate limit (HTTP 429)\n'),
        row.now,
        row.headers,
      ),
      row.expected,
      row.label,
    );
  }
});
