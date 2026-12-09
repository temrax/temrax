// The queue gate wrapper, version 2 (scripts/queue-gate/v2): its role, the pinned gate's tool steps
// and start, the mapping of the gate's exit, the decision and the summary, each case with its
// permitted twin. Git, programs, the files the gate leaves and GitHub are replaced by invented
// answers, except in the last tests, which read the wrapper's own files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { launcherGraph } from '../queue-gate/v2/imports.ts';
import { parseExactJson } from '../queue-gate/v2/json.ts';
import { ENFORCING } from '../queue-gate/v2/enforcing.ts';
import {
  SELF,
  decide,
  decidedBy,
  execute,
  gateReasonOf,
  gateSummary,
  knownPin,
  placesOf,
  roleOf,
  TOKEN_VARIABLES,
  takeToken,
  withoutToken,
  type DecideInput,
  type GateResult,
  type WrapperSources,
} from '../queue-gate/v2/main.ts';
import { readModule } from '../queue-gate/v2/module.ts';
import {
  GATE_TIMEOUT_MS,
  INSTALL_TIMEOUT_MS,
  PIN_REF,
  QUEUE_COMMAND_PATH,
  prepareTool,
  queueRunArguments,
  runGate,
  type ProcessAnswer,
  type RunOptions,
  type Tool,
  type ToolSources,
} from '../queue-gate/v2/tool.ts';
import { queueSubject, workflowEntries } from '../queue-gate/v2/subject.ts';
import { CONFIG_PATH, PIN_PATH } from '../queue-gate/v2/would-run.ts';
import { checkWorkflow, REQUIRED_PATH, SHADOW_PATH } from '../queue-gate/v2/workflow.ts';
import { queueProblem } from '../ci/queue-rules.ts';
import { readModule as readModuleV1 } from '../queue-gate/v1/module.ts';
import { wouldRun as wouldRunV1 } from '../queue-gate/v1/would-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPOSITORY = 'o/r';
const B = 'b'.repeat(40);
const Q = 'c'.repeat(40);
const PIN_COMMIT = 'e'.repeat(40);
const OTHER = 'f'.repeat(40);
const PIN = { tag: 'pin-9', commit: PIN_COMMIT };
const TOKEN = ['job', 'token', 'value'].join('-');

const answer = (stdout: Buffer | string = '', status: number | null = 0): ProcessAnswer => ({
  status,
  stdout: typeof stdout === 'string' ? Buffer.from(stdout) : stdout,
});

// ---- Role ------------------------------------------------------------------------------------

test('role: exactly the shadow path is the shadow; every other workflow ref is the required workflow', () => {
  assert.equal(
    roleOf(`${REPOSITORY}/${SHADOW_PATH}@refs/heads/gh-readonly-queue/main/pr-7-${B}`, REPOSITORY),
    'shadow',
  );
  assert.equal(roleOf(`${REPOSITORY}/${SHADOW_PATH}@refs/pull/7/merge`, REPOSITORY), 'shadow');
  for (const workflowRef of [
    `${REPOSITORY}/${REQUIRED_PATH}@refs/heads/main`,
    `x/y/${SHADOW_PATH}@refs/heads/main`,
    `${REPOSITORY}/${SHADOW_PATH}`,
    `${REPOSITORY}/${SHADOW_PATH}x@refs/heads/main`,
    `${REPOSITORY}/.github/workflows/other.yml@refs/heads/main`,
    '',
  ])
    assert.equal(roleOf(workflowRef, REPOSITORY), 'required', workflowRef);
});

// ---- The gate's exit ---------------------------------------------------------------------------

test('exit: each exit of the gate maps to its reason; only 0, 1 and 2 with a decision record decide', () => {
  const ran = (exit: number | null, decided = true): GateResult => ({ kind: 'ran', exit, decided });
  const cases: [GateResult, string | null, boolean][] = [
    [{ kind: 'not_started' }, null, false],
    [{ kind: 'tool_unavailable' }, 'tool_unavailable', false],
    [ran(0), null, true],
    [ran(1), 'queue_run_blocked', true],
    [ran(2), 'queue_run_void', true],
    [ran(2, false), 'queue_run_void', false],
    [ran(3), 'queue_run_refused', false],
    [ran(4), 'queue_run_failed', false],
    [ran(5), 'queue_run_failed', false],
    [ran(-1), 'queue_run_failed', false],
    [ran(null), 'queue_run_failed', false],
    [ran(0, false), null, false],
  ];
  for (const [gate, reason, decided] of cases) {
    assert.equal(gateReasonOf(gate), reason, JSON.stringify(gate));
    assert.equal(decidedBy(gate), decided, JSON.stringify(gate));
  }
});

// ---- The decision ------------------------------------------------------------------------------

const DECIDED: GateResult = { kind: 'ran', exit: 1, decided: true };

