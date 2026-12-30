// Tests for V1.373 Part A CLI model store (`model-store.ts`), vendor refresh (`vendor-models.ts`),
// and `temrax keys set` integration: owner-only persistence, multi-page caching with zero key
// leakage, 7-day staleness refresh, forced refresh, preserving old snapshots on offline/refusal/
// broken pages, absent vs complete empty list distinction, and unified 6-source `availableModels`.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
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
  deleteModelSnapshot,
  MAX_SNAPSHOT_BYTES,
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

test('refreshVendorModels preserves previous snapshot and timestamp on malformed page-2 records across all three vendors', async (t) => {
  const day0 = new Date('2026-12-20T00:00:00Z');
  const day8 = new Date('2026-12-28T00:00:00Z');
  let googleMode: 'broken-name' | 'bad-methods' | 'wrong-envelope' | 'valid-non-text' =
    'broken-name';

  const { host } = testHost(t, {
    environment: {
      TEMRAX_ANTHROPIC_API_KEY: CANARY_KEY,
      TEMRAX_OPENAI_API_KEY: CANARY_KEY,
      TEMRAX_GOOGLE_API_KEY: CANARY_KEY,
    },
    transport: async (url) => {
      if (url.startsWith('https://api.anthropic.com/')) {
        return !url.includes('after_id=')
          ? jsonResponse({ data: [{ id: 'claude-new-page1' }], has_more: true, last_id: 'p1' })
          : jsonResponse({ data: [{ id: 'broken name' }], has_more: false });
      }
      if (url.startsWith('https://api.openai.com/')) {
        return !url.includes('after=')
          ? jsonResponse({ data: [{ id: 'gpt-new-page1' }], has_more: true, last_id: 'p1' })
          : jsonResponse({ data: [{ id: 'broken name' }], has_more: false });
      }
      if (!url.includes('pageToken=')) {
        return jsonResponse({
          models: [
            { name: 'models/gemini-new-page1', supportedGenerationMethods: ['generateContent'] },
          ],
          nextPageToken: 'p2',
        });
      }
      if (googleMode === 'broken-name') {
        return jsonResponse({
          models: [{ name: 'models/broken name', supportedGenerationMethods: ['generateContent'] }],
        });
      }
      if (googleMode === 'bad-methods') {
        return jsonResponse({
          models: [{ name: 'models/gemini-4-carbon', supportedGenerationMethods: 42 }],
        });
      }
      if (googleMode === 'wrong-envelope') {
        return jsonResponse({ error: { message: 'no list' } });
      }
      return jsonResponse({
        models: [
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        ],
      });
    },
  });

  // Seed prior complete snapshots at day0 for all three vendors.
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'anthropic',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'claude-opus-5-6', efforts: null, effortBasis: 'unknown' }],
  });
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' }],
  });
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'google',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'gemini-4-neon', efforts: null, effortBasis: 'unknown' }],
  });

  // 1. Page-2 'broken name' on all 3 vendors must keep prior snapshots & original day0 timestamps.
  const broken = await refreshVendorModels(host, null, { now: day8 });
  for (const entry of broken) {
    assert.equal(entry.status, 'unconfirmed', entry.source);
    assert.equal(entry.keptPrevious, true, entry.source);
    assert.equal(entry.fetchedAt, day0.toISOString(), entry.source);
    assert.equal(entry.count, 1, entry.source);
  }
  assert.deepEqual(availableModels(host, day8.getTime()).bySource, {
    anthropic: ['claude-opus-5-6'],
    openai: ['gpt-6.3-astra'],
    google: ['gemini-4-neon'],
  });
  assert.equal(readModelSnapshot(host, 'anthropic')?.fetchedAt, day0.toISOString());
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());
  assert.equal(readModelSnapshot(host, 'google')?.fetchedAt, day0.toISOString());

  // 2. Google supportedGenerationMethods: 42 on page 2 must also preserve prior snapshot & day0 timestamp.
  googleMode = 'bad-methods';
  const badMethods = await refreshVendorModels(host, null, { vendors: ['google'], now: day8 });
  assert.equal(badMethods[0]?.status, 'unconfirmed');
  assert.equal(badMethods[0]?.keptPrevious, true);
  assert.equal(badMethods[0]?.fetchedAt, day0.toISOString());
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.google, ['gemini-4-neon']);
  assert.equal(readModelSnapshot(host, 'google')?.fetchedAt, day0.toISOString());

  // 2b. Google HTTP 200 wrong envelope `{ error: { message: 'no list' } }` on page 2 keeps prior snapshot.
  googleMode = 'wrong-envelope';
  const wrongEnvelope = await refreshVendorModels(host, null, { vendors: ['google'], now: day8 });
  assert.equal(wrongEnvelope[0]?.status, 'unconfirmed');
  assert.equal(wrongEnvelope[0]?.keptPrevious, true);
  assert.equal(wrongEnvelope[0]?.fetchedAt, day0.toISOString());
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.google, ['gemini-4-neon']);
  assert.equal(readModelSnapshot(host, 'google')?.fetchedAt, day0.toISOString());

  // 3. Valid explicit non-text model on Google page 2 still filters cleanly and updates the snapshot.
  googleMode = 'valid-non-text';
  const filtered = await refreshVendorModels(host, null, { vendors: ['google'], now: day8 });
  assert.equal(filtered[0]?.status, 'updated');
  assert.equal(filtered[0]?.count, 1);
  assert.equal(filtered[0]?.fetchedAt, day8.toISOString());
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.google, ['gemini-new-page1']);
});

