// The five adapter parts of `stack-node` (REQ-STACK-001) answered over the protocol text and read
// back with the core's exact reader (claim 8 at the adapter response). The runner here is an
// invented stand-in; the shipped runners are composed and tested in the entry layer.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import {
  parseStackResponse,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import { stepDraftIsCanonical, stepIdentity } from '@temrax/schema/verify';
import {
  bindLaunchers,
  isInside,
  nodeStack,
  serveStackRequest,
  type StackRunner,
} from '@temrax/stack-node';
import { lockfileOf } from './support/lockfile.ts';

const tree = 'a'.repeat(40);
/** A project without a workspace declaration. */
const noWorkspaces = () => ({ outcome: 'found', folders: [] }) as const;

/** An invented project; its `pnpm-lock.yaml` declares the stand-in packages it holds (row M7.6n). */
function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-node-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const all = 'pnpm-lock.yaml' in files ? files : { ...files, 'pnpm-lock.yaml': lockfileOf(files) };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const compiler = {
  'node_modules/typescript/package.json': JSON.stringify({
    name: 'typescript',
    version: '7.0.2',
    bin: { tsc: './bin/tsc' },
  }),
  'node_modules/typescript/bin/tsc': '',
};
const toyProject = {
  'package.json': JSON.stringify({ scripts: { test: 'toy', build: 'tsc -p --version' } }),
  'tsconfig.json': '{}',
  ...compiler,
};

const toyEvidence = {
  cases: { total: 2, passed: 2, failed: 0, skipped: 0 },
  files: [{ path: 'test/a.test.mjs', testKind: 'toy-unit', cases: 2, failed: 0 }],
  fingerprint: null,
  images: [],
};

/** An invented runner: its tests are named, its command is `toy <members>`, it lists nothing. */
function toyRunner(
  tests: readonly string[] | null,
  overrides: Partial<StackRunner> = {},
  definite = true,
): StackRunner {
  return {
    runner: 'toy',
    runnerVersion: 3,
    testKind: 'toy-unit',
    tests: () =>
      tests === null ? { outcome: 'unknown' } : { outcome: 'found', files: tests, definite },
    wholeSuite: false,
    reportExtension: 'xml',
    obligations: (members) => [{ name: '', members, capture: false }],
    outputs: (report) => [report],
    command: (obligation) => ({
      tool: 'node',
      args: ['toy.mjs', ...obligation.members],
      cwd: '.',
    }),
    reportsOnStdout: false,
    listing: () => null,
    inventory: () => {
      throw new Error('not listable');
    },
    qualify: (step) =>
      step.runner === 'toy'
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' },
    evidence: () => toyEvidence,
    read: () => toyEvidence,
    ...overrides,
  };
}

function ask<K extends StackOperation>(
  root: string,
  runner: StackRunner,
  operation: K,
  input: Extract<StackRequest, { operation: K }>['input'],
  reportRoot?: string,
) {
  const request = stackRequestText<K>(operation, tree, input as never);
  const response = serveStackRequest(
    request,
    nodeStack({ root, reportRoot, runners: [runner], workspaces: noWorkspaces }),
  );
  const answer = parseStackResponse<K>(response, request);
  return answer.outcome === 'answered'
    ? { outcome: answer.outcome, output: answer.output }
    : { outcome: answer.outcome, reason: answer.reason };
}

