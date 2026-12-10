// The queue gate wrapper, version 3 (scripts/queue-gate/v3): the recovery class that chooses the
// judge of a group commit (recovery.ts), each condition with its twin; the multi-file repair pair in
// a whole run, with and without a good preceding pin; and the wrapper's own files. Git, programs and
// GitHub are replaced by invented answers, except where the tests read the wrapper's own files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { LAUNCHER_FILES } from '../pinned-gate.ts';
import { launcherGraph, type ModuleReader } from '../queue-gate/v3/imports.ts';
import { execute, placesOf, SELF, type WrapperSources } from '../queue-gate/v3/main.ts';
import { readModule } from '../queue-gate/v3/module.ts';
import {
  judgeOf,
  LOCAL_LAUNCHER_FILES,
  precedingOf,
  type RecoverySources,
} from '../queue-gate/v3/recovery.ts';
import { PIN_REF, QUEUE_COMMAND_PATH, type ProcessAnswer } from '../queue-gate/v3/tool.ts';
import { checkWorkflow, REQUIRED_PATH, SHADOW_PATH } from '../queue-gate/v3/workflow.ts';
import { CONFIG_PATH, PIN_PATH } from '../queue-gate/v3/would-run.ts';
import { readModule as readModuleV2 } from '../queue-gate/v2/module.ts';
import { wouldRun as wouldRunV2 } from '../queue-gate/v2/would-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const own = (file: string) => {
  try {
    return readFileSync(path.join(ROOT, file));
  } catch {
    return null;
  }
};

const PIN_A = 'a'.repeat(40);
const PIN_B = 'e'.repeat(40);
const pinText = (tag: string, commit: string) =>
  `${JSON.stringify({ schemaVersion: 1, tag, commit })}\n`;
const configText = (marker: string) =>
  `${JSON.stringify({ marker, delivery: { stages: [{ component: 'queue-gate', stage: 'observing' }] } })}\n`;

// ---- The class over an invented history ----------------------------------------------------------

type Files = Record<string, string>;

/** An entry that is no regular file at its path: an executable, a link, a folder. */
const OTHER = '<an entry that is no regular file>';

/** A module reader for the invented launcher files: `import './x.ts';` lines, nothing else. */
const lineReader: ModuleReader = (text) => ({
  parses: true,
  specifiers: [...text.matchAll(/^import '(\.\/[a-z]+\.ts)';$/gmu)].map((match) => match[1]!),
});

const WRAPPER: Files = {
  [REQUIRED_PATH]: own(REQUIRED_PATH)!.toString('utf8'),
  [SELF]: "import './helper.ts';\n",
  'scripts/queue-gate/v3/helper.ts': '// the helper\n',
};
const STATE_A: Files = {
  [PIN_PATH]: pinText('pin-1', PIN_A),
  [CONFIG_PATH]: configText('a'),
  'scripts/pinned-gate.ts': '// launcher a\n',
  'scripts/pinned-review.ts': '// starter a\n',
  'scripts/checked-gh.ts': '// checked a\n',
};
const STATE_B: Files = {
  [PIN_PATH]: pinText('pin-2', PIN_B),
  [CONFIG_PATH]: configText('b'),
  'scripts/pinned-gate.ts': '// launcher b\n',
  'scripts/pinned-review.ts': '// starter a\n',
  'scripts/checked-gh.ts': '// checked b\n',
};

interface History {
  readonly commits: Record<string, { readonly parent: string | null; readonly files: Files }>;
}

/** R, P (the state before), C (the raise to pin-2, three files), D and B after it. */
function history(raise: Files = STATE_B, before: Files = STATE_A): History {
  const commits: History['commits'] = {
    R: { parent: null, files: { ...WRAPPER, ...before, 'notes.txt': 'r' } },
    P: { parent: 'R', files: { ...WRAPPER, ...before, 'notes.txt': 'p' } },
    C: { parent: 'P', files: { ...WRAPPER, ...raise, 'notes.txt': 'p' } },
    D: { parent: 'C', files: { ...WRAPPER, ...raise, 'notes.txt': 'd' } },
    B: { parent: 'D', files: { ...WRAPPER, ...raise, 'notes.txt': 'b' } },
  };
  return { commits };
}