test('model-store refuses invalid names and payloads exceeding MAX_SNAPSHOT_BYTES before rename', async (t) => {
  const day0 = new Date('2026-12-20T00:00:00Z');
  const day8 = new Date('2026-12-28T00:00:00Z');
  const pad = 'x'.repeat(180);
  const oversizedModels = Array.from({ length: 9_000 }, (_, i) => ({
    name: `m-${String(i).padStart(5, '0')}-${pad}`,
    efforts: null as null,
    effortBasis: 'unknown' as const,
  }));
  const payloadBytes = Buffer.byteLength(
    JSON.stringify(
      {
        schemaVersion: 1,
        source: 'openai',
        fetchedAt: day8.toISOString(),
        models: oversizedModels,
      },
      null,
      2,
    ),
    'utf8',
  );
  assert.ok(payloadBytes > MAX_SNAPSHOT_BYTES, 'fixture must exceed MAX_SNAPSHOT_BYTES');

  const { home, host } = testHost(t, {
    environment: { TEMRAX_OPENAI_API_KEY: CANARY_KEY },
    transport: async () =>
      jsonResponse({
        data: oversizedModels.map(({ name }) => ({ id: name })),
        has_more: false,
      }),
  });

  // Seed prior complete snapshot at day0.
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' }],
  });

  // 1. Direct write with invalid name throws before touching the prior snapshot.
  assert.throws(() => {
    writeModelSnapshot(host, {
      schemaVersion: 1,
      source: 'openai',
      fetchedAt: day8.toISOString(),
      models: [
        { name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' },
        { name: 'broken name', efforts: null, effortBasis: 'unknown' },
      ],
    });
  }, /invalid model name/);
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());

  // 2. Direct write over MAX_SNAPSHOT_BYTES throws before creating a temp file or renaming.
  assert.throws(() => {
    writeModelSnapshot(host, {
      schemaVersion: 1,
      source: 'openai',
      fetchedAt: day8.toISOString(),
      models: oversizedModels,
    });
  }, /maximum allowed size/);
  assert.deepEqual(readdirSync(placesOf(home).models), ['openai.json']);
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());

  // 3. refreshVendorModels fails closed on an oversized vendor response and preserves day0 snapshot.
  const refreshed = await refreshVendorModels(host, null, { vendors: ['openai'], now: day8 });
  assert.equal(refreshed[0]?.status, 'unconfirmed');
  assert.equal(refreshed[0]?.keptPrevious, true);
  assert.equal(refreshed[0]?.fetchedAt, day0.toISOString());
  assert.equal(refreshed[0]?.count, 1);
  assert.deepEqual(availableModels(host, day8.getTime()).bySource.openai, ['gpt-6.3-astra']);
  assert.equal(readModelSnapshot(host, 'openai')?.fetchedAt, day0.toISOString());
});

