// Tests for V1.373 Part A CLI model store (`model-store.ts`), vendor refresh (`vendor-models.ts`),
// and `temrax keys set` integration: owner-only persistence, multi-page caching with zero key
// leakage, 7-day staleness refresh, forced refresh, preserving old snapshots on offline/refusal/
// broken pages, absent vs complete empty list distinction, and unified 6-source `availableModels`.
import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  availableModels,
  readModelSnapshot,
  writeModelSnapshot,
} from '../src/agents/model-store.ts';
import { refreshVendorModels } from '../src/agents/vendor-models.ts';
import type { Host } from '../src/host.ts';
import { keys } from '../src/keys-command.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { KEY_VALUE, makeHost } from './support/world.ts';

const CANARY_KEY = `${KEY_VALUE}-V373-ALPHA-4711`;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function assertNoKeyTrace(text: string, secret: string): void {
  assert.ok(!text.includes(secret), 'full key leaked');
  for (let i = 0; i + 8 <= secret.length; i += 4) {
    assert.ok(!text.includes(secret.slice(i, i + 8)), 'key slice leaked');
  }
  assert.ok(!text.includes(Buffer.from(secret).toString('hex')), 'hex key leaked');
}

function testHost(
  t: TestContext,
  options: {
    readonly environment?: Record<string, string | undefined>;
    readonly now?: Date;
    readonly askHidden?: string | null;
    readonly transport?: Host['transport'];
  } = {},
) {
  const world = makeHost(t, null);
  const host: Host = {
    ...world.host,
    environment: { ...world.host.environment, ...(options.environment ?? {}) },
    now: () => options.now ?? new Date('2026-12-30T02:00:00Z'),
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => options.askHidden ?? null,
    }),
    transport: options.transport ?? world.host.transport,
  };
  return { ...world, host };
}

test('model-store persists all 6 sources cleanly, distinguishes absent vs empty, and rejects corrupted/symlinked files', (t) => {
  const { home, host } = testHost(t);
  const t0 = new Date('2026-12-20T00:00:00Z');

  // Absent sources are omitted from bySource/sources (catalog fallback).
  assert.deepEqual(availableModels(host, t0.getTime()), { bySource: {}, sources: {} });

  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: t0.toISOString(),
    models: [
      { name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' },
      { name: 'gpt-6.1-sol', efforts: null, effortBasis: 'unknown' },
    ],
  });
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'google',
    fetchedAt: t0.toISOString(),
    models: [], // complete empty list
  });
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'codex',
    fetchedAt: t0.toISOString(),
    models: [
      {
        name: 'gpt-6.3-astra',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
        effortBasis: 'source',
      },
    ],
  });

  const file = join(placesOf(home).models, 'openai.json');
  assert.ok(existsSync(file));
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o077, 0, 'snapshot file must be owner-only');
  }

  // At 6 days: not stale.
  const at6Days = availableModels(host, t0.getTime() + 6 * 24 * 60 * 60 * 1000);
  assert.deepEqual(at6Days.bySource.openai, ['gpt-6.1-sol', 'gpt-6.3-astra']);
  assert.deepEqual(at6Days.bySource.google, []);
  assert.equal(at6Days.bySource.anthropic, undefined);
  assert.deepEqual(at6Days.bySource.codex, ['gpt-6.3-astra']);
  assert.equal(at6Days.sources.openai?.stale, false);
  assert.equal(at6Days.sources.openai?.ageDays, 6);
  assert.equal(at6Days.sources.openai?.efforts['gpt-6.3-astra'], null);
  assert.equal(at6Days.sources.openai?.effortBasis['gpt-6.3-astra'], 'unknown');
  assert.deepEqual(at6Days.sources.codex?.efforts['gpt-6.3-astra'], [
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
    'ultra',
    'persistent',
  ]);
  assert.equal(at6Days.sources.codex?.effortBasis['gpt-6.3-astra'], 'source');

  // At 8 days: stale === true.
  const at8Days = availableModels(host, t0.getTime() + 8 * 24 * 60 * 60 * 1000);
  assert.equal(at8Days.sources.openai?.stale, true);
  assert.equal(at8Days.sources.openai?.ageDays, 8);

  // Corrupted file returns null instead of throwing.
  writeFileSync(join(placesOf(home).models, 'anthropic.json'), '{corrupted', 'utf8');
  assert.equal(readModelSnapshot(host, 'anthropic'), null);

  // Symlinked file is refused cleanly on POSIX.
  if (process.platform !== 'win32') {
    const decoy = join(home, 'decoy.json');
    writeFileSync(decoy, readFileSync(file, 'utf8'), 'utf8');
    unlinkSync(file);
    symlinkSync(decoy, file);
    assert.equal(readModelSnapshot(host, 'openai'), null);
  }
});