test('describe names the adapter, its runners and the fixed steps with the project compiler', (t) => {
  const root = project(t, toyProject);
  const answer = ask(root, toyRunner([]), 'describe', {});
  assert.equal(answer.outcome, 'answered');
  if (answer.outcome !== 'answered') return;
  assert.equal(answer.output.adapter, 'node');
  assert.deepEqual(answer.output.runners, [{ runner: 'toy', runnerVersion: 3 }]);
  assert.deepEqual(answer.output.testKinds, ['toy-unit']);
  // The type check keeps build information out; the project's build script never reaches a command.
  assert.deepEqual(
    answer.output.fixed.map((step) => [step.label, step.class, step.command.args, step.outputs]),
    [
      [
        'typecheck',
        'static',
        [
          '--noEmit',
          '--incremental',
          'false',
          '--composite',
          'false',
          '--pretty',
          'false',
          '-p',
          'tsconfig.json',
        ],
        [],
      ],
    ],
  );
  for (const step of answer.output.fixed) {
    // The compiler by its identity in the lockfile, never a launcher path (row M7.6n).
    assert.match(step.command.tool, /^pkg-[0-9a-f]{48}$/u);
    assert.equal(stepDraftIsCanonical(step), true);
  }
});

test('a type-checked project without its own compiler is unavailable, never unchecked', (t) => {
  const root = project(t, { 'package.json': '{}', 'tsconfig.json': '{}' });
  assert.deepEqual(ask(root, toyRunner([]), 'describe', {}), {
    outcome: 'refused',
    reason: 'unavailable',
  });
  const plain = project(t, { 'package.json': '{}' });
  const answer = ask(plain, toyRunner([]), 'describe', {});
  assert.deepEqual(answer.outcome === 'answered' && answer.output.fixed, []);
});

/** The step tool of the type check `describe` plans for `root`. */
function typecheckTool(root: string): string {
  const answer = ask(root, toyRunner([]), 'describe', {});
  assert.equal(answer.outcome, 'answered');
  return answer.outcome === 'answered' ? answer.output.fixed[0]!.command.tool : '';
}

test('planning names the compiler without its launcher; a launcher really outside, or no file, never binds', (t) => {
  // Since row M7.6n the plan names the compiler by its identity, so where its launcher lies is the
  // run's question: the run binds only a regular file really inside the checkout.
  const outside = project(t, { tsc: '' });
  const root = project(t, {
    'package.json': '{}',
    'tsconfig.json': '{}',
    'node_modules/typescript/package.json': compiler['node_modules/typescript/package.json'],
  });
  try {
    symlinkSync(outside, join(root, 'node_modules/typescript/bin'), 'junction');
  } catch {
    t.skip('no links on this host');
    return;
  }
  const tool = typecheckTool(root);
  assert.deepEqual(
    bindLaunchers(root, [tool]).map((binding) => binding.outcome),
    ['unreadable'],
  );
  const folder = project(t, {
    'package.json': '{}',
    'tsconfig.json': '{}',
    'node_modules/typescript/package.json': compiler['node_modules/typescript/package.json'],
    'node_modules/typescript/bin/tsc/inside': '',
  });
  assert.deepEqual(
    bindLaunchers(folder, [typecheckTool(folder)]).map((binding) => binding.outcome),
    ['unreadable'],
  );
});

test('a compiler that resolves outside the checkout never binds', (t) => {
  const outside = project(t, compiler);
  const root = project(t, {
    'package.json': '{}',
    'tsconfig.json': '{}',
    'pnpm-lock.yaml': lockfileOf(compiler),
  });
  try {
    symlinkSync(join(outside, 'node_modules'), join(root, 'node_modules'), 'junction');
  } catch {
    t.skip('no links on this host');
    return;
  }
  assert.deepEqual(
    bindLaunchers(root, [typecheckTool(root)]).map((binding) => binding.outcome),
    ['unreadable'],
  );
});

test('layout classes every path once and leaves unknown names unmapped', (t) => {
  const root = project(t, toyProject);
  const answer = ask(root, toyRunner(['test/a.test.mjs']), 'layout', {
    paths: [
      'README.md',
      'logo.png',
      'package.json',
      'src/a.ts',
      'test/a.test.mjs',
      'tsconfig.build.json',
    ],
  });
  assert.deepEqual(
    answer.outcome === 'answered' && answer.output.classes.map((entry) => entry.class),
    ['documentation', null, 'configuration', 'source', 'test', 'configuration'],
  );
});

