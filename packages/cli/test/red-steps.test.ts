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
import { readReport } from '../src/commands/formats/index.ts';
import { junitXml } from '../src/commands/formats/junit-xml.ts';
import { formatFailureReasons } from '../src/commands/failure-text.ts';
import {
  failedCases,
  redSteps,
  reportedFailures,
  unmatchedPytestCase,
  unnamedParent,
} from '../src/red-steps.ts';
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

test('only a failure typed cancelledByParent points to the parent in both JUnit answers', async (t) => {
  const xml = junit(
    '<testcase name="invoice"><failure type="cancelledByParent" message="cancelled">child stopped</failure></testcase>' +
      '<testcase name="stock"><failure type="hookFailed">real setup error</failure></testcase>' +
      '<testcase name="price"><failure type="testCodeFailure">cancelledByParent</failure></testcase>',
  );
  const { reasons } = await answered(t, 'node', xml);
  const read = readReport(junitXml, Buffer.from(xml));
  assert.equal(read.outcome, 'read');
  for (const messages of [
    reasons?.map(({ reason }) => reason),
    read.cases.map(({ message }) => message),
  ]) {
    assert.match(messages?.[0] ?? '', /before hook or an enclosing suite may have failed/u);
    assert.match(messages?.[0] ?? '', /Run the test file directly[\s\S]*cancelled\nchild stopped/u);
    assert.deepEqual(messages?.slice(1), ['real setup error', 'cancelledByParent']);
  }
});

test('a failure written as an attribute of its case keeps its message', async (t) => {
  const cases =
    '<testcase name="x" failure="wrong"/><testcase name="y" failure="late"><failure/></testcase>';
  const { reasons } = await answered(t, 'node', junit(cases));
  assert.deepEqual(
    reasons?.map(({ reason }) => reason),
    ['wrong', 'late'],
  );
});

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

test('the strict reader tells what the command reader tells, whatever marks a case has', () => {
  // One mark: its kind, and what it says in its message, its body and its type.
  const marks = ['failure', 'error'].flatMap((kind) =>
    [null, '', '   ', 'why'].flatMap((message) =>
      ['', '<![CDATA[trace]]>', 'body'].flatMap((body) =>
        [null, 'Type'].map((type) => ({ kind, message, body, type })),
      ),
    ),
  );
  const written = ({ kind, message, body, type }: (typeof marks)[number], n: number) =>
    `<${kind}${message === null ? '' : ` message="${message.replace('why', `why${n}`)}"`}` +
    `${type === null ? '' : ` type="${type}${n}"`}>` +
    `${body.replace(/trace|body/u, `$&${n}`)}</${kind}>`;
  const children = [
    '',
    ...marks.map((mark) => written(mark, 1)),
    ...marks.flatMap((first) => marks.map((second) => written(first, 1) + written(second, 2))),
  ];
  let compared = 0;
  const differing: string[] = [];
  for (const own of ['', ' failure="own"'])
    for (const inner of children) {
      const report = Buffer.from(junit(`<testcase name="x"${own}>${inner}</testcase>`));
      const strict: string[] = [];
      const { failed } = reportedFailures('node', report, strict);
      const told: string[] = [];
      junitXml(report, (_, message) => told.push(message));
      // The strict reader refuses a report whose case has both kinds, an attribute being a failure.
      const kinds = new Set([...inner.matchAll(/<(failure|error)/gu)].map(([, kind]) => kind));
      if (own !== '') kinds.add('failure');
      if (kinds.size > 1) {
        assert.deepEqual(failed, [], inner);
        continue;
      }
      // The command reader writes the type before a message that stands alone.
      const expected = (told[0] ?? '').replace(/^Type(\d): (?=why\1$)/u, '');
      compared += 1;
      if ((strict[0] ?? '') !== expected) differing.push(own + inner);
    }
  assert.deepEqual([differing.length, differing.slice(0, 3)], [0, []], `of ${compared}`);
});