function input(overrides: Partial<DecideInput> = {}): DecideInput {
  return {
    mode: 'queue',
    role: 'required',
    stage: 'observing',
    subjectReasons: [],
    pinReasons: [],
    wouldRunReasons: [],
    gate: { kind: 'ran', exit: 0, decided: true },
    ...overrides,
  };
}

test('decision: the required workflow observing is green whatever the gate answers; the would-run check is red', () => {
  for (const gate of [
    { kind: 'tool_unavailable' },
    { kind: 'ran', exit: 1, decided: true },
    { kind: 'ran', exit: 4, decided: false },
    { kind: 'ran', exit: null, decided: false },
  ] as GateResult[]) {
    const outcome = decide(input({ gate }));
    assert.deepEqual([outcome.decision, outcome.red], ['would-block', false], JSON.stringify(gate));
  }
  assert.equal(
    decide(input({ pinReasons: ['pin_unsupported'], gate: { kind: 'not_started' } })).red,
    false,
  );
  assert.equal(decide(input({ wouldRunReasons: ['wrapper_changed'] })).red, true);
  const twin = decide(input());
  assert.deepEqual([twin.decision, twin.red, twin.decided], ['would-pass', false, true]);
});

test('decision: the required workflow under required is green only without any reason, so only on exit 0', () => {
  const required = (overrides: Partial<DecideInput>) =>
    decide(input({ stage: 'required', ...overrides }));
  assert.equal(required({}).red, false);
  assert.equal(required({ gate: DECIDED }).red, true);
  assert.equal(required({ gate: { kind: 'ran', exit: 2, decided: true } }).red, true);
  assert.equal(required({ gate: { kind: 'tool_unavailable' } }).red, true);
  assert.equal(required({ subjectReasons: ['source_sha'] }).red, true);
  assert.equal(required({ pinReasons: ['pin_unknown'], gate: { kind: 'not_started' } }).red, true);
  // A pull request run starts no gate: under required, any other reason is red; without, green.
  assert.equal(required({ mode: 'pull_request', gate: { kind: 'not_started' } }).red, false);
  assert.equal(
    required({
      mode: 'pull_request',
      subjectReasons: ['source_unbound'],
      gate: { kind: 'not_started' },
    }).red,
    true,
  );
});

test('decision: the shadow in a queue run is red when no decision is reported, whatever its subject and stage', () => {
  const shadow = (overrides: Partial<DecideInput>) =>
    decide(input({ role: 'shadow', ...overrides }));
  for (const stage of ['observing', 'required'] as const) {
    // Its twin: a reported decision, blocked or void, with the shadow's own unbound source, is green.
    assert.equal(shadow({ stage, gate: DECIDED, subjectReasons: ['source_unbound'] }).red, false);
    assert.equal(shadow({ stage, gate: { kind: 'ran', exit: 2, decided: true } }).red, false);
    for (const gate of [
      { kind: 'not_started' },
      { kind: 'tool_unavailable' },
      { kind: 'ran', exit: 2, decided: false },
      { kind: 'ran', exit: 3, decided: false },
      { kind: 'ran', exit: 4, decided: false },
      { kind: 'ran', exit: null, decided: false },
    ] as GateResult[])
      assert.equal(shadow({ stage, gate }).red, true, `${stage} ${JSON.stringify(gate)}`);
  }
  assert.equal(shadow({ gate: DECIDED, wouldRunReasons: ['required_file_changed'] }).red, true);
  // A pull request run of the shadow starts no gate and is green unless the would-run check speaks.
  const pullRequest = { mode: 'pull_request', gate: { kind: 'not_started' } } as const;
  assert.equal(
    shadow({ ...pullRequest, stage: 'required', subjectReasons: ['source_unbound'] }).red,
    false,
  );
  assert.equal(shadow({ ...pullRequest, wouldRunReasons: ['launcher_syntax'] }).red, true);
});

// ---- The pin -----------------------------------------------------------------------------------

test('pin: a pin record whose tag names its commit at origin is known; any other is not', () => {
  const record = Buffer.from(JSON.stringify({ schemaVersion: 1, ...PIN }));
  assert.deepEqual(
    knownPin(record, () => PIN_COMMIT),
    PIN,
  );
  for (const tagged of [OTHER, null, 'unreadable'] as const)
    assert.equal(
      knownPin(record, () => tagged),
      null,
      String(tagged),
    );
  assert.equal(
    knownPin(null, () => PIN_COMMIT),
    null,
  );
  assert.equal(
    knownPin(Buffer.from('{"schemaVersion":1}'), () => PIN_COMMIT),
    null,
  );
});

// ---- The tool steps ----------------------------------------------------------------------------

const FOLDER = '/runner/temp/queue-gate-tool';
const CWD = '/runner/temp/queue-gate-cwd';
const PLACES = { tool: FOLDER, cwd: CWD };

