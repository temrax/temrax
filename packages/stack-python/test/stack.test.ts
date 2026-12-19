// The five adapter parts of `stack-python` (REQ-STACK-001) answered over the protocol text and read
// back with the core's exact reader (claim 8 at the adapter response). The runner here is an
// invented stand-in; the shipped `pytest` runner is composed and tested in the entry layer.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import {
  parseStackResponse,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  classifyPath,
  pythonStack,
  servePythonRequest,
  type PythonRunner,
} from '@temrax/stack-python';

const tree = 'c'.repeat(40);

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-python-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const toyTests = ['tests/test_cups.py', 'tests/test_lid.py'];

/** An invented runner: a listing `path=count` per line, a report that is the word `ok`. */
function toyRunner(
  tests: readonly string[] | null,
  overrides: Partial<PythonRunner> = {},
): PythonRunner {
  const readListing = (listing: Uint8Array) => {
    const text = new TextDecoder().decode(listing);
    if (text === 'unreadable') throw new Error('unreadable listing');
    return text
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const [path, cases] = line.split('=');
        return { path: path!, testKind: 'toy-unit', cases: Number(cases) };
      });
  };
  return {
    runner: 'toy',
    runnerVersion: 2,
    testKind: 'toy-unit',
    tests: () => (tests === null ? { outcome: 'unknown' } : { outcome: 'found', files: tests }),
    command: (report) => ({ tool: 'python', args: ['-m', 'toy', `--out=${report}`], cwd: '.' }),
    listing: (report) =>
      report.endsWith('.xml')
        ? {
            tool: 'python',
            args: ['-m', 'toy', '--list'],
            cwd: '.',
            report: report.replace(/\.xml$/u, '.list.txt'),
            stdout: true,
          }
        : null,
    inventory: (listing) => readListing(listing),
    read: ({ report, listing }) => {
      if (new TextDecoder().decode(report) !== 'ok') throw new Error('unreadable report');
      const files = readListing(listing!).map((file) => ({ ...file, failed: 0 }));
      const total = files.reduce((sum, file) => sum + file.cases, 0);
      return {
        cases: { total, passed: total, failed: 0, skipped: 0 },
        files,
        fingerprint: null,
        images: [],
      };
    },
    qualify: (step) =>
      step.runner === 'toy'
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' },
    evidence: () => {
      throw new Error('needs a listing');
    },
    ...overrides,
  };
}

function ask<K extends StackOperation>(
  root: string,
  runners: readonly PythonRunner[],
  operation: K,
  input: Extract<StackRequest, { operation: K }>['input'],
  reportRoot?: string,
) {
  const request = stackRequestText<K>(operation, tree, input as never);
  const response = servePythonRequest(request, pythonStack({ root, reportRoot, runners }));
  const answer = parseStackResponse<K>(response, request);
  return answer.outcome === 'answered'
    ? { outcome: answer.outcome, output: answer.output }
    : { outcome: answer.outcome, reason: answer.reason };
}

function toyStep(members: readonly string[] = toyTests): StepDraft {
  return {
    label: 'toy',
    class: 'test',
    testKind: 'toy-unit',
    runner: 'toy',
    members: [...members],
    command: { tool: 'python', args: ['-m', 'toy', '--out=.temrax/reports/toy.xml'], cwd: '.' },
    inputs: 'repository',
    outputs: ['.temrax/reports/toy.xml'],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  };
}

test('describe names the adapter and its runners; a Python project has no fixed steps', (t) => {
  const answer = ask(project(t, {}), [toyRunner([])], 'describe', {});
  assert.deepEqual(answer, {
    outcome: 'answered',
    output: {
      adapter: 'python',
      adapterVersion: 1,
      pathClasses: ['configuration', 'documentation', 'source', 'test'],
      testKinds: ['toy-unit'],
      runners: [{ runner: 'toy', runnerVersion: 2 }],
      riskClasses: [],
      fixed: [],
    },
  });
});

test('layout classifies test, configuration, source and documentation paths', (t) => {
  const paths = [
    'README.md',
    'docs/guide.rst',
    'notes.txt',
    'pyproject.toml',
    'requirements-dev.txt',
    'src/brew/conftest.py',
    'src/brew/kettle.py',
    'src/brew/kettle.pyi',
    'tests/test_cups.py',
    'tests/test_notes.txt',
    'uv.lock',
  ];
  const answer = ask(project(t, {}), [toyRunner(toyTests)], 'layout', { paths });
  assert.deepEqual(answer.outcome === 'answered' && answer.output.classes, [
    { path: 'README.md', class: 'documentation' },
    { path: 'docs/guide.rst', class: 'documentation' },
    { path: 'notes.txt', class: null },
    { path: 'pyproject.toml', class: 'configuration' },
    { path: 'requirements-dev.txt', class: 'configuration' },
    { path: 'src/brew/conftest.py', class: 'configuration' },
    { path: 'src/brew/kettle.py', class: 'source' },
    { path: 'src/brew/kettle.pyi', class: 'source' },
    { path: 'tests/test_cups.py', class: 'test' },
    { path: 'tests/test_notes.txt', class: null },
    { path: 'uv.lock', class: 'configuration' },
  ]);
  assert.equal(classifyPath('tests/test_notes.txt', new Set(['tests/test_notes.txt'])), 'test');
  assert.deepEqual(ask(project(t, {}), [toyRunner(null)], 'layout', { paths }), {
    outcome: 'refused',
    reason: 'unavailable',
  });
});