test('tier 1: any change affects the whole suite; an unmapped change is named unknown', (t) => {
  const root = project(t, toyProject);
  const tests = ['test/a.test.mjs', 'test/b.test.mjs'];
  const narrow = ask(root, toyRunner(tests), 'affected', { changed: ['src/a.ts'] });
  const unmapped = ask(root, toyRunner(tests), 'affected', { changed: ['logo.png'] });
  for (const answer of [narrow, unmapped]) {
    assert.equal(answer.outcome, 'answered');
    if (answer.outcome !== 'answered') return;
    assert.deepEqual(answer.output.groups, [{ group: 'toy', members: tests }]);
  }
  assert.deepEqual(narrow.outcome === 'answered' && narrow.output.unknown, []);
  assert.deepEqual(unmapped.outcome === 'answered' && unmapped.output.unknown, ['logo.png']);
});

test('unknown or empty tests are no selection, never an empty one', (t) => {
  const root = project(t, toyProject);
  for (const runner of [toyRunner(null), toyRunner([])])
    assert.deepEqual(ask(root, runner, 'affected', { changed: ['src/a.ts'] }), {
      outcome: 'refused',
      reason: 'unavailable',
    });
  assert.deepEqual(ask(root, toyRunner(null), 'layout', { paths: ['a.ts'] }), {
    outcome: 'refused',
    reason: 'unavailable',
  });
});

test('steps carry the runner command as data, its qualification and no listing', (t) => {
  const root = project(t, toyProject);
  const answer = ask(root, toyRunner(['test/a.test.mjs']), 'steps', {
    groups: [{ group: 'toy', members: ['test/a.test.mjs'] }],
  });
  assert.equal(answer.outcome, 'answered');
  if (answer.outcome !== 'answered') return;
  const [entry] = answer.output.steps;
  assert.deepEqual(entry!.step.command, {
    tool: 'node',
    args: ['toy.mjs', 'test/a.test.mjs'],
    cwd: '.',
  });
  assert.deepEqual(entry!.step.outputs, ['.temrax/reports/toy.xml']);
  assert.deepEqual(entry!.qualification, { outcome: 'qualified', reason: null });
  assert.equal(entry!.listing, null);
  assert.deepEqual(entry!.report, { path: '.temrax/reports/toy.xml', stdout: false });
});

test('a group of members its runner does not run is refused', (t) => {
  const root = project(t, toyProject);
  for (const groups of [
    [{ group: 'toy', members: ['test/other.test.mjs'] }],
    [{ group: 'vitest', members: ['test/a.test.mjs'] }],
  ])
    assert.deepEqual(ask(root, toyRunner(['test/a.test.mjs']), 'steps', { groups }), {
      outcome: 'refused',
      reason: 'invalid_request',
    });
});

test('a large suite is split into steps the argument limit can carry', (t) => {
  const root = project(t, toyProject);
  const tests = Array.from(
    { length: 1001 },
    (_, index) => `test/t${String(index).padStart(4, '0')}.test.mjs`,
  );
  const answer = ask(root, toyRunner(tests), 'steps', {
    groups: [{ group: 'toy', members: tests }],
  });
  assert.deepEqual(
    answer.outcome === 'answered' &&
      answer.output.steps.map((entry) => [entry.step.label, entry.step.members.length]),
    [
      ['toy-1', 1000],
      ['toy-2', 1],
    ],
  );
});

function testStepOf(root: string, runner: StackRunner) {
  const answer = ask(root, runner, 'steps', {
    groups: [{ group: 'toy', members: ['test/a.test.mjs'] }],
  });
  if (answer.outcome !== 'answered') throw new Error('steps refused');
  const draft: StepDraft = answer.output.steps[0]!.step;
  return identifyStep(draft);
}

test('a runner without list mode answers not_listable, so the run itself is its inventory', (t) => {
  const root = project(t, toyProject);
  const runner = toyRunner(['test/a.test.mjs']);
  const step = testStepOf(root, runner);
  assert.deepEqual(ask(root, runner, 'inventory', { steps: [step], reports: [] }), {
    outcome: 'answered',
    output: { steps: [{ step: step.id, outcome: 'not_listable', files: null }] },
  });
});

