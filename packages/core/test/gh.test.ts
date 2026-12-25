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
  assert.equal('stderr' in noisy, false);

  // Refusals: oversized headers or oversized body settle as no answer (exit: null).
  assert.equal(
    (await runMode('bigHeaders').run(['api', 'graphql', '--include'], null, 256)).exit,
    null,
  );
  assert.equal(
    (await runMode('bigBody').run(['api', 'graphql', '--include'], null, 256)).exit,
    null,
  );
});