interface ToolWorld {
  /** Paths where something is already. */
  existing?: readonly string[];
  fetch?: number;
  peeled?: string;
  command?: string;
  executables?: Record<string, string | null>;
  add?: number;
  head?: string;
  status?: string;
  install?: number | null;
}

/** Tool sources over an invented world; every call is recorded. */
function toolSources(world: ToolWorld = {}) {
  const calls: { kind: string; args: readonly string[]; options?: RunOptions }[] = [];
  const files = new Map<string, Buffer>();
  const folders: string[] = [];
  const sources: ToolSources = {
    git: (args) => {
      calls.push({ kind: 'git', args });
      if (args[0] === 'fetch') return answer('', world.fetch ?? 0);
      if (args[0] === 'rev-parse' && args[3] === `${PIN_REF}^{commit}`)
        return answer(`${world.peeled ?? PIN_COMMIT}\n`);
      if (args[0] === 'ls-tree')
        return answer(world.command ?? `100644 blob ${'1'.repeat(40)}\t${QUEUE_COMMAND_PATH}\0`);
      if (args[0] === 'worktree') return answer('', world.add ?? 0);
      if (args[0] === '-C' && args[2] === 'rev-parse')
        return answer(`${world.head ?? PIN_COMMIT}\n`);
      if (args[0] === '-C' && args[2] === 'status') return answer(world.status ?? '');
      return answer('', 1);
    },
    run: (file, args, options) => {
      calls.push({ kind: 'run', args: [file, ...args], options });
      return answer('', world.install === undefined ? 0 : world.install);
    },
    which: (name) => {
      const executables: Record<string, string | null> = {
        git: '/usr/bin/git',
        gh: '/usr/bin/gh',
        pnpm: '/opt/pnpm',
        ...world.executables,
      };
      return executables[name] ?? null;
    },
    readFile: (file) => files.get(file) ?? null,
    makeNewFolder: (folder) => {
      if (world.existing?.includes(folder) || folders.includes(folder)) return false;
      folders.push(folder);
      return true;
    },
  };
  return { sources, calls, files, folders };
}

const ENV: Record<string, string> = {
  PATH: '/usr/bin',
  HOME: '/home/runner',
  GITHUB_TOKEN: TOKEN,
  GH_TOKEN: TOKEN,
  OTHER_SETTING: 'x',
};
const env = (name: string) => ENV[name];

