// What the answer names of a red step in a project of one language: its failed tests, or for a step
// without tests the step alone. Every package is invented, and nothing is installed or fetched.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { pytestCommand } from '@temrax/runner-pytest';
import { canonicalJson, localEvidenceStore, type Verification } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { cures, withLeftRunning } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { failedCases, redSteps, unmatchedPytestCase, unnamedParent } from '../src/red-steps.ts';
import { git } from './support/gate-world.ts';
import { commitAll, writeFiles, type Files } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

const SETTINGS = {
  schemaVersion: 7,
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

/** Verifies a change that brings `files` to a small project with one passing test. */
async function verified(t: TestContext, setup: Files, files: Files, installed: Files = {}) {
  const { root, host, lines } = makeHost(t);
  const repository = join(root, 'project');
  mkdirSync(repository);
  git(repository, ['init', '--quiet', '--initial-branch=main']);
  const base = commitAll(repository, {
    '.gitignore': 'node_modules/\n',
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'temrax.config.json': JSON.stringify(SETTINGS),
    'sum.test.mjs': "import test from 'node:test';\ntest('adds', () => {});\n",
    ...setup,
  });
  commitAll(repository, files);
  writeFiles(repository, installed);
  const argv = ['verify', 'run', '--repository', repository, '--base', base, '--git', gitPath()];
  const exit = await run(argv, host);
  return { exit, repository, line: JSON.parse(lines.at(-1)!) };
}

test('a red step names its first twenty failed tests and the report with their messages', async (t) => {
  const names = Array.from({ length: 21 }, (_, at) => `case ${40 - at}`);
  const red = names.map((name) => `test('${name}', () => { throw new Error('why ${name}'); });`);
  const { exit, line, repository } = await verified(
    t,
    {},
    {
      'red.test.mjs': ["import test from 'node:test';", "test('green', () => {});", ...red].join(
        '\n',
      ),
    },
  );
  assert.equal(exit, EXIT.domainBlocked);
  assert.deepEqual([line.reason, line.hint], ['red_evidence', withLeftRunning(cures.redTest)]);
  assert.equal(line.failures.length, 1);
  const [{ step, failed, details }] = line.failures;
  assert.equal(step, 'node');
  assert.deepEqual(failed, names.slice(0, 20));
  assert.ok(isAbsolute(details) && relative(repository, details).startsWith('..'), details);
  // The report has all of them.
  assert.match(readFileSync(details, 'utf8'), /why case 20/u);
});

test('a red Node answer shows how each message begins and names a report that can be opened', async (t) => {
  const source = [
    "import assert from 'node:assert/strict';",
    "import test from 'node:test';",
    "test('compares', () => assert.equal('25.00 EUR', '99.99 EUR'));",
    "test('throws', () => { throw new Error('\\u009b31mno answer\\u009b0m from the service'); });",
    "test('holds', () => {});",
  ].join('\n');
  const { line } = await verified(t, {}, { 'red.test.mjs': source });
  const [{ failed, reasons, details }] = line.failures;
  assert.deepEqual(failed, ['compares', 'throws']);
  assert.deepEqual(
    reasons.map(({ index, name }: { index: number; name: string }) => [index, name]),
    [
      [0, 'compares'],
      [1, 'throws'],
    ],
  );
  assert.match(reasons[0].reason, /\+ '25\.00 EUR'\n- '99\.99 EUR'/u);
  assert.match(reasons[1].reason, /no answer from the service/u);
  assert.doesNotMatch(reasons[1].reason, /\p{Cc}(?<!\n)/u);
  assert.ok(reasons[0].reason.length <= 1000 && reasons[0].reason.split('\n').length <= 16);
  assert.match(details, /report-node-1\.xml$/u);
  assert.match(readFileSync(details, 'utf8'), /^<\?xml[\s\S]*no answer/u);
});

test('a run that found no test result says so', async (t) => {
  const skipped = "import test from 'node:test';\ntest.skip('adds', () => {});\n";
  const { exit, line } = await verified(t, {}, { 'sum.test.mjs': skipped });
  assert.deepEqual(
    [exit, line.reason, line.hint],
    [1, 'no_results', withLeftRunning(cures.noResult)],
  );
});

test('a failed test is named as its tool shows it, and a report of another form names none', () => {
  const report = (cases: string) =>
    Buffer.from(`<testsuites><testsuite name="all">${cases}</testsuite></testsuites>`);
  const pytest = report(
    '<testcase classname="tests.test_sum" name="test_adds"/>' +
      '<testcase classname="tests.test_sum" name="test_keeps"><failure message="no"/></testcase>' +
      '<testcase classname="tests.test_sum" name="test_loads"><error message="no"/></testcase>' +
      '<testcase classname="tests.test_sum" name="test_fn[&lt;function &lt;lambda&gt; at 0x7f0ac8a514e0&gt;-kwargs0]"><failure message="no"/></testcase>',
  );
  assert.deepEqual(failedCases('pytest', pytest), [
    'tests.test_sum test_keeps',
    'tests.test_sum test_loads',
    'tests.test_sum test_fn[<function <lambda>>-kwargs0]',
  ]);
  // pytest 9 subtests increment `tests` on the suite without extra `<testcase>` elements.
  const pytestSubtests = Buffer.from(
    '<testsuites><testsuite name="pytest" tests="5" errors="0" failures="1" skipped="0">' +
      '<testcase classname="tests.test_iso" name="test_ok"/>' +
      '<testcase classname="tests.test_iso" name="test_disabled"><failure message="no"/></testcase>' +
      '</testsuite></testsuites>',
  );
  assert.deepEqual(failedCases('pytest', pytestSubtests), ['tests.test_iso test_disabled']);
  // Other JUnit runners keep strict suite count matching.
  assert.deepEqual(failedCases('node', pytestSubtests), []);
  const suites = report(
    '<testsuite name="sums"><testcase name="adds"><failure message="no"/></testcase></testsuite>',
  );
  assert.deepEqual(failedCases('node', suites), ['all > sums > adds']);
  assert.deepEqual(failedCases('playwright', Buffer.from('{"suites":[]}')), []);
});

test('a test that fails after its reported value is not left without a name', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-parent-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = (body: string) => {
    const file = join(root, 'stock.test.mjs');
    writeFileSync(
      file,
      "import test from 'node:test';\ntest('stock', async (t) => {" + body + '});\n',
    );
    // Node refuses a test run inside a test unless the variable of the outer run is gone.
    const { NODE_TEST_CONTEXT: _outer, ...env } = process.env;
    return spawnSync(process.execPath, ['--test', '--test-reporter=junit', file], { env }).stdout;
  };
  const value = "await t.test('units-after=2', () => {});";
  const late = report(value + "throw Error('stock mismatch');");
  assert.deepEqual(failedCases('node', late), []);
  assert.deepEqual(unnamedParent('node', late, ['test/stock.test.mjs']), [
    'a test with subtests in test/stock.test.mjs',
  ]);
  assert.deepEqual(unnamedParent('node', late, ['a.test.mjs', 'b.test.mjs']), [
    'a test with subtests',
  ]);
  assert.deepEqual(unnamedParent('pytest', late, ['a.py']), []);
  assert.deepEqual(unnamedParent('node', report(value), ['test/stock.test.mjs']), []);
  assert.deepEqual(failedCases('node', report("throw Error('stock mismatch');" + value)), [
    'stock',
  ]);
});