test('a listing report the runner cannot read is a failed inventory', (t) => {
  const root = project(t, { ...toyProject, '.temrax/reports/toy.list.json': 'x' });
  const listing = toyRunner(['test/a.test.mjs'], {
    listing: (_members, report) => ({
      tool: 'node',
      args: ['toy.mjs', '--list'],
      cwd: '.',
      report,
      stdout: false,
    }),
  });
  const step = testStepOf(root, listing);
  const reports = [{ step: step.id, report: '.temrax/reports/toy.list.json' }];
  const answer = ask(root, listing, 'inventory', { steps: [step], reports });
  assert.deepEqual(answer.outcome === 'answered' && answer.output.steps[0]!.outcome, 'failed');
  const reading = toyRunner(['test/a.test.mjs'], {
    listing: listing.listing,
    inventory: () => [{ path: 'test/a.test.mjs', testKind: 'toy-unit', cases: 2 }],
  });
  const read = ask(root, reading, 'inventory', { steps: [step], reports });
  assert.deepEqual(read.outcome === 'answered' && read.output.steps[0]!.outcome, 'listed');
});

test('evidence of a missing or refused report is tool_failed; a read report answers', (t) => {
  const root = project(t, toyProject);
  const runner = toyRunner(['test/a.test.mjs']);
  const step = testStepOf(root, runner);
  const input = { step, report: '.temrax/reports/toy.xml', exit: 0 };
  assert.deepEqual(ask(root, runner, 'evidence', input), {
    outcome: 'refused',
    reason: 'tool_failed',
  });
  mkdirSync(join(root, '.temrax/reports'), { recursive: true });
  writeFileSync(join(root, '.temrax/reports/toy.xml'), '<testsuites/>');
  const refusing = toyRunner(['test/a.test.mjs'], {
    read: () => {
      throw new Error('unreadable');
    },
  });
  assert.deepEqual(ask(root, refusing, 'evidence', input), {
    outcome: 'refused',
    reason: 'tool_failed',
  });
  const answer = ask(root, runner, 'evidence', input);
  assert.deepEqual(answer.outcome === 'answered' && answer.output.cases.total, 2);
});

test('evidence for a report that is not the step output is refused', (t) => {
  const root = project(t, toyProject);
  const runner = toyRunner(['test/a.test.mjs']);
  const step = testStepOf(root, runner);
  assert.deepEqual(ask(root, runner, 'evidence', { step, report: 'package.json', exit: 0 }), {
    outcome: 'refused',
    reason: 'invalid_request',
  });
});

test('a request the reader refuses is answered invalid_request', (t) => {
  const root = project(t, toyProject);
  const response = serveStackRequest(
    '{"protocol":"temrax-stack","version":2}',
    nodeStack({ root, runners: [], workspaces: noWorkspaces }),
  );
  assert.equal(JSON.parse(response).reason, 'invalid_request');
});

test('a build or static step has nothing to list', (t) => {
  const root = project(t, toyProject);
  const described = ask(root, toyRunner([]), 'describe', {});
  if (described.outcome !== 'answered') throw new Error('describe refused');
  const typecheck = identifyStep(described.output.fixed[0]!);
  assert.deepEqual(ask(root, toyRunner([]), 'inventory', { steps: [typecheck], reports: [] }), {
    outcome: 'answered',
    output: { steps: [{ step: typecheck.id, outcome: 'not_listable', files: null }] },
  });
});

test('a report reached through a link is no report', (t) => {
  const root = project(t, toyProject);
  const elsewhere = project(t, { 'toy.xml': '<testsuites/>' });
  const reports = project(t, {});
  const runner = toyRunner(['test/a.test.mjs']);
  const step = testStepOf(root, runner);
  mkdirSync(join(reports, '.temrax'), { recursive: true });
  try {
    symlinkSync(elsewhere, join(reports, '.temrax', 'reports'), 'junction');
  } catch {
    t.skip('no links on this host');
    return;
  }
  assert.deepEqual(
    ask(root, runner, 'evidence', { step, report: '.temrax/reports/toy.xml', exit: 0 }, reports),
    {
      outcome: 'refused',
      reason: 'tool_failed',
    },
  );
});

