// The `playwright` runner against an invented project, an invented browser store and reports in
// the shapes Playwright 1.61 writes (probed; names, paths and images invented). Claim 18 at the
// runner boundary: image evidence only for an image obligation with proven capture conditions.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  keepsCapture,
  playwrightRunner,
  playwrightTestCommand,
  playwrightTestMatch,
  readConfiguration,
} from '@temrax/runner-playwright';

const platform = 'linux';
const browsers = (revision: string) =>
  JSON.stringify({
    browsers: [
      { name: 'chromium', revision, browserVersion: '100.0.1' },
      { name: 'chromium-headless-shell', revision, browserVersion: '100.0.1' },
    ],
  });
const packages = {
  'node_modules/@playwright/test/package.json': JSON.stringify({
    name: '@playwright/test',
    version: '1.61.1',
    bin: { playwright: './cli.js' },
  }),
  'node_modules/@playwright/test/cli.js': '',
  'node_modules/@playwright/test/node_modules/playwright-core/package.json': JSON.stringify({
    name: 'playwright-core',
    version: '1.61.1',
  }),
  'node_modules/@playwright/test/node_modules/playwright-core/browsers.json': browsers('1000'),
};
const configuration = `import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: 'e2e', projects: [{ name: 'chromium', use: { browserName: 'chromium' } }] });
`;