test('a red type check is named alone, with the way to its message', async (t) => {
  const manifest = {
    scripts: { test: 'node --test' },
    devDependencies: { typescript: '6.0.2' },
  };
  const compiler = {
    version: '6.0.2',
    resolved: 'https://registry.npmjs.org/typescript/-/typescript-6.0.2.tgz',
    integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
    bin: { tsc: 'bin/tsc' },
  };
  const lock = (packages: object) => JSON.stringify({ lockfileVersion: 3, packages });
  const { exit, line } = await verified(
    t,
    {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': lock({ '': manifest, 'node_modules/typescript': compiler }),
      'tsconfig.json': '{}',
    },
    { 'sum.ts': 'export const sum: string = 1;\n' },
    {
      'node_modules/.package-lock.json': lock({ 'node_modules/typescript': compiler }),
      'node_modules/typescript/package.json': JSON.stringify({
        name: 'typescript',
        version: '6.0.2',
        bin: { tsc: 'bin/tsc' },
      }),
      'node_modules/typescript/bin/tsc': "console.log('sum.ts(1,14): error');\nprocess.exit(2);\n",
    },
  );
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.deepEqual(line.failures, [{ step: 'typecheck', failed: [] }]);
  assert.deepEqual(
    [line.reason, line.hint],
    ['red_evidence', withLeftRunning(cures.redStep(['typecheck']))],
  );
});