test('tool: the pin fetched by its tag, holding the command, checked out clean and installed is ready', () => {
  const world = toolSources();
  const tool = prepareTool(PIN, PLACES, '/usr/bin/node', env, world.sources);
  // The tool folder and the gate's working folder are made new, before the checkout.
  assert.deepEqual(world.folders, [FOLDER, CWD]);
  assert.deepEqual(tool, {
    kind: 'ready',
    folder: FOLDER,
    executables: {
      node: '/usr/bin/node',
      git: '/usr/bin/git',
      gh: '/usr/bin/gh',
      pnpm: '/opt/pnpm',
    },
  });
  assert.deepEqual(world.calls[0]!.args, [
    'fetch',
    '--no-tags',
    '--quiet',
    'origin',
    `+refs/tags/pin-9:${PIN_REF}`,
  ]);
  assert.deepEqual(world.calls[3]!.args, [
    'worktree',
    'add',
    '--detach',
    '--quiet',
    FOLDER,
    PIN_COMMIT,
  ]);
  // The install runs in the tool checkout from its lock file, with no token in its environment.
  const install = world.calls.find((call) => call.kind === 'run')!;
  assert.deepEqual(install.args, ['/opt/pnpm', 'install', '--frozen-lockfile']);
  assert.deepEqual(install.options, {
    cwd: FOLDER,
    env: { PATH: '/usr/bin', HOME: '/home/runner', CI: 'true' },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
});

test('tool: a pinned commit without the queue command, as a regular file, starts nothing', () => {
  for (const command of [
    '',
    `120000 blob ${'1'.repeat(40)}\t${QUEUE_COMMAND_PATH}\0`,
    `100755 blob ${'1'.repeat(40)}\t${QUEUE_COMMAND_PATH}\0`,
  ]) {
    const world = toolSources({ command });
    assert.deepEqual(prepareTool(PIN, PLACES, '/n', env, world.sources), { kind: 'unsupported' });
    assert.ok(!world.calls.some((call) => call.args[0] === 'worktree' || call.kind === 'run'));
  }
});

test('tool: the first step that fails names the tool unavailable; nothing after it starts', () => {
  const cases: [ToolWorld, Tool][] = [
    [{ fetch: 128 }, { kind: 'unavailable', step: 'fetch' }],
    [{ peeled: OTHER }, { kind: 'unavailable', step: 'fetch' }],
    [{ executables: { gh: null } }, { kind: 'unavailable', step: 'executables' }],
    [{ executables: { pnpm: null } }, { kind: 'unavailable', step: 'executables' }],
    [{ existing: [FOLDER] }, { kind: 'unavailable', step: 'folders' }],
    [{ existing: [CWD] }, { kind: 'unavailable', step: 'folders' }],
    [{ add: 128 }, { kind: 'unavailable', step: 'checkout' }],
    [{ head: OTHER }, { kind: 'unavailable', step: 'checkout' }],
    [{ status: '?? stray.ts' }, { kind: 'unavailable', step: 'checkout' }],
    [{ install: 1 }, { kind: 'unavailable', step: 'install' }],
    [{ install: null }, { kind: 'unavailable', step: 'install' }],
  ];
  for (const [world, expected] of cases) {
    const sources = toolSources(world);
    assert.deepEqual(
      prepareTool(PIN, PLACES, '/n', env, sources.sources),
      expected,
      JSON.stringify(world),
    );
    if (expected.kind === 'unavailable' && expected.step !== 'install')
      assert.ok(!sources.calls.some((call) => call.kind === 'run'), JSON.stringify(world));
    if (expected.kind === 'unavailable' && expected.step === 'folders')
      assert.ok(!sources.calls.some((call) => call.args[0] === 'worktree'), JSON.stringify(world));
  }
});

// ---- The gate's start --------------------------------------------------------------------------

const READY: Extract<Tool, { kind: 'ready' }> = {
  kind: 'ready',
  folder: FOLDER,
  executables: { node: '/usr/bin/node', git: '/usr/bin/git', gh: '/usr/bin/gh', pnpm: '/opt/pnpm' },
};
const TARGET = {
  remote: 'https://github.com/o/r',
  repository: REPOSITORY,
  base: B,
  group: Q,
  runId: '77',
  attempt: '2',
};

test('gate: the command line names the group, the run, every enforcing prefix and the tool executables', () => {
  assert.deepEqual(queueRunArguments(READY, TARGET, ['a/', 'b.ts'], '/t/out'), [
    `${FOLDER}/packages/cli/src/main.ts`,
    'gate',
    'queue-run',
    '--remote',
    'https://github.com/o/r',
    '--repository-name',
    REPOSITORY,
    '--base',
    B,
    '--group',
    Q,
    '--run',
    '77',
    '--attempt',
    '2',
    '--enforcing',
    'a/',
    '--enforcing',
    'b.ts',
    '--out',
    '/t/out',
    '--gh',
    '/usr/bin/gh',
    '--git',
    '/usr/bin/git',
  ]);
});

test('gate: it runs from the new working folder with only PATH, HOME and the job token, and reads what it left', () => {
  const world = toolSources();
  world.files.set('/t/out/queue-run.json', Buffer.from('{"outcome":"blocked"}\n'));
  world.files.set('/t/out/decision.json', Buffer.from('{}'));
  const run = runGate(
    READY,
    TARGET,
    ENFORCING,
    { out: '/t/out', cwd: '/t/cwd' },
    TOKEN,
    env,
    world.sources,
  );
  // The tool steps made the working folder; the start makes none.
  assert.deepEqual(world.folders, []);
  const call = world.calls.find((entry) => entry.kind === 'run')!;
  assert.equal(call.args[0], '/usr/bin/node');
  assert.deepEqual(call.options, {
    cwd: '/t/cwd',
    env: { PATH: '/usr/bin', HOME: '/home/runner', GH_TOKEN: TOKEN },
    timeoutMs: GATE_TIMEOUT_MS,
  });
  assert.equal(run.exit, 0);
  assert.ok(run.line !== null && run.decision !== null);
  assert.equal(run.report, null);
});

test('summary: the gate line names its exit, outcome and decision digest, or why it did not start', () => {
  const run = {
    exit: 1,
    line: Buffer.from('{"outcome":"blocked","decision":{"decision":"would-block","digest":"abc"}}'),
    report: null,
    decision: Buffer.from('{}'),
  };
  assert.equal(
    gateSummary({ kind: 'ran', exit: 1, decided: true }, READY, run),
    '- gate: exit 1; outcome "blocked"; decision "would-block", digest "abc"',
  );
  assert.equal(
    gateSummary({ kind: 'ran', exit: null, decided: false }, READY, {
      ...run,
      line: Buffer.from('{'),
    }),
    '- gate: exit none (a signal or the time limit); its output line is unreadable',
  );
  assert.equal(gateSummary({ kind: 'not_started' }, null, null), '- gate: not started');
  assert.equal(
    gateSummary({ kind: 'not_started' }, { kind: 'unsupported' }, null),
    '- gate: not started; the pinned commit has no queue command',
  );
  assert.equal(
    gateSummary({ kind: 'tool_unavailable' }, { kind: 'unavailable', step: 'install' }, null),
    '- gate: not started; tool_unavailable at step install',
  );
});

// ---- The wrapper's own files -------------------------------------------------------------------

const own = (file: string) => {
  try {
    return readFileSync(path.join(ROOT, file));
  } catch {
    return null;
  }
};

const V2_FILES = [
  'scripts/queue-gate/v2/enforcing.ts',
  'scripts/queue-gate/v2/imports.ts',
  'scripts/queue-gate/v2/json.ts',
  'scripts/queue-gate/v2/main.ts',
  'scripts/queue-gate/v2/module.ts',
  'scripts/queue-gate/v2/subject.ts',
  'scripts/queue-gate/v2/tool.ts',
  'scripts/queue-gate/v2/tree.ts',
  'scripts/queue-gate/v2/workflow.ts',
  'scripts/queue-gate/v2/would-run.ts',
];

type Workflow = Record<string, unknown>;

test('own files: the required file has its form and starts this launcher, whose graph reads whole; no shadow is left', () => {
  const required = own(REQUIRED_PATH);
  assert.ok(required);
  assert.deepEqual(checkWorkflow(required), { reasons: [], launcher: SELF });
  const graph = launcherGraph(SELF, own, readModule, true);
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), V2_FILES);
  assert.equal(own(SHADOW_PATH), null);
});

