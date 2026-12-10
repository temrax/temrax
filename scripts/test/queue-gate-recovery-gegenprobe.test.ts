// Counter-test of the recovery class of the queue gate wrapper, version 3
// (scripts/queue-gate/v3/recovery.ts), with an independently written oracle. The oracle comes from
// the design section alone: docs/design/queue-gate.md, "The way back with a working wrapper and a
// broken gate" under "Binding to the active rule entry", and "Version 3" under "The wrapper,
// version 2". The implementation under test was not read. Git is an invented history held in
// memory (commits with their parents and files, and trees for the group commit X); the wrapper is a
// small invented launcher read by a stand-in module reader. Nothing here runs a program, writes a
// file or uses the network.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { launcherGraph, type ModuleReader } from '../queue-gate/v3/imports.ts';
import { parseExactJson } from '../queue-gate/v3/json.ts';
import {
  judgeOf,
  LOCAL_LAUNCHER_FILES,
  precedingOf,
  type Judge,
  type Preceding,
  type RecoveryReason,
  type RecoverySources,
} from '../queue-gate/v3/recovery.ts';
import { checkWorkflow, REQUIRED_PATH } from '../queue-gate/v3/workflow.ts';
import { CONFIG_PATH, PIN_PATH, pinOf } from '../queue-gate/v3/would-run.ts';

// ---- The invented repository -------------------------------------------------------------------

const PINNED_GATE = 'scripts/pinned-gate.ts';
const PINNED_REVIEW = 'scripts/pinned-review.ts';
const CHECKED_GH = 'scripts/checked-gh.ts';
/** The three local launcher files, as the design names them. */
const LOCAL = [PINNED_GATE, PINNED_REVIEW, CHECKED_GH];

const LAUNCHER = 'scripts/queue-gate/v9/main.ts';
const STEPS = 'scripts/queue-gate/v9/steps.ts';
const TEXT = 'scripts/queue-gate/v9/text.ts';
/** The wrapper's files: the launcher the required file starts and every file of its graph. */
const WRAPPER = [LAUNCHER, STEPS, TEXT];
/** A file of the launcher's folder that no file of the graph imports: not a wrapper file. */
const UNUSED = 'scripts/queue-gate/v9/unused.ts';

const ALL_REASONS: readonly RecoveryReason[] = [
  'subject_unreadable',
  'no_preceding_state',
  'pin_not_preceding',
  'config_not_preceding',
  'launcher_not_preceding',
  'wrapper_unreadable',
  'required_file_changed',
  'wrapper_changed',
];

interface Pin {
  readonly tag: string;
  readonly commit: string;
}
const PIN_1: Pin = { tag: 'pin-1', commit: '1'.repeat(40) };
const PIN_2: Pin = { tag: 'pin-2', commit: '2'.repeat(40) };
const PIN_3: Pin = { tag: 'pin-3', commit: '3'.repeat(40) };
const PIN_7: Pin = { tag: 'pin-7', commit: '7'.repeat(40) };

/** A pin record; `compact` writes the same record on one line and without the final newline. */
function pinRecord(pin: Pin, form: 'indented' | 'compact' = 'indented'): string {
  const record = { schemaVersion: 1, tag: pin.tag, commit: pin.commit };
  return form === 'indented' ? `${JSON.stringify(record, null, 2)}\n` : JSON.stringify(record);
}

function configFile(revision: number): string {
  const config = {
    schemaVersion: 3,
    delivery: { stages: [{ component: 'queue-gate', stage: 'observing' }] },
    revision,
  };
  return `${JSON.stringify(config, null, 2)}\n`;
}

function localFile(path: string, revision: number): string {
  return `// ${path}, revision ${revision}\nexport const revision = ${revision};\n`;
}

/** A required file in the accepted form whose one launcher step starts `launcher`. */
function requiredFile(launcher = LAUNCHER, runner = 'ubuntu-24.04'): string {
  const workflow = {
    name: 'queue-gate',
    on: { pull_request: {}, merge_group: {} },
    permissions: {},
    jobs: {
      'queue-gate': {
        'runs-on': runner,
        permissions: { contents: 'read' },
        steps: [{ uses: `actions/checkout@${'a'.repeat(40)}` }, { run: `node ${launcher}` }],
      },
    },
  };
  return `# prettier-ignore\n${JSON.stringify(workflow, null, 2)}\n`;
}