function sourcesOf(world: History, trees: Record<string, Files>): RecoverySources {
  return {
    firstParent: (commit) => {
      const found = world.commits[commit];
      if (found === undefined) throw new Error(`no commit ${commit}`);
      return found.parent;
    },
    blob: (treeish, file) => {
      const files = world.commits[treeish]?.files ?? trees[treeish];
      if (files === undefined) throw new Error(`no tree ${treeish}`);
      const text = files[file];
      if (text === OTHER) return 'other';
      return text === undefined ? null : Buffer.from(text);
    },
    readModule: lineReader,
  };
}

/** The judge of X, a tree with B's files changed by `change`. */
function judge(change: Files | ((files: Files) => Files), world = history()) {
  const base = world.commits.B!.files;
  const files = typeof change === 'function' ? change({ ...base }) : { ...base, ...change };
  return judgeOf('B', 'X', sourcesOf(world, { X: files }));
}

const REPAIR: Files = { ...STATE_A, 'notes.txt': 'repair' };

test('class: the multi-file repair returns pin record, configuration and launcher files to the state before; the preceding pin judges', () => {
  assert.deepEqual(judge(REPAIR), {
    kind: 'preceding',
    preceding: { changed: 'C', state: 'P', pin: { tag: 'pin-1', commit: PIN_A } },
  });
  // The walk passes over first parents that left the pin record as it was (D and B).
  assert.deepEqual(precedingOf('B', sourcesOf(history(), {})), {
    changed: 'C',
    state: 'P',
    pin: { tag: 'pin-1', commit: PIN_A },
  });
});

test('class: a group commit that keeps the base pin record is judged by the base pin, without a walk', () => {
  const world = history();
  let walked = 0;
  const sources = sourcesOf(world, { X: { ...world.commits.B!.files, 'notes.txt': 'other' } });
  const counting = {
    ...sources,
    firstParent: (commit: string) => {
      walked++;
      return sources.firstParent(commit);
    },
  };
  assert.deepEqual(judgeOf('B', 'X', counting), { kind: 'base', reasons: ['pin_not_preceding'] });
  assert.equal(walked, 0);
});

test('class: each condition fails alone, and its twin above holds', () => {
  const cases: [string, Files | ((files: Files) => Files), string][] = [
    ['only the pin record returns', { [PIN_PATH]: STATE_A[PIN_PATH]! }, 'config_not_preceding'],
    [
      'the configuration stays',
      { ...REPAIR, [CONFIG_PATH]: STATE_B[CONFIG_PATH]! },
      'config_not_preceding',
    ],
    [
      'one launcher file stays',
      { ...REPAIR, 'scripts/checked-gh.ts': STATE_B['scripts/checked-gh.ts']! },
      'launcher_not_preceding',
    ],
    [
      'the pin record names pin-1 in other bytes',
      { ...REPAIR, [PIN_PATH]: JSON.stringify({ schemaVersion: 1, tag: 'pin-1', commit: PIN_A }) },
      'pin_not_preceding',
    ],
    [
      'the required file changes',
      { ...REPAIR, [REQUIRED_PATH]: `${WRAPPER[REQUIRED_PATH]} ` },
      'required_file_changed',
    ],
    [
      'a wrapper file changes',
      { ...REPAIR, 'scripts/queue-gate/v3/helper.ts': '// changed\n' },
      'wrapper_changed',
    ],
    [
      'a wrapper file is removed',
      (files) => {
        const next = { ...files, ...REPAIR };
        delete next['scripts/queue-gate/v3/helper.ts'];
        return next;
      },
      'wrapper_changed',
    ],
  ];
  for (const [name, change, reason] of cases) {
    const answer = judge(change);
    assert.equal(answer.kind, 'base', name);
    if (answer.kind === 'base')
      assert.ok(answer.reasons.includes(reason as never), `${name}: ${answer.reasons.join(', ')}`);
  }
});

test('class: a file absent in the state before and in the group commit counts as equal', () => {
  const before = { ...STATE_A };
  delete before['scripts/checked-gh.ts'];
  const world = history(STATE_B, before);
  const repair = (files: Files): Files => {
    const next: Files = { ...files, ...before, 'notes.txt': 'repair' };
    delete next['scripts/checked-gh.ts'];
    return next;
  };
  assert.equal(judge(repair, world).kind, 'preceding');
  // The twin: the group commit keeps the file the raise added.
  assert.equal(judge({ ...before, 'notes.txt': 'repair' }, world).kind, 'base');
});

