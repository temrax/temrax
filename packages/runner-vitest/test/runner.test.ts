// The `vitest` runner against an invented project and reports in the shapes Vitest 4 writes
// (probed against Vitest 4.1.10; names and paths invented). Claim 18 at the runner boundary.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import { resultsPath, vitestRunner, vitestTestCommand } from '@temrax/runner-vitest';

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
const report = '.temrax/reports/vitest.xml';
const results = '.temrax/reports/vitest.results.json';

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
  const draft: StepDraft = {
    label: 'vitest',
    class: 'test',
    testKind: 'vitest',
    runner: 'vitest',
    members: [...members],
    command: vitestTestCommand(launcher, report),
    inputs: 'repository',
    outputs: [results, report],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
    ...overrides,
  };
  return identifyStep(draft);
}

type Outcome = 'passed' | 'failed' | 'skipped';
/** A Vitest JUnit report: one suite per file, cases as `[name, outcome]`. */
function junit(files: Readonly<Record<string, readonly (readonly [string, Outcome])[]>>): Buffer {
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
const absolute = (root: string, file: string) => join(root, file).split('\\').join('/');
/** A `vitest list --json` answer: one entry per executable case, absolute files. */
const listing = (root: string, entries: readonly (readonly [string, string])[]) =>
  Buffer.from(
    JSON.stringify(entries.map(([file, name]) => ({ name, file: absolute(root, file) }))),
  );
/** A case of Vitest's JSON results: title, status and, where it has any, its failure messages. */
type ResultCase =
  | readonly [title: string, status: string]
  | readonly [title: string, status: string, failureMessages: readonly string[]];
/** Vitest's JSON results: per file its cases. */
function jsonResults(root: string, files: Readonly<Record<string, readonly ResultCase[]>>): Buffer {
  return Buffer.from(
    JSON.stringify({
      numTotalTests: 0,
      success: true,
      testResults: Object.entries(files).map(([file, cases]) => ({
        name: absolute(root, file),
        status: 'passed',
        // A case's name as the report writes it: its describe titles and title joined by ` > `.
        assertionResults: cases.map(([name, status, failureMessages = []]) => ({
          ancestorTitles: name.split(' > ').slice(0, -1),
          fullName: name.split(' > ').join(' '),
          title: name.split(' > ').at(-1),
          status,
          failureMessages,
        })),
      })),
    }),
  );
}

test('candidates are the files of Vitest’s default pattern, confirmed later by its listing', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  assert.deepEqual(runner.tests(), {
    outcome: 'found',
    files: ['src/a.test.ts', 'src/b.spec.mts'],
    definite: false,
  });
  assert.equal(runner.wholeSuite, true);
});

test('a project without Vitest has none of its tests; a broken or uninstalled one is unknown', (t) => {
  const other = project(t, { 'package.json': '{}', 'src/a.test.ts': '' });
  assert.deepEqual(vitestRunner({ root: other }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
  const broken: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
    [{ 'package.json': '{' }, 'manifest_unread'],
    [{ 'package.json': '{"devDependencies":[]}' }, 'manifest_unread'],
    // A dependency entry that is no version string is a manifest npm and pnpm refuse.
    [toy({ 'package.json': '{"devDependencies":{"vitest":null}}' }), 'manifest_unread'],
    [toy({ 'package.json': '{"dependencies":{"vitest":4}}' }), 'manifest_unread'],
    // Vitest applies but its default pattern finds nothing: its configuration may run other files.
    [{ 'package.json': manifest, ...vitestPackage, 'src/a.check.ts': '' }, 'no_candidate'],
    [{ 'package.json': manifest, 'src/a.test.ts': '' }, 'launcher_missing'],
  ];
  for (const [files, reason] of broken)
    assert.deepEqual(vitestRunner({ root: project(t, files) }).tests(), {
      outcome: 'unknown',
      reason,
    });
});

test('the command and listing run the whole suite as Vitest selects it, no retry, no focus', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const [obligation] = runner.obligations(['src/a.test.ts']);
  assert.deepEqual(runner.command(obligation!, report), {
    tool: 'node',
    args: [
      launcher,
      'run',
      '--root=.',
      '--reporter=junit',
      '--reporter=json',
      `--outputFile.junit=${report}`,
      `--outputFile.json=${results}`,
      '--retry=0',
      '--allowOnly=false',
    ],
    cwd: '.',
  });
  assert.deepEqual(runner.outputs(report), [results, report]);
  assert.equal(resultsPath(report), results);
  assert.deepEqual(runner.listing(obligation!, '.temrax/reports/vitest.list.json'), {
    tool: 'node',
    // The listing keeps the configuration's own root and comes on stdout; the run binds the root.
    args: [launcher, 'list', '--json', '--allowOnly=false', '--staticParse=false'],
    cwd: '.',
    report: '.temrax/reports/vitest.list.json',
    stdout: true,
  });
  assert.equal(runner.reportsOnStdout, false);
  assert.equal(stepDraftIsCanonical(step(['src/a.test.ts'])), true);
});

