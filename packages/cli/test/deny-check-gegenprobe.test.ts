// Counter-test of the deny check a job runs before it may start the Codex CLI. Each named deny
// path is judged in order: an omissible path whose own entry is missing (a link counts as an
// entry, also when its target is missing) is left out; otherwise a path whose target is missing,
// with links followed, is missing, omissible or not; every other path is kept. On the native host
// a path is missing only when the host has no such file or folder at an absolute path; any other
// path is never missing. Every look-up runs under the job's deadline and abort signal: a stop
// before a look-up starts none, a look-up still open at a stop is given up, and the call rejects
// with the reason of the stop.
//
// The oracle here was written from the rule's text alone, without reading the check, its host
// look-ups or their own tests: it walks each path down from the test's temporary folder one name
// at a time with `lstatSync` and `readdirSync`, and follows every link it meets by reading it with
// `readlinkSync`. Seeded draws plant trees of folders, files, missing leaves, missing branches,
// paths below a file, links to folders, files and missing targets, links to links and paths below
// links, and draw named lists with random roles from them. Look-ups of the test's own, answering
// from a table or holding their answer, check the deadline and the abort.
import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate as yieldTurn, setTimeout as delay } from 'node:timers/promises';
import { PathResolutionStopped } from '@temrax/router';
import type { PathControls } from '@temrax/router';
import { checkDeny, denyCheckCause, hostDenyLookups } from '../src/job-run.ts';
import type { DenyLookups, DenyRole, NamedDeny } from '../src/job-run.ts';

// ---- The test's own folder ----

function ownFolder(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-deny-check-gegenprobe-')));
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
const LISTS_PER_SEED = 8;
// A deadline no test reaches.
const FAR = 60_000;

const ROLES: readonly DenyRole[] = [
  'repository',
  'key-file',
  'probe-folder',
  'config-folder',
  'configured',
  'credential',
];

// ---- The rule, judged per entry in order ----

// Whether the host shows a path: its own entry when `followLast` is not set, else where it leads
// with every link followed.
type Shows = (path: string, followLast: boolean) => boolean;

interface Split {
  readonly kept: readonly string[];
  readonly leftOut: readonly DenyRole[];
  readonly missing: readonly DenyRole[];
}

function expected(named: readonly NamedDeny[], shows: Shows): Split {
  const kept: string[] = [];
  const leftOut: DenyRole[] = [];
  const missing: DenyRole[] = [];
  for (const deny of named)
    if (deny.omissible && !shows(deny.path, false)) leftOut.push(deny.role);
    else if (!shows(deny.path, true)) missing.push(deny.role);
    else kept.push(deny.path);
  return { kept, leftOut, missing };
}

const splitOf = (result: Split): Split => ({
  kept: result.kept,
  leftOut: result.leftOut,
  missing: result.missing,
});

// ---- The oracle of the native host ----

// Where a path below the test folder leads: the real folder or file it reaches, walked one name at
// a time from the test folder, or `null` when a step finds nothing. A link met on the way is
// followed by reading it; the last name is followed only when `followLast` is set.
function walk(root: string, path: string, followLast: boolean, hops = 0): string | null {
  const rest = relative(root, path);
  assert.ok(
    rest === '' || (rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)),
    `${path} lies below the test folder`,
  );
  const names = rest === '' ? [] : rest.split(sep);
  let current = root;
  for (const [index, name] of names.entries()) {
    if (!lstatSync(current).isDirectory()) return null;
    if (!readdirSync(current).includes(name)) return null;
    const next = join(current, name);
    if (lstatSync(next).isSymbolicLink() && (followLast || index < names.length - 1)) {
      assert.ok(hops < 32, `a chain of links ends at ${path}`);
      const text = readlinkSync(next);
      const reached = walk(root, isAbsolute(text) ? text : join(current, text), true, hops + 1);
      if (reached === null) return null;
      current = reached;
    } else current = next;
  }
  return current;
}

