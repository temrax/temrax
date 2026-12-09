// The queue gate wrapper, version 1 (scripts/queue-gate/v1): the subject checks, the would-run
// check and the decision, each case with its permitted twin. Git, GitHub and Node's syntax check are
// replaced by invented answers, except in the last tests, which read the wrapper's own files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { REQUIRED_WORKFLOW } from '../ci/queue-rules.ts';
import { parseExactJson as starterJson } from '../pinned-review.ts';
import { importsOf, launcherGraph } from '../queue-gate/v1/imports.ts';
import { parseExactJson } from '../queue-gate/v1/json.ts';
import {
  SELF,
  decide,
  pinReasons,
  shadowRunGreenOf,
  syntaxOk,
  tagCommitOf,
} from '../queue-gate/v1/main.ts';
import {
  pullRequestSubject,
  queueSubject,
  workflowEntries,
  type MergeGroup,
  type RulesRead,
  type RunEnvironment,
  type SubjectGit,
} from '../queue-gate/v1/subject.ts';
import {
  CONFIG_PATH,
  PIN_PATH,
  stageOf,
  wouldRun,
  type WouldRunSources,
} from '../queue-gate/v1/would-run.ts';
import { checkWorkflow, REQUIRED_PATH, SHADOW_PATH } from '../queue-gate/v1/workflow.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPOSITORY = 'o/r';
const REPOSITORY_ID = 4242;
const B = 'b'.repeat(40);
const Q = 'c'.repeat(40);
const P = 'd'.repeat(40);
const PIN_COMMIT = 'e'.repeat(40);
const OTHER = 'f'.repeat(40);
const MAIN_TIP = '9'.repeat(40);

// ---- Subject ---------------------------------------------------------------------------------

const ENTRY = {
  repositoryId: REPOSITORY_ID,
  path: REQUIRED_PATH,
  ref: 'refs/heads/main',
  sha: null,
};
const BOUND: RulesRead = { kind: 'read', entries: [ENTRY] };
const GROUP: MergeGroup = { baseRef: 'refs/heads/main', baseSha: B, headSha: Q };

function queueRun(overrides: Partial<RunEnvironment> = {}): RunEnvironment {
  return {
    eventName: 'merge_group',
    repository: REPOSITORY,
    repositoryId: String(REPOSITORY_ID),
    workflowRef: `${REPOSITORY}/${REQUIRED_PATH}@refs/heads/main`,
    workflowSha: B,
    sha: Q,
    ...overrides,
  };
}

function gitWith(parents: readonly string[] = [B], ancestors: readonly string[] = [B]): SubjectGit {
  return {
    parents: (commit) => (commit === Q ? parents : []),
    isAncestor: (older, newer) => newer === MAIN_TIP && ancestors.includes(older),
    mainTip: MAIN_TIP,
  };
}

test('subject: a queue run bound to the active entry, its group and its one parent has no reason', () => {
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith()), []);
});

test('subject: the wrong event, or a group for another branch, is subject_event; its twin binds', () => {
  assert.deepEqual(queueSubject(queueRun({ eventName: 'pull_request' }), GROUP, BOUND, gitWith()), [
    'subject_event',
  ]);
  assert.deepEqual(
    queueSubject(queueRun(), { ...GROUP, baseRef: 'refs/heads/other' }, BOUND, gitWith()),
    ['subject_event'],
  );
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith()), []);
});

test('subject: a workflow ref other than the entry names is source_ref; the entry ref binds', () => {
  for (const workflowRef of [
    `${REPOSITORY}/${REQUIRED_PATH}@refs/heads/gh-readonly-queue/main/pr-7-${B}`,
    `${REPOSITORY}/.github/workflows/other.yml@refs/heads/main`,
    `x/y/${REQUIRED_PATH}@refs/heads/main`,
  ])
    assert.deepEqual(queueSubject(queueRun({ workflowRef }), GROUP, BOUND, gitWith()), [
      'source_ref',
    ]);
  const repair: RulesRead = {
    kind: 'read',
    entries: [{ ...ENTRY, ref: 'refs/heads/repair', sha: P }],
  };
  const repairRun = queueRun({
    workflowRef: `${REPOSITORY}/${REQUIRED_PATH}@refs/heads/repair`,
    workflowSha: P,
  });
  assert.deepEqual(queueSubject(repairRun, GROUP, repair, gitWith()), []);
});

