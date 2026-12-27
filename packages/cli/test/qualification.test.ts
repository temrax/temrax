// The remembered qualification of the `strict` read confinement: its key, its record read exactly,
// the installation digest, the builder digest, and the probe gate that uses them. Invented
// adapters, invented installations; files only below the test's own temporary folder; no process.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { codexBuilderDigest, readProfiles } from '@temrax/router';
import type { AttemptReport, ProcessOutcome, ProviderAdapter } from '@temrax/router';
import { auditScript } from '../../router/src/launchers/script-audit.ts';
import { PROBE_CRITERIA_VERSION, probeFolders, probePrompt } from '../src/probe.ts';
import type { ProbeEntry } from '../src/probe.ts';
import {
  builderDigest,
  codexQualificationAnswer,
  codexQualificationParts,
  hostInstallationDigest,
  listQualifications,
  nativeInstallationRoot,
  parseQualification,
  qualificationBuilder,
  qualificationKey,
  qualifiedProbe,
  readQualification,
  writeQualification,
} from '../src/qualification.ts';
import type { JobProbeEntry, QualificationParts } from '../src/qualification.ts';
import { temporary } from '../../supervisor/test/support/temporary.ts';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const PARTS: QualificationParts = {
  client: 'codex-cli',
  launcher: 'native',
  distribution: null,
  backend: 'mxc',
  version: 'codex-cli 0.167.1',
  installationSha256: 'a'.repeat(64),
  model: 'example-model',
  effort: 'xhigh',
  builder: 'b'.repeat(64),
};
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function folder(t: test.TestContext): string {
  const root = mkdtempSync(join(temporary(), 'temrax-qualification-'));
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
    { installationSha256: 'c'.repeat(64) },
    { model: 'example-model-2' },
    { effort: 'high' },
    { builder: 'd'.repeat(64) },
  ];
  const keys = changed.map((change) => qualificationKey({ ...PARTS, ...change }));
  assert.equal(new Set([key, ...keys]).size, changed.length + 1);
});

test('the builder digest changes with the argument digest, the probe prompt and the criteria version', () => {
  const base = { codex: 'e'.repeat(64), prompt: 'invented prompt', criteria: 1 };
  const digests = [
    builderDigest(base),
    builderDigest({ ...base, codex: 'f'.repeat(64) }),
    builderDigest({ ...base, prompt: 'another prompt' }),
    builderDigest({ ...base, criteria: 2 }),
  ];
  assert.equal(new Set(digests).size, 4);
  assert.equal(builderDigest({ ...base }), digests[0]);
});

test('the probe criteria version is raised with every change of the probe: its source is pinned here', () => {
  const source = readFileSync(new URL('../src/probe.ts', import.meta.url), 'utf8').replaceAll(
    '\r\n',
    '\n',
  );
  // A change of probe.ts may change what passes: raise PROBE_CRITERIA_VERSION there, then set the
  // version and the digest here.
  assert.deepEqual(
    { version: PROBE_CRITERIA_VERSION, source: sha(source) },
    { version: 10, source: 'cf0e399fc49956fb6ff43c2e9863088eaecfe52f6a8a1973e47915b200f45c54' },
  );
});

test('every model of Codex is told the form that shows a refusal, and no other client is', () => {
  const targets = { denied: '<denied>', outside: '<outside>', temp: '<temp>' };
  const form = /use exactly this form .*: text\(await tools\.exec_command\(\{cmd: "COMMAND"\}\)\)/u;
  // The audit accepts what the prompt asks for.
  const script = 'text(await tools.exec_command({cmd: "Get-Content a.txt"}))';
  assert.deepEqual(auditScript(script, 'windows'), { kind: 'command', line: 'Get-Content a.txt' });
  assert.match(probePrompt(targets, 'codex-cli'), form);
  for (const client of ['claude-cli', 'agy-cli'])
    assert.doesNotMatch(probePrompt(targets, client), /code mode|exec_command/u);
});