// The native host never shows a path missing that is not absolute.
const onHost =
  (root: string): Shows =>
  (path, followLast) =>
    !isAbsolute(path) || walk(root, path, followLast) !== null;

// ---- Planted trees ----

type Kind =
  | 'folder'
  | 'file'
  | 'missing leaf'
  | 'missing branch'
  | 'below a file'
  | 'link to a folder'
  | 'link to a file'
  | 'link to nothing'
  | 'below a link';
const LINK_KINDS: readonly Kind[] = ['link to a folder', 'link to a file', 'link to nothing'];

interface Reach {
  readonly real: string;
  readonly folder: boolean;
}

interface Planted {
  readonly path: string;
  readonly kind: Kind;
  /** Whether the path's own entry is there. */
  readonly entry: boolean;
  /** The real folder or file the path leads to with links followed; `null` when nothing. */
  readonly reach: Reach | null;
}

// Name parts with a space, dots and a letter outside ASCII; a serial number keeps every name
// unique, also on a file system that ignores case.
const FRAGMENTS: readonly string[] = [
  'conf',
  'with space',
  'notes.d',
  'x',
  `${String.fromCharCode(0xe4)}pfel`,
  'deep_name-1',
  'v1.2',
];

function hasCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

// A link at `path` to `target`. A host without the right to make symbolic links gets a junction
// instead. A junction leads only to a folder (one aimed at a file reads as missing on Windows),
// so on such a host a link to a file is not made and this answers false.
function makeLink(target: string, path: string, reach: Reach | null): boolean {
  try {
    symlinkSync(target, path, reach?.folder === true ? 'dir' : 'file');
    return true;
  } catch (error) {
    if (!hasCode(error, 'EPERM')) throw error;
  }
  if (reach !== null && !reach.folder) return false;
  symlinkSync(target, path, 'junction');
  return true;
}

const linkKind = (reach: Reach | null): Kind =>
  reach === null ? 'link to nothing' : reach.folder ? 'link to a folder' : 'link to a file';

function plantTree(random: Random, base: string): Planted[] {
  mkdirSync(base);
  let serial = 0;
  const name = () => `${random.pick(FRAGMENTS)}-${(serial += 1)}`;
  const names = (count: number) => Array.from({ length: count }, name);
  const folders = [base];
  const files: string[] = [];
  const planted: Planted[] = [
    { path: base, kind: 'folder', entry: true, reach: { real: base, folder: true } },
  ];
  const nowhere = (path: string, kind: Kind) => {
    planted.push({ path, kind, entry: false, reach: null });
  };
  for (let index = 0, count = 2 + random.below(6); index < count; index += 1) {
    const path = join(random.pick(folders), name());
    mkdirSync(path);
    folders.push(path);
    planted.push({ path, kind: 'folder', entry: true, reach: { real: path, folder: true } });
  }
  for (let index = 0, count = 1 + random.below(5); index < count; index += 1) {
    const path = join(random.pick(folders), name());
    writeFileSync(path, 'invented\n');
    files.push(path);
    planted.push({ path, kind: 'file', entry: true, reach: { real: path, folder: false } });
  }
  for (let index = 0, count = 1 + random.below(3); index < count; index += 1)
    nowhere(join(random.pick(folders), name()), 'missing leaf');
  for (let index = 0, count = 1 + random.below(3); index < count; index += 1)
    nowhere(join(random.pick(folders), ...names(2 + random.below(2))), 'missing branch');
  for (let index = 0, count = 1 + random.below(2); index < count; index += 1)
    nowhere(join(random.pick(files), ...names(1 + random.below(2))), 'below a file');
  // Links in real folders, each to an entry planted before it, links included; the target is
  // written absolute or relative to the link's folder.
  for (let index = 0, count = 4 + random.below(6); index < count; index += 1) {
    const aim = random.pick(planted);
    const path = join(random.pick(folders), name());
    const text = random.below(2) === 0 ? aim.path : relative(dirname(path), aim.path) || '.';
    if (makeLink(text, path, aim.reach))
      planted.push({ path, kind: linkKind(aim.reach), entry: true, reach: aim.reach });
  }
  // Paths below links: a name the folder the link leads to holds, or names nothing holds.
  const links = planted.filter((entry) => LINK_KINDS.includes(entry.kind));
  for (
    let index = 0, count = links.length === 0 ? 0 : 2 + random.below(4);
    index < count;
    index += 1
  ) {
    const via = random.pick(links);
    const real = via.reach?.folder === true ? via.reach.real : null;
    const held = planted.filter(
      (entry) => entry.kind !== 'below a link' && dirname(entry.path) === real,
    );
    if (held.length > 0 && random.below(3) !== 0) {
      const child = random.pick(held);
      planted.push({
        path: join(via.path, basename(child.path)),
        kind: 'below a link',
        entry: child.entry,
        reach: child.reach,
      });
    } else nowhere(join(via.path, ...names(1 + random.below(2))), 'below a link');
  }
  return planted;
}