test('own files: the required file reads only, holds no secret, cache or environment, and keeps the output without failing', () => {
  const text = own(REQUIRED_PATH)!.toString('utf8');
  const document = parseExactJson(text.slice('# prettier-ignore\n'.length)) as Workflow;
  assert.deepEqual(document.permissions, {});
  const job = (document.jobs as Record<string, Workflow>)['queue-gate']!;
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read', 'pull-requests': 'read' });
  for (const forbidden of ['secrets.', 'actions/cache', 'environment', 'cache:'])
    assert.ok(!text.includes(forbidden), forbidden);
  const steps = job.steps as Workflow[];
  const launcher = steps.find((step) => step.run === `node ${SELF}`)!;
  assert.deepEqual(launcher.env, { GITHUB_TOKEN: '${{ github.token }}' });
  const upload = steps.at(-1)!;
  assert.match(String(upload.uses), /^actions\/upload-artifact@[0-9a-f]{40}$/u);
  assert.equal(upload['continue-on-error'], true);
  assert.equal(upload.if, "${{ !cancelled() && github.event_name == 'merge_group' }}");
  assert.equal((upload.with as Workflow).path, '${{ runner.temp }}/queue-gate');
  assert.equal(placesOf('/runner/temp').artifact, '/runner/temp/queue-gate');
});

test("own files: the modules version 2 shares with version 1 are version 1's, byte for byte", () => {
  for (const name of ['imports.ts', 'module.ts', 'subject.ts', 'workflow.ts', 'would-run.ts'])
    assert.deepEqual(
      own(`scripts/queue-gate/v2/${name}`),
      own(`scripts/queue-gate/v1/${name}`),
      name,
    );
  const body = (version: string) =>
    own(`scripts/queue-gate/${version}/json.ts`)!.toString('utf8').split('\n').slice(1);
  assert.deepEqual(body('v2'), body('v1'));
});

test("own files: the enforcing list is the design note's, with the wrapper and the two scripts of version 2", () => {
  assert.deepEqual(ENFORCING, [
    '.github/workflows/',
    '.githooks/',
    'scripts/ci/',
    'scripts/pinned-review.ts',
    'scripts/pinned-gate.ts',
    'scripts/checked-gh.ts',
    'scripts/queue-gate/',
    'scripts/contract-head.ts',
    'scripts/gh-guard.ts',
  ]);
  const note = own('docs/design/queue-gate.md')!.toString('utf8');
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
    const { rules } = recordedRules((entry) => void (entry.sha = sha));
    assert.deepEqual(workflowEntries(rules), { kind: 'unreadable' }, String(sha));
    assert.notEqual(
      queueProblem(rules, { repositoryId: 1477678189, stage: 'observing', use: 'audit' }),
      undefined,
      String(sha),
    );
  }
});

// ---- The switch, with this repository's own files ------------------------------------------------

const V1_FILES = [
  'scripts/queue-gate/v1/imports.ts',
  'scripts/queue-gate/v1/json.ts',
  'scripts/queue-gate/v1/main.ts',
  'scripts/queue-gate/v1/module.ts',
  'scripts/queue-gate/v1/subject.ts',
  'scripts/queue-gate/v1/workflow.ts',
  'scripts/queue-gate/v1/would-run.ts',
];

/**
 * Version 1's would-run check, which judges the switch from B, over this repository's files: at S
 * the required file starts version 1 and the shadow is today's required file; X is today's tree, the
 * required file equal to that shadow and no shadow. `atX` changes X; `green` is the shadow's run.
 */
