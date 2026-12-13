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
    outputs: [`.temrax/reports/${label}.json`],
    resources: [],
    needs: { window: false, capture },
    fixed: false,
    risks: [],
    criteria: [],
  });
}

type Status = 'expected' | 'unexpected' | 'flaky' | 'skipped';
/**
 * A case: its file below the test folder (with `/`), its describe block and title and, in a report,
 * its status and number of attempts (one by default, none when skipped); its project is `chromium`
 * unless named.
 */
type Entry = readonly [
  file: string,
  describe: string,
  title: string,
  status?: Status,
  attempts?: number,
  project?: string,
];
/**
 * Playwright's JSON listing or report as it writes them (the same shape; a report adds statuses,
 * attempts and its own counts), changed by `change` where given.
 */
function tree(
  root: string,
  entries: readonly Entry[],
  kind: 'listing' | 'report',
  change: (document: Record<string, unknown>) => void = () => {},
): Buffer {
  const folder = join(root, 'e2e').split(sep).join('/');
  const files = [...new Set(entries.map(([file]) => file))];
  const test = ([, , , status = 'expected', attempts, project = 'chromium']: Entry) => {
    if (kind === 'listing') return { projectName: project, results: [], status: 'skipped' };
    const count = attempts ?? (status === 'skipped' ? 0 : 1);
    const last = status === 'unexpected' ? 'failed' : 'passed';
    const results = Array.from({ length: count }, (_, retry) => ({
      retry,
      status: retry === count - 1 ? last : 'failed',
    }));
    return { projectName: project, expectedStatus: 'passed', results, status };
  };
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
        ...new Set(entries.filter(([own]) => own === file).map(([, describe]) => describe)),
      ].map((describe) => ({
        title: describe,
        file,
        specs: entries
          .filter(([own, block]) => own === file && block === describe)
          .map((entry) => ({ title: entry[2], tags: [], file, tests: [test(entry)] })),
      })),
    })),
    errors: [],
  };
  if (kind === 'report') {
    const count = (status: Status) =>
      entries.filter(([, , , own = 'expected']) => own === status).length;
    document['stats'] = {
      expected: count('expected'),
      unexpected: count('unexpected'),
      flaky: count('flaky'),
      skipped: count('skipped'),
    };
  }
  change(document);
  return Buffer.from(JSON.stringify(document));
}
const listing = (
  root: string,
  entries: readonly Entry[],
  change?: (d: Record<string, unknown>) => void,
) => tree(root, entries, 'listing', change);
const report = (
  root: string,
  entries: readonly Entry[],
  change?: (d: Record<string, unknown>) => void,
) => tree(root, entries, 'report', change);
const config = (document: Record<string, unknown>) =>
  document['config'] as { projects: Record<string, unknown>[]; rootDir: string };
type Suites = { suites: { file: string; specs: { file: string; tests: unknown[] }[] }[] }[];
const suitesOf = (document: Record<string, unknown>) => document['suites'] as Suites;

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
  const carriageReturn = String.fromCharCode(13);
  const lineSeparator = String.fromCharCode(0x2028);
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
    // A line comment ends where JavaScript ends it: a lone CR or a line separator is outside.
    `export default { // note${carriageReturn}testDir: 'other' };`,
    `export default { // note${lineSeparator}testDir: 'other' };`,
  ])
    assert.deepEqual(read(text), { outcome: 'unknown' }, text);
  const two = folder(t, { 'playwright.config.ts': '', 'playwright.config.js': '' });
  assert.deepEqual(readConfiguration(two), { outcome: 'unknown' });
});