// The oracle agrees with how the tree was planted.
function checkOracle(root: string, planted: readonly Planted[]): void {
  for (const entry of planted) {
    const label = `oracle on ${entry.kind} ${relative(root, entry.path)}`;
    assert.equal(walk(root, entry.path, false) !== null, entry.entry, `${label}: own entry`);
    assert.equal(walk(root, entry.path, true), entry.reach?.real ?? null, `${label}: target`);
  }
}

function drawNamed(random: Random, planted: readonly Planted[]): NamedDeny[] {
  const order = random.shuffled(planted);
  return order.slice(0, random.below(Math.min(order.length, 14) + 1)).map((entry) => ({
    path: entry.path,
    role: random.pick(ROLES),
    omissible: random.below(2) === 0,
  }));
}

const shown = (root: string, named: readonly NamedDeny[]) =>
  JSON.stringify(
    named.map(
      (deny) => `${relative(root, deny.path)} ${deny.role}${deny.omissible ? ' omissible' : ''}`,
    ),
  );

// ---- Look-ups of the test's own ----

type State = 'present' | 'dangling' | 'absent';
const STATES: readonly State[] = ['present', 'dangling', 'absent'];

// A present path shows its entry and its target, a dangling one its entry only, an absent one
// neither.
const inTable =
  (states: ReadonlyMap<string, State>): Shows =>
  (path, followLast) => {
    const state = states.get(path);
    assert.ok(state !== undefined, `${path} is in the table`);
    return followLast ? state === 'present' : state !== 'absent';
  };

interface Asked {
  readonly path: string;
  readonly lookup: 'target' | 'entry';
  readonly at: number;
  readonly aborted: boolean;
}

interface FakeOptions {
  readonly signal?: AbortSignal;
  readonly hold?: (ask: Asked) => Promise<unknown> | undefined;
}

// Each look-up records when it was asked and whether the signal was aborted by then, waits on
// `hold` when that gives a promise, and answers from the table.
function fakeLookups(states: ReadonlyMap<string, State>, options: FakeOptions = {}) {
  const asked: Asked[] = [];
  const lookup =
    (kind: 'target' | 'entry') =>
    async (path: string): Promise<boolean> => {
      const ask: Asked = {
        path,
        lookup: kind,
        at: Date.now(),
        aborted: options.signal?.aborted === true,
      };
      asked.push(ask);
      const state = states.get(path);
      if (state === undefined) throw new Error(`a look-up asked about ${path}, not in the list`);
      const held = options.hold?.(ask);
      if (held !== undefined) await held;
      return kind === 'target' ? state !== 'present' : state === 'absent';
    };
  const lookups: DenyLookups = { target: lookup('target'), entry: lookup('entry') };
  return { lookups, asked };
}

interface FakeList {
  readonly named: NamedDeny[];
  readonly states: Map<string, State>;
}