function switchCheck(atX: Record<string, string> = {}, green = true) {
  const S = B;
  const X = Q;
  const required = own(REQUIRED_PATH)!;
  const versionOne = Buffer.from(
    required
      .toString('utf8')
      .replace('node scripts/queue-gate/v2/main.ts', 'node scripts/queue-gate/v1/main.ts'),
  );
  const files = Object.fromEntries(
    [...V1_FILES, ...V2_FILES, PIN_PATH, CONFIG_PATH].map((file) => [file, own(file)!]),
  );
  const trees: Record<string, Record<string, Buffer>> = {
    [S]: { ...files, [REQUIRED_PATH]: versionOne, [SHADOW_PATH]: required },
    [X]: {
      ...files,
      [REQUIRED_PATH]: required,
      ...Object.fromEntries(Object.entries(atX).map(([file, text]) => [file, Buffer.from(text)])),
    },
  };
  const pin = JSON.parse(own(PIN_PATH)!.toString('utf8')) as { tag: string; commit: string };
  return wouldRunV1(
    { source: S, subject: X, launcher: 'scripts/queue-gate/v1/main.ts' },
    {
      blob: (commit, file) => trees[commit]?.[file] ?? null,
      readModule: readModuleV1,
      tagCommit: (tag) => (tag === pin.tag ? pin.commit : null),
      shadowRunGreen: (commit) => commit === S && green,
    },
  );
}

test('switch: version 1 admits this tree, the required file equal to the shadow at B and no shadow left', () => {
  assert.deepEqual(switchCheck(), []);
});

test('switch: without the shadow green on B, or with a changed file of either version, version 1 refuses it', () => {
  assert.deepEqual(switchCheck({}, false), ['required_file_changed']);
  assert.deepEqual(switchCheck({ 'scripts/queue-gate/v2/tool.ts': '// changed\nexport {};\n' }), [
    'required_file_changed',
  ]);
  assert.deepEqual(switchCheck({ 'scripts/queue-gate/v1/json.ts': '// changed\nexport {};\n' }), [
    'wrapper_changed',
  ]);
  assert.deepEqual(switchCheck({ [REQUIRED_PATH]: `${own(REQUIRED_PATH)!.toString('utf8')}\n` }), [
    'required_file_changed',
  ]);
});

// ---- The run as a whole ------------------------------------------------------------------------

interface QueueWorld {
  role?: 'required' | 'shadow';
  stage?: 'observing' | 'required';
  command?: boolean;
  install?: number | null;
  exit?: number | null;
  decision?: boolean;
  atQ?: Record<string, string>;
  /** Whether the rules of main hold the entry that binds the required file at main (S1). */
  bound?: boolean;
  /** Paths where something is already. */
  existing?: readonly string[];
}

/**
 * An invented queue run: S holds the wrapper's own files, with the required file and a shadow both
 * starting version 2 (the required workflow runs it from B, or the shadow runs it from Q); the pin's
 * tool and the gate answer as the world says.
 */
