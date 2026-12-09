// The queue gate wrapper, version 1 (scripts/queue-gate/v1): the subject checks, the would-run
// check and the decision, each case with its permitted twin. Git, GitHub and Node's syntax check are
// replaced by invented answers, except in the last tests, which read the wrapper's own files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { REQUIRED_WORKFLOW } from '../ci/queue-rules.ts';
import { parseExactJson as starterJson } from '../pinned-review.ts';
import { launcherGraph } from '../queue-gate/v1/imports.ts';
import { parseExactJson } from '../queue-gate/v1/json.ts';
import {
  SELF,
  decide,
  execute,
  pinReasons,
  regularFileOf,
  shadowRunGreenOf,
  tagCommitOf,
  type WrapperSources,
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
import { parseExactJson as ciJson } from '../ci/exact-json.ts';
import { loadsAtRunTime, readModule } from '../queue-gate/v1/module.ts';
import { textModuleReader } from './support/queue-gate-text-module.ts';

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
    readModule: textModuleReader(BROKEN_SYNTAX),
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
});

test('tag: a doubled, foreign or malformed advertisement is unreadable, never its last line', () => {
  for (const answer of [
    'garbage\n',
    `${OTHER}\trefs/tags/pin-8\n${PIN_COMMIT}\trefs/tags/pin-8\n`,
    `${OTHER}\trefs/tags/pin-8\n${OTHER}\trefs/tags/pin-8^{}\n${PIN_COMMIT}\trefs/tags/pin-8^{}\n`,
    `${PIN_COMMIT}\trefs/tags/pin-80\n`,
    `${PIN_COMMIT}\trefs/heads/pin-8\n`,
    `${PIN_COMMIT}\trefs/tags/pin-8^{}\n`,
    `${PIN_COMMIT}\trefs/tags/pin-8\textra\n`,
  ])
    assert.equal(tagCommitOf(answer, 'pin-8'), 'unreadable', answer);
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
  const green = (...runs: unknown[]) =>
    shadowRunGreenOf({ total_count: runs.length, workflow_runs: runs }, B, workflows);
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
  // A newer run that cannot be read is no reason to take an older green one.
  assert.equal(green(run({}), run({ id: 11, conclusion: 'failure', workflow_id: '77' })), false);
  assert.equal(
    green(run({}), run({ id: 11, conclusion: 'failure', head_sha: 'not-a-commit' })),
    false,
  );
  assert.equal(green(run({}), { id: 11 }), false);
  // An incomplete list is no evidence.
  assert.equal(shadowRunGreenOf({ total_count: 2, workflow_runs: [run({})] }, B, workflows), false);
  assert.equal(shadowRunGreenOf({ workflow_runs: [run({})] }, B, workflows), false);
  assert.equal(shadowRunGreenOf(undefined, B, workflows), false);
});

test('tree entry: only a regular file at exactly the path is read; a link, an executable or a folder is not', () => {
  const oid = '1'.repeat(40);
  const path = 'scripts/queue-gate/v1/json.ts';
  assert.equal(regularFileOf(`100644 blob ${oid}\t${path}\0`, path), oid);
  for (const answer of [
    `120000 blob ${oid}\t${path}\0`,
    `100755 blob ${oid}\t${path}\0`,
    `040000 tree ${oid}\t${path}\0`,
    `160000 commit ${oid}\t${path}\0`,
    `100644 blob ${oid}\tother.ts\0`,
    `100644 blob ${oid}\t${path}\x00100644 blob ${oid}\t${path}\x00`,
    '',
  ])
    assert.equal(regularFileOf(answer, path), null, answer);
});

test('would-run: a launcher file turned into a link (read as no regular file) is wrapper_changed', () => {
  // The live reader answers null for anything but a regular file, whatever bytes a link holds.
  assert.deepEqual(check(commits({}, { 'scripts/queue-gate/v1/a.ts': null })), [
    'wrapper_changed',
    'launcher_import_unresolved',
  ]);
});

// ---- The module reader -----------------------------------------------------------------------

test('module reader: V8 reads every static import and re-export, comments and multi-line forms included', () => {
  const read = readModule(
    [
      "import { a } from './a.ts';",
      "import type { T } from './types.ts';",
      "export * from /* a comment */ './extra.ts';",
      'export {',
      '  b,',
      "} from './b.ts';",
      "import /* before */ 'node:process';",
      'export const c: number = 1;',
    ].join('\n'),
  );
  assert.deepEqual(read, {
    parses: true,
    specifiers: ['./a.ts', './extra.ts', './b.ts', 'node:process'],
  });
});

test('module reader: a broken or non-erasable module does not parse; its twin does', () => {
  const imports = "import { x } from './y.ts';\n";
  assert.equal(
    readModule(`${imports}const a: number = 1;\nexport const b = a + x;\n`).parses,
    true,
  );
  for (const body of [
    'const = ;\n',
    'const a: = 1;\n',
    'enum E { A }\n',
    'let a = 1;\nlet a = 2;\n',
    'export const b = ;\n',
  ])
    assert.deepEqual(readModule(`${imports}${body}`), { parses: false, specifiers: null }, body);
});