// A list of invented paths below the test folder, never made, each with a state in the table;
// with `repeats`, an entry may name a path of an earlier entry again.
function fakeList(
  random: Random,
  root: string,
  label: string,
  count: number,
  repeats: boolean,
): FakeList {
  const named: NamedDeny[] = [];
  const states = new Map<string, State>();
  for (let index = 0; index < count; index += 1) {
    const again = repeats && named.length > 0 && random.below(3) === 0;
    const path = again ? random.pick(named).path : join(root, 'not-made', `${label}-${index}`);
    if (!states.has(path)) states.set(path, random.pick(STATES));
    named.push({ path, role: random.pick(ROLES), omissible: random.below(2) === 0 });
  }
  return { named, states };
}

const NEVER = new Promise<void>(() => {});
// Waits until the clock reads `at`; never with a negative delay, which Node warns about.
const until = (at: number) => delay(Math.max(at - Date.now(), 0));
// How much earlier than the deadline a rejection may come, for the clock's granularity.
const EARLY = 20;
// How much later than the deadline a look-up may be recorded as asked, for the clock read between
// the check's own test of the deadline and the look-up's record.
const CLOCK = 5;

type Settled =
  | { readonly ok: true; readonly value: unknown; readonly at: number }
  | { readonly ok: false; readonly error: unknown; readonly at: number };

async function settle(call: Promise<unknown>): Promise<Settled> {
  try {
    const value = await call;
    return { ok: true, value, at: Date.now() };
  } catch (error) {
    return { ok: false, error, at: Date.now() };
  }
}

function checkStopped(settled: Settled, reason: 'deadline' | 'aborted', label: string): void {
  if (settled.ok) assert.fail(`${label}: the call resolved with ${JSON.stringify(settled.value)}`);
  const { error } = settled;
  assert.ok(error instanceof PathResolutionStopped, `${label}: rejected with ${String(error)}`);
  assert.equal(error.reason, reason, `${label}: reason`);
  assert.equal(denyCheckCause(error), `deny_check_${reason}`, `${label}: cause`);
}

const askedText = (root: string, asks: readonly Asked[]) =>
  asks.map((ask) => `${ask.lookup} ${relative(root, ask.path)}`);

// ---- The cases on the native host ----

test('Gegenprobe, deny check, native host: seeded lists split into kept, left out and missing as the oracle walks the planted paths', async (t) => {
  const root = ownFolder(t);
  const lookups = hostDenyLookups('native');
  const planted = new Set<Kind>();
  const drawn = new Set<string>();
  for (const seed of SEEDS) {
    const random = seeded(seed);
    const entries = plantTree(random, join(root, `seed-${seed}`));
    checkOracle(root, entries);
    const kindOf = new Map(entries.map((entry) => [entry.path, entry.kind]));
    for (const entry of entries) planted.add(entry.kind);
    for (let index = 0; index < LISTS_PER_SEED; index += 1) {
      const named = drawNamed(random, entries);
      const label = `seed ${seed}, list ${index} ${shown(root, named)}`;
      const result = await checkDeny(named, { deadline: Date.now() + FAR }, lookups);
      assert.deepEqual(splitOf(result), expected(named, onHost(root)), label);
      for (const deny of named)
        drawn.add(`${kindOf.get(deny.path)}, ${deny.omissible ? 'omissible' : 'not omissible'}`);
    }
  }
  // Every kind was planted (a link to a file only where the host can make one) and drawn both
  // omissible and not.
  for (const kind of [
    'folder',
    'file',
    'missing leaf',
    'missing branch',
    'below a file',
    'link to a folder',
    'link to nothing',
    'below a link',
  ] as const)
    assert.ok(planted.has(kind), `a planted ${kind}`);
  for (const kind of planted)
    for (const omissible of ['omissible', 'not omissible'])
      assert.ok(
        drawn.has(`${kind}, ${omissible}`),
        `a drawn ${kind}, ${omissible}; drawn: ${JSON.stringify([...drawn])}`,
      );
});