test('capture is kept only by a literal configuration of allowed settings', (t) => {
  const keeps = (text: string) =>
    keepsCapture(readConfiguration(folder(t, { 'playwright.config.ts': text })));
  assert.equal(keeps(configuration), true);
  assert.equal(keepsCapture(readConfiguration(folder(t, { 'package.json': '{}' }))), true);
  for (const text of [
    `import { defineConfig } from '@playwright/test';
export default defineConfig({ expect: { toHaveScreenshot: { maxDiffPixelRatio: 0.01 } }, use: { viewport: { width: 800, height: 600 } } });`,
    "export default { testDir: 'e2e', retries: 0, projects: [{ name: 'a' }, { name: 'b', use: { browserName: 'chromium' } }], };",
  ])
    assert.equal(keeps(text), true, text);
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
    // Computed access and calls build any value: the configuration must be a literal.
    "export default {}['constructor']['constructor']('return {use:{headless:false}}')();",
    "export default { use: 'x'['constructor']['constructor']('return {headless:false}')() };",
    "export default { use: { viewport: { width: 800, height: 600 } } }['use'];",
    'export default { timeout: 1, timeout: 2 };',
    "import { defineConfig, devices } from '@playwright/test';\nexport default defineConfig({});",
    'export default defineConfig({}, {});',
    // `__proto__` sets the prototype, so the reading would not see what Playwright inherits.
    'export default { __proto__: { use: { headless: false } } };',
    'export default { use: { __proto__: { headless: false } } };',
    // Every key outside the fixed form refuses, whatever its name.
    'export default { constructor: {} };',
    "export default { use: { prototype: 'x' } };",
    'export default { unknownSetting: 1 };',
    "export default { projects: [{ name: 'a', toString: 'x' }] };",
    'export default { expect: { toHaveScreenshot: { hasOwnProperty: 1 } } };',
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
  for (const [manifest, reason] of [
    [{ devDependencies: { '@playwright/test': '1.61.1' } }, 'launcher_missing'],
    [{ devDependencies: { '@playwright/test': null } }, 'manifest_unread'],
  ] as const) {
    const unread = folder(t, { 'package.json': JSON.stringify(manifest) });
    assert.deepEqual(playwrightRunner({ root: unread }).tests(), { outcome: 'unknown', reason });
  }
});