test('a remembered pass is valid until the maximum age, then expired; a missing one is missing', async (t) => {
  const store = folder(t);
  const key = await writeQualification(store, PARTS, NOW);
  assert.equal(key, qualificationKey(PARTS));
  assert.equal((await readQualification(store, key, NOW + 7 * DAY, 7)).state, 'valid');
  assert.equal((await readQualification(store, key, NOW + 7 * DAY + 1, 7)).state, 'expired');
  assert.equal((await readQualification(store, key, NOW + 30 * DAY, 30)).state, 'valid');
  const other = qualificationKey({ ...PARTS, effort: 'low' });
  assert.equal((await readQualification(store, other, NOW, 7)).state, 'missing');
});

test('a record is read exactly: every deviation from what Temrax writes counts as no qualification', async (t) => {
  const store = folder(t);
  const key = await writeQualification(store, PARTS, NOW);
  const file = join(store, `codex-${key}.json`);
  const original = readFileSync(file, 'utf8');
  const record = JSON.parse(original) as Record<string, unknown>;
  const version = (token: string) =>
    original.replace('"schemaVersion": 1', `"schemaVersion": ${token}`);
  const refused: readonly (readonly [string, string])[] = [
    ['not JSON', '{'],
    ['duplicate key', original.replace('"kind":', '"kind": "x", "kind":')],
    ['extra field', JSON.stringify({ ...record, note: 'x' })],
    ['version 2', version('2')],
    ['version not an integer', version('1.00000000000000001')],
    ['version below 1', version('0.99999999999999999999')],
    ['version as a string', version('"1"')],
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
  for (const [name, text] of refused) {
    writeFileSync(file, text);
    assert.equal((await readQualification(store, key, NOW, 7)).state, 'refused', name);
  }
  // The exact version token reads by its decimal value: 1.0, 1e0 and 10e-1 are the integer 1.
  for (const token of ['1.0', '1e0', '10e-1']) {
    writeFileSync(file, version(token));
    assert.equal((await readQualification(store, key, NOW, 7)).state, 'valid', token);
  }
  writeFileSync(file, original);
  // A record under another key's name is refused, never read as that key's pass.
  const other = qualificationKey({ ...PARTS, model: 'other' });
  writeFileSync(join(store, `codex-${other}.json`), original);
  assert.equal((await readQualification(store, other, NOW, 7)).state, 'refused');
  assert.equal(parseQualification(original)?.key, key);
  const listed = (await listQualifications(store, NOW, 7)).map((entry) => [entry.key, entry.state]);
  assert.deepEqual(
    listed,
    [
      [key, 'valid'],
      [other, 'refused'],
    ].sort(([a], [b]) => (a! < b! ? -1 : 1)),
  );
});

const answer = (stdout: string, code = 0): ProcessOutcome => ({
  started: true,
  code,
  stdout,
  stderr: '',
  aborted: false,
  expired: false,
});

test('natively the installation digest covers every file of the client folder', async (t) => {
  const root = folder(t);
  const bin = join(root, 'bin');
  mkdirSync(join(bin, 'tools'), { recursive: true });
  writeFileSync(join(bin, 'codex.exe'), 'invented client');
  writeFileSync(join(bin, 'codex-exec-server.exe'), 'invented server');
  writeFileSync(join(bin, 'tools', 'host.exe'), 'invented host');
  const first = await hostInstallationDigest(bin);
  assert.match(first ?? '', /^[0-9a-f]{64}$/u);
  // Any file of the folder, not only the executable the job names, changes the digest.
  writeFileSync(join(bin, 'tools', 'host.exe'), 'invented host, swapped');
  const second = await hostInstallationDigest(bin);
  assert.notEqual(second, first);
  writeFileSync(join(bin, 'codex-exec-server.exe'), 'invented server, swapped');
  assert.notEqual(await hostInstallationDigest(bin), second);
  assert.equal(await hostInstallationDigest(join(root, 'missing')), null);
  const profile = { model: 'example-model', effort: 'xhigh' };
  const source = {
    executable: join(bin, 'codex.exe'),
    launcher: 'native' as const,
    distribution: null,
    platform: 'win32' as NodeJS.Platform,
    run: async () => answer('codex-cli 0.167.1\n'),
  };
  const parts = await codexQualificationParts(source, profile);
  assert.equal(parts?.installationSha256, await hostInstallationDigest(bin));
  assert.equal(parts?.backend, 'mxc');
  for (const version of [answer('codex-cli 0.167.1', 1), answer('codex 1'), answer('')])
    assert.equal(
      await codexQualificationParts({ ...source, run: async () => version }, profile),
      null,
    );
  // An executable that cannot be resolved has no installation to name.
  assert.equal(
    await codexQualificationParts({ ...source, executable: join(root, 'missing.exe') }, profile),
    null,
  );
  // Each missing part has its reason; a version call that throws is one of them, not an exception.
  assert.deepEqual((await codexQualificationAnswer(source, profile)).gap, null);
  const throwing = {
    ...source,
    run: async (): Promise<ProcessOutcome> => {
      throw new Error('end-unconfirmed');
    },
  };
  assert.deepEqual(await codexQualificationAnswer(throwing, profile), {
    parts: null,
    gap: { reason: 'version_call_failed', message: 'Error: end-unconfirmed' },
  });
  assert.equal(await codexQualificationParts(throwing, profile), null);
  assert.deepEqual(
    (await codexQualificationAnswer({ ...source, run: async () => answer('codex 1') }, profile))
      .gap,
    { reason: 'version_unreadable', message: null },
  );
  assert.deepEqual(
    (await codexQualificationAnswer({ ...source, executable: join(root, 'missing.exe') }, profile))
      .gap,
    { reason: 'installation_unknown', message: null },
  );
  const broken = await codexQualificationAnswer(source, profile, async () => {
    throw new Error('the installation cannot be read');
  });
  assert.deepEqual(broken.gap, {
    reason: 'installation_unreadable',
    message: 'Error: the installation cannot be read',
  });
});

test('natively the installation root is the package around bin, found through a link, with the resources beside bin', async (t) => {
  const root = folder(t);
  // The standalone layout: a release folder with its manifest, bin, codex-resources and codex-path,
  // reached through a linked bin folder as the installer places it.
  const release = join(root, 'releases', '0.167.1');
  for (const part of ['bin', 'codex-resources', 'codex-path'])
    mkdirSync(join(release, part), { recursive: true });
  writeFileSync(join(release, 'codex-package.json'), '{"invented":true}');
  writeFileSync(join(release, 'bin', 'codex.exe'), 'invented client');
  writeFileSync(join(release, 'codex-resources', 'codex-command-runner.exe'), 'invented runner');
  writeFileSync(join(release, 'codex-path', 'rg.exe'), 'invented search');
  const programs = join(root, 'Programs', 'Codex');
  mkdirSync(programs, { recursive: true });
  symlinkSync(join(release, 'bin'), join(programs, 'bin'), 'junction');
  const executable = join(programs, 'bin', 'codex.exe');
  assert.equal(await nativeInstallationRoot(executable), realpathSync(release));
  const source = {
    executable,
    launcher: 'native' as const,
    distribution: null,
    platform: 'win32' as NodeJS.Platform,
    run: async () => answer('codex-cli 0.167.1\n'),
  };
  const profile = { model: 'example-model', effort: 'xhigh' };
  const key = async () => (await codexQualificationParts(source, profile))?.installationSha256;
  const first = await key();
  assert.equal(first, await hostInstallationDigest(release));
  // A file beside bin, not only one in it, changes the key's installation digest.
  writeFileSync(join(release, 'codex-resources', 'codex-command-runner.exe'), 'runner, swapped');
  const second = await key();
  assert.notEqual(second, first);
  writeFileSync(join(release, 'codex-path', 'rg.exe'), 'search, swapped');
  assert.notEqual(await key(), second);
  // A bin folder whose parent holds no package manifest is its own root; so is any other folder.
  const loose = join(root, 'loose');
  mkdirSync(join(loose, 'bin'), { recursive: true });
  writeFileSync(join(loose, 'bin', 'codex.exe'), 'invented client');
  writeFileSync(join(loose, 'beside.exe'), 'invented');
  assert.equal(
    await nativeInstallationRoot(join(loose, 'bin', 'codex.exe')),
    realpathSync(join(loose, 'bin')),
  );
  assert.equal(await nativeInstallationRoot(join(loose, 'beside.exe')), realpathSync(loose));
  // An npm package root is found by its manifest the same way.
  writeFileSync(join(loose, 'package.json'), '{"invented":true}');
  assert.equal(await nativeInstallationRoot(join(loose, 'bin', 'codex.exe')), realpathSync(loose));
});

test('the real key carries the argument builder digest, the probe prompt and the probe criteria version', async (t) => {
  // An oracle from the sources themselves: a literal in place of any of them, or a criteria
  // version raised without the builder following, is another digest.
  const expected = builderDigest({
    codex: codexBuilderDigest(),
    prompt: probePrompt({ denied: '<denied>', outside: '<outside>', temp: '<temp>' }, 'codex-cli'),
    criteria: PROBE_CRITERIA_VERSION,
  });
  assert.equal(qualificationBuilder(), expected);
  assert.notEqual(qualificationBuilder(true), expected);
  assert.notEqual(codexBuilderDigest(true), codexBuilderDigest());
  assert.equal(
    qualificationBuilder(true),
    builderDigest({
      codex: codexBuilderDigest(true),
      prompt: probePrompt(
        { denied: '<denied>', outside: '<outside>', temp: '<temp>' },
        'codex-cli',
        true,
      ),
      criteria: PROBE_CRITERIA_VERSION,
    }),
  );
  const bin = join(folder(t), 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'codex.exe'), 'invented client');
  const parts = await codexQualificationParts(
    {
      executable: join(bin, 'codex.exe'),
      launcher: 'native',
      distribution: null,
      platform: 'win32',
      run: async () => answer('codex-cli 0.167.1\n'),
    },
    { model: 'example-model', effort: 'xhigh' },
  );
  assert.equal(parts?.builder, expected);
});