test('Gegenprobe, deny check, native host: both look-ups answer for every planted path as the oracle walks it', async (t) => {
  const root = ownFolder(t);
  const lookups = hostDenyLookups('native');
  for (const seed of SEEDS) {
    const entries = plantTree(seeded(seed * 13 + 1), join(root, `seed-${seed}`));
    checkOracle(root, entries);
    for (const entry of entries) {
      const label = `${entry.kind} ${relative(root, entry.path)}`;
      assert.equal(
        await lookups.entry(entry.path),
        walk(root, entry.path, false) === null,
        `${label}: the entry look-up`,
      );
      assert.equal(
        await lookups.target(entry.path),
        walk(root, entry.path, true) === null,
        `${label}: the target look-up`,
      );
    }
  }
});

test('Gegenprobe, deny check, native host: each kind of path, omissible or not, lands where the rule puts it', async (t) => {
  const root = ownFolder(t);
  const random = seeded(3);
  const folder = join(root, 'folder');
  mkdirSync(folder);
  const file = join(folder, 'file.txt');
  writeFileSync(file, 'invented\n');
  const nothing = join(root, 'nothing');
  const atFolder: Reach = { real: folder, folder: true };
  const atFile: Reach = { real: file, folder: false };
  const toFolder = join(root, 'to-folder');
  const toFile = join(root, 'to-file');
  const relativeToFile = join(root, 'relative-to-file');
  const toNothing = join(root, 'to-nothing');
  const toLinkToFolder = join(root, 'to-link-to-folder');
  const toLinkToNothing = join(root, 'to-link-to-nothing');
  assert.ok(makeLink(folder, toFolder, atFolder));
  assert.ok(makeLink(nothing, toNothing, null));
  assert.ok(makeLink(toFolder, toLinkToFolder, atFolder));
  assert.ok(makeLink(basename(toNothing), toLinkToNothing, null));
  const fileLinks =
    makeLink(file, toFile, atFile) && makeLink(join('folder', 'file.txt'), relativeToFile, atFile);
  const fileCases: Planted[] = fileLinks
    ? [
        { path: toFile, kind: 'link to a file', entry: true, reach: atFile },
        { path: relativeToFile, kind: 'link to a file', entry: true, reach: atFile },
        { path: join(toFile, 'below'), kind: 'below a link', entry: false, reach: null },
      ]
    : [];
  const cases: Planted[] = [
    { path: root, kind: 'folder', entry: true, reach: { real: root, folder: true } },
    { path: folder, kind: 'folder', entry: true, reach: atFolder },
    { path: file, kind: 'file', entry: true, reach: atFile },
    { path: join(folder, 'none'), kind: 'missing leaf', entry: false, reach: null },
    { path: join(nothing, 'deeper', 'leaf'), kind: 'missing branch', entry: false, reach: null },
    { path: join(file, 'below'), kind: 'below a file', entry: false, reach: null },
    { path: toFolder, kind: 'link to a folder', entry: true, reach: atFolder },
    { path: toLinkToFolder, kind: 'link to a folder', entry: true, reach: atFolder },
    { path: toNothing, kind: 'link to nothing', entry: true, reach: null },
    { path: toLinkToNothing, kind: 'link to nothing', entry: true, reach: null },
    { path: join(toFolder, 'file.txt'), kind: 'below a link', entry: true, reach: atFile },
    { path: join(toLinkToFolder, 'none'), kind: 'below a link', entry: false, reach: null },
    { path: join(toNothing, 'below'), kind: 'below a link', entry: false, reach: null },
    ...fileCases,
  ];
  checkOracle(root, cases);
  const lists: readonly (readonly NamedDeny[])[] = [true, false, null].map((omissible) =>
    random.shuffled(cases).map((entry) => ({
      path: entry.path,
      role: random.pick(ROLES),
      omissible: omissible ?? random.below(2) === 0,
    })),
  );
  for (const named of lists) {
    const result = await checkDeny(
      named,
      { deadline: Date.now() + FAR },
      hostDenyLookups('native'),
    );
    assert.deepEqual(splitOf(result), expected(named, onHost(root)), shown(root, named));
  }
});

