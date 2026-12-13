// The queue gate wrapper, version 3 (scripts/queue-gate/v3): the recovery class that chooses the
// judge of a group commit (recovery.ts), each condition with its twin; the multi-file repair pair in
// a whole run, with and without a good preceding pin; and the wrapper's own files. Git, programs and
// GitHub are replaced by invented answers, except where the tests read the wrapper's own files.
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { queueProblem } from '../ci/queue-rules.ts';
import { LAUNCHER_FILES } from '../pinned-gate.ts';
import { ENFORCING } from '../queue-gate/v3/enforcing.ts';
import { launcherGraph, type ModuleReader } from '../queue-gate/v3/imports.ts';
import { parseExactJson } from '../queue-gate/v3/json.ts';
import { execute, placesOf, roleOf, SELF, type WrapperSources } from '../queue-gate/v3/main.ts';
import {
  judgeOf,
  LOCAL_LAUNCHER_FILES,
  precedingOf,
  type RecoverySources,
} from '../queue-gate/v3/recovery.ts';
import { queueSubject, workflowEntries } from '../queue-gate/v3/subject.ts';
import { PIN_REF, QUEUE_COMMAND_PATH, type ProcessAnswer } from '../queue-gate/v3/tool.ts';
import { checkWorkflow, REQUIRED_PATH, SHADOW_PATH } from '../queue-gate/v3/workflow.ts';
import { CONFIG_PATH, PIN_PATH, wouldRun } from '../queue-gate/v3/would-run.ts';
import { readOnce as readModule } from './support/queue-gate-modules.ts';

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

// The required file at the switch base. A shallow test checkout has no parent to read.
const V3_REQUIRED = own('scripts/test/support/queue-gate-v3.yml')!;
const WRAPPER: Files = {
  [REQUIRED_PATH]: V3_REQUIRED.toString('utf8'),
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
 * A queue run of the required workflow before the switch: B's required file starts version 3, whose
 * own files are the real ones. P holds pin-1, C raised to pin-2 with its configuration and a launcher
 * file, B follows C.
 */
function runWorld(world: RunWorld) {
  const wrapper: Record<string, Buffer> = Object.fromEntries(
    V3_FILES.map((file) => [file, own(file)!]),
  );
  wrapper[REQUIRED_PATH] = V3_REQUIRED;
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

test('own files: the version 3 launcher in use at the switch base still reads whole', () => {
  assert.deepEqual(checkWorkflow(V3_REQUIRED), { reasons: [], launcher: SELF });
  const graph = launcherGraph(SELF, own, readModule, true);
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), V3_FILES);
});

type Workflow = Record<string, unknown>;