test('class: an entry that is no regular file equals nothing, not even absence', () => {
  const before = { ...STATE_A };
  delete before['scripts/checked-gh.ts'];
  const world = history(STATE_B, before);
  const returning = (file: string | undefined) => (files: Files) => {
    const next: Files = { ...files, ...before, 'notes.txt': 'repair' };
    if (file === undefined) delete next['scripts/checked-gh.ts'];
    else next['scripts/checked-gh.ts'] = file;
    return next;
  };
  // P holds nothing at the path: an executable or a link there keeps arbitrary bytes, no member.
  const kept = judge(returning(OTHER), world);
  assert.equal(kept.kind, 'base');
  if (kept.kind === 'base') assert.ok(kept.reasons.includes('launcher_not_preceding'));
  // The twin: nothing at the path, as at P, is a member.
  assert.equal(judge(returning(undefined), world).kind, 'preceding');
  // Another entry at both is not equal either.
  const both = history(STATE_B, { ...STATE_A, 'scripts/checked-gh.ts': OTHER });
  assert.equal(judge({ ...REPAIR, 'scripts/checked-gh.ts': OTHER }, both).kind, 'base');
  // The base's required file as another entry: its wrapper does not read whole.
  const linked = history();
  for (const commit of ['R', 'P', 'C', 'D', 'B'])
    (linked.commits[commit]!.files as Files)[REQUIRED_PATH] = OTHER;
  const answer = judge(REPAIR, linked);
  assert.equal(answer.kind, 'base');
  if (answer.kind === 'base') assert.ok(answer.reasons.includes('wrapper_unreadable'));
});

test('class: without a good state before there is no preceding pin, and the base pin judges', () => {
  const noState = (world: History) =>
    judgeOf('B', 'X', sourcesOf(world, { X: { ...world.commits.B!.files, ...REPAIR } }));
  // The pin record never changed: the walk reaches the root.
  assert.deepEqual(noState(history(STATE_A, STATE_A)), {
    kind: 'base',
    reasons: ['pin_not_preceding'],
  });
  const never = history(STATE_B, STATE_B);
  assert.deepEqual(
    judgeOf(
      'B',
      'X',
      sourcesOf(never, { X: { ...never.commits.B!.files, [PIN_PATH]: pinText('pin-1', PIN_A) } }),
    ),
    { kind: 'base', reasons: ['no_preceding_state'] },
  );
  // P's pin record names no pin.
  const unreadable = history(STATE_B, { ...STATE_A, [PIN_PATH]: '{"schemaVersion":1}\n' });
  assert.deepEqual(
    judgeOf(
      'B',
      'X',
      sourcesOf(unreadable, {
        X: { ...unreadable.commits.B!.files, ...unreadable.commits.P!.files },
      }),
    ),
    { kind: 'base', reasons: ['no_preceding_state'] },
  );
  // The raise changed only the record's bytes: P names the same pin as B.
  const same = history(STATE_B, {
    ...STATE_B,
    [PIN_PATH]: JSON.stringify({ schemaVersion: 1, tag: 'pin-2', commit: PIN_B }),
  });
  assert.deepEqual(
    judgeOf(
      'B',
      'X',
      sourcesOf(same, { X: { ...same.commits.B!.files, ...same.commits.P!.files } }),
    ),
    { kind: 'base', reasons: ['no_preceding_state'] },
  );
});

test("class: an unreadable group commit or the base's unreadable wrapper is no member", () => {
  assert.deepEqual(judgeOf('B', null, sourcesOf(history(), {})), {
    kind: 'base',
    reasons: ['subject_unreadable'],
  });
  const world = history();
  for (const commit of ['R', 'P', 'C', 'D', 'B'])
    delete (world.commits[commit]!.files as Files)[REQUIRED_PATH];
  const answer = judgeOf(
    'B',
    'X',
    sourcesOf(world, { X: { ...world.commits.B!.files, ...REPAIR } }),
  );
  assert.deepEqual(answer, { kind: 'base', reasons: ['wrapper_unreadable'] });
});

// ---- The run: the multi-file repair pair ---------------------------------------------------------

