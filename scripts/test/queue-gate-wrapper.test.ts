// Check the active queue subject and the readers used to load the workflow.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { parseExactJson as starterJson } from '../pinned-review.ts';
import { launcherGraph } from '../queue-gate/v5/imports.ts';
import { parseExactJson } from '../queue-gate/v5/json.ts';
import { queueProblem } from '../ci/queue-rules.ts';
import { regularFileOf } from '../queue-gate/v5/tree.ts';
import {
  pullRequestSubject,
  queueSubject,
  workflowEntries,
  type MergeGroup,
  type RulesRead,
  type RunEnvironment,
  type SubjectGit,
} from '../queue-gate/v5/subject.ts';
import { stageOf } from '../queue-gate/v5/would-run.ts';
import { REQUIRED_PATH } from '../queue-gate/v5/workflow.ts';
import { parseExactJson as ciJson } from '../ci/exact-json.ts';
import { loadsAtRunTime, readModule } from '../queue-gate/v5/module.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPOSITORY = 'o/r';
const REPOSITORY_ID = 4242;
const B = 'b'.repeat(40);
const Q = 'c'.repeat(40);
const P = 'd'.repeat(40);
const OTHER = 'f'.repeat(40);
const MAIN_TIP = '9'.repeat(40);

// ---- Subject ---------------------------------------------------------------------------------

const ENTRY = {
  repositoryId: REPOSITORY_ID,
  path: REQUIRED_PATH,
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
});

test('a workflow commit other than the queue base is refused', () => {
  assert.deepEqual(queueSubject(queueRun({ workflowSha: Q }), GROUP, BOUND, gitWith()), [
    'source_sha',
  ]);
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
    [{ ...ENTRY, path: '.github/workflows/other.yml' }],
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
  for (const rules of [
    undefined,
    {},
    [{ parameters: {} }],
    [{ type: 'workflows', parameters: {} }],
    [rule({ ...entry, extra: 1 })],
    [rule({ ...entry, sha: 'short' })],
    [rule({ ...entry, sha: P })],
    [rule({ ...entry, ref: 'refs/heads/repair' })],
    [rule({ ...entry, repository_id: String(REPOSITORY_ID) })],
    [rule({ path: REQUIRED_PATH, ref: 'refs/heads/main' })],
    Array.from({ length: 100 }, () => ({ type: 'deletion' })),
  ])
    assert.deepEqual(workflowEntries(rules), { kind: 'unreadable' }, JSON.stringify(rules));
});

test('stage: the last queue-gate record decides; none is observing', () => {
  const stages = (...records: unknown[]) =>
    Buffer.from(JSON.stringify({ schemaVersion: 9, delivery: { stages: records } }));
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

test('tree entry: only a regular file at exactly the path is read; a link, an executable or a folder is not', () => {
  const oid = '1'.repeat(40);
  const path = 'scripts/queue-gate/v5/json.ts';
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

test('the recorded main rules bind the protected workflow to its repository and queue base', () => {
  const recorded = parseExactJson(
    readFileSync(path.join(ROOT, '.github/repository-settings.json'), 'utf8'),
  ) as {
    rulesets: { name: string; rules: unknown[] }[];
    organization_rulesets: { name: string; rules: unknown[] }[];
  };
  const rules = [
    ...recorded.rulesets.find((r) => r.name === 'main')!.rules,
    ...recorded.organization_rulesets.find((r) => r.name === 'temrax-queue-gate')!.rules,
  ];
  const read = workflowEntries(rules);
  assert.equal(read.kind, 'read');
  if (read.kind !== 'read') return;
  assert.equal(read.entries.length, 1);
  const { repositoryId } = read.entries[0]!;
  assert.equal(queueProblem(rules, { repositoryId, stage: 'required' }), undefined);
  const run = queueRun({ repositoryId: String(repositoryId) });
  assert.deepEqual(queueSubject(run, GROUP, read, gitWith()), []);
  assert.deepEqual(queueSubject({ ...run, workflowSha: Q }, GROUP, read, gitWith()), [
    'source_sha',
  ]);
});