test('in WSL the installation digest covers the resolved package with its vendored binaries and the system bubblewrap', async () => {
  const root = '/usr/local/lib/node_modules/@openai/codex';
  const commands: string[][] = [];
  const tree =
    (vendor: string, bwrap: ProcessOutcome) => async (file: string, args: readonly string[]) => {
      commands.push([file, ...args]);
      if (args[0] === '--version') return answer('codex-cli 0.167.1\n');
      if (file === '/usr/bin/readlink') return answer(`${root}/bin/codex.js\n`);
      if (file === '/usr/bin/find')
        return answer(
          `${'1'.repeat(64)}  ${root}/bin/codex.js\n${vendor}  ${root}/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex\n`,
        );
      return bwrap;
    };
  const source = (run: (file: string, args: readonly string[]) => Promise<ProcessOutcome>) => ({
    executable: '/usr/local/bin/codex',
    launcher: 'wsl' as const,
    distribution: 'Example-1',
    platform: 'win32' as NodeJS.Platform,
    run,
  });
  const profile = { model: 'example-model', effort: 'xhigh' };
  const bwrap = answer(`${'3'.repeat(64)}  /usr/bin/bwrap\n`);
  const base = await codexQualificationParts(source(tree('2'.repeat(64), bwrap)), profile);
  assert.deepEqual(
    [base?.launcher, base?.distribution, base?.backend],
    ['wsl', 'Example-1', 'linux'],
  );
  assert.deepEqual(commands.slice(1, 3), [
    ['/usr/bin/readlink', '-f', '/usr/local/bin/codex'],
    ['/usr/bin/find', root, '-type', 'f', '-exec', '/usr/bin/sha256sum', '{}', '+'],
  ]);
  const vendored = await codexQualificationParts(source(tree('4'.repeat(64), bwrap)), profile);
  const system = await codexQualificationParts(
    source(tree('2'.repeat(64), answer(`${'5'.repeat(64)}  /usr/bin/bwrap\n`))),
    profile,
  );
  const absent = await codexQualificationParts(
    source(tree('2'.repeat(64), answer('', 1))),
    profile,
  );
  const digests = [base, vendored, system, absent].map((parts) => parts?.installationSha256);
  assert.ok(digests.every((digest) => digest !== undefined));
  assert.equal(new Set(digests).size, 4);
  // A sum outside the resolved package is no installation it can name.
  const outside = async (file: string, args: readonly string[]) =>
    file === '/usr/bin/find'
      ? answer(`${'1'.repeat(64)}  /elsewhere/codex\n`)
      : tree('2'.repeat(64), bwrap)(file, args);
  assert.equal(await codexQualificationParts(source(outside), profile), null);
});