test('unmatchedPytestCase returns the first foreign test name without memory address, and null otherwise', async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-red-steps-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = join(root, 'evidence');
  const reportRoot = join(root, 'reports');
  mkdirSync(join(reportRoot, '.temrax', 'reports'), { recursive: true });
  writeFileSync(
    join(reportRoot, '.temrax', 'reports', 'pytest.list.txt'),
    'tests/test_a.py::test_listed\n\n1 test collected in 0.01s\n',
  );
  const step = identifyStep({
    label: 'pytest',
    class: 'test',
    testKind: 'pytest',
    runner: 'pytest',
    members: ['tests/test_a.py'],
    command: pytestCommand('.temrax/reports/pytest.xml'),
    inputs: 'repository',
    outputs: ['.temrax/reports/pytest.xml'],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  });
  const store = localEvidenceStore(evidence);
  const putCase = async (xml: string) => {
    const reportDigest = await store.put(Buffer.from(xml));
    const stepRecord = canonicalJson({
      schemaVersion: 1,
      kind: 'step-record',
      run: '0'.repeat(32),
      step: step.id,
      class: 'test',
      attempt: 1,
      outcome: 'failed',
      origin: 'fresh',
      receipt: {
        dispatch: 'a'.repeat(64),
        endedAt: '2026-12-25T21:00:00.000Z',
        exit: 0,
        report: reportDigest,
        cases: null,
        outputs: null,
      },
      original: null,
    });
    const recordDigest = await store.put(Buffer.from(stepRecord));
    return {
      execution: {
        outcome: 'executed',
        obligations: [
          {
            step: step.id,
            outcome: 'blocked',
            reason: 'no_results',
            attempts: [{ record: recordDigest }],
          },
        ],
      },
    } as unknown as Verification;
  };
  const foreignVerification = await putCase(
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="1" errors="0" failures="0" skipped="0">' +
      '<testcase classname="tests.test_a" name="test_renamed[&lt;object object at 0x7f123456&gt;]" time="0.001" />' +
      '</testsuite></testsuites>',
  );
  assert.equal(
    await unmatchedPytestCase(foreignVerification, [step], evidence, reportRoot),
    'tests.test_a test_renamed[<object object>]',
  );
  const colouredName = await putCase(
    '<testsuites><testsuite name="pytest" tests="1" errors="0" failures="0" skipped="0">' +
      '<testcase classname="tests.test_a" name="&#27;[32mtest_other" time="0.001" />' +
      '</testsuite></testsuites>',
  );
  const told = await unmatchedPytestCase(colouredName, [step], evidence, reportRoot);
  assert.match(told ?? '', /^\[not shown: it holds control characters; report: .+\]$/u);
  // Missing case (empty suite matching listing): not a foreign_case, returns null.
  const emptyVerification = await putCase(
    '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="0" errors="0" failures="0" skipped="0" /></testsuites>',
  );
  assert.equal(await unmatchedPytestCase(emptyVerification, [step], evidence, reportRoot), null);
});