test('subject: a workflow commit other than the base (branch pin) or the pinned commit is source_sha', () => {
  assert.deepEqual(queueSubject(queueRun({ workflowSha: Q }), GROUP, BOUND, gitWith()), [
    'source_sha',
  ]);
  const pinned: RulesRead = { kind: 'read', entries: [{ ...ENTRY, sha: P }] };
  assert.deepEqual(queueSubject(queueRun(), GROUP, pinned, gitWith()), ['source_sha']);
  assert.deepEqual(queueSubject(queueRun({ workflowSha: P }), GROUP, pinned, gitWith()), []);
});

test('subject: a commit of the run other than the group head is subject_head; the head binds', () => {
  assert.deepEqual(queueSubject(queueRun(), { ...GROUP, headSha: OTHER }, BOUND, gitWith()), [
    'subject_head',
  ]);
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith()), []);
});

test('subject: more than one parent, or one parent other than the base, is subject_parents', () => {
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith([B, OTHER])), [
    'subject_parents',
  ]);
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith([OTHER])), ['subject_parents']);
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith([])), ['subject_parents']);
  assert.deepEqual(queueSubject(queueRun(), GROUP, BOUND, gitWith([B])), []);
});

test('subject: no entry is source_unbound, two are source_ambiguous; another repository or path is no entry', () => {
  for (const entries of [
    [],
    [{ ...ENTRY, repositoryId: REPOSITORY_ID + 1 }],
    [{ ...ENTRY, path: '.github/workflows/queue-gate-shadow.yml' }],
  ])
    assert.deepEqual(queueSubject(queueRun(), GROUP, { kind: 'read', entries }, gitWith()), [
      'source_unbound',
    ]);
  assert.deepEqual(
    queueSubject(queueRun(), GROUP, { kind: 'read', entries: [ENTRY, ENTRY] }, gitWith()),
    ['source_ambiguous'],
  );
});

test('subject: unreadable rules fall back to the fixed pair, main and the base', () => {
  const unreadable: RulesRead = { kind: 'unreadable' };
  assert.deepEqual(queueSubject(queueRun(), GROUP, unreadable, gitWith()), ['rules_unreadable']);
  assert.deepEqual(queueSubject(queueRun({ workflowSha: P }), GROUP, unreadable, gitWith()), [
    'rules_unreadable',
    'source_sha',
  ]);
});

test('subject: a pull request run checks its event, the base main and its source', () => {
  const run = queueRun({ eventName: 'pull_request', sha: OTHER });
  assert.deepEqual(pullRequestSubject(run, 'main', BOUND, gitWith()), []);
  assert.deepEqual(pullRequestSubject(run, 'release', BOUND, gitWith()), ['subject_base']);
  assert.deepEqual(
    pullRequestSubject({ ...run, eventName: 'merge_group' }, 'main', BOUND, gitWith()),
    ['subject_event'],
  );
  // Under the branch pin the workflow commit is a commit of main.
  assert.deepEqual(pullRequestSubject(run, 'main', BOUND, gitWith([B], [])), ['source_sha']);
  const pinned: RulesRead = { kind: 'read', entries: [{ ...ENTRY, sha: P }] };
  assert.deepEqual(pullRequestSubject(run, 'main', pinned, gitWith()), ['source_sha']);
  assert.deepEqual(pullRequestSubject({ ...run, workflowSha: P }, 'main', pinned, gitWith()), []);
  // Before the entry: a repository workflow from the pull request's merge commit.
  const repository = queueRun({
    eventName: 'pull_request',
    workflowRef: `${REPOSITORY}/${REQUIRED_PATH}@refs/pull/7/merge`,
    workflowSha: OTHER,
    sha: OTHER,
  });
  assert.deepEqual(
    pullRequestSubject(repository, 'main', { kind: 'read', entries: [] }, gitWith()),
    ['source_unbound'],
  );
});