test('module reader: a dynamic import or CommonJS loading cannot be read as a static request', () => {
  for (const text of [
    "const m = await import('./a.ts');\n",
    "import { createRequire } from 'node:module';\nexport const r = createRequire;\n",
    "export const r = typeof require === 'function' ? require('./a.ts') : null;\n",
    "const m = await import /* a comment */ ('./late.ts');\n",
    "const m = await import // a comment\n  ('./late.ts');\n",
    "export const r = require /* c */ /* d */ ('./a.ts');\n",
  ])
    assert.deepEqual(readModule(text), { parses: true, specifiers: null }, text);
});

test('run-time loading: a call after import or require, comments between included; its twins are not', () => {
  for (const text of [
    "import('./a.ts')",
    "import /* c */ ('./a.ts')",
    "import\n// c\n('./a.ts')",
    "require ( './a.ts' )",
    'const make = createRequire;',
    "const text = 'import (';",
  ])
    assert.equal(loadsAtRunTime(text), true, text);
  for (const text of [
    "import { a } from './a.ts';",
    'const url = import.meta.url;',
    'const important = 1; const required = 2; requireSomething();',
    '// a dynamic import is refused',
  ])
    assert.equal(loadsAtRunTime(text), false, text);
});

test('graph with the module reader: an unknown node: module or a comment-hidden re-export is refused', () => {
  const files: Record<string, string> = {
    'v/main.ts': "import 'node:not_a_builtin';\nexport {};\n",
  };
  const at = (file: string) => (files[file] === undefined ? null : Buffer.from(files[file]!));
  assert.deepEqual(launcherGraph('v/main.ts', at, readModule, true).reasons, [
    'launcher_import_form',
  ]);
  files['v/main.ts'] = "export * from /* hidden */ './extra.ts';\n";
  assert.deepEqual(launcherGraph('v/main.ts', at, readModule, true).reasons, [
    'launcher_import_unresolved',
  ]);
  files['v/extra.ts'] = "import { readFileSync } from 'node:fs';\nexport const f = readFileSync;\n";
  const twin = launcherGraph('v/main.ts', at, readModule, true);
  assert.deepEqual(twin, { reasons: [], files: ['v/main.ts', 'v/extra.ts'] });
});

// ---- The wrapper's own files -----------------------------------------------------------------

const own = (file: string) => {
  try {
    return readFileSync(path.join(ROOT, file));
  } catch {
    return null;
  }
};

const OWN_FILES = [
  'scripts/queue-gate/v1/imports.ts',
  'scripts/queue-gate/v1/json.ts',
  'scripts/queue-gate/v1/main.ts',
  'scripts/queue-gate/v1/module.ts',
  'scripts/queue-gate/v1/subject.ts',
  'scripts/queue-gate/v1/workflow.ts',
  'scripts/queue-gate/v1/would-run.ts',
];