test('the version 3 workflow at the base reads only and keeps the output without failing', () => {
  const text = V3_REQUIRED.toString('utf8');
  const document = parseExactJson(text.slice('# prettier-ignore\n'.length)) as Workflow;
  assert.deepEqual(document.permissions, {});
  const job = (document.jobs as Record<string, Workflow>)['queue-gate']!;
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
  for (const forbidden of ['secrets.', 'actions/cache', 'environment', 'cache:'])
    assert.ok(!text.includes(forbidden), forbidden);
  const steps = job.steps as Workflow[];
  const launcher = steps.find(
    (step) => typeof step.run === 'string' && step.run.startsWith('node scripts/queue-gate/'),
  )!;
  assert.deepEqual(launcher.env, { GITHUB_TOKEN: '${{ github.token }}' });
  const upload = steps.at(-1)!;
  assert.match(String(upload.uses), /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(upload['continue-on-error'], true);
  assert.equal(upload.if, "${{ !cancelled() && github.event_name == 'merge_group' }}");
  assert.equal((upload.with as Workflow).path, '${{ runner.temp }}/queue-gate');
  assert.equal(placesOf('/runner/temp').artifact, '/runner/temp/queue-gate');
});

test("own files: the enforcing list is the design note's", () => {
  const note = own('docs/design/queue-gate.md')!.toString('utf8');
  // The frozen wrapper keeps the retired script's path as recorded in row M7.3b.
  const retiredPath = /`(scripts\/[\w-]+\.ts)` \(row M7\.3b,/u.exec(note)?.[1];
  assert.ok(retiredPath, 'missing historical path in row M7.3b');
  assert.deepEqual(ENFORCING, [
    '.github/workflows/',
    '.githooks/',
    'scripts/ci/',
    'scripts/pinned-review.ts',
    'scripts/pinned-gate.ts',
    'scripts/checked-gh.ts',
    'scripts/queue-gate/',
    'scripts/contract-head.ts',
    retiredPath,
  ]);
  for (const prefix of ENFORCING)
    assert.ok(note.includes(`\`${prefix.replace(/\/$/u, '')}`), prefix);
});

// ---- The ruleset entry, as the settings record holds it ----------------------------------------

/** The rules of `main` as the record states them: the repository's ruleset, then the organization's. */
function recordedRules(change: (entry: Record<string, unknown>) => void = () => {}) {
  const settings = parseExactJson(own('.github/repository-settings.json')!.toString('utf8')) as {
    rulesets: { name: string; rules: Record<string, unknown>[] }[];
    organization_rulesets: { name: string; rules: Record<string, unknown>[] }[];
  };
  const main = settings.rulesets.find((ruleset) => ruleset.name === 'main')!;
  const gate = settings.organization_rulesets.find(
    (ruleset) => ruleset.name === 'temrax-queue-gate',
  )!;
  const workflows = structuredClone(gate.rules.find((rule) => rule.type === 'workflows')!) as {
    parameters: { workflows: Record<string, unknown>[] };
  };
  change(workflows.parameters.workflows[0]!);
  return {
    entry: workflows.parameters.workflows[0]!,
    rules: [
      ...main.rules.map((rule) => ({ ...rule, ruleset_source_type: 'Repository' })),
      { ...workflows, ruleset_source_type: 'Organization' },
    ],
  };
}

test('read-back: the recorded entry is S1 for admission and audit, and binds the queue run of the required file', () => {
  const { entry, rules } = recordedRules();
  // The branch pin: the entry names the required path on main and no commit.
  assert.deepEqual(Object.keys(entry).sort(), ['path', 'ref', 'repository_id']);
  assert.equal(entry.path, REQUIRED_PATH);
  assert.equal(entry.ref, 'refs/heads/main');
  const { B, Q } = COMMITS;
  const repositoryId = entry.repository_id as number;
  for (const stage of ['observing', 'required'] as const)
    for (const use of ['admission', 'audit'] as const)
      assert.equal(queueProblem(rules, { repositoryId, stage, use }), undefined, `${stage} ${use}`);
  assert.deepEqual(workflowEntries(rules), {
    kind: 'read',
    entries: [{ repositoryId, path: REQUIRED_PATH, ref: 'refs/heads/main', sha: null }],
  });
  const run = {
    eventName: 'merge_group',
    repository: 'temrax/temrax',
    repositoryId: String(repositoryId),
    workflowRef: `temrax/temrax/${REQUIRED_PATH}@refs/heads/main`,
    workflowSha: B,
    sha: Q,
  };
  const git = { parents: () => [B], isAncestor: () => true, mainTip: B };
  const group = { baseRef: 'refs/heads/main', baseSha: B, headSha: Q };
  assert.deepEqual(queueSubject(run, group, workflowEntries(rules), git), []);
  // The shadow, a repository workflow from the group commit at the group branch, matches neither the
  // entry's path and ref nor its commit; it is never bound, and its role does not count it.
  const shadow = {
    ...run,
    workflowRef: `temrax/temrax/${SHADOW_PATH}@refs/heads/gh-readonly-queue/main/pr-7-${B}`,
    workflowSha: Q,
  };
  assert.deepEqual(queueSubject(shadow, group, workflowEntries(rules), git), [
    'source_ref',
    'source_sha',
  ]);
  assert.equal(roleOf(shadow.workflowRef, shadow.repository), 'shadow');
});

test('read-back: the same entry with a commit of another form is unreadable to both readers; its twin above reads', () => {
  for (const sha of ['', 'short', 1]) {
    const { entry, rules } = recordedRules((entry) => void (entry.sha = sha));
    assert.deepEqual(workflowEntries(rules), { kind: 'unreadable' }, String(sha));
    assert.notEqual(
      queueProblem(rules, {
        repositoryId: entry.repository_id as number,
        stage: 'observing',
        use: 'audit',
      }),
      undefined,
      String(sha),
    );
  }
});

// ---- The switch, with this repository's own files ------------------------------------------------

// Recorded at a0101935. Bind both workflows independently of the workflow reader.
const REQUIRED_DIGEST = '10599f63983aecebc726c2e46a8d00a60f1c0843b66a12182299a26e33a40099';
const SHADOW_DIGEST = '8199ad0340179fdc3d88f556fcaebe0be7433f63eccb051a9e46a00a347b10ce';
const promoted = own(REQUIRED_PATH)!;

// Both launcher graphs carry over from B. Only Q receives the in-memory mutations.
function switchCheck(atX: Record<string, string> = {}, green = true) {
  const S = COMMITS.B;
  const X = COMMITS.Q;
  const pin = JSON.parse(own(PIN_PATH)!.toString('utf8')) as { tag: string; commit: string };
  return wouldRun(
    { source: S, subject: X, launcher: SELF },
    {
      blob: (commit, path) => {
        if (commit === S && path === REQUIRED_PATH) return V3_REQUIRED;
        if (commit === S && path === SHADOW_PATH) return promoted;
        if (commit === X && Object.hasOwn(atX, path)) return Buffer.from(atX[path]!);
        return own(path);
      },
      readModule,
      tagCommit: (tag) => (tag === pin.tag ? pin.commit : null),
      shadowRunGreen: (commit) => commit === S && green,
    },
  );
}

test('switch: version 3 admits the exact green v4 shadow at B as the only workflow at Q', () => {
  assert.equal(hash('sha256', V3_REQUIRED), REQUIRED_DIGEST);
  assert.equal(hash('sha256', promoted), SHADOW_DIGEST);
  assert.equal(own(SHADOW_PATH), null);
  assert.deepEqual(switchCheck(), []);
});

test('switch: the required wrapper refuses an unproven shadow or a changed launcher file', () => {
  assert.deepEqual(switchCheck({}, false), ['required_file_changed']);
  assert.deepEqual(switchCheck({ 'scripts/queue-gate/v4/parts.ts': '// changed\nexport {};\n' }), [
    'required_file_changed',
  ]);
  assert.deepEqual(switchCheck({ 'scripts/queue-gate/v3/json.ts': '// changed\nexport {};\n' }), [
    'wrapper_changed',
  ]);
  assert.deepEqual(switchCheck({ [REQUIRED_PATH]: `${promoted.toString('utf8')}\n` }), [
    'required_file_changed',
  ]);
});

test('after the switch the local recovery reader follows the required v4 graph through parts.ts', () => {
  const files = sourcesOf(history(), { repair: STATE_A, changed: STATE_A });
  const sources: RecoverySources = {
    firstParent: files.firstParent,
    readModule,
    blob: (commit, path) => {
      if (commit === 'changed' && path === 'scripts/queue-gate/v4/parts.ts') return null;
      if (path === REQUIRED_PATH || path.startsWith('scripts/queue-gate/')) return own(path);
      return files.blob(commit, path);
    },
  };
  assert.equal(judgeOf('B', 'repair', sources).kind, 'preceding');
  assert.deepEqual(judgeOf('B', 'changed', sources), {
    kind: 'base',
    reasons: ['wrapper_changed'],
  });
});

test("own files: the class's local launcher files are the files the launcher checks against its base", () => {
  assert.deepEqual([...LOCAL_LAUNCHER_FILES], [...LAUNCHER_FILES]);
});