test('containment is the platform path relation: other drives, shares and climbs are outside', () => {
  const root = String.raw`C:\toy\project`;
  for (const target of [
    String.raw`\\server\share\typescript\bin\tsc`,
    String.raw`D:\toy\project\tsc`,
    String.raw`C:\toy\other\tsc`,
    String.raw`C:\toy\project`,
    String.raw`C:\toy`,
  ])
    assert.equal(isInside(root, target, win32), false, target);
  for (const target of [
    String.raw`C:\toy\project\node_modules\tsc`,
    String.raw`c:\toy\project\..x\tsc`,
  ])
    assert.equal(isInside(root, target, win32), true, target);
  assert.equal(isInside('/toy/project', '/toy/project/node_modules/tsc', posix), true);
  for (const target of ['/toy/other/tsc', '/toy/project', '/toy'])
    assert.equal(isInside('/toy/project', target, posix), false, target);
});

/** A second invented runner, named `other`, whose tests are candidates unless said otherwise. */
function otherRunner(tests: readonly string[], definite = false): StackRunner {
  return { ...toyRunner(tests, {}, definite), runner: 'other', testKind: 'other-unit' };
}

test('a definite claim takes a candidate; two candidates or two definite claims refuse', (t) => {
  const root = project(t, toyProject);
  const shared = ['test/a.test.mjs', 'test/b.test.mjs'];
  const stack = (runners: readonly StackRunner[]) => {
    const request = stackRequestText('affected', tree, { changed: [] });
    return parseStackResponse<'affected'>(
      serveStackRequest(request, nodeStack({ root, runners, workspaces: noWorkspaces })),
      request,
    );
  };
  const taken = stack([toyRunner(['test/a.test.mjs'], {}, true), otherRunner(shared)]);
  assert.deepEqual(taken.outcome === 'answered' && taken.output.groups, [
    { group: 'other', members: ['test/b.test.mjs'] },
    { group: 'toy', members: ['test/a.test.mjs'] },
  ]);
  for (const runners of [
    [toyRunner(shared, {}, false), otherRunner(shared, false)],
    [toyRunner(shared, {}, true), otherRunner(shared, true)],
  ])
    assert.equal(stack(runners).outcome, 'refused');
});

test('an image obligation is its own step that needs capture, labelled after its group', (t) => {
  const root = project(t, toyProject);
  const imaging = toyRunner(['test/a.test.mjs', 'test/b.test.mjs'], {
    obligations: (members) => [
      { name: '', members, capture: false },
      { name: 'image', members: [members[0]!], capture: true },
    ],
    reportsOnStdout: true,
  });
  const answer = ask(root, imaging, 'steps', {
    groups: [{ group: 'toy', members: ['test/a.test.mjs', 'test/b.test.mjs'] }],
  });
  assert.equal(answer.outcome, 'answered');
  if (answer.outcome !== 'answered') return;
  assert.deepEqual(
    answer.output.steps.map((entry) => [
      entry.step.label,
      entry.step.members,
      entry.step.needs.capture,
      entry.report,
    ]),
    [
      [
        'toy',
        ['test/a.test.mjs', 'test/b.test.mjs'],
        false,
        { path: '.temrax/reports/toy.xml', stdout: true },
      ],
      [
        'toy-image',
        ['test/a.test.mjs'],
        true,
        { path: '.temrax/reports/toy-image.xml', stdout: true },
      ],
    ],
  );
});