test('rules: the workflows entries are read exactly; any other form is unreadable', () => {
  const rule = (entry: Record<string, unknown>) => ({
    type: 'workflows',
    parameters: { do_not_enforce_on_create: false, workflows: [entry] },
    ruleset_source_type: 'Organization',
  });
  const entry = { repository_id: REPOSITORY_ID, path: REQUIRED_PATH, ref: 'refs/heads/main' };
  assert.deepEqual(workflowEntries([{ type: 'merge_queue' }, rule(entry)]), BOUND);
  assert.deepEqual(workflowEntries([rule({ ...entry, sha: null })]), BOUND);
  assert.deepEqual(workflowEntries([rule({ ...entry, sha: P })]), {
    kind: 'read',
    entries: [{ ...ENTRY, sha: P }],
  });
  for (const rules of [
    undefined,
    {},
    [{ parameters: {} }],
    [{ type: 'workflows', parameters: {} }],
    [rule({ ...entry, extra: 1 })],
    [rule({ ...entry, sha: 'short' })],
    [rule({ ...entry, repository_id: String(REPOSITORY_ID) })],
    [rule({ path: REQUIRED_PATH, ref: 'refs/heads/main' })],
    Array.from({ length: 100 }, () => ({ type: 'deletion' })),
  ])
    assert.deepEqual(workflowEntries(rules), { kind: 'unreadable' }, JSON.stringify(rules));
});

// ---- Would-run -------------------------------------------------------------------------------

const LAUNCHER = 'scripts/queue-gate/v1/main.ts';
const NEXT_LAUNCHER = 'scripts/queue-gate/v2/main.ts';
const BROKEN_SYNTAX = '/* broken syntax */';

type Workflow = Record<string, unknown>;

function workflow(launcher = LAUNCHER, change: (doc: Workflow) => void = () => {}): string {
  const doc: Workflow = {
    name: 'queue-gate',
    on: { pull_request: {}, merge_group: {} },
    permissions: {},
    jobs: {
      'queue-gate': {
        'runs-on': 'ubuntu-latest',
        steps: [{ uses: `actions/checkout@${'1'.repeat(40)}` }, { run: `node ${launcher}` }],
      },
    },
  };
  change(doc);
  return `# prettier-ignore\n${JSON.stringify(doc, null, 2)}\n`;
}

const jobOf = (doc: Workflow) => (doc.jobs as Record<string, Workflow>)['queue-gate']!;

const BASE_FILES: Record<string, string> = {
  [REQUIRED_PATH]: workflow(),
  [LAUNCHER]:
    "import { a } from './a.ts';\nimport { readFileSync } from 'node:fs';\nexport const b = [a, readFileSync];\n",
  'scripts/queue-gate/v1/a.ts': 'export const a = 1;\n',
  [PIN_PATH]: JSON.stringify({ schemaVersion: 1, tag: 'pin-8', commit: PIN_COMMIT }),
  [CONFIG_PATH]: JSON.stringify({
    delivery: { stages: [{ component: 'queue-gate', stage: 'observing' }] },
  }),
};

/** S and X with the base files, each changed as given (a null value removes the file). */
function commits(
  atSource: Record<string, string | null> = {},
  atSubject: Record<string, string | null> = {},
): Record<string, Record<string, string | null>> {
  return { [B]: { ...BASE_FILES, ...atSource }, [Q]: { ...BASE_FILES, ...atSubject } };
}

function sources(
  files: Record<string, Record<string, string | null>>,
  options: { tag?: string | null | 'unreadable'; shadowGreen?: boolean } = {},
): WouldRunSources {
  return {
    blob: (commit, file) => {
      const text = files[commit]?.[file];
      return text === undefined || text === null ? null : Buffer.from(text);
    },
    syntaxOk: (text) => !text.includes(BROKEN_SYNTAX),
    tagCommit: () => (options.tag === undefined ? PIN_COMMIT : options.tag),
    shadowRunGreen: (commit) => commit === B && (options.shadowGreen ?? true),
  };
}

function check(
  files: Record<string, Record<string, string | null>>,
  options: { tag?: string | null | 'unreadable'; shadowGreen?: boolean } = {},
) {
  return wouldRun({ source: B, subject: Q, launcher: LAUNCHER }, sources(files, options));
}

