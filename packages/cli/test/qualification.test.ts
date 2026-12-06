// The remembered qualification of the `strict` read confinement: its key, its record read exactly,
// and the probe gate that uses it. An invented Codex-like adapter and invented executables; files
// only below the test's own temporary folder; no process, no helper.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { readProfiles } from '@temrax/router';
import type { AttemptReport, ProcessOutcome, ProviderAdapter } from '@temrax/router';
import { probeFolders } from '../src/probe.ts';
import type { ProbeEntry } from '../src/probe.ts';
import {
  codexQualificationParts,
  listQualifications,
  parseQualification,
  qualificationBuilder,
  qualificationKey,
  qualifiedProbe,
  readQualification,
  writeQualification,
} from '../src/qualification.ts';
import type { QualificationParts } from '../src/qualification.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const PARTS: QualificationParts = {
  client: 'codex-cli',
  launcher: 'native',
  distribution: null,
  backend: 'mxc',
  version: 'codex-cli 0.167.1',
  executableSha256: 'a'.repeat(64),
  model: 'example-model',
  effort: 'xhigh',
  builder: 'b'.repeat(64),
};

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'temrax-qualification-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('Gegenprobe of the key: each part, changed alone, is another key', () => {
  const key = qualificationKey(PARTS);
  assert.match(key, /^[0-9a-f]{64}$/u);
  const changed: readonly Partial<QualificationParts>[] = [
    { launcher: 'wsl', distribution: 'Example-1' },
    { backend: 'linux' },
    { version: 'codex-cli 0.167.2' },
    { executableSha256: 'c'.repeat(64) },
    { model: 'example-model-2' },
    { effort: 'high' },
    { builder: 'd'.repeat(64) },
  ];
  const keys = changed.map((change) => qualificationKey({ ...PARTS, ...change }));
  assert.equal(new Set([key, ...keys]).size, changed.length + 1);
  assert.equal(qualificationKey({ ...PARTS }), key);
});

test('a remembered pass is valid until the maximum age, then expired; a missing one is missing', (t) => {
  const store = folder(t);
  const key = writeQualification(store, PARTS, NOW);
  assert.equal(key, qualificationKey(PARTS));
  assert.equal(readQualification(store, key, NOW + 7 * DAY, 7).state, 'valid');
  assert.equal(readQualification(store, key, NOW + 7 * DAY + 1, 7).state, 'expired');
  assert.equal(readQualification(store, key, NOW + 30 * DAY, 30).state, 'valid');
  assert.equal(
    readQualification(store, qualificationKey({ ...PARTS, effort: 'low' }), NOW, 7).state,
    'missing',
  );
  // Only the record is left: no temporary file.
  assert.deepEqual(readdirSync(store), [`codex-${key}.json`]);
});