function folder(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-runner-playwright-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const baseline = { [`e2e/a.spec.ts-snapshots/page-chromium-${platform}.png`]: 'toy-image' };
function world(t: TestContext, extra: Readonly<Record<string, string>> = baseline) {
  const root = folder(t, {
    'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } }),
    ...packages,
    'playwright.config.ts': configuration,
    'e2e/a.spec.ts': '',
    'e2e/b.spec.ts': '',
    ...extra,
  });
  const store = folder(t, { 'chromium_headless_shell-1000/marker': '' });
  const environment = { PLAYWRIGHT_BROWSERS_PATH: store };
  const runner = playwrightRunner({ root, environment, platform, architecture: 'x64' });
  return { root, store, environment, runner };
}
const members = ['e2e/a.spec.ts', 'e2e/b.spec.ts'];
function step(name: '' | 'functional' | 'image', stepMembers: readonly string[] = members) {
  const capture = name === 'image';
  const label = name === '' ? 'playwright' : `playwright-${name}`;
  return identifyStep({
    label,
    class: 'test',
    testKind: 'playwright',
    runner: 'playwright',
    members: [...stepMembers],
    command: playwrightTestCommand({ name, members: stepMembers, capture }),
    inputs: 'repository',
    outputs: [`.temrax/reports/${label}.xml`],
    resources: [],
    needs: { window: false, capture },
    fixed: false,
    risks: [],
    criteria: [],
  });
}

type Outcome = 'passed' | 'failed' | 'skipped';
/** A case as Playwright reports it: its file below the test folder, titles, outcome, project. */
type Case = readonly [file: string, name: string, outcome: Outcome, project?: string];
/** A Playwright JUnit report: one suite per file and project, the project as the suite's host. */
function junit(cases: readonly Case[]): Buffer {
  const suites = new Map<string, Case[]>();
  for (const entry of cases) {
    const key = JSON.stringify([entry[0], entry[3] ?? 'chromium']);
    suites.set(key, [...(suites.get(key) ?? []), entry]);
  }
  const body = [...suites].map(([key, entries]) => {
    const [file, project] = JSON.parse(key) as [string, string];
    const failures = entries.filter(([, , outcome]) => outcome === 'failed').length;
    const skipped = entries.filter(([, , outcome]) => outcome === 'skipped').length;
    const tests = entries
      .map(([, name, outcome]) =>
        outcome === 'failed'
          ? `<testcase name="${name}" classname="${file}"><failure message="toy" type="toy"><![CDATA[toy]]></failure></testcase>`
          : outcome === 'skipped'
            ? `<testcase name="${name}" classname="${file}"><skipped>\n</skipped></testcase>`
            : `<testcase name="${name}" classname="${file}">\n</testcase>`,
      )
      .join('\n');
    return `<testsuite name="${file}" hostname="${project}" tests="${entries.length}" failures="${failures}" skipped="${skipped}" errors="0">\n${tests}\n</testsuite>`;
  });
  return Buffer.from(`<testsuites id="" name="">\n${body.join('\n')}\n</testsuites>`);
}
/** A listed case: its file below the test folder (with `/`), its describe block, title, project. */
type Listed = readonly [file: string, describe: string, title: string, project?: string];
/** A `--list --reporter=json` answer as Playwright writes it, changed by `change` where given. */
function listing(
  root: string,
  cases: readonly Listed[],
  change: (document: Record<string, unknown>) => void = () => {},
): Buffer {
  const folder = join(root, 'e2e').split(sep).join('/');
  const files = [...new Set(cases.map(([file]) => file))];
  const document: Record<string, unknown> = {
    config: {
      rootDir: folder,
      projects: [
        { name: 'chromium', testDir: folder, testMatch: [playwrightTestMatch], testIgnore: [] },
      ],
    },
    suites: files.map((file) => ({
      title: file.split('/').join(sep),
      file,
      specs: [],
      suites: [
        ...new Set(cases.filter(([own]) => own === file).map(([, describe]) => describe)),
      ].map((describe) => ({
        title: describe,
        file,
        specs: cases
          .filter(([own, block]) => own === file && block === describe)
          .map(([, , title, project]) => ({
            title,
            tags: [],
            file,
            tests: [{ projectName: project ?? 'chromium', results: [], status: 'skipped' }],
          })),
      })),
    })),
    errors: [],
  };
  change(document);
  return Buffer.from(JSON.stringify(document));
}
const config = (document: Record<string, unknown>) =>
  document['config'] as { projects: Record<string, unknown>[]; rootDir: string };

test('the test folder is read from a static configuration text, never by running it', (t) => {
  const read = (text: string) => readConfiguration(folder(t, { 'playwright.config.ts': text }));
  const literal = read("export default { testDir: './e2e/' };");
  assert.deepEqual(literal.outcome === 'read' && literal.testDir, 'e2e');
  const none = readConfiguration(folder(t, { 'package.json': '{}' }));
  assert.deepEqual(none, { outcome: 'read', testDir: '.', tokens: [] });
  const devices = read(`import { defineConfig, devices } from '@playwright/test';
// Playwright's own devices never change which files are tests.
export default defineConfig({ testDir: 'e2e', projects: [{ name: 'c', use: { ...devices['Desktop Chrome'] } }] });`);
  assert.deepEqual(devices.outcome === 'read' && devices.testDir, 'e2e');
  for (const text of [
    "export default { testDir: 'e2e', testMatch: 'x' };",
    "export default { 'testIgnore': ['a'] };",
    'export default { testDir: dir };',
    "export default { testDir: 'e2e' + '-other' };",
    'export default { testDir: `e2e` };',
    "export default { testDir: 'a', projects: [{ testDir: 'b' }] };",
    "export default { projects: [{ 'testDir': 'b' }] };",
    "export default { use: { testDir: 'b' } };",
    "export default { testDir: '../outside' };",
    "export { default } from './base.config';",
    "import base from './base.config';\nexport default base;",
    "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ ...require('./base') });",
    "export default { ...base, testDir: 'e2e' };",
    "export default { [key]: 'e2e' };",
    // An escaped name (a backslash, then `u0044` for `D`) is outside the subset.
    `export default { test${String.fromCharCode(92)}u0044ir: 'e2e' };`,
    'export default { testDir: /e2e/ };',
  ])
    assert.deepEqual(read(text), { outcome: 'unknown' }, text);
  const two = folder(t, { 'playwright.config.ts': '', 'playwright.config.js': '' });
  assert.deepEqual(readConfiguration(two), { outcome: 'unknown' });
});

test('capture is kept only by a configuration built from the allowed words', (t) => {
  const keeps = (text: string) =>
    keepsCapture(readConfiguration(folder(t, { 'playwright.config.ts': text })));
  assert.equal(keeps(configuration), true);
  assert.equal(keepsCapture(readConfiguration(folder(t, { 'package.json': '{}' }))), true);
  assert.equal(
    keeps(`import { defineConfig } from '@playwright/test';
export default defineConfig({ expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } }, use: { viewport: { width: 800, height: 600 } } });`),
    true,
  );
  for (const text of [
    "export default { use: { 'headless': false } };",
    'export default { use: { headless: false } };',
    "export default { use: { headless: process.env['X'] === '1' } };",
    "export default { use: { browserName: 'firefox' } };",
    "export default { use: { channel: 'chrome' } };",
    "export default { use: { launchOptions: { executablePath: 'x' } } };",
    'export default { ignoreSnapshots: true };',
    "export default { snapshotPathTemplate: 'x' };",
    configuration.replace(
      "use: { browserName: 'chromium' }",
      "use: { ...devices['Desktop Chrome'] }",
    ),
    "export default { use: { ['headless']: false } };",
  ])
    assert.equal(keeps(text), false, text);
});

test('the spec files below the test folder are the runner’s for sure', (t) => {
  const { runner } = world(t, { 'src/c.spec.ts': '', 'e2e/node_modules/d.spec.ts': '' });
  assert.deepEqual(runner.tests(), { outcome: 'found', files: members, definite: true });
  assert.equal(runner.wholeSuite, true);
  const without = folder(t, { 'package.json': '{}', 'e2e/a.spec.ts': '' });
  assert.deepEqual(playwrightRunner({ root: without }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
  for (const manifest of [
    { devDependencies: { '@playwright/test': '1.61.1' } },
    { devDependencies: { '@playwright/test': null } },
  ]) {
    const unread = folder(t, { 'package.json': JSON.stringify(manifest) });
    assert.deepEqual(playwrightRunner({ root: unread }).tests(), { outcome: 'unknown' });
  }
});

test('a project with baselines gets a functional and an image step over the whole suite', (t) => {
  const { runner } = world(t);
  const obligations = runner.obligations(members);
  assert.deepEqual(obligations, [
    { name: 'functional', members, capture: false },
    { name: 'image', members, capture: true },
  ]);
  const common = [
    'test',
    '--reporter=junit',
    '--retries=0',
    '--fail-on-flaky-tests',
    '--forbid-only',
    '--update-snapshots=none',
  ];
  assert.deepEqual(runner.command(obligations[1]!, '.temrax/reports/playwright-image.xml'), {
    tool: 'playwright',
    args: [...common, '--grep=.@image'],
    cwd: '.',
  });
  assert.deepEqual(runner.command(obligations[0]!, 'x.xml').args, [
    ...common,
    '--grep-invert=.@image',
  ]);
  assert.deepEqual(
    runner.listing(obligations[0]!, '.temrax/reports/playwright-functional.list.json'),
    {
      tool: 'playwright',
      args: ['test', '--list', '--reporter=json', '--forbid-only', '--grep-invert=.@image'],
      cwd: '.',
      report: '.temrax/reports/playwright-functional.list.json',
      stdout: true,
    },
  );
  assert.deepEqual(runner.outputs('x.xml'), ['x.xml']);
  assert.equal(runner.reportsOnStdout, true);
  assert.equal(stepDraftIsCanonical(step('image')), true);
  // Without a baseline folder anywhere, one step runs every case: an image case without a
  // baseline fails instead of disappearing.
  const { runner: plain } = world(t, {});
  assert.deepEqual(plain.obligations(members), [{ name: '', members, capture: false }]);
  assert.deepEqual(plain.command(plain.obligations(members)[0]!, 'x.xml').args, common);
});

test('the runner qualifies only the step of the project’s own obligations', (t) => {
  const { runner } = world(t);
  assert.deepEqual(runner.qualify(step('functional')), { outcome: 'qualified', reason: null });
  assert.deepEqual(runner.qualify(step('image')), { outcome: 'qualified', reason: null });
  // With baselines, a step that runs the image cases without capture is not the runner's.
  assert.equal(runner.qualify(step('')).reason, 'runner_unqualified');
  const own = step('functional');
  const passedThrough = {
    ...own,
    command: { ...own.command, args: [...own.command.args, 'e2e/b.spec.ts'] },
  };
  assert.equal(runner.qualify(passedThrough).reason, 'runner_unqualified');
  const { runner: plain } = world(t, {});
  assert.equal(plain.qualify(step('')).outcome, 'qualified');
  assert.equal(plain.qualify(step('image')).reason, 'runner_unqualified');
});

test('an image step is qualified only under proven capture conditions', (t) => {
  const { root, store } = world(t);
  const blocked = (runner: ReturnType<typeof playwrightRunner>, reason: string) => {
    assert.deepEqual(
      runner.qualify(step('image')),
      { outcome: 'blocked', reason: 'capture_unproven' },
      reason,
    );
    assert.equal(runner.qualify(step('functional')).outcome, 'qualified', reason);
  };
  const at = (environment: Record<string, string>, other = root) =>
    playwrightRunner({ root: other, environment, platform });
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: store, HEADED: '1' }), 'headed');
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: store, PWDEBUG: '1' }), 'debug');
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: join(store, 'none') }), 'no store');
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: 'relative-store' }), 'relative store');
  blocked(playwrightRunner({ root, environment: {}, platform: 'win32' }), 'no local folder');
  const file = folder(t, { 'chromium_headless_shell-1000': 'not a folder' });
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: file }), 'a file in place of the build');
  // A revision that climbs out of the store proves nothing.
  const climbing = world(t, {
    ...baseline,
    'node_modules/@playwright/test/node_modules/playwright-core/browsers.json': browsers('x/../..'),
  });
  blocked(at({ PLAYWRIGHT_BROWSERS_PATH: climbing.store }, climbing.root), 'climbing revision');
  const headed = world(t, {
    ...baseline,
    'playwright.config.ts': configuration.replace(
      "browserName: 'chromium'",
      "browserName: 'chromium', 'headless': false",
    ),
  });
  blocked(headed.runner, 'quoted headless');
});

