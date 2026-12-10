// Counter-test of the deny-path rule of the Codex CLI adapter: before it starts its client, the
// adapter checks every path of the deny list in use. When one does not exist on the host as the
// attempt starts, the attempt is refused before any launch (`invalid_response` with the detail
// `DENY_PATH_MISSING`); when all exist, the client's permission profile denies exactly those paths
// in deny-list order. The oracle here was written from the rule's text alone, without reading the
// adapter's check or its own tests: it walks each path down from the test's temporary folder, one
// name at a time, with `lstatSync` and `readdirSync`, and the permission argument is read with a
// parser of its own. Seeded draws plant trees of folders, files, missing leaves, missing branches
// and paths below a regular file, and draw deny lists from them.
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { DENY_PATH_MISSING, ProviderRegistry, runJob } from '../src/index.ts';
import type {
  AttemptReport,
  AttemptRequest,
  CodexConfinement,
  ProcessCommand,
  ProcessOutcome,
  ProfileProbe,
  ReadProfiles,
} from '../src/index.ts';
import {
  codexStream,
  EXECUTABLE,
  fixtureCodexProvider,
  launcher,
  openaiPrimary,
  ran,
  readLast,
  WORKDIR,
} from './support/fixtures.ts';
import { context, job } from './support/jobs.ts';
import { checkoutRoot, releaseFor } from './support/view.ts';

// ---- The test's own folder ----