test('refreshVendorModels skips fresh lists, refreshes >7d or forced, and preserves old snapshot on offline/refusal/broken page', async (t) => {
  const day0 = new Date('2026-12-20T00:00:00Z');
  const day3 = new Date('2026-12-23T00:00:00Z');
  const day8 = new Date('2026-12-28T00:00:00Z');

  let calls = 0;
  let mode: 'ok' | 'offline' | 'refused' | 'broken-page2' = 'ok';
  const { home, host } = testHost(t, {
    environment: { TEMRAX_OPENAI_API_KEY: CANARY_KEY },
    transport: async (url) => {
      calls += 1;
      if (mode === 'offline') throw new Error('network down');
      if (mode === 'refused') return new Response(`bad ${CANARY_KEY}`, { status: 401 });
      if (mode === 'broken-page2') {
        if (!url.includes('after=')) {
          return jsonResponse({ data: [{ id: 'gpt-partial' }], has_more: true, last_id: 'p1' });
        }
        return new Response('broken', { status: 500 });
      }
      return jsonResponse({
        data: [
          { id: 'gpt-6.3-astra', unknown_secret_field: 'drop-me' },
          { id: 'whisper-1' },
          { id: 'gpt-6.1-sol' },
        ],
        has_more: false,
      });
    },
  });

  // 1. Missing snapshot -> fetches and saves.
  const first = await refreshVendorModels(host, null, { vendors: ['openai'], now: day0 });
  assert.equal(first[0]?.status, 'updated');
  assert.equal(first[0]?.count, 2);
  assert.equal(calls, 1);
  const storedText = readFileSync(join(placesOf(home).models, 'openai.json'), 'utf8');
  assertNoKeyTrace(storedText, CANARY_KEY);
  assert.ok(!storedText.includes('unknown_secret_field'));
  assert.ok(!storedText.includes('whisper-1'));

  // 2. Day 3 (fresh <= 7d) with force: false -> 0 network calls!
  const fresh = await refreshVendorModels(host, null, { vendors: ['openai'], now: day3 });
  assert.equal(fresh[0]?.status, 'fresh');
  assert.equal(fresh[0]?.fetchedAt, day0.toISOString());
  assert.equal(calls, 1);

  // 3. Day 8 (stale > 7d) offline -> keeps old snapshot and its day0 timestamp!
  mode = 'offline';
  const offline = await refreshVendorModels(host, null, { vendors: ['openai'], now: day8 });
  assert.equal(offline[0]?.status, 'unconfirmed');
  assert.equal(offline[0]?.keptPrevious, true);
  assert.equal(offline[0]?.fetchedAt, day0.toISOString());
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.openai, [
    'gpt-6.1-sol',
    'gpt-6.3-astra',
  ]);

  // 4. Day 8 refused (401) -> keeps old snapshot and its day0 timestamp!
  mode = 'refused';
  const refused = await refreshVendorModels(host, null, { vendors: ['openai'], now: day8 });
  assert.equal(refused[0]?.status, 'refused');
  assert.equal(refused[0]?.keptPrevious, true);
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());

  // 5. Day 8 broken page 2 -> keeps old snapshot (never partial list)!
  mode = 'broken-page2';
  const partial = await refreshVendorModels(host, null, { vendors: ['openai'], now: day8 });
  assert.equal(partial[0]?.status, 'unconfirmed');
  assert.equal(partial[0]?.keptPrevious, true);
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.openai, [
    'gpt-6.1-sol',
    'gpt-6.3-astra',
  ]);

  // 6. Day 8 back online -> refreshes to day8 timestamp!
  mode = 'ok';
  const refreshed = await refreshVendorModels(host, null, { vendors: ['openai'], now: day8 });
  assert.equal(refreshed[0]?.status, 'updated');
  assert.equal(refreshed[0]?.fetchedAt, day8.toISOString());
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day8.toISOString());

  // 7. Same day with force: true -> fetches again immediately.
  const callsBeforeForce = calls;
  const forced = await refreshVendorModels(host, null, {
    vendors: ['openai'],
    force: true,
    now: day8,
  });
  assert.equal(forced[0]?.status, 'updated');
  assert.equal(calls, callsBeforeForce + 1);
});

test('temrax keys set caches multi-page vendor models on connect without leaking the key', async (t) => {
  const now = new Date('2026-12-30T02:30:00Z');
  const { home, host, lines } = testHost(t, {
    now,
    askHidden: CANARY_KEY,
    transport: async (url) => {
      if (!url.includes('pageToken=')) {
        return jsonResponse({
          models: [
            {
              name: 'models/gemini-4-neon',
              supportedGenerationMethods: ['generateContent'],
              thinking: true,
            },
            {
              name: 'models/text-embedding-004',
              supportedGenerationMethods: ['embedContent'],
            },
          ],
          nextPageToken: 'p2',
        });
      }
      return jsonResponse({
        models: [
          {
            name: 'models/gemini-4-carbon',
            supportedGenerationMethods: ['generateContent'],
          },
        ],
      });
    },
  });

  const exit = await keys(['set', 'google'], host);
  assert.equal(exit, EXIT.passed, lines.join('\n'));
  const snap = readModelSnapshot(host, 'google');
  assert.ok(snap !== null);
  assert.equal(snap.fetchedAt, now.toISOString());
  assert.deepEqual(
    snap.models.map((m) => m.name),
    ['gemini-4-carbon', 'gemini-4-neon'],
  );
  assertNoKeyTrace(readFileSync(join(placesOf(home).models, 'google.json'), 'utf8'), CANARY_KEY);
});