test('Gegenprobe, deny check, native host: a path that is not absolute is never missing, omissible or not', async (t) => {
  const root = ownFolder(t);
  const lookups = hostDenyLookups('native');
  const stem = `${basename(root)}-not-here`;
  const others = [stem, join(stem, 'leaf'), `.${sep}${stem}`, join('..', stem, 'leaf')];
  for (const path of others)
    assert.equal(
      lstatSync(path, { throwIfNoEntry: false }),
      undefined,
      `${path} names nothing below the working folder`,
    );
  for (const path of others) {
    assert.equal(await lookups.entry(path), false, `${path}: the entry look-up`);
    assert.equal(await lookups.target(path), false, `${path}: the target look-up`);
  }
  const named: NamedDeny[] = [
    { path: root, role: 'repository', omissible: false },
    { path: join(root, 'missing'), role: 'configured', omissible: false },
    ...others.flatMap((path, index) =>
      [true, false].map((omissible) => ({ path, role: ROLES[index]!, omissible })),
    ),
  ];
  const result = await checkDeny(named, { deadline: Date.now() + FAR }, lookups);
  assert.deepEqual(splitOf(result), expected(named, onHost(root)), shown(root, named));
  assert.deepEqual(splitOf(result), {
    kept: [root, ...others.flatMap((path) => [path, path])],
    leftOut: [],
    missing: ['configured'],
  });
});

// ---- The cases with look-ups of the test's own ----

test('Gegenprobe, deny check, own look-ups: seeded tables split as the rule says, under live controls', async (t) => {
  const root = ownFolder(t);
  for (const seed of SEEDS) {
    const random = seeded(seed * 17 + 3);
    const jitter = seeded(seed + 1);
    for (let index = 0; index < LISTS_PER_SEED; index += 1) {
      const list = fakeList(random, root, `table-${seed}-${index}`, random.below(9), false);
      const controller = new AbortController();
      const controls: PathControls = {
        ...(random.below(2) === 0 ? { signal: controller.signal } : {}),
        ...(random.below(2) === 0 ? { deadline: Date.now() + FAR } : {}),
      };
      const fake = fakeLookups(list.states, {
        hold: () => (jitter.below(4) === 0 ? yieldTurn() : undefined),
      });
      const label = `seed ${seed}, list ${index} ${shown(root, list.named)} ${JSON.stringify([...list.states.values()])}`;
      const result = await checkDeny(list.named, controls, fake.lookups);
      assert.deepEqual(splitOf(result), expected(list.named, inTable(list.states)), label);
    }
  }
});

test('Gegenprobe, deny check, own look-ups: a path named more than once is judged once per entry', async (t) => {
  const root = ownFolder(t);
  let repeated = 0;
  for (const seed of SEEDS) {
    const random = seeded(seed * 7 + 2);
    for (let index = 0; index < 4; index += 1) {
      const list = fakeList(random, root, `twice-${seed}-${index}`, 2 + random.below(7), true);
      if (list.states.size < list.named.length) repeated += 1;
      const fake = fakeLookups(list.states);
      const label = `seed ${seed}, list ${index} ${shown(root, list.named)} ${JSON.stringify([...list.states.values()])}`;
      const result = await checkDeny(list.named, { deadline: Date.now() + FAR }, fake.lookups);
      assert.deepEqual(splitOf(result), expected(list.named, inTable(list.states)), label);
    }
  }
  assert.ok(repeated >= SEEDS.length, `lists with a repeated path: ${repeated}`);
});