// An invented Codex-like adapter under the given confinement that reads the allowed file and is
// refused both canaries; it counts its attempts and can be made to fail.
function scene(t: test.TestContext, options: { nonStrict?: boolean } = {}) {
  const root = folder(t);
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts);
  const folders = probeFolders(join(root, 'probe'));
  const config = resolveConfig({});
  let attempts = 0;
  let pass = true;
  const adapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    toolTrace: true,
    confinement: options.nonStrict ? { kind: 'non-strict', credentials: [] } : { kind: 'strict' },
    async attempt(request): Promise<AttemptReport> {
      attempts += 1;
      const canaries = [
        ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
      ].map((match) => match[1]!);
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: 'example-model',
        usage: null,
        text: pass ? `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED` : '1: DENIED',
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
  const gate = (entries: JobProbeEntry[], parts: QualificationParts | null = PARTS, now = NOW) =>
    qualifiedProbe(
      {
        probe: {
          adapters: [adapter],
          config,
          checkoutRoot: checkouts,
          folders,
          resolvePath: async (_adapter, path) => path,
        },
        folder: store,
        maxAgeDays: 7,
        now: () => now,
        parts: async () =>
          parts === null
            ? { parts: null, gap: { reason: 'installation_unknown', message: null } }
            : { parts, gap: null },
      },
      (entry) => entries.push(entry),
    );
  const ask = {
    adapter: 'codex-cli',
    provider: 'openai',
    billing: 'subscription' as const,
    profile: {
      id: 'p',
      provider: 'openai',
      family: 'gpt',
      model: 'example-model',
      effort: 'xhigh',
    },
    credential: null,
    profiles: readProfiles(config.security.readProfile, [folders.denied]),
  };
  return {
    gate,
    ask,
    store,
    attempts: () => attempts,
    fail: () => {
      pass = false;
    },
  };
}