test('affected is the whole suite of each runner; unmapped changes are unknown', (t) => {
  const root = project(t, {});
  const answer = ask(root, [toyRunner(toyTests)], 'affected', {
    changed: ['data.bin', 'src/brew/kettle.py'],
  });
  assert.deepEqual(answer, {
    outcome: 'answered',
    output: {
      tests: toyTests.map((path) => ({ path, testKind: 'toy-unit' })),
      groups: [{ group: 'toy', members: toyTests }],
      unknown: ['data.bin'],
    },
  });
  // An unreadable suite, an empty one, or a file two runners claim is no selection.
  for (const runners of [
    [toyRunner(null)],
    [toyRunner([])],
    [toyRunner(toyTests), toyRunner(['tests/test_cups.py'], { runner: 'other' })],
  ])
    assert.deepEqual(ask(root, runners, 'affected', { changed: [] }), {
      outcome: 'refused',
      reason: 'unavailable',
    });
});

test('steps propose one whole-suite step with its listing and its report', (t) => {
  const root = project(t, {});
  const answer = ask(root, [toyRunner(toyTests)], 'steps', {
    groups: [{ group: 'toy', members: toyTests }],
  });
  assert.equal(answer.outcome, 'answered');
  const [entry] = answer.outcome === 'answered' ? answer.output.steps : [];
  assert.deepEqual(entry, {
    group: 'toy',
    step: toyStep(),
    qualification: { outcome: 'qualified', reason: null },
    listing: {
      tool: 'python',
      args: ['-m', 'toy', '--list'],
      cwd: '.',
      report: '.temrax/reports/toy.list.txt',
      stdout: true,
    },
    report: { path: '.temrax/reports/toy.xml', stdout: false },
  });
  assert.ok(stepDraftIsCanonical(entry!.step));
  // A part of the suite, more than it, or another runner's group is not a step of this adapter.
  for (const groups of [
    [{ group: 'toy', members: ['tests/test_cups.py'] }],
    [{ group: 'toy', members: [...toyTests, 'tests/test_more.py'] }],
    [{ group: 'other', members: toyTests }],
  ])
    assert.deepEqual(ask(root, [toyRunner(toyTests)], 'steps', { groups }), {
      outcome: 'refused',
      reason: 'invalid_request',
    });
});

test('inventory is listed only from the listing report at the path the listing names', (t) => {
  const root = project(t, {
    '.temrax/reports/toy.list.txt': 'tests/test_cups.py=2\ntests/test_lid.py=1\n',
    '.temrax/reports/bad.list.txt': 'unreadable',
  });
  const step = identifyStep(toyStep());
  const runners = [toyRunner(toyTests)];
  const inventory = (reports: { step: string; report: string }[], steps = [step]) =>
    ask(root, runners, 'inventory', { steps, reports });
  assert.deepEqual(inventory([{ step: step.id, report: '.temrax/reports/toy.list.txt' }]), {
    outcome: 'answered',
    output: {
      steps: [
        {
          step: step.id,
          outcome: 'listed',
          files: [
            { path: 'tests/test_cups.py', testKind: 'toy-unit', cases: 2 },
            { path: 'tests/test_lid.py', testKind: 'toy-unit', cases: 1 },
          ],
        },
      ],
    },
  });
  // No listing report, or one that cannot be read: the start blocks.
  assert.deepEqual(inventory([]), {
    outcome: 'answered',
    output: { steps: [{ step: step.id, outcome: 'failed', files: null }] },
  });
  const unreadable = toyRunner(toyTests, {
    inventory: () => {
      throw new Error('unreadable');
    },
  });
  assert.deepEqual(
    ask(root, [unreadable], 'inventory', {
      steps: [step],
      reports: [{ step: step.id, report: '.temrax/reports/toy.list.txt' }],
    }),
    { outcome: 'answered', output: { steps: [{ step: step.id, outcome: 'failed', files: null }] } },
  );
  // A listing report at another path than the step's listing names is not this step's.
  assert.deepEqual(inventory([{ step: step.id, report: '.temrax/reports/bad.list.txt' }]), {
    outcome: 'refused',
    reason: 'invalid_request',
  });
  // A step that is not a test has nothing to list.
  const check = identifyStep({
    ...toyStep(),
    class: 'static',
    testKind: null,
    runner: null,
    members: [],
  });
  assert.deepEqual(inventory([], [check]), {
    outcome: 'answered',
    output: { steps: [{ step: check.id, outcome: 'not_listable', files: null }] },
  });
});