test('evidence hands the runner its listing report when it has a list mode', (t) => {
  const root = project(t, {
    ...toyProject,
    '.temrax/reports/toy.xml': '<testsuites/>',
    '.temrax/reports/toy.list.json': 'toy listing',
  });
  let given: string | null = 'unset';
  const listing = toyRunner(['test/a.test.mjs'], {
    listing: (obligation, report) => ({
      tool: 'node',
      args: ['toy.mjs', '--list', ...obligation.members],
      cwd: '.',
      report,
      stdout: false,
    }),
    read: (input) => {
      given = input.listing === null ? null : Buffer.from(input.listing).toString('utf8');
      return toyEvidence;
    },
  });
  const step = testStepOf(root, listing);
  const answer = ask(root, listing, 'evidence', {
    step,
    report: '.temrax/reports/toy.xml',
    exit: 0,
  });
  assert.equal(answer.outcome, 'answered');
  assert.equal(given, 'toy listing');
});

test('the listing is found through the report path the step identity binds, never its label', (t) => {
  const root = project(t, {
    ...toyProject,
    '.temrax/reports/toy.xml': '<testsuites/>',
    '.temrax/reports/toy.list.json': 'toy listing',
    '.temrax/reports/other.list.json': 'other listing',
  });
  let given: string | null = 'unset';
  const listing = toyRunner(['test/a.test.mjs'], {
    listing: (_obligation, report) => ({
      tool: 'node',
      args: ['toy.mjs', '--list'],
      cwd: '.',
      report,
      stdout: false,
    }),
    inventory: () => [{ path: 'test/a.test.mjs', testKind: 'toy-unit', cases: 2 }],
    read: (input) => {
      given = input.listing === null ? null : Buffer.from(input.listing).toString('utf8');
      return toyEvidence;
    },
  });
  const step = testStepOf(root, listing);
  // The label is not identity: a step relabelled `other` keeps its id and its own listing.
  const relabelled = { ...step, label: 'other' };
  assert.equal(stepIdentity(relabelled), step.id);
  const answer = ask(root, listing, 'evidence', {
    step: relabelled,
    report: '.temrax/reports/toy.xml',
    exit: 0,
  });
  assert.equal(answer.outcome, 'answered');
  assert.equal(given, 'toy listing');
  const elsewhere = [{ step: step.id, report: '.temrax/reports/other.list.json' }];
  assert.deepEqual(ask(root, listing, 'inventory', { steps: [relabelled], reports: elsewhere }), {
    outcome: 'refused',
    reason: 'invalid_request',
  });
  const own = [{ step: step.id, report: '.temrax/reports/toy.list.json' }];
  const inventory = { steps: [relabelled], reports: own };
  const empty = project(t, {});
  const missing = ask(root, listing, 'inventory', inventory, empty);
  assert.equal(missing.outcome === 'answered' && missing.output.steps[0]!.outcome, 'failed');
  const listed = ask(project(t, toyProject), listing, 'inventory', inventory, root);
  assert.deepEqual(listed.outcome === 'answered' && listed.output.steps[0]!.outcome, 'listed');
});

/** A runner that runs its whole suite and writes a second output next to its report. */
function wholeRunner(tests: readonly string[], overrides: Partial<StackRunner> = {}): StackRunner {
  return toyRunner(tests, {
    wholeSuite: true,
    command: (_obligation, report) => ({ tool: 'node', args: ['toy.mjs', report], cwd: '.' }),
    outputs: (report) => [report.replace(/\.xml$/u, '.extra.json'), report],
    ...overrides,
  });
}

test('a whole-suite runner answers for all of its files in one step, never in chunks', (t) => {
  const root = project(t, toyProject);
  const tests = Array.from(
    { length: 1001 },
    (_, index) => `test/t${String(index).padStart(4, '0')}.test.mjs`,
  );
  const answer = ask(root, wholeRunner(tests), 'steps', {
    groups: [{ group: 'toy', members: tests }],
  });
  assert.deepEqual(
    answer.outcome === 'answered' &&
      answer.output.steps.map((entry) => [
        entry.step.label,
        entry.step.members.length,
        entry.step.outputs,
      ]),
    [['toy', 1001, ['.temrax/reports/toy.extra.json', '.temrax/reports/toy.xml']]],
  );
  assert.deepEqual(
    ask(root, wholeRunner(tests), 'steps', { groups: [{ group: 'toy', members: tests.slice(1) }] }),
    { outcome: 'refused', reason: 'invalid_request' },
  );
});