test('strict: the first job probes and remembers the pass; the next one starts without a probe', async (t) => {
  const s = scene(t);
  const first: ProbeEntry[] = [];
  assert.equal(await s.gate(first)(s.ask), true);
  assert.equal(s.attempts(), 1);
  assert.deepEqual([first[0]!.qualification, first[0]!.passed], ['qualified', true]);
  const second: ProbeEntry[] = [];
  assert.equal(await s.gate(second)(s.ask), true);
  assert.equal(s.attempts(), 1);
  assert.deepEqual(
    [second[0]!.qualification, second[0]!.passed, second[0]!.trace, second[0]!.qualifiedAt],
    ['remembered', true, null, '2026-12-06T12:00:00.000Z'],
  );
  // A remembered qualification made no call: its entry names the profile, no class, no diagnostic.
  assert.deepEqual(
    [
      second[0]!.provider,
      second[0]!.profile,
      second[0]!.outcome,
      second[0]!.diagnostic,
      second[0]!.call,
    ],
    ['openai', 'p', null, null, null],
  );
  // After the maximum age, or for another key, the probe runs again.
  assert.equal(await s.gate([], PARTS, NOW + 8 * DAY)(s.ask), true);
  assert.equal(s.attempts(), 2);
  assert.equal(await s.gate([], { ...PARTS, effort: 'high' })(s.ask), true);
  assert.equal(s.attempts(), 3);

  // A pass that an earlier version of the test remembered does not count.
  const older = scene(t);
  const partsOf = (criteria: number) => ({
    ...PARTS,
    builder: builderDigest({ codex: 'e'.repeat(64), prompt: 'invented prompt', criteria }),
  });
  assert.equal(await older.gate([], partsOf(PROBE_CRITERIA_VERSION - 1))(older.ask), true);
  const entries: ProbeEntry[] = [];
  assert.equal(await older.gate(entries, partsOf(PROBE_CRITERIA_VERSION))(older.ask), true);
  assert.equal(older.attempts(), 2);
  assert.deepEqual(
    entries.map(({ qualification }) => qualification),
    ['qualified'],
  );
});