/** Stand-in module reader: one static import per line, `import … from '<x>';` or `import '<x>';`. */
const IMPORT_LINE = /^import (?:[^']+ from )?'([^']*)';$/u;
const readModule: ModuleReader = (text) => ({
  parses: true,
  specifiers: text
    .split('\n')
    .map((line) => IMPORT_LINE.exec(line.replace(/\r$/u, ''))?.[1])
    .filter((specifier): specifier is string => specifier !== undefined),
});

// ---- The invented history ----------------------------------------------------------------------

type Files = ReadonlyMap<string, Uint8Array>;
/** A change of files: a text for a file written whole, null for a file removed. */
type Change = Readonly<Record<string, string | null>>;

interface Commit {
  readonly parents: readonly string[];
  readonly files: Files;
}

interface History {
  readonly commits: Map<string, Commit>;
  readonly trees: Map<string, Files>;
}

function newHistory(): History {
  return { commits: new Map(), trees: new Map() };
}

/** An object id of 40 hex digits made from a short label. */
function oid(label: string): string {
  const hex = Buffer.from(label, 'utf8').toString('hex');
  assert.ok(hex.length <= 40, label);
  return hex.padStart(40, '0');
}

function filesAt(history: History, id: string): Files {
  const files = history.commits.get(id)?.files ?? history.trees.get(id);
  if (files === undefined) throw new Error(`no commit or tree ${id}`);
  return files;
}

function textAt(history: History, id: string, path: string): string {
  const bytes = filesAt(history, id).get(path);
  assert.ok(bytes !== undefined, `${path} at ${id}`);
  return Buffer.from(bytes).toString('utf8');
}

function withChange(files: Files, change: Change): Files {
  const next = new Map(files);
  for (const [path, text] of Object.entries(change))
    if (text === null) next.delete(path);
    else next.set(path, Buffer.from(text, 'utf8'));
  return next;
}

function commit(history: History, label: string, parents: readonly string[], files: Files): string {
  const id = oid(label);
  assert.ok(!history.commits.has(id), label);
  history.commits.set(id, { parents, files });
  return id;
}

function child(history: History, label: string, parent: string, change: Change): string {
  return commit(history, label, [parent], withChange(filesAt(history, parent), change));
}

/** A tree for X, with an id of its own. */
function tree(history: History, files: Files): string {
  const id = oid(`tree-${history.trees.size + 1}`);
  history.trees.set(id, files);
  return id;
}

/** B and its first parents, B first. */
function firstParentChain(history: History, from: string): string[] {
  const chain: string[] = [];
  for (
    let id: string | undefined = from;
    id !== undefined;
    id = history.commits.get(id)?.parents[0]
  )
    chain.push(id);
  return chain;
}

/** What a logged judgement touched: the properties of the sources, and every call. */
interface Log {
  readonly touched: Set<PropertyKey>;
  readonly firstParent: string[];
  readonly blob: { readonly treeish: string; readonly path: string }[];
  readonly modules: string[];
}

function newLog(): Log {
  return { touched: new Set(), firstParent: [], blob: [], modules: [] };
}

/** Sources over the history. Every blob is a new copy, so only bytes compare, never identity. */
function sourcesOf(history: History, log?: Log): RecoverySources {
  const sources: RecoverySources = {
    firstParent(commitId) {
      log?.firstParent.push(commitId);
      const found = history.commits.get(commitId);
      if (found === undefined) throw new Error(`firstParent of ${commitId}, which is no commit`);
      return found.parents[0] ?? null;
    },
    blob(treeish, path) {
      log?.blob.push({ treeish, path });
      const bytes = filesAt(history, treeish).get(path);
      return bytes === undefined ? null : Uint8Array.from(bytes);
    },
    readModule: (moduleText) => {
      log?.modules.push(moduleText);
      return readModule(moduleText);
    },
  };
  if (log === undefined) return sources;
  return new Proxy(sources, {
    get(target, key, receiver) {
      log.touched.add(key);
      return Reflect.get(target, key, receiver) as unknown;
    },
    has(target, key) {
      log.touched.add(key);
      return Reflect.has(target, key);
    },
  });
}

// ---- The raise ---------------------------------------------------------------------------------

const START: Change = {
  [PIN_PATH]: pinRecord(PIN_1),
  [CONFIG_PATH]: configFile(1),
  [PINNED_GATE]: localFile(PINNED_GATE, 1),
  [PINNED_REVIEW]: localFile(PINNED_REVIEW, 1),
  [CHECKED_GH]: localFile(CHECKED_GH, 1),
  [REQUIRED_PATH]: requiredFile(),
  [LAUNCHER]:
    "import { env } from 'node:process';\nimport { steps } from './steps.ts';\n\nexport const main = [env, steps];\n",
  [STEPS]: "import { text } from './text.ts';\n\nexport const steps = [text];\n",
  [TEXT]: "export const text = 'revision 1';\n",
  [UNUSED]: 'export const unused = 1;\n',
  'README.md': 'The invented repository.\n',
};

/** The multi-file raise: the pin record, the configuration and a local launcher file together. */
const RAISE: Change = {
  [PIN_PATH]: pinRecord(PIN_2),
  [CONFIG_PATH]: configFile(2),
  [PINNED_GATE]: localFile(PINNED_GATE, 2),
};

/** The commits after the raise; the first changes a wrapper file and the required file, too. */
function afterRaise(index: number): Change {
  return index === 1
    ? {
        'README.md': 'After the raise.\n',
        [TEXT]: "export const text = 'revision 2';\n",
        [REQUIRED_PATH]: requiredFile(LAUNCHER, 'ubuntu-24.04-arm'),
      }
    : { [`docs/note-${index}.md`]: `Note ${index}.\n` };
}

interface Raised {
  readonly history: History;
  /** B. */
  readonly base: string;
  /** The raise: the commit the design calls C, when P names a pin other than B's. */
  readonly raise: string;
  /** The raise's first parent: the commit the design calls P. */
  readonly state: string;
}

/**
 * root, then `before` (P), then the raise (C), then `after` commits; B is the last. `last` is added
 * to B's own change.
 */
function raised(
  options: {
    readonly after?: number;
    readonly last?: Change;
    readonly start?: Change;
    readonly raise?: Change;
  } = {},
): Raised {
  const { after = 2, last = {}, start = START, raise: raiseChange = RAISE } = options;
  const history = newHistory();
  const root = commit(history, 'root', [], withChange(new Map(), start));
  const state = child(history, 'before', root, { 'README.md': 'Before the raise.\n' });
  const raise = child(
    history,
    'raise',
    state,
    after === 0 ? { ...raiseChange, ...last } : raiseChange,
  );
  let base = raise;
  for (let index = 1; index <= after; index += 1)
    base = child(history, `after-${index}`, base, {
      ...afterRaise(index),
      ...(index === after ? last : {}),
    });
  return { history, base, raise, state };
}

function expectedOf(s: Raised, pin: Pin = PIN_1): Preceding {
  return { changed: s.raise, state: s.state, pin };
}

/** The pin record, the configuration and the three local launcher files. */
const RETURNED = [PIN_PATH, CONFIG_PATH, ...LOCAL];

/** X as a tree: B's files with `paths` at `from`'s bytes (absent where `from` has none), then `change`. */
function returned(
  history: History,
  base: string,
  from: string,
  paths: readonly string[] = RETURNED,
  change: Change = {},
): string {
  const files = new Map(filesAt(history, base));
  const before = filesAt(history, from);
  for (const path of paths) {
    const bytes = before.get(path);
    if (bytes === undefined) files.delete(path);
    else files.set(path, bytes);
  }
  return tree(history, withChange(files, change));
}

/** The multi-file repair of a raise: B with the files of the class back at P's bytes, then `change`. */
function repair(s: Raised, change: Change = {}, paths: readonly string[] = RETURNED): string {
  return returned(s.history, s.base, s.state, paths, change);
}

function precedingJudge(preceding: Preceding): Judge {
  return { kind: 'preceding', preceding };
}

/**
 * B's pin judges, and the reason of the broken condition is among the reasons. Where X breaks more
 * than one condition, `reason` lists them, and the reason of any one of them suffices: the design
 * has the summary name the first condition that failed, not every one.
 */
function assertBase(
  judge: Judge,
  reason: RecoveryReason | readonly RecoveryReason[],
  what: string,
): void {
  assert.equal(judge.kind, 'base', `${what}: ${JSON.stringify(judge)}`);
  if (judge.kind !== 'base') return;
  assert.ok(judge.reasons.length > 0, `${what}: no reason`);
  for (const named of judge.reasons) assert.ok(ALL_REASONS.includes(named), `${what}: ${named}`);
  const broken: readonly RecoveryReason[] = typeof reason === 'string' ? [reason] : reason;
  assert.ok(
    broken.some((each) => judge.reasons.includes(each)),
    `${what}: none of [${broken.join(', ')}] in [${judge.reasons.join(', ')}]`,
  );
}

// ---- The fixtures ------------------------------------------------------------------------------

test('fixtures: the local launcher files are the three the design names; the invented wrapper reads whole', () => {
  assert.deepEqual([...LOCAL_LAUNCHER_FILES].sort(), [...LOCAL].sort());
  for (const runner of ['ubuntu-24.04', 'ubuntu-24.04-arm'])
    assert.deepEqual(checkWorkflow(Buffer.from(requiredFile(LAUNCHER, runner))), {
      reasons: [],
      launcher: LAUNCHER,
    });
  const s = raised();
  const graph = launcherGraph(
    LAUNCHER,
    (path) => filesAt(s.history, s.base).get(path) ?? null,
    readModule,
    true,
  );
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), [...WRAPPER].sort());
  // Two forms of one pin record name the same pin in other bytes.
  assert.deepEqual(pinOf(parseExactJson(pinRecord(PIN_1))), PIN_1);
  assert.deepEqual(pinOf(parseExactJson(pinRecord(PIN_1, 'compact'))), PIN_1);
  assert.notEqual(pinRecord(PIN_1), pinRecord(PIN_1, 'compact'));
});

// ---- 1. The multi-file repair --------------------------------------------------------------------

test('repair: X returns the pin record, the configuration and the launcher file the raise changed together; the preceding pin judges', () => {
  // The walk starts at B itself (no commit after the raise) and crosses one, two or five first parents.
  for (const after of [0, 1, 2, 5]) {
    const s = raised({ after });
    assert.deepEqual(precedingOf(s.base, sourcesOf(s.history)), expectedOf(s), `after ${after}`);
    assert.deepEqual(
      judgeOf(s.base, repair(s), sourcesOf(s.history)),
      precedingJudge(expectedOf(s)),
      `after ${after}`,
    );
  }
});

test('repair: X may be the group commit on B as well as the merged tree', () => {
  const s = raised();
  const group = commit(s.history, 'group', [s.base], filesAt(s.history, repair(s)));
  assert.deepEqual(judgeOf(s.base, group, sourcesOf(s.history)), precedingJudge(expectedOf(s)));
});

test('repair: of two raises the newest is C; a return to the state before the older one is no member', () => {
  const history = newHistory();
  const root = commit(history, 'root', [], withChange(new Map(), START));
  const first = child(history, 'raise-1', root, RAISE);
  const between = child(history, 'between', first, { 'README.md': 'Between the raises.\n' });
  const second = child(history, 'raise-2', between, {
    [PIN_PATH]: pinRecord(PIN_3),
    [CONFIG_PATH]: configFile(3),
    [CHECKED_GH]: localFile(CHECKED_GH, 3),
  });
  const base = child(history, 'after', second, { 'docs/after.md': 'After.\n' });
  const expected: Preceding = { changed: second, state: between, pin: PIN_2 };
  assert.deepEqual(precedingOf(base, sourcesOf(history)), expected);
  assert.deepEqual(
    judgeOf(base, returned(history, base, between), sourcesOf(history)),
    precedingJudge(expected),
  );
  const older = judgeOf(base, returned(history, base, root), sourcesOf(history));
  for (const reason of [
    'pin_not_preceding',
    'config_not_preceding',
    'launcher_not_preceding',
  ] as const)
    assertBase(older, reason, 'back before the older raise');
});

test('repair: P may be a commit without parents; the walk found C before it reached one', () => {
  const history = newHistory();
  const root = commit(history, 'root', [], withChange(new Map(), START));
  const base = child(history, 'raise', root, RAISE);
  const expected: Preceding = { changed: base, state: root, pin: PIN_1 };
  assert.deepEqual(precedingOf(base, sourcesOf(history)), expected);
  assert.deepEqual(
    judgeOf(base, returned(history, base, root), sourcesOf(history)),
    precedingJudge(expected),
  );
});

test('repair: the class judges no content itself; other files of X, outside the wrapper graph too, change nothing', () => {
  const s = raised();
  const mixed = repair(s, {
    'README.md': 'A mixed change.\n',
    'docs/new.md': 'New content.\n',
    'packages/cli/src/new.ts': 'export const added = true;\n',
    [UNUSED]: 'export const unused = 2;\n',
    'scripts/queue-gate/v9/added.ts': 'export const added = 1;\n',
  });
  assert.deepEqual(judgeOf(s.base, mixed, sourcesOf(s.history)), precedingJudge(expectedOf(s)));
});

// ---- 2. Without a good preceding pin -------------------------------------------------------------

test('no preceding state: the pin record never changed, so the walk reaches a commit without parents', () => {
  const history = newHistory();
  const root = commit(history, 'root', [], withChange(new Map(), START));
  // The configuration and a local launcher file change; the pin record does not.
  const middle = child(history, 'middle', root, {
    [CONFIG_PATH]: configFile(2),
    [PINNED_GATE]: localFile(PINNED_GATE, 2),
  });
  const base = child(history, 'base', middle, { 'README.md': 'Base.\n' });
  assert.equal(precedingOf(base, sourcesOf(history)), null);
  assert.equal(precedingOf(root, sourcesOf(history)), null);
  // An X that keeps B's pin record breaks the pin condition as well: either reason suffices.
  for (const x of [tree(history, filesAt(history, base)), returned(history, base, root)])
    assertBase(
      judgeOf(base, x, sourcesOf(history)),
      ['no_preceding_state', 'pin_not_preceding'],
      'never changed, X keeps the pin record',
    );
  // An X that writes another pin record, or B's pin in other bytes, has only the missing state against it.
  for (const record of [pinRecord(PIN_3), pinRecord(PIN_1, 'compact')])
    assertBase(
      judgeOf(
        base,
        returned(history, base, root, RETURNED, { [PIN_PATH]: record }),
        sourcesOf(history),
      ),
      'no_preceding_state',
      `never changed, X writes ${JSON.stringify(record)}`,
    );
});

test("no preceding state: P's pin record names no pin", () => {
  for (const [what, record] of [
    ['absent', null],
    ['without a commit', `${JSON.stringify({ schemaVersion: 1, tag: 'pin-1' }, null, 2)}\n`],
    ['not JSON', 'pin-1\n'],
  ] as const) {
    const s = raised({ start: { ...START, [PIN_PATH]: record } });
    assert.equal(precedingOf(s.base, sourcesOf(s.history)), null, what);
    assertBase(
      judgeOf(s.base, repair(s), sourcesOf(s.history)),
      'no_preceding_state',
      `P's pin record ${what}`,
    );
  }
});

test("no preceding state: P's pin record names the same pin as B's, though an older raise exists", () => {
  const s = raised();
  // B only writes the raised record in other bytes: B is C, the raise is P, and both name pin-2.
  const base = child(s.history, 'reformat', s.base, { [PIN_PATH]: pinRecord(PIN_2, 'compact') });
  assert.equal(precedingOf(base, sourcesOf(s.history)), null);
  for (const [what, from] of [
    ["the reformat's first parent", s.base],
    ['the state before the older raise', s.state],
  ] as const)
    assertBase(
      judgeOf(base, returned(s.history, base, from), sourcesOf(s.history)),
      'no_preceding_state',
      what,
    );
  // Its twin without the reformat: the older raise is C.
  assert.deepEqual(precedingOf(s.base, sourcesOf(s.history)), expectedOf(s));
});

// ---- 3. A twin for every condition of the class --------------------------------------------------

test('twin: X returns only some of the three files the raise changed; a file not returned is named', () => {
  const s = raised();
  const three = [
    [PIN_PATH, 'pin_not_preceding'],
    [CONFIG_PATH, 'config_not_preceding'],
    [PINNED_GATE, 'launcher_not_preceding'],
  ] as const;
  // Every proper subset, the empty one (X is B's tree) included; all three is the repair above.
  for (let mask = 0; mask < 7; mask += 1) {
    const paths: string[] = three
      .filter((_, bit) => (mask & (1 << bit)) !== 0)
      .map(([path]) => path);
    const judge = judgeOf(s.base, repair(s, {}, paths), sourcesOf(s.history));
    const broken = three.filter(([path]) => !paths.includes(path)).map(([, reason]) => reason);
    assertBase(judge, broken, `returned [${paths.join(', ')}]`);
  }
});

test("twin: a local launcher file at X differs from P's by any byte, or is absent where P holds it", () => {
  const s = raised();
  for (const path of LOCAL) {
    const atState = textAt(s.history, s.state, path);
    for (const [what, change] of [
      ['changed', { [path]: `${atState}// changed\n` }],
      ['with CRLF', { [path]: atState.replaceAll('\n', '\r\n') }],
      ['absent', { [path]: null }],
    ] as const)
      assertBase(
        judgeOf(s.base, repair(s, change), sourcesOf(s.history)),
        'launcher_not_preceding',
        `${path} ${what}`,
      );
  }
});

test("twin: the configuration at X differs from P's by any byte, or is absent where P holds it", () => {
  const s = raised();
  const atState = textAt(s.history, s.state, CONFIG_PATH);
  for (const [what, record] of [
    ['one more newline', `${atState}\n`],
    ['with CRLF', atState.replaceAll('\n', '\r\n')],
    ['another revision', configFile(3)],
    ['absent', null],
  ] as const)
    assertBase(
      judgeOf(s.base, repair(s, { [CONFIG_PATH]: record }), sourcesOf(s.history)),
      'config_not_preceding',
      what,
    );
});

test("twin: the pin record at X names P's pin in other bytes, or another pin, or is absent", () => {
  const s = raised();
  for (const record of [
    pinRecord(PIN_1, 'compact'),
    pinRecord(PIN_1).trimEnd(),
    `${pinRecord(PIN_1)}\n`,
  ]) {
    // The same tag and the same commit, in other bytes.
    assert.deepEqual(pinOf(parseExactJson(record)), PIN_1);
    assertBase(
      judgeOf(s.base, repair(s, { [PIN_PATH]: record }), sourcesOf(s.history)),
      'pin_not_preceding',
      JSON.stringify(record),
    );
  }
  for (const record of [pinRecord(PIN_2), pinRecord(PIN_3), null])
    assertBase(
      judgeOf(s.base, repair(s, { [PIN_PATH]: record }), sourcesOf(s.history)),
      'pin_not_preceding',
      JSON.stringify(record),
    );
});

test("twin: the required file at X differs from B's: P's own, one byte more, another launcher, or absent", () => {
  const s = raised();
  const atBase = textAt(s.history, s.base, REQUIRED_PATH);
  const atState = textAt(s.history, s.state, REQUIRED_PATH);
  assert.notEqual(atState, atBase);
  for (const [what, record] of [
    ["P's required file", atState],
    ['one more newline', `${atBase}\n`],
    ['another launcher', requiredFile('scripts/queue-gate/v8/main.ts', 'ubuntu-24.04-arm')],
    ['absent', null],
  ] as const)
    assertBase(
      judgeOf(s.base, repair(s, { [REQUIRED_PATH]: record }), sourcesOf(s.history)),
      'required_file_changed',
      what,
    );
});

test("twin: a wrapper file at X differs from B's: changed, absent, or back at P's bytes", () => {
  const s = raised();
  for (const path of WRAPPER) {
    const atBase = textAt(s.history, s.base, path);
    for (const [what, change] of [
      ['changed', { [path]: `${atBase}// changed\n` }],
      ['absent', { [path]: null }],
    ] as const)
      assertBase(
        judgeOf(s.base, repair(s, change), sourcesOf(s.history)),
        'wrapper_changed',
        `${path} ${what}`,
      );
  }
  // The wrapper's files compare with B's, not P's: the text module changed after the raise.
  const atState = textAt(s.history, s.state, TEXT);
  assert.notEqual(atState, textAt(s.history, s.base, TEXT));
  assertBase(
    judgeOf(s.base, repair(s, { [TEXT]: atState }), sourcesOf(s.history)),
    'wrapper_changed',
    "the text module at P's bytes",
  );
});

test("twin: B's wrapper does not read whole at B", () => {
  const variants: readonly (readonly [string, Change])[] = [
    ['an imported file absent', { [TEXT]: null }],
    [
      'an import in a refused form',
      { [STEPS]: "import { shared } from '../shared.ts';\n\nexport const steps = [shared];\n" },
    ],
    ['the launcher absent', { [LAUNCHER]: null }],
    [
      'the required file starting an absent launcher',
      { [REQUIRED_PATH]: requiredFile('scripts/queue-gate/v8/main.ts') },
    ],
    ['the required file absent', { [REQUIRED_PATH]: null }],
    [
      'the required file not in the accepted form',
      { [REQUIRED_PATH]: requiredFile().slice('# prettier-ignore\n'.length) },
    ],
  ];
  for (const [what, last] of variants) {
    const s = raised({ last });
    // The preceding state is found as before; X equals B in the required file and the wrapper's
    // files that exist. Only the wrapper fails.
    assert.deepEqual(precedingOf(s.base, sourcesOf(s.history)), expectedOf(s), what);
    assertBase(judgeOf(s.base, repair(s), sourcesOf(s.history)), 'wrapper_unreadable', what);
  }
});

test('twin: an X that could not be read is no member', () => {
  const s = raised();
  assertBase(judgeOf(s.base, null, sourcesOf(s.history)), 'subject_unreadable', 'X unreadable');
});

// ---- 4. Nothing but Git data decides -------------------------------------------------------------

test('Git data only: the same history and X give the same judge, read through firstParent and blob', () => {
  const s = raised();
  const member = repair(s);
  const other = repair(s, { [CONFIG_PATH]: configFile(9) });
  const shared = sourcesOf(s.history);
  for (const x of [member, other, null]) {
    const first = judgeOf(s.base, x, shared);
    assert.deepEqual(judgeOf(s.base, x, shared), first, String(x));
    assert.deepEqual(judgeOf(s.base, x, sourcesOf(s.history)), first, String(x));
  }
  const chain = firstParentChain(s.history, s.base);
  const wrapperTexts = WRAPPER.map((path) => textAt(s.history, s.base, path));
  for (const x of [member, other]) {
    const log = newLog();
    judgeOf(s.base, x, sourcesOf(s.history, log));
    precedingOf(s.base, sourcesOf(s.history, log));
    const touched = [...log.touched].filter(
      (key) => typeof key !== 'string' || !['firstParent', 'blob', 'readModule'].includes(key),
    );
    assert.deepEqual(touched, []);
    for (const id of log.firstParent) assert.ok(chain.includes(id), `firstParent of ${id}`);
    for (const { treeish, path } of log.blob)
      assert.ok(chain.includes(treeish) || treeish === x, `blob ${path} at ${treeish}`);
    // The module reader sees only the wrapper's files, as B holds them.
    for (const moduleText of log.modules) assert.ok(wrapperTexts.includes(moduleText), moduleText);
    assert.ok(
      log.blob.some(({ treeish }) => treeish === x),
      'X is read',
    );
  }
});

test('Git data only: a file absent at both P and X counts as equal, for a local launcher file and the configuration', () => {
  // The raise adds `scripts/pinned-review.ts` and the configuration, which P does not hold.
  const s = raised({
    start: { ...START, [PINNED_REVIEW]: null, [CONFIG_PATH]: null },
    raise: { ...RAISE, [PINNED_REVIEW]: localFile(PINNED_REVIEW, 2) },
  });
  const x = repair(s);
  assert.equal(filesAt(s.history, x).has(PINNED_REVIEW), false);
  assert.equal(filesAt(s.history, x).has(CONFIG_PATH), false);
  assert.deepEqual(judgeOf(s.base, x, sourcesOf(s.history)), precedingJudge(expectedOf(s)));
  // Its twins: X keeps a file the raise added.
  assertBase(
    judgeOf(
      s.base,
      repair(s, { [PINNED_REVIEW]: textAt(s.history, s.base, PINNED_REVIEW) }),
      sourcesOf(s.history),
    ),
    'launcher_not_preceding',
    'X keeps the added launcher file',
  );
  assertBase(
    judgeOf(
      s.base,
      repair(s, { [CONFIG_PATH]: textAt(s.history, s.base, CONFIG_PATH) }),
      sourcesOf(s.history),
    ),
    'config_not_preceding',
    'X keeps the added configuration',
  );
});

// ---- 5. Which first parent counts ----------------------------------------------------------------

test('first parent: a second parent holding another pin record changes nothing', () => {
  const build = (withSide: boolean) => {
    const history = newHistory();
    const root = commit(history, 'root', [], withChange(new Map(), START));
    const state = child(history, 'before', root, { 'README.md': 'Before the raise.\n' });
    const raise = child(history, 'raise', state, RAISE);
    const side = child(history, 'side', state, {
      [PIN_PATH]: pinRecord(PIN_7),
      [CONFIG_PATH]: configFile(7),
      [CHECKED_GH]: localFile(CHECKED_GH, 7),
    });
    const base = commit(
      history,
      'merge',
      withSide ? [raise, side] : [raise],
      withChange(filesAt(history, raise), { 'README.md': 'Merged.\n' }),
    );
    return { history, base, raise, state, side };
  };
  const merged = build(true);
  const single = build(false);
  const expected = expectedOf(merged);
  assert.deepEqual(precedingOf(merged.base, sourcesOf(merged.history)), expected);
  const judge = judgeOf(merged.base, repair(merged), sourcesOf(merged.history));
  assert.deepEqual(judge, precedingJudge(expected));
  assert.deepEqual(judgeOf(single.base, repair(single), sourcesOf(single.history)), judge);
  // The side's pin record, configuration and launcher file are no preceding state.
  const toSide = returned(merged.history, merged.base, merged.side);
  assertBase(
    judgeOf(merged.base, toSide, sourcesOf(merged.history)),
    'pin_not_preceding',
    "back at the second parent's state",
  );
  const log = newLog();
  judgeOf(merged.base, repair(merged), sourcesOf(merged.history, log));
  assert.ok(!log.firstParent.includes(merged.side), 'firstParent of the second parent');
  assert.ok(
    log.blob.every(({ treeish }) => treeish !== merged.side),
    'blob at the second parent',
  );
});

test('first parent: when a merge brings the raise, the order of its parents decides C', () => {
  const history = newHistory();
  const root = commit(history, 'root', [], withChange(new Map(), START));
  const state = child(history, 'before', root, { 'README.md': 'Before the raise.\n' });
  const side = child(history, 'side', state, RAISE);
  // Its first parent holds pin-1: the merge itself is C, and that first parent is P.
  const merge = commit(history, 'merge', [state, side], filesAt(history, side));
  const atMerge: Preceding = { changed: merge, state, pin: PIN_1 };
  assert.deepEqual(precedingOf(merge, sourcesOf(history)), atMerge);
  assert.deepEqual(
    judgeOf(merge, returned(history, merge, state), sourcesOf(history)),
    precedingJudge(atMerge),
  );
  // The same parents swapped: the merge equals its first parent, so the side's commit is C.
  const swapped = commit(history, 'swapped', [side, state], filesAt(history, side));
  const atSide: Preceding = { changed: side, state, pin: PIN_1 };
  assert.deepEqual(precedingOf(swapped, sourcesOf(history)), atSide);
  assert.deepEqual(
    judgeOf(swapped, returned(history, swapped, state), sourcesOf(history)),
    precedingJudge(atSide),
  );
});