const V3_FILES = [
  'scripts/queue-gate/v3/enforcing.ts',
  'scripts/queue-gate/v3/imports.ts',
  'scripts/queue-gate/v3/json.ts',
  'scripts/queue-gate/v3/main.ts',
  'scripts/queue-gate/v3/module.ts',
  'scripts/queue-gate/v3/recovery.ts',
  'scripts/queue-gate/v3/subject.ts',
  'scripts/queue-gate/v3/tool.ts',
  'scripts/queue-gate/v3/tree.ts',
  'scripts/queue-gate/v3/workflow.ts',
  'scripts/queue-gate/v3/would-run.ts',
];
const answer = (stdout: Buffer | string = '', status: number | null = 0): ProcessAnswer => ({
  status,
  stdout: typeof stdout === 'string' ? Buffer.from(stdout) : stdout,
});
const COMMITS = { P: '1'.repeat(40), C: '2'.repeat(40), B: '3'.repeat(40), Q: '4'.repeat(40) };

interface RunWorld {
  /** What the group commit holds beyond B's files. */
  readonly change: 'repair' | 'partial' | 'ordinary';
  /** The tags origin holds, by name. */
  readonly tags: readonly ('pin-1' | 'pin-2')[];
}

/**
 * A queue run of the required workflow after the switch: B's required file starts version 3, whose
 * own files are the real ones. P holds pin-1, C raised to pin-2 with its configuration and a launcher
 * file, B follows C.
 */