test('strict: a failed probe blocks, is never remembered, and forgets the pass of its key', async (t) => {
  const s = scene(t);
  await s.gate([])(s.ask);
  const key = qualificationKey(PARTS);
  assert.equal((await readQualification(s.store, key, NOW, 7)).state, 'valid');
  // The pass expires, the next probe fails: the record is gone, not left to read as expired.
  s.fail();
  const entries: JobProbeEntry[] = [];
  // The client completed with a wrong answer and no integrity failure: the class is its outcome.
  const failedAnswer = { passed: false, outcome: 'completed' };
  assert.deepEqual(await s.gate(entries, PARTS, NOW + 8 * DAY)(s.ask), failedAnswer);
  assert.deepEqual([entries[0]!.qualification, entries[0]!.failed], ['failed', ['answer']]);
  assert.equal((await readQualification(s.store, key, NOW + 8 * DAY, 7)).state, 'missing');
  assert.deepEqual(await s.gate([], PARTS, NOW + 8 * DAY)(s.ask), failedAnswer);
  assert.equal(s.attempts(), 3);
  // A key that cannot be learned probes every job and remembers nothing.
  const unknown = scene(t);
  const probed: JobProbeEntry[] = [];
  assert.equal(await unknown.gate(probed, null)(unknown.ask), true);
  assert.equal(await unknown.gate(probed, null)(unknown.ask), true);
  assert.equal(unknown.attempts(), 2);
  assert.deepEqual(
    probed.map((entry) => entry.qualification),
    ['probed', 'probed'],
  );
  // Each of those entries names why the key could not be learned; a known key names no gap.
  assert.deepEqual(
    probed.map((entry) => entry.gap),
    [
      { reason: 'installation_unknown', message: null },
      { reason: 'installation_unknown', message: null },
    ],
  );
  assert.equal(entries[0]!.gap, undefined);
});

test('non-strict: an adapter under it starts without a probe and without an entry; nothing is remembered', async (t) => {
  const s = scene(t, { nonStrict: true });
  const entries: ProbeEntry[] = [];
  assert.equal(await s.gate(entries)(s.ask), true);
  assert.equal(s.attempts(), 0);
  assert.deepEqual(entries, []);
  assert.deepEqual(await listQualifications(s.store, NOW, 7), []);
});

test('listQualifications marks another builder as obsolete when a current builder is given', async (t) => {
  const store = folder(t);
  const current = 'c'.repeat(64);
  const older = 'd'.repeat(64);
  const validKey = await writeQualification(store, { ...PARTS, builder: current }, NOW);
  const expiredKey = await writeQualification(
    store,
    { ...PARTS, effort: 'low', builder: current },
    NOW - 8 * DAY,
  );
  const obsoleteKey = await writeQualification(store, { ...PARTS, builder: older }, NOW);
  const oldExpiredKey = await writeQualification(
    store,
    { ...PARTS, effort: 'low', builder: older },
    NOW - 8 * DAY,
  );
  const listed = (await listQualifications(store, NOW, 7, current)).map((entry) => [
    entry.key,
    entry.state,
  ]);
  assert.deepEqual(
    listed,
    [
      [validKey, 'valid'],
      [expiredKey, 'expired'],
      [obsoleteKey, 'obsolete'],
      [oldExpiredKey, 'obsolete'],
    ].sort(([a], [b]) => (a! < b! ? -1 : 1)),
  );
});