const listingFile = '.temrax/reports/vitest.list.json';
const installed = (version: string, folder = 'node_modules/vitest') => ({
  [`${folder}/package.json`]: JSON.stringify({
    name: 'vitest',
    version,
    bin: { vitest: './vitest.mjs' },
  }),
  [`${folder}/vitest.mjs`]: '',
});

test('the listing loads the test files in every version, by the option from 4.1.0 on', (t) => {
  const argsFor = (version: string) => {
    const runner = vitestRunner({ root: project(t, toy(installed(version))) });
    return runner.listing(runner.obligations(['src/a.test.ts'])[0]!, listingFile)!.args.slice(1);
  };
  const before = ['list', '--json', '--allowOnly=false'];
  for (const version of ['3.2.4', '4.0.18', '4.1.0-beta.3'])
    assert.deepEqual(argsFor(version), before, version);
  for (const version of ['4.1.0', '4.1.12', '4.2.0-beta.1', '5.0.0-rc.1', '5.1.2', '10.0.0'])
    assert.deepEqual(argsFor(version), [...before, '--staticParse=false'], version);
  // No version is neither an old one nor a new one.
  for (const version of ['', 'latest', '5', '5.1'])
    assert.deepEqual(vitestRunner({ root: project(t, toy(installed(version))) }).tests(), {
      outcome: 'unknown',
      reason: 'version_unread',
    });
});

test('with a lockfile the version is the one the member resolves, hoisted or its own', (t) => {
  const argsFor = (packages: Readonly<Record<string, string>>) => {
    const root = project(t, {
      'package.json': '{"workspaces":["packages/a"]}',
      'packages/a/package.json': manifest,
      'packages/a/one.test.ts': '',
      ...packages,
    });
    const runner = vitestRunner({ root, tool: () => 'pkg-vitest' });
    const [obligation] = runner.obligations(['packages/a/one.test.ts']);
    return runner.listing(obligation!, `packages/a/${listingFile}`)!.args;
  };
  const own = 'packages/a/node_modules/vitest';
  const before = ['list', '--json', '--allowOnly=false'];
  const after = [...before, '--staticParse=false'];
  assert.deepEqual(argsFor(installed('5.1.2')), after);
  assert.deepEqual(argsFor({ ...installed('5.1.2'), ...installed('3.2.4', own) }), before);
  assert.deepEqual(argsFor({ ...installed('3.2.4'), ...installed('5.1.2', own) }), after);
  // A plan before the installation: the CLI starts no tool that is not installed.
  assert.deepEqual(argsFor({}), before);
});