test('the inventory counts listed cases per file; anything else refuses', (t) => {
  const { root, runner } = world(t);
  const own = step('functional');
  const cases: readonly Listed[] = [
    ['a.spec.ts', 'toy', 'one'],
    ['a.spec.ts', 'toy', 'two'],
    ['b.spec.ts', 'toy', 'three'],
  ];
  assert.deepEqual(runner.inventory(listing(root, cases), own), [
    { path: 'e2e/a.spec.ts', testKind: 'playwright', cases: 2 },
    { path: 'e2e/b.spec.ts', testKind: 'playwright', cases: 1 },
  ]);
  const refusals: readonly [string, Buffer][] = [
    ['unreadable_listing', Buffer.from('[]')],
    ['foreign_file', listing(root, [['c.spec.ts', 'toy', 'x']])],
    ['empty_listing', listing(root, [])],
    [
      'listing_errors',
      listing(root, cases, (document) => (document['errors'] = [{ message: 'x' }])),
    ],
    [
      'settings_mismatch',
      listing(root, cases, (document) => (config(document).projects[0]!['testDir'] = root)),
    ],
    [
      'settings_mismatch',
      listing(
        root,
        cases,
        (document) => (config(document).projects[0]!['testMatch'] = ['**/*.ts']),
      ),
    ],
    [
      'settings_mismatch',
      listing(root, cases, (document) => (config(document).projects[0]!['testIgnore'] = ['x'])),
    ],
    ['settings_mismatch', listing(root, cases, (document) => (config(document).rootDir = root))],
    [
      'unreadable_listing',
      listing(root, cases, (document) => {
        const [suite] = document['suites'] as { suites: { specs: { tests: unknown[] }[] }[] }[];
        suite!.suites[0]!.specs[0]!.tests = [null];
      }),
    ],
    [
      'unreadable_listing',
      listing(root, cases, (document) => {
        const [suite] = document['suites'] as Record<string, unknown>[];
        suite!['specs'] = null;
      }),
    ],
    [
      'unreadable_listing',
      listing(root, cases, (document) => {
        const [suite] = document['suites'] as { suites: { specs: { tests: unknown[] }[] }[] }[];
        suite!.suites[0]!.specs[0]!.tests = [{ projectName: 1 }];
      }),
    ],
  ];
  for (const [code, bytes] of refusals)
    assert.throws(() => runner.inventory(bytes, own), { name: 'PlaywrightReportRefusal', code });
});