test('a listing reached through a link is not read', (t) => {
  const root = project(t, {
    'elsewhere/toy.list.txt': 'tests/test_cups.py=2\ntests/test_lid.py=1\n',
  });
  mkdirSync(join(root, '.temrax'));
  symlinkSync(join(root, 'elsewhere'), join(root, '.temrax', 'reports'), 'junction');
  const step = identifyStep(toyStep());
  assert.deepEqual(
    ask(
      project(t, {}),
      [toyRunner(toyTests)],
      'inventory',
      {
        steps: [step],
        reports: [{ step: step.id, report: '.temrax/reports/toy.list.txt' }],
      },
      root,
    ),
    { outcome: 'answered', output: { steps: [{ step: step.id, outcome: 'failed', files: null }] } },
  );
});

test('evidence reads the report against the listing; a missing or refused one is tool_failed', (t) => {
  const files = {
    '.temrax/reports/toy.list.txt': 'tests/test_cups.py=2\ntests/test_lid.py=1\n',
    '.temrax/reports/toy.xml': 'ok',
  };
  const root = project(t, files);
  const step = identifyStep(toyStep());
  const evidence = (at: string, runners = [toyRunner(toyTests)], body = step) =>
    ask(root, runners, 'evidence', { step: body, report: '.temrax/reports/toy.xml', exit: 0 }, at);
  const count = (at: string) =>
    ask(
      root,
      [toyRunner(toyTests)],
      'inventory',
      { steps: [step], reports: [{ step: step.id, report: '.temrax/reports/toy.list.txt' }] },
      at,
    );
  const empty = project(t, {});
  const failed = count(empty),
    listed = count(project(t, files));
  assert.equal(failed.outcome === 'answered' && failed.output.steps[0]!.outcome, 'failed');
  assert.equal(listed.outcome === 'answered' && listed.output.steps[0]!.outcome, 'listed');
  assert.deepEqual(evidence(empty), { outcome: 'refused', reason: 'tool_failed' });
  assert.equal(evidence(project(t, files)).outcome, 'answered');
  const request = stackRequestText(
    'evidence',
    tree,
    {
      step,
      report: '.temrax/reports/toy.xml',
      exit: 0,
      reportDigest: 'a'.repeat(64),
    },
    2,
  );
  const response = servePythonRequest(
    request,
    pythonStack({ root, runners: [toyRunner(toyTests)] }),
  );
  const mismatch = parseStackResponse(response, request);
  assert.equal(mismatch.outcome, 'refused');
  assert.equal(mismatch.reason, 'invalid_request');
  assert.deepEqual(evidence(root), {
    outcome: 'answered',
    output: {
      step: step.id,
      cases: { total: 3, passed: 3, failed: 0, skipped: 0 },
      files: [
        { path: 'tests/test_cups.py', testKind: 'toy-unit', cases: 2, failed: 0 },
        { path: 'tests/test_lid.py', testKind: 'toy-unit', cases: 1, failed: 0 },
      ],
      fingerprint: null,
      images: [],
    },
  });
  const toolFailed = { outcome: 'refused', reason: 'tool_failed' };
  assert.deepEqual(evidence(project(t, { '.temrax/reports/toy.xml': 'ok' })), toolFailed);
  assert.deepEqual(
    evidence(project(t, { '.temrax/reports/toy.list.txt': files['.temrax/reports/toy.list.txt'] })),
    toolFailed,
  );
  assert.deepEqual(
    evidence(project(t, { ...files, '.temrax/reports/toy.xml': 'not ok' })),
    toolFailed,
  );
  // A report that is not the step's own output, or a step of no composed runner.
  assert.deepEqual(
    ask(root, [toyRunner(toyTests)], 'evidence', {
      step,
      report: '.temrax/reports/toy.list.txt',
      exit: 0,
    }),
    { outcome: 'refused', reason: 'invalid_request' },
  );
  assert.deepEqual(evidence(root, [toyRunner(toyTests, { runner: 'other' })]), {
    outcome: 'refused',
    reason: 'invalid_request',
  });
});

test('a request the protocol reader refuses is answered invalid_request', (t) => {
  const response = JSON.parse(
    servePythonRequest(
      '{"protocol":"temrax-stack"}',
      pythonStack({ root: project(t, {}), runners: [] }),
    ),
  ) as Record<string, unknown>;
  assert.equal(response['outcome'], 'refused');
  assert.equal(response['reason'], 'invalid_request');
});