test('evidence hands the runner its other outputs; a missing one is tool_failed', (t) => {
  const root = project(t, { ...toyProject, '.temrax/reports/toy.xml': '<testsuites/>' });
  let given: readonly string[] = [];
  const runner = wholeRunner(['test/a.test.mjs'], {
    read: (input) => {
      given = input.outputs.map((bytes) => Buffer.from(bytes).toString('utf8'));
      return toyEvidence;
    },
  });
  const step = testStepOf(root, runner);
  const input = { step, report: '.temrax/reports/toy.xml', exit: 0 };
  const checkout = project(t, {
    ...toyProject,
    '.temrax/reports/toy.extra.json': 'wrong',
    '.temrax/reports/toy.xml': 'stale',
  });
  const evidence = (reports: string) => ask(checkout, runner, 'evidence', input, reports);
  for (const reports of [project(t, {}), root])
    assert.deepEqual(evidence(reports), { outcome: 'refused', reason: 'tool_failed' });
  writeFileSync(join(root, '.temrax/reports/toy.extra.json'), 'extra');
  assert.equal(evidence(root).outcome, 'answered');
  assert.deepEqual(given, ['extra']);
  // Only the step's report is a report: its other output is not.
  assert.deepEqual(
    ask(root, runner, 'evidence', { ...input, report: '.temrax/reports/toy.extra.json' }),
    { outcome: 'refused', reason: 'invalid_request' },
  );
});

test('a whole-suite runner that offers files but keeps none leaves the suite unknown', (t) => {
  const root = project(t, toyProject);
  const request = stackRequestText('affected', tree, { changed: [] });
  const stack = (runners: readonly StackRunner[]) =>
    parseStackResponse<'affected'>(
      serveStackRequest(request, nodeStack({ root, runners, workspaces: noWorkspaces })),
      request,
    );
  // Its candidates are all another runner's for sure: its configuration may select other files.
  const whole = { ...wholeRunner(['test/a.test.mjs']), runner: 'whole', testKind: 'whole-unit' };
  const candidate = {
    ...whole,
    tests: () => ({ outcome: 'found', files: ['test/a.test.mjs'], definite: false }) as const,
  };
  const taken = stack([toyRunner(['test/a.test.mjs']), candidate]);
  assert.deepEqual(
    [taken.outcome, taken.outcome === 'refused' && taken.reason],
    ['refused', 'unavailable'],
  );
  // A whole-suite runner that offers nothing does not apply and never blocks the others.
  const none = {
    ...whole,
    tests: () => ({ outcome: 'found', files: [], definite: true }) as const,
  };
  assert.equal(stack([toyRunner(['test/a.test.mjs']), none]).outcome, 'answered');
});

test('a JSON report is named with its extension and its listing next to it', (t) => {
  const root = project(t, toyProject);
  const runner = wholeRunner(['test/a.test.mjs'], {
    reportExtension: 'json',
    outputs: (report) => [report],
    listing: (_obligation, report) => ({
      tool: 'node',
      args: ['toy.mjs'],
      cwd: '.',
      report,
      stdout: true,
    }),
  });
  const answer = ask(root, runner, 'steps', {
    groups: [{ group: 'toy', members: ['test/a.test.mjs'] }],
  });
  assert.equal(answer.outcome, 'answered');
  if (answer.outcome !== 'answered') return;
  const [entry] = answer.output.steps;
  assert.deepEqual(entry!.report, { path: '.temrax/reports/toy.json', stdout: false });
  assert.equal(entry!.listing?.report, '.temrax/reports/toy.list.json');
});