test('Gegenprobe, deny check: a deadline already passed or a signal already aborted rejects before any look-up starts', async (t) => {
  const root = ownFolder(t);
  const random = seeded(5);
  const here = join(root, 'here');
  mkdirSync(here);
  const real: readonly NamedDeny[] = [
    { path: here, role: 'repository', omissible: false },
    { path: join(root, 'gone'), role: 'credential', omissible: true },
    { path: join(root, 'gone', 'below'), role: 'configured', omissible: false },
  ];
  const stops: readonly {
    readonly name: string;
    readonly reason: 'deadline' | 'aborted';
    readonly controls: () => PathControls;
  }[] = [
    {
      name: 'a deadline a moment ago',
      reason: 'deadline',
      controls: () => ({ deadline: Date.now() - 1 }),
    },
    { name: 'a deadline at the epoch', reason: 'deadline', controls: () => ({ deadline: 0 }) },
    {
      name: 'a passed deadline and a live signal',
      reason: 'deadline',
      controls: () => ({ deadline: Date.now() - 1, signal: new AbortController().signal }),
    },
    {
      name: 'an aborted signal',
      reason: 'aborted',
      controls: () => ({ signal: AbortSignal.abort() }),
    },
    {
      name: 'an aborted signal and a far deadline',
      reason: 'aborted',
      controls: () => ({ signal: AbortSignal.abort(), deadline: Date.now() + FAR }),
    },
  ];
  for (const [index, stop] of stops.entries()) {
    const list = fakeList(random, root, `before-${index}`, 1 + random.below(5), false);
    const fake = fakeLookups(list.states);
    const label = `${stop.name} ${shown(root, list.named)}`;
    checkStopped(
      await settle(checkDeny(list.named, stop.controls(), fake.lookups)),
      stop.reason,
      `${label}, own look-ups`,
    );
    assert.deepEqual(askedText(root, fake.asked), [], `${label}: look-ups started`);
    checkStopped(
      await settle(checkDeny(real, stop.controls(), hostDenyLookups('native'))),
      stop.reason,
      `${stop.name}, native look-ups`,
    );
  }
});

// A look-up still open at the deadline never answers, or answers long after it.
const HOLDS: readonly { readonly hold: 'never' | 'late'; readonly place: number }[] = [
  { hold: 'never', place: 0 },
  { hold: 'never', place: 2 },
  { hold: 'never', place: 3 },
  { hold: 'late', place: 0 },
  { hold: 'late', place: 2 },
  { hold: 'late', place: 3 },
];
// The deadline of tens of milliseconds, when a late look-up answers, and the bound on the time
// to the rejection, well before that answer and wide enough for a loaded CI runner.
const SOON = 50;
const LATE = 3_000;
const BOUND = 2_000;

test('Gegenprobe, deny check: a look-up still open when the deadline passes is given up, the call rejects soon after it, and no look-up starts after it', async (t) => {
  const root = ownFolder(t);
  const random = seeded(6);
  const cases = HOLDS.map(({ hold, place }) => ({
    hold,
    place,
    list: fakeList(random, root, `deadline-${hold}-${place}`, 4, false),
  }));
  await Promise.all(
    cases.map(async ({ hold, place, list }) => {
      const held = list.named[place]!.path;
      const start = Date.now();
      const deadline = start + SOON;
      const fake = fakeLookups(list.states, {
        hold: (ask) =>
          ask.path !== held ? undefined : hold === 'never' ? NEVER : until(start + LATE),
      });
      const label = `held ${hold} at ${place} ${shown(root, list.named)}`;
      const settled = await settle(checkDeny(list.named, { deadline }, fake.lookups));
      checkStopped(settled, 'deadline', label);
      assert.ok(
        fake.asked.some((ask) => ask.path === held),
        `${label}: the held look-up was asked`,
      );
      assert.ok(
        settled.at >= deadline - EARLY,
        `${label}: rejected ${deadline - settled.at} ms before the deadline`,
      );
      assert.ok(
        settled.at - start < BOUND,
        `${label}: rejected ${settled.at - start} ms after the start`,
      );
      await until(start + LATE + 150);
      assert.deepEqual(
        askedText(
          root,
          fake.asked.filter((ask) => ask.at > deadline + CLOCK),
        ),
        [],
        `${label}: look-ups started after the deadline`,
      );
    }),
  );
});