test('a listed template never stands for the cases of the report', (t) => {
  const root = project(t, toy());
  const files = {
    'src/a.test.ts': [
      ['case 0', 'passed'],
      ['case 1', 'passed'],
    ],
  } as const;
  const evidence = (...names: string[]) =>
    read(root, {
      step: step(['src/a.test.ts']),
      listing: listing(
        root,
        names.map((name) => ['src/a.test.ts', name] as const),
      ),
      report: junit(files),
      outputs: [jsonResults(root, files)],
    });
  assert.deepEqual(evidence('case 0', 'case 1').cases, {
    total: 2,
    passed: 2,
    failed: 0,
    skipped: 0,
  });
  assert.throws(() => evidence('case %s'), { code: 'listing_mismatch' });
  assert.throws(() => evidence('case %s', 'case %s'), { code: 'listing_mismatch' });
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
    { ...own, outputs: [report] },
    { ...own, outputs: ['.temrax/reports/other.json', report] },
  ])
    assert.deepEqual(runner.qualify(draft), { outcome: 'blocked', reason: 'runner_unqualified' });
  assert.deepEqual(runner.qualify({ ...own, needs: { window: false, capture: true } }), {
    outcome: 'blocked',
    reason: 'capture_unproven',
  });
});

test('the inventory counts listed cases per member; anything else refuses', (t) => {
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
  for (const bytes of [
    // A file Vitest's configuration runs that the runner does not own blocks the start.
    listing(root, [['src/other.check.ts', 'x']]),
    Buffer.from('{}'),
    Buffer.from('[]'),
    Buffer.from(
      JSON.stringify([{ name: 'a', file: absolute(root, 'src/a.test.ts'), projectName: 1 }]),
    ),
    Buffer.from(JSON.stringify([{ name: 'a', file: absolute(root, 'src/a.test.ts'), extra: 1 }])),
  ])
    assert.throws(() => runner.inventory(bytes, own), { name: 'VitestReportRefusal' });
});

const read = (
  root: string,
  input: Partial<Parameters<ReturnType<typeof vitestRunner>['read']>[0]>,
) =>
  vitestRunner({ root }).read({
    report: junit({}),
    outputs: [jsonResults(root, {})],
    listing: null,
    step: step(['src/a.test.ts', 'src/b.spec.mts']),
    exit: 0,
    ...input,
  });

test('a report that agrees with the listing case by case reads; counts follow the report', (t) => {
  const root = project(t, toy());
  const evidence = read(root, {
    report: junit({
      'src/a.test.ts': [
        ['a &gt; one', 'passed'],
        ['a &gt; two', 'failed'],
        ['a &gt; later', 'skipped'],
      ],
    }),
    outputs: [
      jsonResults(root, {
        'src/a.test.ts': [
          ['a > one', 'passed'],
          ['a > two', 'failed', ['toy']],
          ['a > later', 'skipped'],
        ],
      }),
    ],
    listing: listing(root, [
      ['src/a.test.ts', 'a > one'],
      ['src/a.test.ts', 'a > two'],
    ]),
    exit: 1,
  });
  assert.deepEqual(evidence, {
    cases: { total: 3, passed: 1, failed: 1, skipped: 1 },
    files: [{ path: 'src/a.test.ts', testKind: 'vitest', cases: 3, failed: 1 }],
    fingerprint: null,
    images: [],
  });
});