test('model-store persists optional program descriptor and clears snapshots on confirmed no_key / keys remove', async (t) => {
  const day0 = new Date('2026-12-20T00:00:00Z');
  const day2 = new Date('2026-12-22T00:00:00Z');
  const { home, host } = testHost(t, { now: day0 });

  // 1. Optional QueriedProgram round-trips cleanly through readModelSnapshot and availableModels.
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'claude-code',
    fetchedAt: day0.toISOString(),
    models: [
      { name: 'claude-opus-5-5', efforts: ['low', 'medium', 'high'], effortBasis: 'source' },
    ],
    program: {
      label: 'Claude Code',
      version: '2.1.348',
      path: '/usr/local/bin/claude',
    },
  });
  const avail = availableModels(host, day2.getTime());
  assert.deepEqual(avail.sources['claude-code']?.program, {
    label: 'Claude Code',
    version: '2.1.348',
    path: '/usr/local/bin/claude',
  });
  assert.throws(() => {
    writeModelSnapshot(host, {
      schemaVersion: 1,
      source: 'claude-code',
      fetchedAt: day0.toISOString(),
      models: [],
      program: { label: 'bad\nlabel' },
    });
  }, /invalid program descriptor/);

  // 2. deleteModelSnapshot deletes existing file and returns false when already absent.
  assert.equal(deleteModelSnapshot(host, 'claude-code'), true);
  assert.equal(deleteModelSnapshot(host, 'claude-code'), false);
  assert.equal(readModelSnapshot(host, 'claude-code'), null);

  // 3. Confirmed no_key removes even a fresh prior vendor snapshot so page falls back cleanly.
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' }],
  });
  const noKey = await refreshVendorModels(host, null, { vendors: ['openai'], now: day2 });
  assert.equal(noKey[0]?.status, 'no_key');
  assert.equal(noKey[0]?.keptPrevious, false);
  assert.equal(noKey[0]?.fetchedAt, null);
  assert.equal(readModelSnapshot(host, 'openai'), null);
  assert.equal(availableModels(host, day2.getTime()).bySource.openai, undefined);

  // 4. Direct snapshot remains removable cleanly when key file is cleared and no env key exists.
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: 'anthropic',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'claude-opus-5-6', efforts: null, effortBasis: 'unknown' }],
  });
  assert.ok(existsSync(join(placesOf(home).models, 'anthropic.json')));
  assert.equal(deleteModelSnapshot(host, 'anthropic'), true);
  assert.equal(existsSync(join(placesOf(home).models, 'anthropic.json')), false);
});

test('temrax keys remove clears vendor snapshot unless an environment key still provides that vendor', async (t) => {
  const now = new Date('2026-12-30T02:30:00Z');
  const { host, lines } = testHost(t, {
    now,
    askHidden: CANARY_KEY,
    transport: async () =>
      jsonResponse({
        data: [{ id: 'gpt-6.3-astra' }],
        has_more: false,
      }),
  });

  assert.equal(await keys(['set', 'openai'], host), EXIT.passed, lines.join('\n'));
  assert.deepEqual(availableModels(host, now.getTime()).bySource.openai, ['gpt-6.3-astra']);

  // Removing key with no env var clears the snapshot.
  assert.equal(await keys(['remove', 'openai'], host), EXIT.passed, lines.join('\n'));
  assert.equal(readModelSnapshot(host, 'openai'), null);

  // If an env var still supplies the key, removing the key-file line keeps the snapshot.
  const withEnv: Host = {
    ...host,
    environment: { ...host.environment, TEMRAX_OPENAI_API_KEY: CANARY_KEY },
  };
  writeModelSnapshot(withEnv, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: now.toISOString(),
    models: [{ name: 'gpt-6.3-astra', efforts: null, effortBasis: 'unknown' }],
  });
  assert.equal(await keys(['remove', 'openai'], withEnv), EXIT.passed);
  assert.deepEqual(availableModels(withEnv, now.getTime()).bySource.openai, ['gpt-6.3-astra']);
});