/** The same change at S and X: the repository workflow before the entry, S equal to X. */
function both(change: Record<string, string | null>) {
  return commits(change, change);
}

test('would-run: unchanged wrapper files, pin record and configuration hold', () => {
  assert.deepEqual(check(commits()), []);
});

test('would-run part 1: a changed or removed launcher file is wrapper_changed; other files are free', () => {
  assert.deepEqual(check(commits({}, { 'scripts/queue-gate/v1/a.ts': 'export const a = 2;\n' })), [
    'wrapper_changed',
  ]);
  assert.deepEqual(check(commits({}, { 'scripts/queue-gate/v1/a.ts': null })), [
    'wrapper_changed',
    'launcher_import_unresolved',
  ]);
  assert.deepEqual(check(commits({}, { 'scripts/queue-gate/v1/unused.ts': 'export {};\n' })), []);
  assert.deepEqual(check(commits({}, { 'packages/x/src/y.ts': 'export {};\n' })), []);
});

test('would-run part 2: the required file changes only by becoming the shadow, run green on S', () => {
  const next = workflow(NEXT_LAUNCHER);
  const nextFiles = {
    [SHADOW_PATH]: next,
    [NEXT_LAUNCHER]: 'export const v = 2;\n',
  };
  // The switch: S holds the shadow and its launcher; X makes the required file equal to it.
  const switched = commits(nextFiles, { ...nextFiles, [REQUIRED_PATH]: next });
  assert.deepEqual(check(switched), []);
  // Any other change of the required file.
  assert.deepEqual(check(commits({}, { [REQUIRED_PATH]: workflow(LAUNCHER, () => {}) + '\n' })), [
    'required_file_changed',
  ]);
  assert.deepEqual(
    check(commits(nextFiles, { ...nextFiles, [REQUIRED_PATH]: workflow(LAUNCHER) + ' ' })),
    ['required_file_changed'],
  );
  // The shadow did not run green on S.
  assert.deepEqual(check(switched, { shadowGreen: false }), ['required_file_changed']);
  // The shadow's launcher changes from S to X.
  assert.deepEqual(
    check(
      commits(nextFiles, {
        ...nextFiles,
        [REQUIRED_PATH]: next,
        [NEXT_LAUNCHER]: 'export const v = 3;\n',
      }),
    ),
    ['required_file_changed'],
  );
  // No shadow at S.
  assert.deepEqual(check(commits({}, { ...nextFiles, [REQUIRED_PATH]: next })), [
    'required_file_changed',
  ]);
});

test('would-run part 3: a missing required file is refused; its twin is present', () => {
  assert.deepEqual(check(both({ [REQUIRED_PATH]: null })), ['required_file_missing']);
  assert.deepEqual(check(commits({}, { [REQUIRED_PATH]: null })), [
    'required_file_changed',
    'required_file_missing',
  ]);
});

test('would-run part 3: a file outside the one form is workflow_unreadable', () => {
  const json = JSON.stringify(JSON.parse(workflow().slice('# prettier-ignore\n'.length)));
  for (const text of [
    json,
    `name: queue-gate\non:\n  merge_group: {}\n`,
    `# prettier-ignore\n${json.replace('"queue-gate"', "'queue-gate'")}`,
    `# prettier-ignore\n{"name": "a", "name": "b"}`,
    `# prettier-ignore\n[]`,
    `# prettier-ignore\r\n${json}`,
  ])
    assert.deepEqual(check(both({ [REQUIRED_PATH]: text })), ['workflow_unreadable'], text);
  assert.deepEqual(check(both({ [REQUIRED_PATH]: `# prettier-ignore\n${json}` })), []);
});