test('a report that is not its listing, a retried pass or an empty run is no result', (t) => {
  const root = project(t, toy());
  const passingA = junit({ 'src/a.test.ts': [['a', 'passed']] });
  const aResults = jsonResults(root, { 'src/a.test.ts': [['a', 'passed']] });
  const aListed = listing(root, [['src/a.test.ts', 'a']]);
  const refusals: readonly [string, string, Parameters<typeof read>[1]][] = [
    ['no listing', 'missing_listing', { report: passingA, outputs: [aResults] }],
    [
      'an empty listing',
      'empty_listing',
      { report: passingA, outputs: [aResults], listing: Buffer.from('[]') },
    ],
    [
      'a listed case that did not run',
      'listing_mismatch',
      {
        report: passingA,
        outputs: [aResults],
        listing: listing(root, [
          ['src/a.test.ts', 'a'],
          ['src/b.spec.mts', 'b'],
        ]),
      },
    ],
    [
      'a passed case in place of the listed one',
      'listing_mismatch',
      {
        report: junit({ 'src/a.test.ts': [['substitute', 'passed']] }),
        outputs: [jsonResults(root, { 'src/a.test.ts': [['substitute', 'passed']] })],
        listing: aListed,
      },
    ],
    [
      'a listed case passed twice',
      'listing_mismatch',
      {
        report: junit({
          'src/a.test.ts': [
            ['a', 'passed'],
            ['a', 'passed'],
          ],
        }),
        outputs: [
          jsonResults(root, {
            'src/a.test.ts': [
              ['a', 'passed'],
              ['a', 'passed'],
            ],
          }),
        ],
        listing: aListed,
      },
    ],
    [
      'a case that passed only on a retry',
      'retried_case',
      {
        report: passingA,
        outputs: [jsonResults(root, { 'src/a.test.ts': [['a', 'passed', ['first attempt']]] })],
        listing: aListed,
      },
    ],
    [
      'results that pass other cases than the report',
      'results_mismatch',
      { report: passingA, outputs: [jsonResults(root, {})], listing: aListed },
    ],
    [
      'unreadable results',
      'unreadable_results',
      { report: passingA, outputs: [Buffer.from('[]')], listing: aListed },
    ],
    ['no results', 'foreign_step', { report: passingA, outputs: [], listing: aListed }],
    [
      'results that fail the passed case and pass another of the same file',
      'results_mismatch',
      {
        report: passingA,
        outputs: [
          jsonResults(root, {
            'src/a.test.ts': [
              ['a', 'failed', ['toy']],
              ['b', 'passed'],
            ],
          }),
        ],
        listing: aListed,
      },
    ],
    [
      'results that name only another case of the same file',
      'results_mismatch',
      {
        report: passingA,
        outputs: [jsonResults(root, { 'src/a.test.ts': [['other', 'passed']] })],
        listing: aListed,
      },
    ],
    [
      'an exit code that contradicts the report',
      'inconsistent_exit',
      { report: passingA, outputs: [aResults], listing: aListed, exit: 1 },
    ],
    [
      'a file outside the members',
      'foreign_file',
      {
        report: junit({ 'src/other.test.ts': [['a', 'passed']] }),
        outputs: [aResults],
        listing: aListed,
      },
    ],
    [
      'a pass in a second try',
      'unreadable_report',
      {
        report: Buffer.from(
          passingA.toString().replace('</testcase>', '<flakyFailure/></testcase>'),
        ),
        outputs: [aResults],
        listing: aListed,
      },
    ],
    [
      'a case outside a file suite',
      'unreadable_report',
      {
        report: Buffer.from('<testsuites><testcase name="a"/></testsuites>'),
        outputs: [aResults],
        listing: aListed,
      },
    ],
  ];
  for (const [reason, code, input] of refusals)
    for (const exact of [false, true])
      assert.throws(
        () => read(root, { ...input, exact }),
        { name: 'VitestReportRefusal', code },
        reason,
      );
  const single = { report: passingA, outputs: [aResults], listing: aListed };
  const exact = read(root, { ...single, exact: true });
  assert.deepEqual(exact.cases, read(root, single).cases);
  assert.deepEqual(
    exact.files[0]!.detail?.map((row) => row.outcome),
    ['passed'],
  );
  assert.equal(exact.files[0]!.unlistedNonPassing, undefined);
});

test('a file that fails to load is a failing case outside the listing: red, never refused', (t) => {
  const root = project(t, toy());
  const evidence = read(root, {
    report: junit({
      'src/a.test.ts': [['src/a.test.ts', 'failed']],
      'src/b.spec.mts': [['b', 'passed']],
    }),
    outputs: [jsonResults(root, { 'src/b.spec.mts': [['b', 'passed']] })],
    listing: listing(root, [['src/b.spec.mts', 'b']]),
    exit: 1,
  });
  assert.deepEqual(evidence.cases, { total: 2, passed: 1, failed: 1, skipped: 0 });
});