test('the error leads where a report writes the source of the test before it', async (t) => {
  // pytest writes every line of the test up to the one that failed, then the error.
  const source = Array.from({ length: 20 }, (_, n) => `    step_${n} = ${n}`).join('\n');
  const long = (said: string) =>
    `def test_x():\n${source}\n&gt;   step()\nE   ${said}\n\na.py:22: Error`;
  const key = (edge: string) => `-----${edge} ${'PRIVATE'} KEY-----`;
  // Each with the message, the body and how the reason begins, for both readers.
  for (const [message, body, begins] of [
    ['ValueError: taken', long('ValueError: taken'), 'ValueError: taken\ndef test_x():'],
    ['expected 3', 'Error: expected 3\n  at a.js:1', 'Error: expected 3\n  at a.js:1'],
    // What the search withholds in the body is not shown by its message either.
    [
      'c2VjcmV0',
      [key('BEGIN'), 'c2VjcmV0', key('END')].join('\n'),
      '[withheld]\n[withheld]\n[withheld]',
    ],
  ] as const) {
    const report = junit(
      `<testcase classname="a" name="x"><failure message="${message}">${body}</failure></testcase>`,
    );
    const { reasons } = await answered(t, 'pytest', report);
    const read = readReport(junitXml, Buffer.from(report));
    assert.equal(read.outcome, 'read');
    for (const reason of [reasons?.[0]?.reason, read.cases[0]?.message])
      assert.equal(reason?.slice(0, begins.length), begins);
  }
});

test('a Playwright error that says nothing does not hide the next one', () => {
  for (const empty of [
    { message: '' },
    { message: '  ' },
    { message: '\u001b[31m\u001b[39m' },
    { value: ' ' },
  ]) {
    const errors = [empty, { message: 'why' }];
    const specs = [
      { title: 'opens', tests: [{ status: 'unexpected', results: [{ error: empty, errors }] }] },
    ];
    const messages: string[] = [];
    const report = JSON.stringify({ suites: [{ title: 'a.spec.ts', specs }] });
    reportedFailures('playwright', Buffer.from(report), messages);
    assert.deepEqual(messages, ['why'], JSON.stringify(empty));
  }
});

test('the error is shown whatever a long line or many failed tests leave of a message', async (t) => {
  const failure = (name: string, message: string, body: string) =>
    `<testcase classname="a" name="${name}"><failure message="${message}">${body}</failure></testcase>`;
  // As pytest 9 writes a test of one line: its source, a mark below the error, then the error.
  const oneLine = (name: string, source: string, said: string) =>
    failure(
      name,
      said,
      `&gt;   def ${name}(): ${source}; ${said}\n${' '.repeat(source.length)}^^^^^\nE   ${said}\n\na.py:1: AssertionError`,
    );
  const list = (length: number) =>
    `[${Array.from({ length }, (_, qty) => `{'qty':${qty},'price':10}`).join(',')}]`;
  const orders = Array.from({ length: 20 }, (_, n) =>
    oneLine(`test_order_${n}`, `order = ${list(12)}`, 'assert 7 == 8'),
  );
  for (const [cases, shown] of [
    [[oneLine('test_item', `receipts='${'.'.repeat(1090)}'`, 'assert 1 == 2')], /assert 1 == 2/u],
    [orders, /assert 7 == 8/u],
    [
      [failure('cart', 'failed', `Expected subtotal 25.50, got 0.00 for cart ${list(55)}\nfailed`)],
      /^failed\nExpected subtotal 25\.50, got 0\.00 for cart .*…$/u,
    ],
  ] as const) {
    const report = junit(cases.join(''));
    const builtIn = (await answered(t, 'pytest', report)).reasons ?? [];
    const read = readReport(junitXml, Buffer.from(report));
    assert.equal(read.outcome, 'read');
    const command = formatFailureReasons(
      read.cases.map(({ id, message }, index) => ({ index, name: id, message: message! })),
    );
    for (const reasons of [builtIn, command]) {
      assert.equal(reasons.length, cases.length);
      for (const { name, reason } of reasons) assert.match(reason, shown, name);
    }
  }
});