test('Playwright declared nowhere the runner read completely is unknown, never no tests', (t) => {
  const declared = JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } });
  const workspace = { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n' };
  const cases: readonly (readonly [Readonly<Record<string, string>>, string])[] = [
    // A member declares Playwright while the root does not: only the root's is read.
    [
      {
        'package.json': '{}',
        ...workspace,
        'apps/web/package.json': declared,
        'apps/web/e2e/a.spec.ts': '',
      },
      'member_declaration',
    ],
    [
      { 'package.json': declared, ...workspace, 'apps/web/package.json': declared },
      'two_declarations',
    ],
    // A configuration file without a declaration may still be run.
    [
      { 'package.json': '{}', 'playwright.config.ts': 'export default {};' },
      'configuration_without_declaration',
    ],
    [
      {
        'package.json': '{}',
        ...workspace,
        'apps/web/package.json': '{}',
        'apps/web/playwright-ct.config.mjs': 'export default {};',
      },
      'configuration_without_declaration',
    ],
    // A workspace declaration outside its fixed form, or a broken member manifest.
    [{ 'package.json': '{}', 'pnpm-workspace.yaml': 'packages: [apps/*]\n' }, 'workspace_unread'],
    [{ 'package.json': '{}', ...workspace, 'apps/web/package.json': '{' }, 'manifest_unread'],
    [
      { 'package.json': JSON.stringify({ peerDependencies: { '@playwright/test': '1.61.1' } }) },
      'manifest_unread',
    ],
  ];
  for (const [files, reason] of cases)
    assert.deepEqual(
      playwrightRunner({ root: folder(t, files) }).tests(),
      { outcome: 'unknown', reason },
      reason,
    );
  // The twin: a workspace whose every manifest was read and none declares Playwright.
  const none = folder(t, {
    'package.json': '{}',
    ...workspace,
    'apps/web/package.json': '{}',
    'apps/web/e2e/a.spec.ts': '',
  });
  assert.deepEqual(playwrightRunner({ root: none }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
});

test('a configuration that is code stays unknown: it is never evaluated', (t) => {
  const { root } = world(t, {
    'playwright.config.ts': "import base from './base.ts';\nexport default { ...base };\n",
  });
  assert.deepEqual(playwrightRunner({ root }).tests(), {
    outcome: 'unknown',
    reason: 'configuration_code',
  });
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
    '--reporter=json',
    '--retries=0',
    '--forbid-only',
    '--update-snapshots=none',
  ];
  assert.deepEqual(runner.command(obligations[1]!, '.temrax/reports/playwright-image.json'), {
    tool: 'playwright',
    args: [...common, '--grep=.@image'],
    cwd: '.',
  });
  assert.deepEqual(runner.command(obligations[0]!, 'x.json').args, [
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
  assert.deepEqual(runner.outputs('x.json'), ['x.json']);
  assert.equal(runner.reportExtension, 'json');
  assert.equal(runner.reportsOnStdout, true);
  assert.equal(stepDraftIsCanonical(step('image')), true);
  // Without a baseline folder anywhere, one step runs every case: an image case without a
  // baseline fails instead of disappearing.
  const { runner: plain } = world(t, {});
  assert.deepEqual(plain.obligations(members), [{ name: '', members, capture: false }]);
  assert.deepEqual(plain.command(plain.obligations(members)[0]!, 'x.json').args, common);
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
  for (const [reason, text] of [
    [
      'quoted headless',
      configuration.replace(
        "browserName: 'chromium'",
        "browserName: 'chromium', 'headless': false",
      ),
    ],
    [
      'computed call',
      "export default {}['constructor']['constructor']('return {use:{headless:false}}')();",
    ],
    ['inherited setting', 'export default { __proto__: { use: { headless: false } } };'],
  ] as const) {
    const changed = world(t, { ...baseline, 'playwright.config.ts': text });
    blocked(
      playwrightRunner({ root: changed.root, environment: changed.environment, platform }),
      reason,
    );
  }
});

test('the inventory counts listed cases per file; anything else refuses', (t) => {
  const { root, runner } = world(t);
  const own = step('functional');
  const cases: readonly Entry[] = [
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
      listing(
        root,
        cases,
        (document) => (suitesOf(document)[0]!.suites[0]!.specs[0]!.tests = [null]),
      ),
    ],
    [
      'unreadable_listing',
      listing(
        root,
        cases,
        (document) =>
          ((suitesOf(document)[0]! as unknown as Record<string, unknown>)['specs'] = null),
      ),
    ],
    [
      'unreadable_listing',
      listing(
        root,
        cases,
        (document) => (suitesOf(document)[0]!.suites[0]!.specs[0]!.tests = [{ projectName: 1 }]),
      ),
    ],
    ['unreadable_listing', listing(root, [['a.spec.ts', 'toy', 'one', 'expected', 1, 'unproven']])],
    // A describe block of a member's file that names another file is not that member's.
    [
      'unreadable_listing',
      listing(root, cases, (document) => {
        const inner = suitesOf(document)[0]!.suites[0]!;
        inner.file = 'c.spec.ts';
        for (const spec of inner.specs) spec.file = 'c.spec.ts';
      }),
    ],
    [
      'unreadable_listing',
      listing(
        root,
        cases,
        (document) => (suitesOf(document)[0]!.suites[0]!.specs[0]!.file = 'c.spec.ts'),
      ),
    ],
  ];
  for (const [code, bytes] of refusals)
    assert.throws(() => runner.inventory(bytes, own), { name: 'PlaywrightReportRefusal', code });
});

test('a functional step carries no image evidence; an image step does, per passing case', (t) => {
  const { root, runner } = world(t);
  const shows: Entry = ['a.spec.ts', 'toy', 'shows'];
  const functional = runner.read({
    report: report(root, [shows]),
    outputs: [],
    listing: listing(root, [shows]),
    step: step('functional'),
    exit: 0,
  });
  assert.deepEqual([functional.fingerprint, functional.images], [null, []]);
  const image = runner.read({
    report: report(root, [
      ['a.spec.ts', 'toy', 'looks'],
      ['a.spec.ts', 'toy', 'other', 'unexpected'],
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

test('a case in a folder below the test folder keeps its folder', (t) => {
  const { root, runner } = world(t, { ...baseline, 'e2e/sub/c.spec.ts': '' });
  const deep: Entry = ['sub/c.spec.ts', 'toy', 'deep'];
  const evidence = runner.read({
    report: report(root, [deep]),
    outputs: [],
    listing: listing(root, [deep]),
    step: step('functional', [...members, 'e2e/sub/c.spec.ts']),
    exit: 0,
  });
  assert.deepEqual(evidence.files, [
    { path: 'e2e/sub/c.spec.ts', testKind: 'playwright', cases: 1, failed: 0 },
  ]);
});

test('a run that is not its listing, a retried case or a missing baseline is no result', (t) => {
  const { root, runner } = world(t);
  const shows: Entry = ['a.spec.ts', 'toy', 'shows'];
  const broken: Entry = ['b.spec.ts', 'toy', 'broken', 'unexpected'];
  const listed = listing(root, [shows]);
  const both = listing(root, [shows, broken]);
  const functional = step('functional');
  const read = (input: Partial<Parameters<typeof runner.read>[0]>) =>
    runner.read({
      report: report(root, [shows]),
      outputs: [],
      listing: listed,
      step: functional,
      exit: 0,
      ...input,
    });
  const refusals: readonly (readonly [string, Partial<Parameters<typeof runner.read>[0]>])[] = [
    ['missing_listing', { listing: null }],
    ['listing_mismatch', { report: report(root, [['a.spec.ts', 'toy', 'substitute']]) }],
    [
      'listing_mismatch',
      // A declared project of the run other than the one the listing names.
      {
        report: report(root, [['a.spec.ts', 'toy', 'shows', 'expected', 1, 'other']], (document) =>
          config(document).projects.push({ ...config(document).projects[0]!, name: 'other' }),
        ),
      },
    ],
    ['listing_mismatch', { listing: both }],
    // A retried pass is no pass, also next to a real failure that makes the exit code 1.
    [
      'retried_case',
      {
        report: report(root, [['a.spec.ts', 'toy', 'shows', 'flaky', 2], broken]),
        listing: both,
        exit: 1,
      },
    ],
    ['retried_case', { report: report(root, [['a.spec.ts', 'toy', 'shows', 'expected', 2]]) }],
    [
      'unreadable_report',
      {
        report: report(
          root,
          [shows],
          (document) => (document['stats'] = { expected: 2, unexpected: 0, flaky: 0, skipped: 0 }),
        ),
      },
    ],
    [
      'unreadable_report',
      { report: report(root, [shows], (document) => delete document['stats']) },
    ],
    // An attempt status Playwright does not write, or a summary its attempts contradict.
    ...(
      [
        [{ retry: 0, status: 'unknown' }],
        [{ retry: 0, status: 'failed' }],
        [{ retry: 1, status: 'passed' }],
      ] as const
    ).map(
      (results) =>
        [
          'unreadable_report',
          {
            report: report(root, [shows], (document) => {
              const [test] = suitesOf(document)[0]!.suites[0]!.specs[0]!.tests as Record<
                string,
                unknown
              >[];
              test!['results'] = results;
            }),
          },
        ] as const,
    ),
    // A skipped summary over an attempt status Playwright does not write is no skip.
    [
      'unreadable_report',
      {
        report: report(root, [['a.spec.ts', 'toy', 'shows', 'skipped']], (document) => {
          const [test] = suitesOf(document)[0]!.suites[0]!.specs[0]!.tests as Record<
            string,
            unknown
          >[];
          test!['results'] = [{ retry: 0, status: 'unknown' }];
        }),
      },
    ],
    // A case of a project whose settings the report does not prove, in listing and report alike.
    [
      'unreadable_listing',
      {
        report: report(root, [['a.spec.ts', 'toy', 'shows', 'expected', 1, 'unproven']]),
        listing: listing(root, [['a.spec.ts', 'toy', 'shows', 'expected', 1, 'unproven']]),
      },
    ],
    [
      'unreadable_report',
      { report: report(root, [['a.spec.ts', 'toy', 'shows', 'expected', 1, 'unproven']]) },
    ],
    [
      'report_errors',
      { report: report(root, [shows], (document) => (document['errors'] = [{ message: 'x' }])) },
    ],
    [
      'settings_mismatch',
      { report: report(root, [shows], (document) => (config(document).rootDir = root)) },
    ],
    ['inconsistent_exit', { exit: 1 }],
    ['foreign_file', { report: report(root, [['c.spec.ts', 'toy', 'shows']]) }],
    [
      'missing_baseline',
      {
        report: report(root, [['b.spec.ts', 'toy', 'looks']]),
        listing: listing(root, [['b.spec.ts', 'toy', 'looks']]),
        step: step('image'),
      },
    ],
    ['foreign_step', { step: step('') }],
  ];
  for (const [code, input] of refusals)
    assert.throws(() => read(input), { name: 'PlaywrightReportRefusal', code }, code);
  assert.deepEqual(read({}).cases, { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.deepEqual(read({ report: report(root, [shows, broken]), listing: both, exit: 1 }).cases, {
    total: 2,
    passed: 1,
    failed: 1,
    skipped: 0,
  });
  const unproven = playwrightRunner({ root, environment: {}, platform: 'win32' });
  const looks: Entry = ['a.spec.ts', 'toy', 'looks'];
  assert.throws(
    () =>
      unproven.read({
        report: report(root, [looks]),
        outputs: [],
        listing: listing(root, [looks]),
        step: step('image'),
        exit: 0,
      }),
    { name: 'PlaywrightReportRefusal', code: 'capture_unproven' },
  );
});

test('a member that may run Playwright without declaring it is unknown, also beside the root', (t) => {
  const workspace = { 'pnpm-workspace.yaml': 'packages:\n  - apps/*\n' };
  const cases: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
    ['configuration', { 'apps/web/package.json': '{}', 'apps/web/playwright.config.ts': '' }],
    [
      'script',
      {
        'apps/web/package.json': JSON.stringify({ scripts: { e2e: 'playwright test' } }),
      },
    ],
  ];
  for (const [name, member] of cases) {
    const { root } = world(t, { ...workspace, ...member, 'apps/web/e2e/x.spec.ts': '' });
    assert.deepEqual(
      playwrightRunner({ root }).tests(),
      { outcome: 'unknown', reason: 'configuration_without_declaration' },
      name,
    );
  }
  // The twin: a member that neither declares nor may run Playwright leaves the root's suite.
  const { root } = world(t, { ...workspace, 'apps/web/package.json': '{}' });
  assert.deepEqual(playwrightRunner({ root }).tests(), {
    outcome: 'found',
    files: members,
    definite: true,
  });
  const scripted = folder(t, {
    'package.json': JSON.stringify({ scripts: { e2e: 'playwright test' } }),
  });
  assert.deepEqual(playwrightRunner({ root: scripted }).tests(), {
    outcome: 'unknown',
    reason: 'configuration_without_declaration',
  });
});

test('case IDs follow projects across reordering and are unavailable on indistinguishable repetitions', (t) => {
  const { root, runner } = world(t);
  const own = step('functional');
  const first: Entry = ['a.spec.ts', 'toy', 'same'];
  const second: Entry = ['a.spec.ts', 'toy', 'same', 'unexpected', 1, 'other'];
  const projects = (doc: Record<string, unknown>) => {
    const list = config(doc).projects;
    list.push({ ...list[0], name: 'other' });
  };
  const listed = listing(root, [first, second], projects);
  const ids = runner.inventory(listed, own, true)[0]!.detail!.map((row) => row.id);
  assert.notEqual(ids[0], ids[1]);
  const evidence = runner.read({
    exact: true,
    step: own,
    listing: listed,
    report: report(root, [second, first], projects),
    outputs: [],
    exit: 1,
  });
  assert.deepEqual(evidence.files[0]!.detail, [
    { id: ids[1], outcome: 'failed' },
    { id: ids[0], outcome: 'passed' },
  ]);
  const duplicate = listing(root, [first, first]);
  assert.equal(runner.inventory(duplicate, own, true)[0]!.detail, null);
  const ordinary = runner.read({
    exact: true,
    step: own,
    listing: duplicate,
    report: report(root, [first, first]),
    outputs: [],
    exit: 0,
  });
  assert.deepEqual(ordinary.cases, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.equal(ordinary.files[0]!.detail, null);
});