function runWorld(world: RunWorld) {
  const wrapper: Record<string, Buffer> = Object.fromEntries(
    V3_FILES.map((file) => [file, own(file)!]),
  );
  wrapper[REQUIRED_PATH] = own(REQUIRED_PATH)!;
  const bytes = (files: Files) =>
    Object.fromEntries(Object.entries(files).map(([file, text]) => [file, Buffer.from(text)]));
  const base = { ...wrapper, ...bytes(STATE_B), 'notes.txt': Buffer.from('b') };
  const group =
    world.change === 'repair'
      ? { ...base, ...bytes(STATE_A) }
      : world.change === 'partial'
        ? { ...base, [PIN_PATH]: Buffer.from(STATE_A[PIN_PATH]!) }
        : { ...base, 'notes.txt': Buffer.from('q') };
  const trees: Record<string, Record<string, Buffer>> = {
    [COMMITS.P]: { ...wrapper, ...bytes(STATE_A) },
    [COMMITS.C]: { ...wrapper, ...bytes(STATE_B) },
    [COMMITS.B]: base,
    [COMMITS.Q]: group,
    [PIN_A]: { [QUEUE_COMMAND_PATH]: Buffer.from('x') },
    [PIN_B]: { [QUEUE_COMMAND_PATH]: Buffer.from('x') },
  };
  const parents: Record<string, string> = {
    [COMMITS.Q]: COMMITS.B,
    [COMMITS.B]: COMMITS.C,
    [COMMITS.C]: COMMITS.P,
  };
  const pins: Record<string, string> = { 'pin-1': PIN_A, 'pin-2': PIN_B };
  const objects = new Map<string, Buffer>();
  const fetched: string[] = [];
  const runs: (readonly string[])[] = [];
  const files = new Map<string, Buffer>();
  const out = placesOf('/runner/temp').out;
  const environment: Record<string, string> = {
    GITHUB_EVENT_NAME: 'merge_group',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_REPOSITORY_ID: '4242',
    GITHUB_WORKFLOW_REF: `o/r/${REQUIRED_PATH}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: COMMITS.B,
    GITHUB_SHA: COMMITS.Q,
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_TOKEN: ['job', 'token', 'value'].join('-'),
    RUNNER_TEMP: '/runner/temp',
    PATH: '/usr/bin',
    HOME: '/home/runner',
  };
  const sources: WrapperSources = {
    env: (name) => environment[name],
    eventText: () =>
      JSON.stringify({
        merge_group: { base_ref: 'refs/heads/main', base_sha: COMMITS.B, head_sha: COMMITS.Q },
      }),
    git: (args) => {
      const [verb, ...rest] = args;
      if (verb === 'rev-parse' && rest[0] === 'HEAD') return answer(`${COMMITS.B}\n`);
      if (verb === 'rev-parse' && rest[2] === `${PIN_REF}^{commit}`)
        return answer(`${pins[fetched.at(-1)!]}\n`);
      if (verb === 'rev-parse') return answer(`${COMMITS.B}\n`);
      if (verb === 'cat-file' && rest[0] === '-e') return answer('');
      if (verb === 'rev-list') {
        const commit = rest.at(-1)!;
        return answer(`${[commit, parents[commit]].filter(Boolean).join(' ')}\n`);
      }
      if (verb === 'ls-tree') {
        const content = trees[rest[1]!]?.[rest[3]!];
        if (content === undefined) return answer('');
        const oid = String(objects.size + 1).padStart(40, '0');
        objects.set(oid, content);
        return answer(`100644 blob ${oid}\t${rest[3]!}\0`);
      }
      if (verb === 'cat-file' && rest[0] === 'blob') return answer(objects.get(rest[1]!)!);
      if (verb === 'merge-base') return answer('');
      if (verb === 'ls-remote') {
        const tag = rest[1]!.slice('refs/tags/'.length) as 'pin-1' | 'pin-2';
        return answer(world.tags.includes(tag) ? `${pins[tag]}\trefs/tags/${tag}\n` : '');
      }
      if (verb === 'fetch') {
        const tag = /^\+refs\/tags\/(pin-[12]):/u.exec(rest.at(-1)!)?.[1]!;
        fetched.push(tag);
        return answer('', world.tags.includes(tag as 'pin-1') ? 0 : 1);
      }
      if (verb === 'worktree') return answer('');
      if (verb === '-C' && rest[1] === 'rev-parse') return answer(`${pins[fetched.at(-1)!]}\n`);
      if (verb === '-C' && rest[1] === 'status') return answer('');
      return answer('', 1);
    },
    run: (file, args) => {
      runs.push([file, ...args]);
      if (args[0] === 'install') return answer('');
      files.set(`${out}/queue-run.json`, Buffer.from('{"outcome":"blocked","exit":1}\n'));
      files.set(`${out}/report.md`, Buffer.from('# Queue run of the gate: blocked\n'));
      files.set(`${out}/decision.json`, Buffer.from('{}'));
      return answer('', 1);
    },
    which: (name) => `/usr/bin/${name}`,
    readFile: (file) => files.get(file) ?? null,
    makeNewFolder: () => true,
    writeFile: () => undefined,
    readModule,
    node: '/usr/bin/node',
    api: async (apiPath) =>
      apiPath.startsWith('/rules/')
        ? { status: 200, text: '[{"type":"merge_queue"}]' }
        : { status: 404, text: '{"message":"Not Found"}' },
  };
  return { sources, fetched, runs };
}

const gateRuns = (runs: (readonly string[])[]) => runs.filter((args) => args[2] === 'gate');

test("run: the multi-file repair with a good preceding pin is judged by that pin; B's unknown pin does not stop it", async () => {
  const world = runWorld({ change: 'repair', tags: ['pin-1'] });
  const run = await execute(world.sources);
  assert.equal(run.exitCode, 0, run.lines.join('\n'));
  assert.deepEqual(run.outcome?.recovery, {
    tag: 'pin-1',
    commit: PIN_A,
    changed: COMMITS.C,
    state: COMMITS.P,
  });
  assert.deepEqual(run.outcome?.pinReasons, []);
  assert.deepEqual(world.fetched, ['pin-1']);
  assert.equal(gateRuns(world.runs).length, 1);
  assert.equal(run.outcome?.decided, true);
  assert.ok(run.lines.some((line) => line.startsWith('- judge: the preceding pin pin-1')));
});

test('run: the same repair without a good preceding pin stays blocked: no gate runs', async () => {
  const world = runWorld({ change: 'repair', tags: [] });
  const run = await execute(world.sources);
  assert.equal(run.outcome?.recovery?.tag, 'pin-1', run.lines.join('\n'));
  assert.deepEqual(run.outcome?.pinReasons, ['pin_unknown']);
  assert.deepEqual(world.fetched, []);
  assert.deepEqual(gateRuns(world.runs), []);
  assert.equal(run.outcome?.decided, false);
  assert.equal(run.outcome?.decision, 'would-block');
});

test("run: a partial repair and an ordinary group commit are judged by B's pin; its unknown tag blocks them", async () => {
  for (const change of ['partial', 'ordinary'] as const) {
    const blocked = runWorld({ change, tags: ['pin-1'] });
    const run = await execute(blocked.sources);
    assert.equal(run.outcome?.recovery, null, change);
    assert.deepEqual(run.outcome?.pinReasons, ['pin_unknown'], change);
    assert.ok(
      run.lines.some((line) => line.startsWith("- judge: the pin at the workflow's commit")),
      change,
    );
    // The twin: with B's pin known, B's pin judges.
    const known = runWorld({ change, tags: ['pin-1', 'pin-2'] });
    const ran = await execute(known.sources);
    assert.deepEqual(known.fetched, ['pin-2'], change);
    assert.equal(gateRuns(known.runs).length, 1, change);
    assert.equal(ran.outcome?.recovery, null, change);
  }
});

// ---- The wrapper's own files --------------------------------------------------------------------

test('own files: since the switch the required file starts version 3, whose graph reads whole; no shadow is left', () => {
  const required = own(REQUIRED_PATH);
  assert.ok(required);
  assert.deepEqual(checkWorkflow(required), { reasons: [], launcher: SELF });
  const graph = launcherGraph(SELF, own, readModule, true);
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), V3_FILES);
  assert.equal(own(SHADOW_PATH), null);
});

// ---- The switch, with this repository's own files ------------------------------------------------

const V2_FILES = V3_FILES.filter((file) => !file.endsWith('/recovery.ts')).map((file) =>
  file.replace('/v3/', '/v2/'),
);

/**
 * Version 2's would-run check, which judges the switch from B, over this repository's files: at S
 * the required file starts version 2 and the shadow is today's required file; X is today's tree,
 * the required file equal to that shadow and no shadow. `atX` changes X; `green` is the shadow's
 * run on S.
 */
function switchCheck(atX: Record<string, string> = {}, green = true) {
  const S = COMMITS.B;
  const X = COMMITS.Q;
  const required = own(REQUIRED_PATH)!;
  const versionTwo = Buffer.from(
    required.toString('utf8').replace(`node ${SELF}`, 'node scripts/queue-gate/v2/main.ts'),
  );
  const files = Object.fromEntries(
    [...V2_FILES, ...V3_FILES, PIN_PATH, CONFIG_PATH].map((file) => [file, own(file)!]),
  );
  const trees: Record<string, Record<string, Buffer>> = {
    [S]: { ...files, [REQUIRED_PATH]: versionTwo, [SHADOW_PATH]: required },
    [X]: {
      ...files,
      [REQUIRED_PATH]: required,
      ...Object.fromEntries(
        Object.entries(atX).map(([path, content]) => [path, Buffer.from(content)]),
      ),
    },
  };
  const pin = JSON.parse(own(PIN_PATH)!.toString('utf8')) as { tag: string; commit: string };
  return wouldRunV2(
    { source: S, subject: X, launcher: 'scripts/queue-gate/v2/main.ts' },
    {
      blob: (commit, path) => trees[commit]?.[path] ?? null,
      readModule: readModuleV2,
      tagCommit: (tag) => (tag === pin.tag ? pin.commit : null),
      shadowRunGreen: (commit) => commit === S && green,
    },
  );
}

test('switch: version 2 admits this tree, the required file equal to the shadow at B and no shadow left', () => {
  assert.deepEqual(switchCheck(), []);
});

test('switch: without the shadow green on B, or with a changed file of either version, version 2 refuses it', () => {
  assert.deepEqual(switchCheck({}, false), ['required_file_changed']);
  assert.deepEqual(
    switchCheck({ 'scripts/queue-gate/v3/recovery.ts': '// changed\nexport {};\n' }),
    ['required_file_changed'],
  );
  assert.deepEqual(switchCheck({ 'scripts/queue-gate/v2/json.ts': '// changed\nexport {};\n' }), [
    'wrapper_changed',
  ]);
  assert.deepEqual(switchCheck({ [REQUIRED_PATH]: `${own(REQUIRED_PATH)!.toString('utf8')}\n` }), [
    'required_file_changed',
  ]);
});

test("own files: version 3 is version 2's files plus the recovery class", () => {
  for (const file of V3_FILES) {
    const name = file.slice('scripts/queue-gate/v3/'.length);
    if (name === 'main.ts' || name === 'recovery.ts') continue;
    const v2 = own(`scripts/queue-gate/v2/${name}`)!.toString('utf8');
    const v3 = own(file)!.toString('utf8');
    // json.ts names no version in its first line; every other line is version 2's.
    if (name === 'json.ts')
      assert.equal(v3.split('\n').slice(1).join('\n'), v2.split('\n').slice(1).join('\n'));
    else assert.equal(v3, v2, name);
  }
});

test("own files: the class's local launcher files are the files the launcher checks against its base", () => {
  assert.deepEqual([...LOCAL_LAUNCHER_FILES], [...LAUNCHER_FILES]);
});