function ownFolder(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-deny-gegenprobe-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// ---- A seeded generator (mulberry32), so every draw repeats exactly ----

interface Random {
  below(bound: number): number;
  pick<T>(items: readonly T[]): T;
  shuffled<T>(items: readonly T[]): T[];
}

function seeded(seed: number): Random {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = state;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  const below = (bound: number) => Math.floor(next() * bound);
  return {
    below,
    pick<T>(items: readonly T[]): T {
      const item = items[below(items.length)];
      if (item === undefined) throw new Error('pick from an empty list');
      return item;
    },
    shuffled<T>(items: readonly T[]): T[] {
      const copy = [...items];
      for (let index = copy.length - 1; index > 0; index -= 1) {
        const other = below(index + 1);
        const held = copy[index]!;
        copy[index] = copy[other]!;
        copy[other] = held;
      }
      return copy;
    },
  };
}

const SEEDS: readonly number[] = [1, 7, 42, 2026, 90210];
const LISTS_PER_SEED = 6;

// ---- Planted trees ----

type Kind = 'folder' | 'file' | 'missing leaf' | 'missing branch' | 'below a file';
const EXISTING: readonly Kind[] = ['folder', 'file'];
const MISSING: readonly Kind[] = ['missing leaf', 'missing branch', 'below a file'];

interface Entry {
  readonly path: string;
  readonly kind: Kind;
}

// Name parts with a space, dots and a letter outside ASCII; a serial number keeps every name
// unique, also on a file system that ignores case.
const FRAGMENTS: readonly string[] = [
  'conf',
  'key store',
  'auth.json',
  'notes.d',
  'x',
  `${String.fromCharCode(0xe4)}pfel`,
  'deep_name-1',
];

function plantTree(random: Random, base: string): Entry[] {
  mkdirSync(base);
  let serial = 0;
  const name = () => `${random.pick(FRAGMENTS)}-${(serial += 1)}`;
  const names = (count: number) => Array.from({ length: count }, name);
  const folders = [base];
  const files: string[] = [];
  const entries: Entry[] = [{ path: base, kind: 'folder' }];
  for (let index = 0, count = 2 + random.below(6); index < count; index += 1) {
    const path = join(random.pick(folders), name());
    mkdirSync(path);
    folders.push(path);
    entries.push({ path, kind: 'folder' });
  }
  for (let index = 0, count = 1 + random.below(5); index < count; index += 1) {
    const path = join(random.pick(folders), name());
    writeFileSync(path, 'invented\n');
    files.push(path);
    entries.push({ path, kind: 'file' });
  }
  for (let index = 0, count = 1 + random.below(4); index < count; index += 1)
    entries.push({ path: join(random.pick(folders), name()), kind: 'missing leaf' });
  for (let index = 0, count = 1 + random.below(4); index < count; index += 1)
    entries.push({
      path: join(random.pick(folders), ...names(2 + random.below(3))),
      kind: 'missing branch',
    });
  for (let index = 0, count = 1 + random.below(3); index < count; index += 1)
    entries.push({
      path: join(random.pick(files), ...names(1 + random.below(2))),
      kind: 'below a file',
    });
  return entries;
}

type Mode = 'mixed' | 'existing only' | 'missing only';
const MODES: readonly Mode[] = ['mixed', 'existing only', 'missing only'];

// A deny list of distinct entries in random order; a mixed list may be empty.
function draw(random: Random, entries: readonly Entry[], mode: Mode): Entry[] {
  const pool = entries.filter(
    (entry) => mode === 'mixed' || EXISTING.includes(entry.kind) === (mode === 'existing only'),
  );
  const order = random.shuffled(pool);
  const least = mode === 'mixed' ? 0 : 1;
  return order.slice(0, least + random.below(order.length - least + 1));
}

// ---- The oracle ----

// Whether a path below `root` names something on the host: every step down must be a folder that
// lists the next name.
function presentOnHost(root: string, path: string): boolean {
  const rest = relative(root, path);
  assert.ok(!rest.startsWith('..') && !isAbsolute(rest), `${path} lies below the test folder`);
  let current = root;
  for (const segment of rest === '' ? [] : rest.split(sep)) {
    if (!lstatSync(current).isDirectory()) return false;
    if (!readdirSync(current).includes(segment)) return false;
    current = join(current, segment);
  }
  return true;
}

// The attempt runs only when every path of the list in use names something on the host.
function allPresent(root: string, deny: readonly string[]): boolean {
  return deny.every((path) => presentOnHost(root, path));
}

// The oracle agrees with how the tree was planted.
function checkOracle(root: string, entries: readonly Entry[]): void {
  for (const entry of entries)
    assert.equal(
      presentOnHost(root, entry.path),
      EXISTING.includes(entry.kind),
      `oracle on ${entry.kind} ${relative(root, entry.path)}`,
    );
}

// ---- A parser of the permission argument (TOML inline tables, keys as JSON strings) ----

type TomlValue =
  | { readonly kind: 'table'; readonly entries: readonly (readonly [string, TomlValue])[] }
  | { readonly kind: 'array'; readonly items: readonly TomlValue[] }
  | { readonly kind: 'string'; readonly text: string }
  | { readonly kind: 'scalar'; readonly text: string };

function parseToml(source: string): TomlValue {
  let at = 0;
  const fail = (what: string): never => {
    throw new Error(`permission text: ${what} at ${at}: ${source.slice(at, at + 32)}`);
  };
  const space = () => {
    while (source[at] === ' ' || source[at] === '\t') at += 1;
  };
  const expect = (char: string) => {
    space();
    if (source[at] !== char) fail(`expected ${char}`);
    at += 1;
  };
  const quoted = (): string => {
    let end = at + 1;
    while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
    if (end >= source.length) fail('an unterminated string');
    const text: unknown = JSON.parse(source.slice(at, end + 1));
    at = end + 1;
    return typeof text === 'string' ? text : fail('a string');
  };
  const key = (): string => {
    space();
    if (source[at] === '"') return quoted();
    const bare = /^[A-Za-z0-9_.-]+/u.exec(source.slice(at));
    if (!bare) return fail('a key');
    at += bare[0].length;
    return bare[0];
  };
  const table = (): TomlValue => {
    expect('{');
    const entries: (readonly [string, TomlValue])[] = [];
    space();
    if (source[at] === '}') {
      at += 1;
      return { kind: 'table', entries };
    }
    for (;;) {
      const name = key();
      if (entries.some(([seen]) => seen === name)) fail(`a second key ${JSON.stringify(name)}`);
      expect('=');
      entries.push([name, value()]);
      space();
      if (source[at] === ',') {
        at += 1;
        continue;
      }
      expect('}');
      return { kind: 'table', entries };
    }
  };
  const array = (): TomlValue => {
    expect('[');
    const items: TomlValue[] = [];
    space();
    if (source[at] === ']') {
      at += 1;
      return { kind: 'array', items };
    }
    for (;;) {
      items.push(value());
      space();
      if (source[at] === ',') {
        at += 1;
        continue;
      }
      expect(']');
      return { kind: 'array', items };
    }
  };
  const value = (): TomlValue => {
    space();
    if (source[at] === '{') return table();
    if (source[at] === '[') return array();
    if (source[at] === '"') return { kind: 'string', text: quoted() };
    const scalar = /^(?:true|false|[+-]?[0-9][0-9_]*)/u.exec(source.slice(at));
    if (!scalar) return fail('a value');
    at += scalar[0].length;
    return { kind: 'scalar', text: scalar[0] };
  };
  const result = value();
  space();
  if (at !== source.length) fail('trailing text');
  return result;
}

// Every key set to "deny" at any depth, in document order, except the name patterns (`**/...`).
function denyKeys(value: TomlValue): string[] {
  if (value.kind === 'array') return value.items.flatMap(denyKeys);
  if (value.kind !== 'table') return [];
  return value.entries.flatMap(([name, inner]) =>
    inner.kind === 'string' && inner.text === 'deny' && !name.startsWith('**/')
      ? [name]
      : denyKeys(inner),
  );
}

type Profile = 'temrax_review' | 'temrax_read_only';

// The host deny paths the `exec` launch hands the client in its permission profile.
function clientDeny(command: ProcessCommand, profile: Profile): string[] {
  assert.equal(command.args[0], 'exec');
  const prefix = `permissions.${profile}=`;
  const values = command.args.filter(
    (value, index) => command.args[index - 1] === '-c' && value.startsWith(prefix),
  );
  assert.equal(values.length, 1, `one ${prefix} argument`);
  const parsed = parseToml(values[0]!.slice(prefix.length));
  assert.equal(parsed.kind, 'table');
  return denyKeys(parsed);
}

// ---- The adapter under test ----

const answers = (): ProcessOutcome[] => [
  ran('Logged in using ChatGPT'),
  ran(codexStream('success')),
];

function codexAdapter(queue: ProcessOutcome[], confinement?: CodexConfinement) {
  const h = launcher(queue);
  const adapter = fixtureCodexProvider({
    executable: EXECUTABLE,
    environment: { PATH: '/usr/bin' },
    launch: h.launch,
    modelEvidence: async () => ({
      model: openaiPrimary.model,
      effort: openaiPrimary.effort,
      commands: readLast(h.commands),
    }),
    ...(confinement ? { confinement } : {}),
  });
  return { adapter, commands: h.commands };
}

// One attempt whose strict read profile denies `deny`.
function attemptRequest(deny: readonly string[]): AttemptRequest {
  const release = releaseFor(WORKDIR);
  const codex = release.profiles.codex;
  assert.ok(codex, 'the standard profile has a Codex part');
  return {
    operation: 'review',
    model: openaiPrimary.model,
    effort: openaiPrimary.effort,
    prompt: 'Review the change.',
    credential: null,
    release: { ...release, profiles: { ...release.profiles, codex: { ...codex, deny } } },
  };
}

// A refusal before any launch: no command reached the launcher, not even the login check.
function checkRefused(
  report: AttemptReport,
  commands: readonly ProcessCommand[],
  label: string,
): void {
  assert.equal(report.outcome, 'invalid_response', `${label}: outcome`);
  assert.equal(report.detail, DENY_PATH_MISSING, `${label}: detail`);
  assert.equal(commands.length, 0, `${label}: commands launched`);
  assert.ok(!Object.hasOwn(report, 'denyLeftOut'), `${label}: no denyLeftOut key`);
}

// A run: the login check and the `exec` launch, whose profile denies exactly `deny`, in order,
// none of it missing on the host.
function checkRan(
  root: string,
  report: AttemptReport,
  commands: readonly ProcessCommand[],
  profile: Profile,
  deny: readonly string[],
  label: string,
): void {
  assert.equal(report.outcome, 'completed', `${label}: outcome`);
  assert.equal(commands.length, 2, `${label}: commands launched`);
  const handed = clientDeny(commands[1]!, profile);
  assert.deepEqual(handed, deny, `${label}: deny entries handed to the client`);
  for (const path of handed)
    assert.ok(presentOnHost(root, path), `${label}: ${path} handed to the client but missing`);
  assert.ok(!Object.hasOwn(report, 'denyLeftOut'), `${label}: no denyLeftOut key`);
}

const shown = (root: string, paths: readonly string[]) =>
  JSON.stringify(paths.map((path) => relative(root, path)));

// ---- The cases ----

test('Gegenprobe, deny paths, strict: seeded lists run with exactly their paths when all exist and are refused before any launch otherwise', async (t) => {
  const root = ownFolder(t);
  let refused = 0;
  let mixedRefused = 0;
  let run = 0;
  for (const seed of SEEDS) {
    const random = seeded(seed);
    const entries = plantTree(random, join(root, `seed-${seed}`));
    checkOracle(root, entries);
    for (let index = 0; index < LISTS_PER_SEED; index += 1) {
      const deny = draw(random, entries, MODES[index % MODES.length]!).map((entry) => entry.path);
      const confinement: CodexConfinement | undefined =
        random.below(2) === 0 ? undefined : { kind: 'strict' };
      const runs = allPresent(root, deny);
      const label = `seed ${seed}, list ${index} ${shown(root, deny)}`;
      const h = codexAdapter(answers(), confinement);
      const report = await h.adapter.attempt(attemptRequest(deny));
      if (runs) {
        run += 1;
        checkRan(root, report, h.commands, 'temrax_review', deny, label);
      } else {
        refused += 1;
        if (deny.some((path) => presentOnHost(root, path))) mixedRefused += 1;
        checkRefused(report, h.commands, label);
      }
    }
  }
  assert.ok(run >= SEEDS.length && refused >= SEEDS.length, `run ${run}, refused ${refused}`);
  assert.ok(mixedRefused > 0, 'a refused list that also holds existing paths');
});

test('Gegenprobe, deny paths, non-strict: the credentials decide alike, and the strict deny list neither refuses nor reaches the client', async (t) => {
  const root = ownFolder(t);
  let refused = 0;
  let run = 0;
  for (const seed of SEEDS) {
    const random = seeded(seed * 31 + 5);
    const base = join(root, `seed-${seed}`);
    const entries = plantTree(random, base);
    checkOracle(root, entries);
    for (let index = 0; index < LISTS_PER_SEED; index += 1) {
      const credentials = draw(random, entries, MODES[index % MODES.length]!).map(
        (entry) => entry.path,
      );
      const strictOnly = random.shuffled([
        ...[1, 2, 3].map((part) => join(base, `strict-only-${index}-${part}`, 'leaf')),
        ...entries.map((entry) => entry.path).filter((path) => !credentials.includes(path)),
      ]);
      assert.ok(!allPresent(root, strictOnly), 'the strict list holds missing paths');
      const label = `seed ${seed}, list ${index} ${shown(root, credentials)}`;
      const h = codexAdapter(answers(), { kind: 'non-strict', credentials });
      const report = await h.adapter.attempt(attemptRequest(strictOnly));
      if (allPresent(root, credentials)) {
        run += 1;
        checkRan(root, report, h.commands, 'temrax_read_only', credentials, label);
      } else {
        refused += 1;
        checkRefused(report, h.commands, label);
      }
      for (const command of h.commands)
        for (const arg of command.args)
          for (const path of strictOnly)
            assert.ok(
              !arg.includes(JSON.stringify(path)) && !arg.includes(`${path}"`) && arg !== path,
              `${label}: strict deny path ${relative(root, path)} reached the client`,
            );
    }
  }
  assert.ok(run >= SEEDS.length && refused >= SEEDS.length, `run ${run}, refused ${refused}`);
});

const CONFINEMENTS: readonly {
  readonly name: string;
  readonly profile: Profile;
  readonly confine: (deny: readonly string[]) => CodexConfinement | undefined;
  readonly strictDeny: (deny: readonly string[]) => readonly string[];
}[] = [
  {
    name: 'strict',
    profile: 'temrax_review',
    confine: () => undefined,
    strictDeny: (deny) => deny,
  },
  {
    name: 'non-strict',
    profile: 'temrax_read_only',
    confine: (deny) => ({ kind: 'non-strict', credentials: deny }),
    strictDeny: () => [],
  },
];

test('Gegenprobe, deny paths: each kind of missing path refuses on its own, at any place in the list', async (t) => {
  const root = ownFolder(t);
  for (const confinement of CONFINEMENTS) {
    const random = seeded(confinement.name.length * 101);
    const entries = plantTree(random, join(root, confinement.name));
    checkOracle(root, entries);
    const present = entries.filter((entry) => EXISTING.includes(entry.kind));
    for (const kind of MISSING)
      for (const missing of entries.filter((entry) => entry.kind === kind)) {
        const others = random.shuffled(present).slice(0, 1 + random.below(present.length));
        const place = random.below(others.length + 1);
        const deny = [
          ...others.slice(0, place).map((entry) => entry.path),
          missing.path,
          ...others.slice(place).map((entry) => entry.path),
        ];
        const label = `${confinement.name}, ${kind} at ${place} ${shown(root, deny)}`;
        assert.equal(allPresent(root, deny), false, `${label}: oracle`);
        const h = codexAdapter(answers(), confinement.confine(deny));
        checkRefused(
          await h.adapter.attempt(attemptRequest(confinement.strictDeny(deny))),
          h.commands,
          label,
        );
      }
  }
});

test('Gegenprobe, deny paths: existence is judged at each attempt start, so a path created between two attempts lets the second run and a path removed refuses it', async (t) => {
  const root = ownFolder(t);
  for (const confinement of CONFINEMENTS) {
    const base = join(root, confinement.name);
    mkdirSync(base);
    const stable = join(base, 'stable');
    mkdirSync(stable);
    const gone = join(base, 'gone.txt');
    writeFileSync(gone, 'invented\n');
    const later = join(base, 'later.txt');
    const laterBranch = join(base, 'later-folder', 'inner');

    // Created between the attempts: the first is refused, the second runs.
    const created = [stable, later, laterBranch];
    const grows = codexAdapter(answers(), confinement.confine(created));
    const growing = attemptRequest(confinement.strictDeny(created));
    assert.equal(allPresent(root, created), false);
    checkRefused(await grows.adapter.attempt(growing), grows.commands, `${confinement.name} first`);
    writeFileSync(later, 'invented\n');
    mkdirSync(laterBranch, { recursive: true });
    assert.equal(allPresent(root, created), true);
    checkRan(
      root,
      await grows.adapter.attempt(growing),
      grows.commands,
      confinement.profile,
      created,
      `${confinement.name} second`,
    );

    // Removed between the attempts: the first runs, the second is refused.
    const removed = [gone, stable];
    const shrinks = codexAdapter(answers(), confinement.confine(removed));
    const shrinking = attemptRequest(confinement.strictDeny(removed));
    assert.equal(allPresent(root, removed), true);
    checkRan(
      root,
      await shrinks.adapter.attempt(shrinking),
      shrinks.commands,
      confinement.profile,
      removed,
      `${confinement.name} before removal`,
    );
    rmSync(gone);
    assert.equal(allPresent(root, removed), false);
    const after = await shrinks.adapter.attempt(shrinking);
    assert.equal(after.outcome, 'invalid_response', `${confinement.name} after removal`);
    assert.equal(after.detail, DENY_PATH_MISSING, `${confinement.name} after removal`);
    assert.equal(shrinks.commands.length, 2, `${confinement.name}: no launch after removal`);
  }
});

test('Gegenprobe, deny paths, job API: a missing host deny path blocks the job before any launch, its twin finishes, and the probe sees the full list', async (t) => {
  const root = ownFolder(t);
  const folder = join(root, 'folder');
  mkdirSync(folder);
  const file = join(folder, 'file.txt');
  writeFileSync(file, 'invented\n');
  const missingLeaf = join(root, 'missing');
  const missingBranch = join(root, 'absent', 'below');
  const belowFile = join(file, 'below');

  for (const hostDeny of [
    [folder, missingLeaf, file],
    [file, missingBranch],
    [belowFile, folder],
    [file, folder],
  ]) {
    const runs = allPresent(root, hostDeny);
    const label = shown(root, hostDeny);
    const h = launcher(answers());
    const adapter = fixtureCodexProvider({
      executable: EXECUTABLE,
      environment: { PATH: '/usr/bin' },
      launch: h.launch,
      modelEvidence: async () => ({
        model: openaiPrimary.model,
        effort: openaiPrimary.effort,
        commands: readLast(h.commands),
      }),
    });
    const probed: ReadProfiles[] = [];
    const probe: ProfileProbe = async ({ profiles }) => {
      probed.push(profiles);
      return true;
    };
    const outcome = await runJob(
      job({ operation: 'review', configuredRoute: 'subscription-only' }),
      context(new ProviderRegistry([adapter]), {
        cli: { checkoutRoot: checkoutRoot(), probe, hostDeny },
      }),
    );
    assert.ok(!Object.hasOwn(outcome, 'denyLeftOut'), `${label}: no denyLeftOut key`);
    assert.equal(probed.length, 1, label);
    assert.deepEqual(probed[0]!.codex?.deny, hostDeny, `${label}: the probe sees the full list`);
    if (runs) {
      assert.equal(outcome.result.status, 'finished', label);
      assert.equal(h.commands.length, 2, label);
      assert.deepEqual(clientDeny(h.commands[1]!, 'temrax_review'), hostDeny, label);
    } else {
      assert.equal(outcome.result.status, 'blocked', label);
      assert.equal(h.commands.length, 0, `${label}: commands launched`);
    }
  }
});
