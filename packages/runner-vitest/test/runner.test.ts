// The `vitest` runner against an invented project and reports in the shapes Vitest 4 writes
// (probed against Vitest 4.1.10; names and paths invented). Claim 18 at the runner boundary.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import { vitestRunner, vitestTestCommand } from '@temrax/runner-vitest';

const launcher = 'node_modules/vitest/vitest.mjs';
const vitestPackage = {
  'node_modules/vitest/package.json': JSON.stringify({
    name: 'vitest',
    version: '4.1.10',
    bin: { vitest: './vitest.mjs' },
  }),
  [launcher]: '',
};
const manifest = JSON.stringify({ devDependencies: { vitest: '4.1.10' } });

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-vitest-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const toy = (extra: Readonly<Record<string, string>> = {}) => ({
  'package.json': manifest,
  ...vitestPackage,
  'src/a.test.ts': '',
  'src/b.spec.mts': '',
  'node_modules/x/c.test.ts': '',
  'src/helper.ts': '',
  ...extra,
});

function step(members: readonly string[], overrides: Partial<StepDraft> = {}) {
  const report = '.temrax/reports/vitest.xml';
  const draft: StepDraft = {
    label: 'vitest',
    class: 'test',
    testKind: 'vitest',
    runner: 'vitest',
    members: [...members],
    command: vitestTestCommand(launcher, members, report),
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
    ...overrides,
  };
  return identifyStep(draft);
}

/** A Vitest JUnit report: one suite per file, cases as `[name, outcome]`. */
function junit(files: Readonly<Record<string, readonly (readonly [string, string])[]>>): Buffer {
  const suites = Object.entries(files).map(([file, cases]) => {
    const failures = cases.filter(([, outcome]) => outcome === 'failed').length;
    const skipped = cases.filter(([, outcome]) => outcome === 'skipped').length;
    const body = cases
      .map(([name, outcome]) =>
        outcome === 'failed'
          ? `<testcase classname="${file}" name="${name}"><failure message="toy">toy</failure></testcase>`
          : outcome === 'skipped'
            ? `<testcase classname="${file}" name="${name}"><skipped/></testcase>`
            : `<testcase classname="${file}" name="${name}"></testcase>`,
      )
      .join('');
    return `<testsuite name="${file}" hostname="toy-host" tests="${cases.length}" failures="${failures}" errors="0" skipped="${skipped}">${body}</testsuite>`;
  });
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" ?><testsuites>${suites.join('')}</testsuites>`,
  );
}
/** A `vitest list --json` answer: one entry per executable case, absolute files. */
const listing = (root: string, entries: readonly (readonly [string, string])[]) =>
  Buffer.from(
    JSON.stringify(
      entries.map(([file, name]) => ({ name, file: join(root, file).split('\\').join('/') })),
    ),
  );

test('candidates are the files of Vitest’s default pattern, confirmed later by its listing', (t) => {
  const root = project(t, toy());
  assert.deepEqual(vitestRunner({ root }).tests(), {
    outcome: 'found',
    files: ['src/a.test.ts', 'src/b.spec.mts'],
    definite: false,
  });
});

test('a project without Vitest has none of its tests; a broken or uninstalled one is unknown', (t) => {
  const other = project(t, { 'package.json': '{}', 'src/a.test.ts': '' });
  assert.deepEqual(vitestRunner({ root: other }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
  const broken: readonly Readonly<Record<string, string>>[] = [
    { 'package.json': '{' },
    { 'package.json': '{"devDependencies":[]}' },
    { 'package.json': manifest, 'src/a.test.ts': '' },
    toy({ '-x.test.ts': '' }),
  ];
  for (const files of broken)
    assert.deepEqual(vitestRunner({ root: project(t, files) }).tests(), { outcome: 'unknown' });
});

test('the command and listing are Vitest’s own, members as filters, no retry', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const [obligation] = runner.obligations(['src/a.test.ts']);
  assert.deepEqual(runner.command(obligation!, '.temrax/reports/vitest.xml'), {
    tool: 'node',
    args: [
      launcher,
      'run',
      '--reporter=junit',
      '--outputFile.junit=.temrax/reports/vitest.xml',
      '--retry=0',
      'src/a.test.ts',
    ],
    cwd: '.',
  });
  assert.deepEqual(runner.listing(obligation!, '.temrax/reports/vitest.list.json'), {
    tool: 'node',
    args: [launcher, 'list', '--json=.temrax/reports/vitest.list.json', 'src/a.test.ts'],
    cwd: '.',
    report: '.temrax/reports/vitest.list.json',
    stdout: false,
  });
  assert.equal(runner.reportsOnStdout, false);
  assert.equal(stepDraftIsCanonical(step(['src/a.test.ts'])), true);
});

test('the runner qualifies only the step it builds', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts']);
  assert.deepEqual(runner.qualify(own), { outcome: 'qualified', reason: null });
  const passedThrough = {
    ...own,
    command: { ...own.command, args: [...own.command.args, '--globals'] },
  };
  for (const draft of [
    passedThrough,
    { ...own, runner: 'node' },
    { ...own, members: ['-x.test.ts'] },
  ])
    assert.deepEqual(runner.qualify(draft), { outcome: 'blocked', reason: 'runner_unqualified' });
  assert.deepEqual(runner.qualify({ ...own, needs: { window: false, capture: true } }), {
    outcome: 'blocked',
    reason: 'capture_unproven',
  });
});