/** What a red answer says of one failed step of `runner` whose stored report is `report`. */
async function answered(t: TestContext, runner: string, report: string, linked = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-red-steps-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = join(root, 'evidence');
  const store = localEvidenceStore(evidence);
  const record = canonicalJson({
    schemaVersion: 1,
    kind: 'step-record',
    run: '0'.repeat(32),
    step: 'b'.repeat(64),
    class: 'test',
    attempt: 1,
    outcome: 'failed',
    origin: 'fresh',
    receipt: {
      dispatch: 'a'.repeat(64),
      endedAt: '2026-12-25T21:00:00.000Z',
      exit: 1,
      report: await store.put(Buffer.from(report)),
      cases: null,
      outputs: null,
    },
    original: null,
  });
  const attempts = [{ record: await store.put(Buffer.from(record)) }];
  const verification = {
    execution: {
      outcome: 'executed',
      obligations: [{ step: 'b'.repeat(64), outcome: 'failed', attempts }],
    },
  } as unknown as Verification;
  const step = { id: 'b'.repeat(64), label: runner, runner, members: [] };
  const folder = join(root, 'run');
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  if (linked) symlinkSync(elsewhere, folder, 'junction');
  const { failures } = await redSteps(verification, [step as never], evidence, folder);
  return { ...failures![0]!, elsewhere: readdirSync(elsewhere) };
}

const junit = (cases: string) =>
  `<testsuites><testsuite name="all">${cases}</testsuite></testsuites>`;

test('a run folder that is a link gets no copy of the report', async (t) => {
  const report = junit('<testcase name="x"><failure message="no"/></testcase>');
  assert.match((await answered(t, 'node', report)).details ?? '', /report-node-1\.xml$/u);
  const linked = await answered(t, 'node', report, true);
  assert.deepEqual(linked.failed, ['all > x']);
  assert.equal(linked.details, undefined);
  assert.deepEqual(linked.elsewhere, []);
});

test('a red Jest and a red Playwright step show the message of each failed test', async (t) => {
  const jest = JSON.stringify({
    success: false,
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: 1,
    numPassedTests: 0,
    numFailedTests: 1,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [
      {
        name: '/project/sum.test.js',
        status: 'failed',
        assertionResults: [
          {
            title: 'adds',
            ancestorTitles: ['sum'],
            status: 'failed',
            failureMessages: ['Error: wrong sum'],
          },
        ],
      },
    ],
  });
  const results = [{ error: { message: 'Error: wrong page' } }];
  const playwright = JSON.stringify({
    suites: [
      {
        title: 'a.spec.ts',
        specs: [{ title: 'opens', file: 'a.spec.ts', tests: [{ status: 'unexpected', results }] }],
      },
    ],
  });
  for (const [runner, report, name, message] of [
    ['jest', jest, 'sum > adds', 'Error: wrong sum'],
    ['playwright', playwright, 'a.spec.ts › opens', 'Error: wrong page'],
  ] as const) {
    const { reasons } = await answered(t, runner, report);
    assert.deepEqual(reasons, [{ index: 0, name, reason: message }], runner);
  }
});

test('a Playwright test that threw something else than an error keeps what it threw', async (t) => {
  const thrown = { value: "'service unavailable'" };
  const tests = [
    { status: 'unexpected', results: [{ error: thrown }] },
    { status: 'unexpected', results: [{ errors: [thrown] }] },
  ];
  const report = JSON.stringify({ suites: [{ title: 'a', specs: [{ title: 'opens', tests }] }] });
  const { reasons } = await answered(t, 'playwright', report);
  assert.deepEqual(
    reasons?.map(({ reason }) => reason),
    [thrown.value, thrown.value],
  );
});

// What stands for a text that holds a picture of a control character.
const hidden = (report?: string) =>
  `[not shown: it holds control characters${report === undefined ? '' : `; report: ${report}`}]`;
const token = (start: string, end: string) => `${start}${'A'.repeat(12)}${end}${'A'.repeat(12)}`;
const keyLine = (edge: string) => `-----${edge} ${'PRIVATE'} KEY-----`;
const block = (begin: string, end = keyLine('END')) => [begin, 'c2VjcmV0', end].join('\n');
const beginBroken = (by: string) => keyLine(`BEG${by}IN`);
const endBroken = (by: string) =>
  [keyLine('BEGIN'), keyLine(`E${by}ND`), 'c2VjcmV0', keyLine('END')].join('\n');