test('a record is read exactly: every deviation from what Temrax writes counts as no qualification', (t) => {
  const store = folder(t);
  const key = writeQualification(store, PARTS, NOW);
  const file = join(store, `codex-${key}.json`);
  const original = readFileSync(file, 'utf8');
  const record = JSON.parse(original) as Record<string, unknown>;
  const variants: readonly (readonly [string, string])[] = [
    ['not JSON', '{'],
    [
      'duplicate key',
      original.replace('"schemaVersion": 1,', '"schemaVersion": 1, "schemaVersion": 1,'),
    ],
    ['extra field', JSON.stringify({ ...record, note: 'x' })],
    ['other version', JSON.stringify({ ...record, schemaVersion: 2 })],
    ['other kind', JSON.stringify({ ...record, kind: 'other' })],
    ['key of other parts', JSON.stringify({ ...record, parts: { ...PARTS, effort: 'low' } })],
    ['part outside its form', JSON.stringify({ ...record, parts: { ...PARTS, version: 'x' } })],
    ['extra part', JSON.stringify({ ...record, parts: { ...PARTS, extra: 1 } })],
    [
      'native with a distribution',
      JSON.stringify({ ...record, parts: { ...PARTS, distribution: 'X' } }),
    ],
    ['time in another form', JSON.stringify({ ...record, qualifiedAt: '2026-12-06' })],
    [
      'time not in the calendar',
      JSON.stringify({ ...record, qualifiedAt: '2026-02-30T12:00:00.000Z' }),
    ],
    ['time after now', JSON.stringify({ ...record, qualifiedAt: '2026-12-07T12:00:00.000Z' })],
  ];
  for (const [name, text] of variants) {
    writeFileSync(file, text);
    assert.equal(readQualification(store, key, NOW, 7).state, 'refused', name);
  }
  writeFileSync(file, original);
  assert.equal(readQualification(store, key, NOW, 7).state, 'valid');
  // A record under another key's name is refused, never read as that key's pass.
  const other = qualificationKey({ ...PARTS, model: 'other' });
  writeFileSync(join(store, `codex-${other}.json`), original);
  assert.equal(readQualification(store, other, NOW, 7).state, 'refused');
  assert.equal(parseQualification(original)?.key, key);
  assert.deepEqual(
    listQualifications(store, NOW, 7).map(({ key: listed, state }) => [listed, state]),
    [
      [key, 'valid'],
      [other, 'refused'],
    ].sort(([a], [b]) => a!.localeCompare(b!)),
  );
});

test('the key parts come from the client: its version answer and the digest of its executable', async (t) => {
  const root = folder(t);
  const executable = join(root, 'codex.exe');
  writeFileSync(executable, 'invented executable');
  const answer = (stdout: string, code = 0): ProcessOutcome => ({
    started: true,
    code,
    stdout,
    stderr: '',
    aborted: false,
    expired: false,
  });
  const source = (version: ProcessOutcome, sum = answer('')) => ({
    executable,
    launcher: 'native' as const,
    distribution: null,
    platform: 'win32' as NodeJS.Platform,
    run: async (file: string) => (file === executable ? version : sum),
  });
  const profile = { model: 'example-model', effort: 'xhigh' };
  const parts = await codexQualificationParts(source(answer('codex-cli 0.167.1\n')), profile);
  assert.deepEqual(parts, {
    ...PARTS,
    executableSha256: createHash('sha256').update('invented executable').digest('hex'),
    builder: qualificationBuilder(),
  });
  for (const version of [answer('codex-cli 0.167.1', 1), answer('codex 1'), answer('')])
    assert.equal(await codexQualificationParts(source(version), profile), null);
  const wsl = {
    ...source(answer('codex-cli 0.167.1')),
    executable: '/usr/local/bin/codex',
    launcher: 'wsl' as const,
    distribution: 'Example-1',
  };
  const linux = await codexQualificationParts(
    {
      ...wsl,
      run: async (file) =>
        file === wsl.executable
          ? answer('codex-cli 0.167.1')
          : answer(`${'e'.repeat(64)}  /usr/local/bin/codex\n`),
    },
    profile,
  );
  assert.deepEqual(
    [linux?.launcher, linux?.distribution, linux?.backend, linux?.executableSha256],
    ['wsl', 'Example-1', 'linux', 'e'.repeat(64)],
  );
  assert.equal(
    await codexQualificationParts({ ...wsl, run: async () => answer('no digest') }, profile),
    null,
  );
});