test('exact titles distinguish suites and repeated titles retain only checked totals', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const file = 'src/a.test.ts';
  const own = step([file, 'src/b.spec.mts']);
  const listed = listing(root, [
    [file, 'one > same'],
    [file, 'two > same'],
  ]);
  const ids = runner.inventory(listed, own, true)[0]!.detail!.map((row) => row.id);
  assert.notEqual(ids[0], ids[1]);
  const input = {
    listing: listed,
    exact: true,
    report: junit({
      [file]: [
        ['two &gt; same', 'failed'],
        ['one &gt; same', 'passed'],
      ],
    }),
    exit: 1,
  };
  const output = read(root, {
    ...input,
    outputs: [
      jsonResults(root, {
        [file]: [
          ['one > same', 'passed'],
          ['two > same', 'failed'],
        ],
      }),
    ],
  });
  assert.deepEqual(output.files[0]!.detail, [
    { id: ids[1], outcome: 'failed' },
    { id: ids[0], outcome: 'passed' },
  ]);
  const duplicate = listing(root, [
    [file, 'same'],
    [file, 'same'],
  ]);
  assert.equal(runner.inventory(duplicate, own, true)[0]!.detail, null);
  const repeated = read(root, {
    ...input,
    listing: duplicate,
    report: junit({
      [file]: [
        ['same', 'failed'],
        ['same', 'passed'],
      ],
    }),
    outputs: [
      jsonResults(root, {
        [file]: [
          ['same', 'passed'],
          ['same', 'failed'],
        ],
      }),
    ],
  });
  assert.equal(repeated.files[0]!.detail, null);
  assert.deepEqual(repeated.cases, { total: 2, passed: 1, failed: 1, skipped: 0 });
  assert.throws(
    () =>
      read(root, {
        ...input,
        outputs: [jsonResults(root, { [file]: [['one > same', 'passed']] })],
      }),
    { name: 'VitestReportRefusal' },
  );
});

// Captured from Vitest 5.1.2 list --json --allowOnly=false. Only the project root is a placeholder.
test('locations preserve per-file counts and exact identities, including repeated titles', (t) => {
  const root = project(t, toy());
  const runner = vitestRunner({ root });
  const own = step(['src/a.test.ts', 'src/b.spec.mts']);
  const entry = (file: string, name: string) => ({ file: absolute(root, file), name });
  const first = entry('src/a.test.ts', 'a > one');
  const second = entry('src/a.test.ts', 'a > two');
  const third = { ...entry('src/b.spec.mts', 'b'), projectName: 'test' };
  const location = { line: 3, column: 5 };
  const entries = [
    { ...first, location: { line: 0, column: 0 } },
    { ...second, location: { line: Number.MAX_SAFE_INTEGER, column: Number.MAX_SAFE_INTEGER } },
    { ...third, location },
  ];
  const inventory = (rows: unknown[], exact = false) =>
    runner.inventory(Buffer.from(JSON.stringify(rows)), own, exact);
  assert.deepEqual(inventory(entries), [
    { path: 'src/a.test.ts', testKind: 'vitest', cases: 2 },
    { path: 'src/b.spec.mts', testKind: 'vitest', cases: 1 },
  ]);
  assert.deepEqual(inventory(entries, true), inventory([first, second, third], true));
  assert.deepEqual(inventory([entries[0], { ...first, location }], true), [
    { path: 'src/a.test.ts', testKind: 'vitest', cases: 2, detail: null },
  ]);
  assert.throws(() => inventory([{ ...entry('other.test.ts', 'x'), location }], true), {
    code: 'foreign_file',
  });
  const bad = [
    null,
    [3, 5],
    7,
    '3:5',
    {},
    { line: 3 },
    { column: 5 },
    { ...location, offset: 9 },
    ...['line', 'column'].flatMap((key) =>
      [-1, 3.5, '3', null, true, Number.MAX_SAFE_INTEGER + 1, 'overflow'].map((value) => ({
        ...location,
        [key]: value,
      })),
    ),
  ];
  const valid = { ...first, location };
  assert.equal(inventory([valid])[0]?.cases, 1);
  for (const invalid of bad) {
    const bytes = Buffer.from(
      JSON.stringify([{ ...first, location: invalid }]).replace('"overflow"', '1e400'),
    );
    for (const exact of [false, true])
      assert.throws(() => runner.inventory(bytes, own, exact), {
        name: 'VitestReportRefusal',
        code: 'unreadable_listing',
      });
  }
});