test('own files: the required file has its form, and its launcher graph reads whole and passes', () => {
  assert.equal(REQUIRED_WORKFLOW, REQUIRED_PATH);
  const required = own(REQUIRED_PATH);
  assert.ok(required);
  const found = checkWorkflow(required);
  assert.deepEqual(found, { reasons: [], launcher: SELF });
  const graph = launcherGraph(SELF, own, readModule, true);
  assert.deepEqual(graph.reasons, []);
  assert.deepEqual([...graph.files].sort(), OWN_FILES);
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

test('json: the wrapper and the CI scripts read JSON exactly as the starter does', () => {
  const outcome = (reader: (text: string) => unknown, text: string) => {
    try {
      return reader(text);
    } catch {
      return 'refused';
    }
  };
  for (const text of [
    '{"a":1}',
    '{"a":1,"a":2}',
    '{"a":1.0}',
    '{"__proto__":1}',
    '[1,{"b":[2]}]',
    '{',
  ])
    for (const reader of [parseExactJson, ciJson])
      assert.deepEqual(outcome(reader, text), outcome(starterJson, text), text);
});

// ---- The run as a whole ------------------------------------------------------------------------

/**
 * An invented checkout for a pull request run: S holds the wrapper's own files, X the same files
 * changed as given; `main` is a third commit. Git, the event file and GitHub are answered here.
 */
function runSources(
  options: {
    rulesText?: string;
    eventText?: string;
    failApi?: boolean;
    atX?: Record<string, string>;
  } = {},
): WrapperSources {
  const S = '3'.repeat(40);
  const X = '4'.repeat(40);
  const MAIN = '5'.repeat(40);
  const ownFiles = Object.fromEntries(
    [REQUIRED_PATH, ...OWN_FILES, PIN_PATH, CONFIG_PATH].map((file) => [file, own(file)!]),
  );
  const changed = Object.fromEntries(
    Object.entries(options.atX ?? {}).map(([file, text]) => [file, Buffer.from(text)]),
  );
  const trees: Record<string, Record<string, Buffer>> = {
    [S]: ownFiles,
    [X]: { ...ownFiles, ...changed },
  };
  const objects = new Map<string, Buffer>();
  const pin = JSON.parse(own(PIN_PATH)!.toString('utf8')) as { tag: string; commit: string };
  const env: Record<string, string> = {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_REPOSITORY_ID: '4242',
    GITHUB_WORKFLOW_REF: `o/r/${REQUIRED_PATH}@refs/pull/7/merge`,
    GITHUB_WORKFLOW_SHA: S,
    GITHUB_SHA: X,
  };
  const answer = (stdout: Buffer | string, status = 0) => ({
    status,
    stdout: typeof stdout === 'string' ? Buffer.from(stdout) : stdout,
  });
  return {
    env: (name) => env[name],
    eventText: () =>
      options.eventText ?? JSON.stringify({ pull_request: { number: 7, base: { ref: 'main' } } }),
    git: (args) => {
      const [verb, ...rest] = args;
      if (verb === 'rev-parse' && rest[0] === 'HEAD') return answer(`${S}\n`);
      if (verb === 'rev-parse') return answer(`${MAIN}\n`);
      if (verb === 'cat-file' && rest[0] === '-e') return answer('');
      if (verb === 'ls-tree') {
        const content = trees[rest[1]!]?.[rest[3]!];
        if (content === undefined) return answer('');
        const oid = String(objects.size + 1).padStart(40, '0');
        objects.set(oid, content);
        return answer(`100644 blob ${oid}\t${rest[3]!}\0`);
      }
      if (verb === 'cat-file' && rest[0] === 'blob') return answer(objects.get(rest[1]!)!);
      if (verb === 'merge-base') return answer('');
      if (verb === 'ls-remote') return answer(`${pin.commit}\trefs/tags/${pin.tag}\n`);
      return answer('', 1);
    },
    readModule,
    api: async (apiPath) => {
      if (options.failApi) throw new Error('the network is gone');
      if (apiPath.startsWith('/rules/'))
        return { status: 200, text: options.rulesText ?? '[{"type":"merge_queue"}]' };
      return { status: 404, text: '{"message":"Not Found"}' };
    },
  };
}

test('run: a pull request run before the entry is green, unbound, and its would-run check holds', async () => {
  const run = await execute(runSources());
  assert.equal(run.exitCode, 0, run.lines.join('\n'));
  assert.deepEqual(run.outcome?.subjectReasons, ['source_unbound']);
  assert.deepEqual(run.outcome?.wouldRunReasons, []);
});

test('run: hostile rule metadata is shown, not thrown; a doubled entry key makes the rules unreadable', async () => {
  const hostile = await execute(
    runSources({ rulesText: '[{"type":"merge_queue","ruleset_source_type":{"toString":1}}]' }),
  );
  assert.equal(hostile.exitCode, 0, hostile.lines.join('\n'));
  const doubled = await execute(
    runSources({
      rulesText: `[{"type":"workflows","parameters":{"workflows":[{"repository_id":4242,"path":"${REQUIRED_PATH}","ref":"refs/pull/7/merge","ref":"refs/heads/main"}]}}]`,
    }),
  );
  // Read with JSON.parse, the entry would bind this run's ref; read exactly, it binds nothing.
  assert.deepEqual(doubled.outcome?.subjectReasons, ['rules_unreadable', 'source_ref']);
  const unreachable = await execute(runSources({ failApi: true }));
  assert.equal(unreachable.exitCode, 0);
  assert.deepEqual(unreachable.outcome?.subjectReasons, ['rules_unreadable', 'source_ref']);
});

test('run: any failure of the wrapper is red, with wrapper_failed and no outcome', async () => {
  for (const eventText of ['{"pull_request": {"number": 7, "number": 8}}', 'not json']) {
    const run = await execute(runSources({ eventText }));
    assert.equal(run.exitCode, 1, eventText);
    assert.equal(run.outcome, null);
    assert.ok(run.lines.some((line) => line.startsWith('- wrapper_failed:')));
  }
});

test('run: a would-run reason on X is red even while observing; its twin is green', async () => {
  const broken = await execute(runSources({ atX: { [CONFIG_PATH]: '{' } }));
  assert.equal(broken.exitCode, 1);
  assert.deepEqual(broken.outcome?.wouldRunReasons, ['config_unreadable']);
  const changedLauncher = await execute(
    runSources({ atX: { 'scripts/queue-gate/v1/json.ts': '// changed\nexport {};\n' } }),
  );
  assert.equal(changedLauncher.exitCode, 1);
  assert.ok(changedLauncher.outcome?.wouldRunReasons.includes('wrapper_changed'));
  const twin = await execute(runSources({ atX: { 'docs/other.md': 'text\n' } }));
  assert.equal(twin.exitCode, 0);
});