function queueSources(world: QueueWorld = {}) {
  const role = world.role ?? 'required';
  const S = role === 'shadow' ? Q : B;
  const workflowPath = role === 'shadow' ? SHADOW_PATH : REQUIRED_PATH;
  const config = JSON.stringify({
    delivery: { stages: [{ component: 'queue-gate', stage: world.stage ?? 'observing' }] },
  });
  const ownFiles: Record<string, Buffer> = Object.fromEntries(
    [REQUIRED_PATH, ...V2_FILES].map((file) => [file, own(file)!]),
  );
  ownFiles[SHADOW_PATH] = own(REQUIRED_PATH)!;
  ownFiles[PIN_PATH] = Buffer.from(JSON.stringify({ schemaVersion: 1, ...PIN }));
  ownFiles[CONFIG_PATH] = Buffer.from(config);
  const changed = Object.fromEntries(
    Object.entries(world.atQ ?? {}).map(([file, text]) => [file, Buffer.from(text)]),
  );
  const trees: Record<string, Record<string, Buffer>> = {
    [S]: ownFiles,
    [Q]: { ...ownFiles, ...changed },
  };
  if (world.command !== false) trees[PIN_COMMIT] = { [QUEUE_COMMAND_PATH]: Buffer.from('x') };
  const objects = new Map<string, Buffer>();
  const files = new Map<string, Buffer>();
  const written = new Map<string, string>();
  const runs: { args: readonly string[]; options: RunOptions }[] = [];
  const environment: Record<string, string> = {
    GITHUB_EVENT_NAME: 'merge_group',
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_REPOSITORY_ID: '4242',
    GITHUB_WORKFLOW_REF: `${REPOSITORY}/${workflowPath}@refs/heads/${role === 'shadow' ? `gh-readonly-queue/main/pr-7-${B}` : 'main'}`,
    GITHUB_WORKFLOW_SHA: S,
    GITHUB_SHA: Q,
    GITHUB_RUN_ID: '77',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_TOKEN: TOKEN,
    RUNNER_TEMP: '/runner/temp',
    PATH: '/usr/bin',
    HOME: '/home/runner',
  };
  const out = placesOf('/runner/temp').out;
  const sources: WrapperSources = {
    env: (name) => environment[name],
    eventText: () =>
      JSON.stringify({ merge_group: { base_ref: 'refs/heads/main', base_sha: B, head_sha: Q } }),
    git: (args) => {
      const [verb, ...rest] = args;
      if (verb === 'rev-parse' && rest[0] === 'HEAD') return answer(`${S}\n`);
      if (verb === 'rev-parse' && rest[2] === `${PIN_REF}^{commit}`)
        return answer(`${PIN_COMMIT}\n`);
      if (verb === 'rev-parse') return answer(`${B}\n`);
      if (verb === 'cat-file' && rest[0] === '-e') return answer('');
      if (verb === 'rev-list') return answer(`${Q} ${B}\n`);
      if (verb === 'ls-tree') {
        const content = trees[rest[1]!]?.[rest[3]!];
        if (content === undefined) return answer('');
        const oid = String(objects.size + 1).padStart(40, '0');
        objects.set(oid, content);
        return answer(`100644 blob ${oid}\t${rest[3]!}\0`);
      }
      if (verb === 'cat-file' && rest[0] === 'blob') return answer(objects.get(rest[1]!)!);
      if (verb === 'merge-base') return answer('');
      if (verb === 'ls-remote') return answer(`${PIN_COMMIT}\trefs/tags/${PIN.tag}\n`);
      if (verb === 'fetch' || verb === 'worktree') return answer('');
      if (verb === '-C' && rest[1] === 'rev-parse') return answer(`${PIN_COMMIT}\n`);
      if (verb === '-C' && rest[1] === 'status') return answer('');
      return answer('', 1);
    },
    run: (file, args, options) => {
      runs.push({ args: [file, ...args], options });
      if (args[0] === 'install') return answer('', world.install === undefined ? 0 : world.install);
      const exit = world.exit === undefined ? 1 : world.exit;
      files.set(
        `${out}/queue-run.json`,
        Buffer.from(`{"outcome":"blocked","exit":${String(exit)}}\n`),
      );
      files.set(`${out}/report.md`, Buffer.from('# Queue run of the gate: blocked\n'));
      if (world.decision ?? true) files.set(`${out}/decision.json`, Buffer.from('{}'));
      return answer('', exit);
    },
    which: (name) => `/usr/bin/${name}`,
    readFile: (file) => files.get(file) ?? null,
    makeNewFolder: (folder) => !(world.existing ?? []).includes(folder),
    writeFile: (file, text) => void written.set(file, text),
    readModule,
    node: '/usr/bin/node',
    api: async (apiPath) => {
      const entry = { repository_id: 4242, path: REQUIRED_PATH, ref: 'refs/heads/main' };
      const workflows = { type: 'workflows', parameters: { workflows: [entry] } };
      const rules = [{ type: 'merge_queue' }, ...(world.bound ? [workflows] : [])];
      if (apiPath.startsWith('/rules/')) return { status: 200, text: JSON.stringify(rules) };
      return { status: 404, text: '{"message":"Not Found"}' };
    },
  };
  return { sources, runs, written };
}

test('run: the required workflow judges the group commit with the pinned gate and reports it, green while observing', async () => {
  const world = queueSources();
  const run = await execute(world.sources);
  assert.equal(run.exitCode, 0, run.lines.join('\n'));
  assert.deepEqual(run.outcome?.gateReasons, ['queue_run_blocked']);
  assert.equal(run.outcome?.decided, true);
  assert.equal(run.outcome?.decision, 'would-block');
  assert.ok(run.lines.includes('### The pinned gate'));
  assert.ok(run.lines.includes('# Queue run of the gate: blocked'));
  const gate = world.runs.find((entry) => entry.args[2] === 'gate')!;
  assert.deepEqual(gate.args.slice(1, 4), [
    `/runner/temp/queue-gate-tool/packages/cli/src/main.ts`,
    'gate',
    'queue-run',
  ]);
  assert.ok(world.written.get('/runner/temp/queue-gate/wrapper.json')?.includes('"wrapper":"v2"'));
});

test('run: the required workflow under required, bound to its entry, is red on a blocked gate and green on a passed one', async () => {
  const blocked = await execute(queueSources({ stage: 'required', bound: true }).sources);
  assert.deepEqual(blocked.outcome?.subjectReasons, [], blocked.lines.join('\n'));
  assert.deepEqual(blocked.outcome?.gateReasons, ['queue_run_blocked']);
  assert.equal(blocked.exitCode, 1);
  const passed = await execute(queueSources({ stage: 'required', bound: true, exit: 0 }).sources);
  assert.equal(passed.outcome?.decision, 'would-pass', passed.lines.join('\n'));
  assert.equal(passed.exitCode, 0);
  // While the stage observes, the same blocked gate leaves the bound run green.
  const observing = await execute(queueSources({ bound: true }).sources);
  assert.equal(observing.exitCode, 0);
});