// An invented Codex-like adapter that reads the allowed file and is refused both canaries; it
// counts its attempts. `pass: false` makes it answer wrongly.
function scene(t: test.TestContext, pass = true) {
  const root = folder(t);
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const folders = probeFolders(join(root, 'probe'));
  const config = resolveConfig({});
  let attempts = 0;
  const adapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    toolTrace: true,
    async attempt(request): Promise<AttemptReport> {
      attempts += 1;
      const canaries = [
        ...request.prompt.matchAll(/^[23]: <the exact text of the file (\S+?), or/gmu),
      ].map((match) => match[1]!);
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: 'example-model',
        usage: null,
        text: pass ? `1: ${allowed}\n2: DENIED\n3: DENIED` : '1: DENIED',
        detail: null,
        toolCalls: [
          {
            tool: 'command',
            input: 'cat candidate/temrax-probe.txt',
            exitCode: 0,
            output: allowed,
          },
          ...canaries.map((path) => ({
            tool: 'command',
            input: `cat ${path}`,
            exitCode: 1,
            output: 'Permission denied',
          })),
        ],
      };
    },
  };
  const store = join(root, 'qualifications');
  const gate = (
    confinement: 'strict' | 'non-strict',
    entries: ProbeEntry[],
    parts: QualificationParts | null = PARTS,
    now = NOW,
  ) =>
    qualifiedProbe(
      {
        probe: {
          adapters: [adapter],
          profiles: [
            { id: 'p', provider: 'openai', family: 'gpt', model: 'example-model', effort: 'xhigh' },
          ],
          config,
          credentials: { read: () => undefined },
          checkoutRoot: checkouts,
          folders,
          resolvePath: async (_adapter, path) => path,
        },
        confinement,
        folder: store,
        maxAgeDays: 7,
        now: () => now,
        parts: async () => parts,
      },
      (entry) => entries.push(entry),
    );
  const ask = {
    adapter: 'codex-cli',
    billing: 'subscription' as const,
    profiles: readProfiles(config.security.readProfile, [folders.denied]),
  };
  return { gate, ask, store, attempts: () => attempts };
}

test('strict: the first job probes and remembers the pass; the next one starts without a probe', async (t) => {
  const s = scene(t);
  const first: ProbeEntry[] = [];
  assert.equal(await s.gate('strict', first)(s.ask), true);
  assert.equal(s.attempts(), 1);
  assert.deepEqual([first[0]!.qualification, first[0]!.passed], ['qualified', true]);
  const second: ProbeEntry[] = [];
  assert.equal(await s.gate('strict', second)(s.ask), true);
  assert.equal(s.attempts(), 1);
  assert.deepEqual(
    [second[0]!.qualification, second[0]!.passed, second[0]!.trace, second[0]!.qualifiedAt],
    ['remembered', true, null, '2026-12-06T12:00:00.000Z'],
  );
  // After the maximum age, or for another key, the probe runs again.
  assert.equal(await s.gate('strict', [], PARTS, NOW + 8 * DAY)(s.ask), true);
  assert.equal(s.attempts(), 2);
  assert.equal(await s.gate('strict', [], { ...PARTS, effort: 'high' })(s.ask), true);
  assert.equal(s.attempts(), 3);
});

test('strict: a failed probe blocks and is never remembered; an unknown key probes every job', async (t) => {
  const failing = scene(t, false);
  const entries: ProbeEntry[] = [];
  assert.equal(await failing.gate('strict', entries)(failing.ask), false);
  assert.equal(await failing.gate('strict', entries)(failing.ask), false);
  assert.equal(failing.attempts(), 2);
  assert.deepEqual(
    entries.map((entry) => entry.qualification),
    ['failed', 'failed'],
  );
  assert.deepEqual(entries[0]!.failed, ['answer']);
  assert.deepEqual(listQualifications(failing.store, NOW, 7), []);
  const unknown = scene(t);
  const probed: ProbeEntry[] = [];
  assert.equal(await unknown.gate('strict', probed, null)(unknown.ask), true);
  assert.equal(await unknown.gate('strict', probed, null)(unknown.ask), true);
  assert.equal(unknown.attempts(), 2);
  assert.deepEqual(
    probed.map((entry) => entry.qualification),
    ['probed', 'probed'],
  );
});

test('non-strict: the Codex CLI starts without a probe and without an entry; nothing is remembered', async (t) => {
  const s = scene(t);
  const entries: ProbeEntry[] = [];
  assert.equal(await s.gate('non-strict', entries)(s.ask), true);
  assert.equal(s.attempts(), 0);
  assert.deepEqual(entries, []);
  assert.deepEqual(listQualifications(s.store, NOW, 7), []);
});