test('temrax keys set guards env-overridden cache, drops old list on --no-check/unconfirmed, and warns if snapshot write fails', async (t) => {
  const day0 = new Date('2026-12-20T00:00:00Z');
  const day1 = new Date('2026-12-21T00:00:00Z');
  const keyA = `${CANARY_KEY}-ACCT-A`;
  const keyB = `${CANARY_KEY}-ACCT-B`;

  // 1. Account A in environment -> `keys set` typing Account B does not overwrite or seed Account A's snapshot, and says so.
  const envWorld = testHost(t, {
    now: day1,
    environment: { TEMRAX_OPENAI_API_KEY: keyA },
    askHidden: keyB,
    transport: async () => jsonResponse({ data: [{ id: 'gpt-only-on-b' }], has_more: false }),
  });
  writeModelSnapshot(envWorld.host, {
    schemaVersion: 1,
    source: 'openai',
    fetchedAt: day0.toISOString(),
    models: [{ name: 'gpt-only-on-a', efforts: null, effortBasis: 'unknown' }],
  });
  assert.equal(await keys(['set', 'openai'], envWorld.host), EXIT.passed);
  assert.deepEqual(availableModels(envWorld.host, day1.getTime()).bySource.openai, [
    'gpt-only-on-a',
  ]);
  assert.equal(readModelSnapshot(envWorld.host, 'openai')?.fetchedAt, day0.toISOString());
  assert.match(
    envWorld.lines.at(-1)!,
    /model list of this key was not stored because TEMRAX_OPENAI_API_KEY in your shell is used instead/u,
  );
  assertNoKeyTrace(envWorld.lines.at(-1)!, keyB);

  // Same when no snapshot existed yet under env override: B's models must not be written as the active list.
  deleteModelSnapshot(envWorld.host, 'openai');
  assert.equal(await keys(['set', 'openai'], envWorld.host), EXIT.passed);
  assert.equal(readModelSnapshot(envWorld.host, 'openai'), null);

  // 2. No env key: after `--no-check` or an unconfirmed vendor answer, the previous vendor list is removed.
  let activeTyped = keyA;
  let transportMode: 'ok-a' | 'unconfirmed' = 'ok-a';
  const swapWorld = testHost(t, {
    now: day0,
    transport: async () => {
      if (transportMode === 'unconfirmed') return new Response('down', { status: 503 });
      return jsonResponse({ data: [{ id: 'gpt-account-a' }], has_more: false });
    },
  });
  const runSet = (argv: readonly string[], now: Date) =>
    keys(argv, {
      ...swapWorld.host,
      now: () => now,
      terminal: () => ({
        show: () => {},
        ask: async () => null,
        askHidden: async () => activeTyped,
      }),
    });

  // Seed Account A confirmed, then run `--no-check` -> old list goes.
  assert.equal(await runSet(['set', 'openai'], day0), EXIT.passed);
  assert.deepEqual(availableModels(swapWorld.host, day0.getTime()).bySource.openai, [
    'gpt-account-a',
  ]);
  activeTyped = keyB;
  assert.equal(await runSet(['set', 'openai', '--no-check'], day1), EXIT.passed);
  assert.equal(readModelSnapshot(swapWorld.host, 'openai'), null);

  // Re-seed Account A confirmed, then save with an unconfirmed (503) response -> old list goes.
  activeTyped = keyA;
  transportMode = 'ok-a';
  assert.equal(await runSet(['set', 'openai'], day0), EXIT.passed);
  assert.deepEqual(availableModels(swapWorld.host, day0.getTime()).bySource.openai, [
    'gpt-account-a',
  ]);
  activeTyped = keyB;
  transportMode = 'unconfirmed';
  assert.equal(await runSet(['set', 'openai'], day1), EXIT.passed);
  assert.equal(readModelSnapshot(swapWorld.host, 'openai'), null);

  // 3. If the snapshot cannot be written, one sentence says so and the key is still stored without leaking it.
  const unwritableWorld = testHost(t, {
    now: day1,
    askHidden: keyA,
    transport: async () => jsonResponse({ data: [{ id: 'gpt-6.3-astra' }], has_more: false }),
  });
  mkdirSync(join(placesOf(unwritableWorld.home).models, 'openai.json'), { recursive: true });
  assert.equal(await keys(['set', 'openai'], unwritableWorld.host), EXIT.passed);
  const out = unwritableWorld.lines.at(-1)!;
  assert.match(out, /Connected: OpenAI accepts this key\./u);
  assert.match(out, /TEMRAX_OPENAI_API_KEY is in ~\/\.temrax\/keys\.env/u);
  assert.match(
    out,
    /The model list of OpenAI could not be saved; run temrax agents models --refresh/u,
  );
  assertNoKeyTrace(out, keyA);
  assert.ok(readFileSync(placesOf(unwritableWorld.home).keyFile, 'utf8').includes(keyA));
});

test('a confirmed replacement key cannot inherit the previous list when the new snapshot exceeds the store limit', async (t) => {
  const replacement = CANARY_KEY + '-NEW';
  const { host, lines } = testHost(t, {
    askHidden: CANARY_KEY,
    transport: async () => jsonResponse({ data: [{ id: 'gpt-previous' }], has_more: false }),
  });
  assert.equal(await keys(['set', 'openai'], host), EXIT.passed);
  assert.deepEqual(availableModels(host).bySource.openai, ['gpt-previous']);
  const tooLarge = Array.from({ length: 9000 }, (_, i) => ({
    id: 'gpt-' + i + '-' + 'x'.repeat(180),
  }));
  const next: Host = {
    ...host,
    terminal: () => ({ show: () => {}, ask: async () => null, askHidden: async () => replacement }),
    transport: async () => jsonResponse({ data: tooLarge, has_more: false }),
  };
  assert.equal(await keys(['set', 'openai'], next), EXIT.passed);
  const text = lines.at(-1)!;
  assert.match(text, /Connected: OpenAI accepts this key/u);
  assert.match(text, /model list of OpenAI could not be saved/u);
  assertNoKeyTrace(text, replacement);
  assert.equal(readModelSnapshot(host, 'openai'), null);
  assert.equal(availableModels(host).bySource.openai, undefined);
});