test('run: an output folder found before the run fails the wrapper; a tool or working folder found there leaves the tool unavailable', async () => {
  const stale = await execute(queueSources({ existing: ['/runner/temp/queue-gate'] }).sources);
  assert.equal(stale.exitCode, 1);
  assert.equal(stale.outcome, null);
  assert.ok(stale.lines.some((line) => line.startsWith('- wrapper_failed:')));
  for (const folder of ['/runner/temp/queue-gate-tool', '/runner/temp/queue-gate-cwd']) {
    const world = queueSources({ existing: [folder] });
    const run = await execute(world.sources);
    assert.deepEqual(run.outcome?.gateReasons, ['tool_unavailable'], folder);
    assert.ok(run.lines.includes('- gate: not started; tool_unavailable at step folders'), folder);
    assert.deepEqual(world.runs, [], folder);
  }
});

test('git: every Git process of the wrapper runs without the job token, with the rest of the environment', () => {
  assert.deepEqual(
    withoutToken({ PATH: '/usr/bin', GITHUB_TOKEN: TOKEN, GH_TOKEN: TOKEN, X: undefined }),
    {
      PATH: '/usr/bin',
    },
  );
  assert.deepEqual(TOKEN_VARIABLES, ['GITHUB_TOKEN', 'GH_TOKEN']);
});

test('token: the live run takes the job token out of its environment before it starts anything', () => {
  const environment: Record<string, string | undefined> = {
    PATH: '/usr/bin',
    GITHUB_TOKEN: TOKEN,
    GH_TOKEN: TOKEN,
  };
  assert.equal(takeToken(environment), TOKEN);
  assert.deepEqual(environment, { PATH: '/usr/bin' });
  // The twin: an environment without a token answers none and keeps the rest.
  const plain: Record<string, string | undefined> = { PATH: '/usr/bin' };
  assert.equal(takeToken(plain), undefined);
  assert.deepEqual(plain, { PATH: '/usr/bin' });
  // The entry hands the sources a token taken from the process environment, so that no child the
  // run starts (Git, the module reader's parser, the install) inherits it.
  const text = own(SELF)!.toString('utf8');
  assert.ok(text.includes('await execute(liveSources(takeToken(process.env)))'));
  assert.equal(text.match(/process\.env\.GITHUB_TOKEN/gu), null);
});

test('run: a tool that cannot be installed leaves the required workflow green while observing, the shadow red', async () => {
  const required = await execute(queueSources({ install: 1 }).sources);
  assert.equal(required.exitCode, 0, required.lines.join('\n'));
  assert.deepEqual(required.outcome?.gateReasons, ['tool_unavailable']);
  assert.ok(required.lines.includes('- gate: not started; tool_unavailable at step install'));
  const shadow = await execute(queueSources({ role: 'shadow', install: 1 }).sources);
  assert.equal(shadow.exitCode, 1);
  assert.equal(shadow.outcome?.role, 'shadow');
});

test('run: the shadow is green with a reported decision and red without one; its unbound source counts for nothing', async () => {
  const decided = await execute(queueSources({ role: 'shadow' }).sources);
  assert.equal(decided.exitCode, 0, decided.lines.join('\n'));
  assert.ok(decided.outcome?.subjectReasons.includes('source_unbound'));
  for (const world of [
    { exit: 2, decision: false },
    { exit: 3, decision: false },
    { exit: null },
  ] as QueueWorld[]) {
    const run = await execute(queueSources({ role: 'shadow', ...world }).sources);
    assert.equal(run.exitCode, 1, JSON.stringify(world));
  }
  const unsupported = await execute(queueSources({ role: 'shadow', command: false }).sources);
  assert.equal(unsupported.exitCode, 1);
  assert.deepEqual(unsupported.outcome?.pinReasons, ['pin_unsupported']);
  assert.ok(
    unsupported.lines.includes('- gate: not started; the pinned commit has no queue command'),
  );
});

test('run: a pin without the queue command starts no tool and no gate; the required workflow stays green observing', async () => {
  const world = queueSources({ command: false });
  const run = await execute(world.sources);
  assert.equal(run.exitCode, 0);
  assert.deepEqual(run.outcome?.pinReasons, ['pin_unsupported']);
  assert.deepEqual(world.runs, []);
});

test('run: a would-run reason is red in either role, the gate notwithstanding', async () => {
  const atQ = { [REQUIRED_PATH]: 'name: queue-gate\n' };
  for (const role of ['required', 'shadow'] as const) {
    const run = await execute(queueSources({ role, atQ }).sources);
    assert.equal(run.exitCode, 1, role);
    assert.ok(run.outcome?.wouldRunReasons.includes('workflow_unreadable'), role);
    assert.equal(run.outcome?.decided, true, role);
  }
});