test('the inventory counts listed cases per member; a file outside the step refuses', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts', 'src/b.spec.mts']);
  const listed = listing(root, [
    ['src/a.test.ts', 'a > one'],
    ['src/a.test.ts', 'a > two'],
    ['src/b.spec.mts', 'b'],
  ]);
  assert.deepEqual(runner.inventory(listed, own), [
    { path: 'src/a.test.ts', testKind: 'vitest', cases: 2 },
    { path: 'src/b.spec.mts', testKind: 'vitest', cases: 1 },
  ]);
  assert.throws(() => runner.inventory(listing(root, [['src/other.test.ts', 'x']]), own), {
    name: 'VitestReportRefusal',
  });
  assert.throws(() => runner.inventory(Buffer.from('{}'), own), { name: 'VitestReportRefusal' });
});

test('a report that agrees with the listing reads; the case counts follow the report', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts', 'src/b.spec.mts']);
  const evidence = runner.read({
    report: junit({
      'src/a.test.ts': [
        ['a > one', 'passed'],
        ['a > two', 'failed'],
        ['a > later', 'skipped'],
      ],
    }),
    listing: listing(root, [
      ['src/a.test.ts', 'a > one'],
      ['src/a.test.ts', 'a > two'],
    ]),
    step: own,
    exit: 1,
  });
  assert.deepEqual(evidence, {
    cases: { total: 3, passed: 1, failed: 1, skipped: 1 },
    files: [{ path: 'src/a.test.ts', testKind: 'vitest', cases: 3, failed: 1 }],
    fingerprint: null,
    images: [],
  });
});

test('no listing, a listed file that did not run, a run file that was not listed: no result', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts', 'src/b.spec.mts']);
  const report = junit({ 'src/a.test.ts': [['a', 'passed']] });
  const aListed = listing(root, [['src/a.test.ts', 'a']]);
  for (const input of [
    { report, listing: null, exit: 0 },
    {
      report,
      listing: listing(root, [
        ['src/a.test.ts', 'a'],
        ['src/b.spec.mts', 'b'],
      ]),
      exit: 0,
    },
    {
      report: junit({ 'src/a.test.ts': [['a', 'passed']], 'src/b.spec.mts': [['b', 'passed']] }),
      listing: aListed,
      exit: 0,
    },
    { report, listing: Buffer.from('[]'), exit: 0 },
    { report, listing: aListed, exit: 1 },
    { report: junit({ 'src/other.test.ts': [['o', 'passed']] }), listing: aListed, exit: 0 },
    {
      report: Buffer.from('<testsuites><testcase name="a"/></testsuites>'),
      listing: aListed,
      exit: 0,
    },
  ])
    assert.throws(() => runner.read({ ...input, step: own }), { name: 'VitestReportRefusal' });
  assert.equal(runner.read({ report, listing: aListed, step: own, exit: 0 }).cases.passed, 1);
});

test('a file without a test is the failing case Vitest writes for it', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts']);
  const evidence = runner.read({
    report: junit({ 'src/a.test.ts': [['src/a.test.ts', 'failed']] }),
    listing: Buffer.from('[]'),
    step: own,
    exit: 1,
  });
  assert.deepEqual(evidence.cases, { total: 1, passed: 0, failed: 1, skipped: 0 });
});