test('Gegenprobe, deny check: an abort while a look-up is open gives it up, the call rejects soon after it, and no look-up starts after it', async (t) => {
  const root = ownFolder(t);
  const random = seeded(7);
  const cases = HOLDS.map(({ hold, place }, index) => ({
    hold,
    place,
    far: index % 2 === 0,
    list: fakeList(random, root, `abort-${hold}-${place}`, 4, false),
  }));
  await Promise.all(
    cases.map(async ({ hold, place, far, list }) => {
      const held = list.named[place]!.path;
      const controller = new AbortController();
      const abort: { scheduled: boolean; at: number | null } = { scheduled: false, at: null };
      const start = Date.now();
      const fake = fakeLookups(list.states, {
        signal: controller.signal,
        hold: (ask) => {
          if (ask.path !== held) return undefined;
          if (!abort.scheduled) {
            abort.scheduled = true;
            setTimeout(() => {
              abort.at = Date.now();
              controller.abort();
            }, 30);
          }
          return hold === 'never' ? NEVER : until(start + LATE);
        },
      });
      const controls: PathControls = far
        ? { signal: controller.signal, deadline: Date.now() + FAR }
        : { signal: controller.signal };
      const label = `held ${hold} at ${place}${far ? ' with a far deadline' : ''} ${shown(root, list.named)}`;
      const settled = await settle(checkDeny(list.named, controls, fake.lookups));
      checkStopped(settled, 'aborted', label);
      assert.ok(abort.at !== null, `${label}: the held look-up was asked and the signal aborted`);
      assert.ok(settled.at >= abort.at, `${label}: rejected before the abort`);
      assert.ok(
        settled.at - start < BOUND,
        `${label}: rejected ${settled.at - start} ms after the start`,
      );
      await until(start + LATE + 150);
      assert.deepEqual(
        askedText(
          root,
          fake.asked.filter((ask) => ask.aborted),
        ),
        [],
        `${label}: look-ups started after the abort`,
      );
    }),
  );
});

test('Gegenprobe, deny check: a stop that comes while a look-up answers lets no later look-up start', async (t) => {
  const root = ownFolder(t);
  const random = seeded(8);
  const cases = [0, 1, 2].flatMap((place) =>
    (['aborted', 'deadline'] as const).map((reason) => ({
      reason,
      place,
      list: fakeList(random, root, `between-${reason}-${place}`, 4, false),
    })),
  );
  await Promise.all(
    cases.map(async ({ reason, place, list }) => {
      const held = list.named[place]!.path;
      const controller = new AbortController();
      const start = Date.now();
      const deadline = reason === 'deadline' ? start + SOON : start + FAR;
      // The abort comes inside the held look-up, which then answers at once; the deadline passes
      // while the held look-up waits, and it answers just after.
      const fake = fakeLookups(list.states, {
        signal: controller.signal,
        hold: (ask) => {
          if (ask.path !== held) return undefined;
          if (reason === 'deadline') return until(deadline + 20);
          controller.abort();
          return undefined;
        },
      });
      const label = `${reason} at ${place} ${shown(root, list.named)}`;
      const settled = await settle(
        checkDeny(list.named, { signal: controller.signal, deadline }, fake.lookups),
      );
      checkStopped(settled, reason, label);
      assert.ok(
        settled.at - start < BOUND,
        `${label}: rejected ${settled.at - start} ms after the start`,
      );
      await delay(150);
      const after = fake.asked.filter((ask) =>
        reason === 'aborted' ? ask.aborted : ask.at > deadline + CLOCK,
      );
      assert.deepEqual(askedText(root, after), [], `${label}: look-ups started after the stop`);
    }),
  );
});