test('would-run part 3: broken triggers, jobs, needs, unpinned actions and launcher steps are named', () => {
  const cases: [string, (doc: Workflow) => void][] = [
    ['workflow_triggers', (doc) => void (doc.on = { pull_request: {} })],
    ['workflow_triggers', (doc) => void (doc.on = ['pull_request', 'merge_group'])],
    ['workflow_jobs', (doc) => void delete jobOf(doc)['runs-on']],
    ['workflow_jobs', (doc) => void (jobOf(doc).uses = './.github/workflows/other.yml')],
    ['workflow_needs', (doc) => void (jobOf(doc).needs = 'missing')],
    [
      'workflow_action_unpinned',
      (doc) => void ((jobOf(doc).steps as Workflow[])[0]!.uses = 'actions/checkout@v7'),
    ],
    [
      'workflow_launcher',
      (doc) => void (jobOf(doc).steps as Workflow[]).push({ run: `node ${LAUNCHER}` }),
    ],
    [
      'workflow_launcher',
      (doc) => void ((jobOf(doc).steps as Workflow[])[1]!.run = 'node scripts/other.ts'),
    ],
  ];
  for (const [reason, change] of cases)
    assert.deepEqual(
      checkWorkflow(Buffer.from(workflow(LAUNCHER, change))).reasons,
      [reason],
      reason,
    );
  // A job without steps has no launcher step either.
  assert.deepEqual(
    checkWorkflow(Buffer.from(workflow(LAUNCHER, (doc) => void (jobOf(doc).steps = [])))).reasons,
    ['workflow_jobs', 'workflow_launcher'],
  );
  // A cycle among jobs, and its acyclic twin.
  const twoJobs = (cyclic: boolean) =>
    workflow(LAUNCHER, (doc) => {
      const jobs = doc.jobs as Record<string, Workflow>;
      jobs.second = { 'runs-on': 'ubuntu-latest', steps: [{ run: 'true' }], needs: 'queue-gate' };
      if (cyclic) jobOf(doc).needs = ['second'];
    });
  assert.deepEqual(checkWorkflow(Buffer.from(twoJobs(true))).reasons, ['workflow_needs']);
  assert.deepEqual(checkWorkflow(Buffer.from(twoJobs(false))).reasons, []);
  assert.equal(checkWorkflow(Buffer.from(workflow())).launcher, LAUNCHER);
});

test('would-run part 3: the launcher graph at X passes the syntax check and resolves every import', () => {
  const launcher = (text: string) => both({ [LAUNCHER]: text });
  assert.deepEqual(check(launcher(`${BASE_FILES[LAUNCHER]}${BROKEN_SYNTAX}\n`)), [
    'launcher_syntax',
  ]);
  assert.deepEqual(check(launcher("import { c } from './c.ts';\nexport const d = c;\n")), [
    'launcher_import_unresolved',
  ]);
  for (const text of [
    "import { x } from 'some-package';\n",
    "import { x } from '../shared.ts';\n",
    "import { x } from './nested/x.ts';\n",
    "const x = await import('./a.ts');\n",
    "const x = require('./a.ts');\n",
    "import{ a } from './a.ts'\n",
  ])
    assert.deepEqual(check(launcher(text)), ['launcher_import_form'], text);
  // The twin: built-in modules and files of the own folder, multi-line and type-only included.
  assert.deepEqual(
    check(
      launcher(
        "import {\n  a,\n} from './a.ts';\nimport type { b } from './a.ts';\nimport 'node:process';\nexport { a } from './a.ts';\n",
      ),
    ),
    [],
  );
  // The shadow at X is checked the same way.
  assert.deepEqual(
    check(both({ [SHADOW_PATH]: workflow(NEXT_LAUNCHER), [NEXT_LAUNCHER]: BROKEN_SYNTAX })),
    ['launcher_syntax'],
  );
  assert.deepEqual(check(both({ [SHADOW_PATH]: workflow(NEXT_LAUNCHER) })), [
    'launcher_import_unresolved',
  ]);
  assert.deepEqual(
    check(both({ [SHADOW_PATH]: workflow(NEXT_LAUNCHER), [NEXT_LAUNCHER]: 'export {};\n' })),
    [],
  );
});

test('would-run part 3: the pin record must have its form and name the commit its tag names at origin', () => {
  for (const pin of [
    null,
    '{}',
    'not json',
    JSON.stringify({ schemaVersion: 1, tag: 'v1', commit: PIN_COMMIT }),
  ])
    assert.deepEqual(check(both({ [PIN_PATH]: pin })), ['pin_unreadable'], String(pin));
  assert.deepEqual(check(commits(), { tag: OTHER }), ['pin_tag_mismatch']);
  assert.deepEqual(check(commits(), { tag: null }), ['pin_tag_mismatch']);
  assert.deepEqual(check(commits(), { tag: 'unreadable' }), ['pin_tag_unreadable']);
  assert.deepEqual(check(commits(), { tag: PIN_COMMIT }), []);
});