test('a functional step carries no image evidence; an image step does, per passing case', (t) => {
  const { root, runner } = world(t);
  const functional = runner.read({
    report: junit([['a.spec.ts', 'toy › shows', 'passed']]),
    outputs: [],
    listing: listing(root, [['a.spec.ts', 'toy', 'shows']]),
    step: step('functional'),
    exit: 0,
  });
  assert.deepEqual([functional.fingerprint, functional.images], [null, []]);
  const image = runner.read({
    report: junit([
      ['a.spec.ts', 'toy › looks', 'passed'],
      ['a.spec.ts', 'toy › other', 'failed'],
    ]),
    outputs: [],
    listing: listing(root, [
      ['a.spec.ts', 'toy', 'looks'],
      ['a.spec.ts', 'toy', 'other'],
    ]),
    step: step('image'),
    exit: 1,
  });
  assert.match(image.fingerprint ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(image.images.length, 1);
  assert.deepEqual(image.cases, { total: 2, passed: 1, failed: 1, skipped: 0 });
});

test('a case in a folder below the test folder is named with the platform separator', (t) => {
  const { root, runner } = world(t, { ...baseline, 'e2e/sub/c.spec.ts': '' });
  const evidence = runner.read({
    report: junit([[`sub${sep}c.spec.ts`, 'toy › deep', 'passed']]),
    outputs: [],
    listing: listing(root, [['sub/c.spec.ts', 'toy', 'deep']]),
    step: step('functional', [...members, 'e2e/sub/c.spec.ts']),
    exit: 0,
  });
  assert.deepEqual(evidence.files, [
    { path: 'e2e/sub/c.spec.ts', testKind: 'playwright', cases: 1, failed: 0 },
  ]);
});

test('a run that is not its listing, a flaky case or a missing baseline is no result', (t) => {
  const { root, runner } = world(t);
  const shows: Case = ['a.spec.ts', 'toy › shows', 'passed'];
  const listed = listing(root, [['a.spec.ts', 'toy', 'shows']]);
  const functional = step('functional');
  const refusals: readonly [string, Parameters<typeof runner.read>[0]][] = [
    [
      'missing_listing',
      { report: junit([shows]), outputs: [], listing: null, step: functional, exit: 0 },
    ],
    [
      'listing_mismatch',
      {
        report: junit([['a.spec.ts', 'toy › substitute', 'passed']]),
        outputs: [],
        listing: listed,
        step: functional,
        exit: 0,
      },
    ],
    [
      'listing_mismatch',
      {
        report: junit([['a.spec.ts', 'toy › shows', 'passed', 'other']]),
        outputs: [],
        listing: listed,
        step: functional,
        exit: 0,
      },
    ],
    [
      'listing_mismatch',
      {
        report: junit([shows]),
        outputs: [],
        listing: listing(root, [
          ['a.spec.ts', 'toy', 'shows'],
          ['b.spec.ts', 'toy', 'more'],
        ]),
        step: functional,
        exit: 0,
      },
    ],
    // `--fail-on-flaky-tests`: a case that passed on a retry it set itself exits 1 without a failure.
    [
      'inconsistent_exit',
      { report: junit([shows]), outputs: [], listing: listed, step: functional, exit: 1 },
    ],
    [
      'foreign_file',
      {
        report: junit([['c.spec.ts', 'toy › shows', 'passed']]),
        outputs: [],
        listing: listed,
        step: functional,
        exit: 0,
      },
    ],
    [
      'missing_baseline',
      {
        report: junit([['b.spec.ts', 'toy › looks', 'passed']]),
        outputs: [],
        listing: listing(root, [['b.spec.ts', 'toy', 'looks']]),
        step: step('image'),
        exit: 0,
      },
    ],
    [
      'foreign_step',
      { report: junit([shows]), outputs: [], listing: listed, step: step(''), exit: 0 },
    ],
  ];
  for (const [code, input] of refusals)
    assert.throws(() => runner.read(input), { name: 'PlaywrightReportRefusal', code }, code);
  const unproven = playwrightRunner({ root, environment: {}, platform: 'win32' });
  assert.throws(
    () =>
      unproven.read({
        report: junit([['a.spec.ts', 'toy › looks', 'passed']]),
        outputs: [],
        listing: listing(root, [['a.spec.ts', 'toy', 'looks']]),
        step: step('image'),
        exit: 0,
      }),
    { name: 'PlaywrightReportRefusal', code: 'capture_unproven' },
  );
});