test('a Vitest 5.1.2 list agrees with four independently named results and rejects a foreign field', (t) => {
  const root = project(t, {
    'package.json': manifest,
    ...vitestPackage,
    'src/sum.test.ts': '',
    'src/text.spec.ts': '',
  });
  const runner = vitestRunner({ root });
  const own = step(['src/sum.test.ts', 'src/text.spec.ts']);
  const rows = JSON.parse(
    readFileSync(new URL('./vitest-5.1.2.list.json', import.meta.url), 'utf8'),
  ) as { file: string; name: string }[];
  for (const row of rows) row.file = row.file.replace('<root>', () => root.split('\\').join('/'));
  const bytes = Buffer.from(JSON.stringify(rows));
  assert.deepEqual(runner.inventory(bytes, own), [
    { path: 'src/sum.test.ts', testKind: 'vitest', cases: 3 },
    { path: 'src/text.spec.ts', testKind: 'vitest', cases: 1 },
  ]);
  const evidence = (title: string) => {
    const files = {
      'src/sum.test.ts': [
        [title, 'passed'],
        ['sum > carries', 'passed'],
        ['zero', 'passed'],
      ],
      'src/text.spec.ts': [['trims', 'passed']],
    } as const;
    return read(root, {
      step: own,
      listing: bytes,
      report: junit(files),
      outputs: [jsonResults(root, files)],
    });
  };
  assert.deepEqual(evidence('sum > adds').cases, { total: 4, passed: 4, failed: 0, skipped: 0 });
  assert.throws(() => evidence('sum > add'), { code: 'listing_mismatch' });
  const twin = Buffer.from(JSON.stringify([{ ...rows[0], extra: true }, ...rows.slice(1)]));
  assert.throws(() => runner.inventory(twin, own), {
    name: 'VitestReportRefusal',
    code: 'unreadable_listing',
  });
});

test('a coloured name is its own test in both ways Vitest writes it, and never two in one', (t) => {
  const root = project(t, toy());
  const green = '\u001b[32msame';
  const red = '\u001b[31msame';
  // Each row: the listed names, the names in the report, then the names the results have.
  const run = (listed: readonly string[], written: readonly string[], failing?: string) => {
    const ending = (name: string) => (name === failing ? 'failed' : 'passed');
    return read(root, {
      listing: listing(
        root,
        listed.map((name) => ['src/a.test.ts', name] as const),
      ),
      report: junit({
        'src/a.test.ts': written.map((name, at) => [name, ending(listed[at]!)] as const),
      }),
      outputs: [
        jsonResults(root, {
          'src/a.test.ts': listed.map((name) => [name, ending(name)] as const),
        }),
      ],
      exit: failing === undefined ? 0 : 1,
    }).cases;
  };
  const both = { total: 2, passed: 2, failed: 0, skipped: 0 };
  // Vitest 3 leaves the digits of the sequence, Vitest 5 drops it whole.
  assert.deepEqual(run([green, 'plain'], ['[32msame', 'plain']), both);
  assert.deepEqual(run([green, 'plain'], ['same', 'plain']), both);
  assert.deepEqual(run([green, red], ['[32msame', '[31msame']), both);
  assert.deepEqual(run(['same', green], ['same', '[32msame']), both);
  assert.deepEqual(run([green, 'plain'], ['same', 'plain'], green), {
    total: 2,
    passed: 1,
    failed: 1,
    skipped: 0,
  });
  // Written alike, they cannot be told apart: refused, as before.
  for (const listed of [
    [green, red],
    ['same', green],
  ])
    assert.throws(() => run(listed, ['same', 'same']), { code: 'listing_mismatch' });
  // A name that only differs in its text is still another test.
  assert.throws(() => run([green], ['other']), { code: 'listing_mismatch' });
});