test('would-run part 3: an unparsable configuration or an unknown queue-gate stage is named', () => {
  for (const config of [null, '{', '[]', '{"a": 1, "a": 2}'])
    assert.deepEqual(check(both({ [CONFIG_PATH]: config })), ['config_unreadable'], String(config));
  for (const config of [
    '{"delivery": []}',
    '{"delivery": {"stages": {}}}',
    '{"delivery": {"stages": ["x"]}}',
    '{"delivery": {"stages": [{"component": "queue-gate", "stage": "off"}]}}',
  ])
    assert.deepEqual(check(both({ [CONFIG_PATH]: config })), ['config_stage_unreadable'], config);
  for (const config of ['{}', '{"delivery": {}}', '{"delivery": {"stages": []}}'])
    assert.deepEqual(check(both({ [CONFIG_PATH]: config })), [], config);
});

test('stage: the last queue-gate record decides; none is observing', () => {
  const stages = (...records: unknown[]) =>
    Buffer.from(JSON.stringify({ delivery: { stages: records } }));
  assert.deepEqual(stageOf(stages()), { stage: 'observing' });
  assert.deepEqual(
    stageOf(
      stages(
        { component: 'queue-gate', stage: 'required' },
        { component: 'gate', stage: 'observing' },
      ),
    ),
    { stage: 'required' },
  );
  assert.deepEqual(
    stageOf(
      stages(
        { component: 'queue-gate', stage: 'required' },
        { component: 'queue-gate', stage: 'observing' },
      ),
    ),
    { stage: 'observing' },
  );
});

// ---- Decision and pin ------------------------------------------------------------------------

test('decision: the would-run check always blocks; other reasons block only when required', () => {
  const at = (stage: 'observing' | 'required', subject: string[], pin: string[], would: string[]) =>
    decide('queue', stage, subject as never, pin as never, would as never);
  assert.deepEqual(
    [at('observing', [], [], []).decision, at('observing', [], [], []).red],
    ['would-pass', false],
  );
  assert.deepEqual(
    [
      at('observing', ['source_unbound'], ['pin_unsupported'], []).decision,
      at('observing', ['source_unbound'], ['pin_unsupported'], []).red,
    ],
    ['would-block', false],
  );
  assert.equal(at('observing', [], [], ['wrapper_changed']).red, true);
  assert.equal(at('required', [], ['pin_unsupported'], []).red, true);
  assert.equal(at('required', ['source_sha'], [], []).red, true);
  assert.equal(at('required', [], [], []).red, false);
});

test('pin: version 1 starts no gate; a known pin is unsupported, any other unknown', () => {
  const record = Buffer.from(
    JSON.stringify({ schemaVersion: 1, tag: 'pin-8', commit: PIN_COMMIT }),
  );
  assert.deepEqual(
    pinReasons(record, () => PIN_COMMIT),
    ['pin_unsupported'],
  );
  assert.deepEqual(
    pinReasons(record, () => OTHER),
    ['pin_unknown'],
  );
  assert.deepEqual(
    pinReasons(record, () => 'unreadable'),
    ['pin_unknown'],
  );
  assert.deepEqual(
    pinReasons(null, () => PIN_COMMIT),
    ['pin_unknown'],
  );
});

test('tag: the peeled line of an annotated tag names the commit, else the tag line itself', () => {
  assert.equal(
    tagCommitOf(`${OTHER}\trefs/tags/pin-8\n${PIN_COMMIT}\trefs/tags/pin-8^{}\n`, 'pin-8'),
    PIN_COMMIT,
  );
  assert.equal(tagCommitOf(`${PIN_COMMIT}\trefs/tags/pin-8\n`, 'pin-8'), PIN_COMMIT);
  assert.equal(tagCommitOf('', 'pin-8'), null);
  assert.equal(tagCommitOf('garbage\n', 'pin-8'), 'unreadable');
});