// Each is a finding of a review round. None of the message may be shown.
for (const [label, message] of [
  ['a control inside the BEGIN of a key block', block(beginBroken('&#0;'))],
  ['an escape inside the BEGIN of a key block', block(beginBroken('&#27;'))],
  ['a colour sequence of another kind', 'sent &#27;]10;rgb:ff/00/00&#7;'],
  ['a picture of a tab in a token', token('ghp_', '&#x2409;')],
  ['a picture of a line feed in the BEGIN', block(beginBroken('&#x240A;'))],
  ['a control inside the END of a key block', endBroken('&#0;')],
  ['a colour inside the END of a key block', endBroken('&#27;[0m')],
  ['a tab before a token that a control splits', 'sent&#9;' + token('sk-', '&#0;')],
  ['a colour before a token', 'sent&#27;[0m' + token('sk-', '')],
  ['a broken BEGIN beside a token', block(`${beginBroken('&#0;')} ${token('sk-', '')}`)],
] as const) {
  test(`${label}: nothing of the message is shown`, async (t) => {
    const cases = `<testcase name="x"><failure>${message}</failure></testcase>`;
    const { reasons, details } = await answered(t, 'node', junit(cases));
    assert.deepEqual(
      reasons?.map(({ reason }) => reason),
      [hidden(details)],
    );
  });
}

test('a name with a colour code is not shown, and the sentence names the report', async (t) => {
  const cases = '<testcase name="&#27;[32mworks"><failure message="plain"/></testcase>';
  const { failed, reasons, details } = await answered(t, 'node', junit(cases));
  assert.deepEqual(failed, [hidden(details)]);
  assert.deepEqual(reasons, [{ index: 0, name: hidden(details), reason: 'plain' }]);
});

test('an ordinary message of several lines with tabs stays whole', async (t) => {
  const cases =
    '<testcase name="x"><failure>expected\n&#9;left: 1\n&#9;right: 2</failure></testcase>';
  const { reasons } = await answered(t, 'node', junit(cases));
  assert.deepEqual(
    reasons?.map(({ reason }) => reason),
    ['expected\n  left: 1\n  right: 2'],
  );
});

test('a failure written as an attribute of its case keeps its message', async (t) => {
  // The third one holds a colour code.
  const cases =
    '<testcase name="x" failure="wrong"/><testcase name="y" failure="late"><failure/></testcase>' +
    '<testcase name="z" failure="&#27;[0mred"/>';
  const { reasons, details } = await answered(t, 'node', junit(cases));
  assert.deepEqual(
    reasons?.map(({ reason }) => reason),
    ['wrong', 'late', hidden(details)],
  );
});

const coloured = (...tests: string[]) => ({
  'colour.test.mjs': ["import test from 'node:test';", ...tests].join('\n'),
});
const HEALTHY = [
  "test('\\u001b[32mname', () => {});",
  "test('tells', (t) => t.diagnostic('\\u001b[32mnote'));",
  "test('later', { todo: true }, () => { throw new Error('\\u001b[31mnot yet'); });",
  "test('\\u001b[32msame', () => {});",
];

test('a healthy Node run with colour codes in names, a diagnostic and a todo stays green', async (t) => {
  const twin = "test('\\u001b[31msame', () => {});";
  const { line } = await verified(t, {}, coloured(...HEALTHY, twin));
  assert.deepEqual([line.outcome, line.counts.cases], ['passed', 6], JSON.stringify(line));
});

test('a failure beside them is red, and neither its name nor its message is shown', async (t) => {
  const twin = "test('\\u001b[31msame', () => { throw new Error('\\u001b[31mreal failure'); });";
  const { line } = await verified(t, {}, coloured(...HEALTHY, twin));
  assert.equal(line.reason, 'red_evidence');
  const [{ failed, reasons, details }] = line.failures;
  assert.deepEqual(failed, [hidden(details)]);
  assert.deepEqual(reasons, [{ index: 0, name: hidden(details), reason: hidden(details) }]);
  assert.match(readFileSync(details, 'utf8'), /real failure/u);
});