test('shadow run: only the newest repository-workflow run of the shadow path on S, succeeded', () => {
  const workflows = 'https://api.github.com/repos/o/r/actions/workflows';
  const run = (overrides: Record<string, unknown>) => ({
    id: 10,
    path: SHADOW_PATH,
    event: 'merge_group',
    head_sha: B,
    workflow_id: 77,
    workflow_url: `${workflows}/77`,
    status: 'completed',
    conclusion: 'success',
    ...overrides,
  });
  const green = (...runs: unknown[]) => shadowRunGreenOf({ workflow_runs: runs }, B, workflows);
  assert.equal(green(run({})), true);
  assert.equal(green(run({ conclusion: 'failure' })), false);
  assert.equal(green(run({}), run({ id: 11, conclusion: 'failure' })), false);
  assert.equal(green(run({ event: 'pull_request' })), false);
  assert.equal(green(run({ head_sha: Q })), false);
  assert.equal(green(run({ path: REQUIRED_PATH })), false);
  assert.equal(
    green(run({ workflow_url: 'https://api.github.com/repos/o/r/actions/required_workflows/77' })),
    false,
  );
  assert.equal(shadowRunGreenOf(undefined, B, workflows), false);
});

// ---- The wrapper's own files -----------------------------------------------------------------

test('syntax: the real check refuses broken and non-erasable modules, imports included; its twin passes', () => {
  const imports = "import { x } from './y.ts';\n";
  assert.equal(syntaxOk(`${imports}const a: number = 1;\nexport const b = a + x;\n`), true);
  for (const body of [
    'const = ;\n',
    'const a: = 1;\n',
    'enum E { A }\n',
    'let a = 1;\nlet a = 2;\n',
    'export const b = ;\n',
  ])
    assert.equal(syntaxOk(`${imports}${body}`), false, body);
  assert.equal(syntaxOk('const = ;\n'), false);
});

const own = (file: string) => {
  try {
    return readFileSync(path.join(ROOT, file));
  } catch {
    return null;
  }
};

test('own files: the required file has its form, and its launcher graph reads whole and passes', () => {
  assert.equal(REQUIRED_WORKFLOW, REQUIRED_PATH);
  const required = own(REQUIRED_PATH);
  assert.ok(required);
  const found = checkWorkflow(required);
  assert.deepEqual(found, { reasons: [], launcher: SELF });
  const graph = launcherGraph(SELF, own, syntaxOk);
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), [
    'scripts/queue-gate/v1/imports.ts',
    'scripts/queue-gate/v1/json.ts',
    'scripts/queue-gate/v1/main.ts',
    'scripts/queue-gate/v1/subject.ts',
    'scripts/queue-gate/v1/workflow.ts',
    'scripts/queue-gate/v1/would-run.ts',
  ]);
  for (const file of graph.files)
    assert.ok(!('reason' in importsOf(own(file)!.toString('utf8'))), file);
});

test('own files: the required workflow reads only, holds no secret, cache or install, and has no shadow yet', () => {
  const document = parseExactJson(
    own(REQUIRED_PATH)!.toString('utf8').slice('# prettier-ignore\n'.length),
  ) as Workflow;
  assert.deepEqual(document.permissions, {});
  const job = jobOf(document);
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read' });
  const text = own(REQUIRED_PATH)!.toString('utf8');
  for (const forbidden of ['secrets.', 'actions/cache', 'pnpm', 'npm ', 'environment'])
    assert.ok(!text.includes(forbidden), forbidden);
  assert.equal(own(SHADOW_PATH), null);
});

test('json: the wrapper reads JSON exactly as the starter does', () => {
  for (const text of [
    '{"a":1}',
    '{"a":1,"a":2}',
    '{"a":1.0}',
    '{"__proto__":1}',
    '[1,{"b":[2]}]',
    '{',
  ]) {
    let ours: unknown;
    let theirs: unknown;
    try {
      ours = parseExactJson(text);
    } catch {
      ours = 'refused';
    }
    try {
      theirs = starterJson(text);
    } catch {
      theirs = 'refused';
    }
    assert.deepEqual(ours, theirs, text);
  }
});
