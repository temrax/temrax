// The `playwright` runner against an invented project, an invented browser store and reports in
// the shapes Playwright 1.61 writes (probed; names, paths and images invented). Claim 18 at the
// runner boundary: image evidence only for an image obligation with proven capture conditions.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import {
  playwrightRunner,
  playwrightTestCommand,
  readConfiguration,
} from '@temrax/runner-playwright';

const platform = 'linux';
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
  'node_modules/@playwright/test/node_modules/playwright-core/browsers.json': JSON.stringify({
    browsers: [
      { name: 'chromium', revision: '1000', browserVersion: '100.0.1' },
      { name: 'chromium-headless-shell', revision: '1000', browserVersion: '100.0.1' },
    ],
  }),
};
const configuration = `import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir: 'e2e', projects: [{ name: 'chromium' }] });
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
function world(t: TestContext, extra: Readonly<Record<string, string>> = {}) {
  const root = folder(t, {
    'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } }),
    ...packages,
    'playwright.config.ts': configuration,
    'e2e/a.spec.ts': '',
    'e2e/b.spec.ts': '',
    [`e2e/a.spec.ts-snapshots/page-chromium-${platform}.png`]: 'toy-image',
    ...extra,
  });
  const store = folder(t, { 'chromium_headless_shell-1000/marker': '' });
  const environment = { PLAYWRIGHT_BROWSERS_PATH: store };
  const runner = playwrightRunner({ root, environment, platform, architecture: 'x64' });
  return { root, store, environment, runner };
}
function step(members: readonly string[], capture: boolean) {
  const report = capture
    ? '.temrax/reports/playwright-image.xml'
    : '.temrax/reports/playwright.xml';
  return identifyStep({
    label: capture ? 'playwright-image' : 'playwright',
    class: 'test',
    testKind: 'playwright',
    runner: 'playwright',
    members: [...members],
    command: playwrightTestCommand({ name: '', members, capture }),
    inputs: 'repository',
    outputs: [report],
    resources: [],
    needs: { window: false, capture },
    fixed: false,
    risks: [],
    criteria: [],
  });
}
/** A Playwright JUnit report: one suite per file and project, files relative to the test folder. */
function junit(files: Readonly<Record<string, readonly (readonly [string, string])[]>>): Buffer {
  const suites = Object.entries(files).map(([file, cases]) => {
    const failures = cases.filter(([, outcome]) => outcome === 'failed').length;
    const skipped = cases.filter(([, outcome]) => outcome === 'skipped').length;
    const body = cases
      .map(([name, outcome]) =>
        outcome === 'failed'
          ? `<testcase name="${name}" classname="${file}"><failure message="toy" type="toy"><![CDATA[toy]]></failure></testcase>`
          : outcome === 'skipped'
            ? `<testcase name="${name}" classname="${file}"><skipped>\n</skipped></testcase>`
            : `<testcase name="${name}" classname="${file}">\n</testcase>`,
      )
      .join('\n');
    return `<testsuite name="${file}" hostname="chromium" tests="${cases.length}" failures="${failures}" skipped="${skipped}" errors="0">\n${body}\n</testsuite>`;
  });
  return Buffer.from(`<testsuites id="" name="">\n${suites.join('\n')}\n</testsuites>`);
}
/** A `--list --reporter=json` answer: files relative to the test folder, one test per project. */
function listing(root: string, files: Readonly<Record<string, number>>): Buffer {
  return Buffer.from(
    JSON.stringify({
      config: { rootDir: join(root, 'e2e') },
      suites: Object.entries(files).map(([file, count]) => ({
        title: file,
        file,
        suites: [
          {
            title: 'toy',
            file,
            specs: Array.from({ length: count }, (_, index) => ({
              title: `case ${index}`,
              file,
              tests: [{ projectName: 'chromium' }],
            })),
          },
        ],
      })),
    }),
  );
}

test('the test folder is read from the configuration text, never by running it', (t) => {
  const literal = folder(t, { 'playwright.config.ts': "export default { testDir: './e2e/' };" });
  assert.deepEqual(readConfiguration(literal).outcome === 'read' && readConfiguration(literal), {
    outcome: 'read',
    testDir: 'e2e',
    text: "export default { testDir: './e2e/' };",
  });
  const none = folder(t, { 'package.json': '{}' });
  assert.deepEqual(readConfiguration(none), { outcome: 'read', testDir: '.', text: '' });
  for (const text of [
    "export default { testDir: 'e2e', testMatch: /x/ };",
    "export default { testIgnore: ['a'] };",
    'export default { testDir: dir };',
    "export default { testDir: 'a', projects: [{ testDir: 'b' }] };",
    "export default { testDir: '../outside' };",
  ])
    assert.deepEqual(readConfiguration(folder(t, { 'playwright.config.ts': text })), {
      outcome: 'unknown',
    });
  const two = folder(t, { 'playwright.config.ts': '', 'playwright.config.js': '' });
  assert.deepEqual(readConfiguration(two), { outcome: 'unknown' });
});

test('the spec files below the test folder are the runner’s for sure', (t) => {
  const { runner } = world(t, { 'src/c.spec.ts': '', 'e2e/node_modules/d.spec.ts': '' });
  assert.deepEqual(runner.tests(), {
    outcome: 'found',
    files: ['e2e/a.spec.ts', 'e2e/b.spec.ts'],
    definite: true,
  });
  const without = folder(t, { 'package.json': '{}', 'e2e/a.spec.ts': '' });
  assert.deepEqual(playwrightRunner({ root: without }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
  const uninstalled = folder(t, {
    'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } }),
  });
  assert.deepEqual(playwrightRunner({ root: uninstalled }).tests(), { outcome: 'unknown' });
});

test('a spec with a baseline folder also gets an image obligation; the commands differ by tag', (t) => {
  const { runner } = world(t);
  const obligations = runner.obligations(['e2e/a.spec.ts', 'e2e/b.spec.ts']);
  assert.deepEqual(obligations, [
    { name: '', members: ['e2e/a.spec.ts', 'e2e/b.spec.ts'], capture: false },
    { name: 'image', members: ['e2e/a.spec.ts'], capture: true },
  ]);
  assert.deepEqual(runner.command(obligations[1]!, '.temrax/reports/playwright-image.xml'), {
    tool: 'playwright',
    args: [
      'test',
      '--reporter=junit',
      '--retries=0',
      '--pass-with-no-tests',
      '--update-snapshots=none',
      '--grep=.@image',
      '--',
      'e2e/a.spec.ts',
    ],
    cwd: '.',
  });
  assert.equal(
    runner.command(obligations[0]!, 'x.xml').args.includes('--grep-invert=.@image'),
    true,
  );
  assert.deepEqual(runner.listing(obligations[0]!, '.temrax/reports/playwright.list.json'), {
    tool: 'playwright',
    args: [
      'test',
      '--list',
      '--reporter=json',
      '--grep-invert=.@image',
      '--',
      'e2e/a.spec.ts',
      'e2e/b.spec.ts',
    ],
    cwd: '.',
    report: '.temrax/reports/playwright.list.json',
    stdout: true,
  });
  assert.equal(runner.reportsOnStdout, true);
  assert.equal(stepDraftIsCanonical(step(['e2e/a.spec.ts'], true)), true);
});

test('an image obligation is qualified only under proven capture conditions', (t) => {
  const { root, store, runner } = world(t);
  assert.deepEqual(runner.qualify(step(['e2e/a.spec.ts'], false)), {
    outcome: 'qualified',
    reason: null,
  });
  assert.deepEqual(runner.qualify(step(['e2e/a.spec.ts'], true)), {
    outcome: 'qualified',
    reason: null,
  });
  const unproven = [
    playwrightRunner({
      root,
      environment: { PLAYWRIGHT_BROWSERS_PATH: store, HEADED: '1' },
      platform,
    }),
    playwrightRunner({
      root,
      environment: { PLAYWRIGHT_BROWSERS_PATH: join(store, 'none') },
      platform,
    }),
    playwrightRunner({ root, environment: {}, platform: 'win32' }),
  ];
  for (const other of unproven) {
    assert.deepEqual(other.qualify(step(['e2e/a.spec.ts'], true)), {
      outcome: 'blocked',
      reason: 'capture_unproven',
    });
    assert.equal(other.qualify(step(['e2e/a.spec.ts'], false)).outcome, 'qualified');
  }
  const ignoring = world(t, {
    'playwright.config.ts': configuration.replace('projects', 'ignoreSnapshots: true, projects'),
  });
  assert.equal(ignoring.runner.qualify(step(['e2e/a.spec.ts'], true)).reason, 'capture_unproven');
  const own = step(['e2e/a.spec.ts'], false);
  const passedThrough = {
    ...own,
    command: { ...own.command, args: [...own.command.args, 'e2e/b.spec.ts'] },
  };
  assert.equal(runner.qualify(passedThrough).reason, 'runner_unqualified');
});

test('the inventory counts each listed test per file; a file outside the step refuses', (t) => {
  const { root, runner } = world(t);
  const own = step(['e2e/a.spec.ts', 'e2e/b.spec.ts'], false);
  assert.deepEqual(runner.inventory(listing(root, { 'a.spec.ts': 2, 'b.spec.ts': 1 }), own), [
    { path: 'e2e/a.spec.ts', testKind: 'playwright', cases: 2 },
    { path: 'e2e/b.spec.ts', testKind: 'playwright', cases: 1 },
  ]);
  assert.throws(() => runner.inventory(listing(root, { 'c.spec.ts': 1 }), own), {
    name: 'PlaywrightReportRefusal',
  });
});

test('a functional obligation carries no image evidence, an image obligation does', (t) => {
  const { root, runner } = world(t);
  const functional = runner.read({
    report: junit({ 'a.spec.ts': [['toy › shows', 'passed']] }),
    listing: listing(root, { 'a.spec.ts': 1 }),
    step: step(['e2e/a.spec.ts', 'e2e/b.spec.ts'], false),
    exit: 0,
  });
  assert.deepEqual([functional.fingerprint, functional.images], [null, []]);
  const image = runner.read({
    report: junit({
      'a.spec.ts': [
        ['toy › looks', 'passed'],
        ['toy › other', 'failed'],
      ],
    }),
    listing: listing(root, { 'a.spec.ts': 2 }),
    step: step(['e2e/a.spec.ts'], true),
    exit: 1,
  });
  assert.match(image.fingerprint ?? '', /^[0-9a-f]{64}$/u);
  assert.equal(image.images.length, 1);
  assert.deepEqual(image.cases, { total: 2, passed: 1, failed: 1, skipped: 0 });
});

test('a run that differs from its listing, a missing listing or baseline, a lying exit: no result', (t) => {
  const { root, runner } = world(t);
  const functional = step(['e2e/a.spec.ts', 'e2e/b.spec.ts'], false);
  const report = junit({ 'a.spec.ts': [['toy › shows', 'passed']] });
  const one = listing(root, { 'a.spec.ts': 1 });
  for (const input of [
    { report, listing: null, step: functional, exit: 0 },
    { report, listing: listing(root, { 'a.spec.ts': 2 }), step: functional, exit: 0 },
    {
      report,
      listing: listing(root, { 'a.spec.ts': 1, 'b.spec.ts': 1 }),
      step: functional,
      exit: 0,
    },
    { report, listing: one, step: functional, exit: 1 },
    { report: junit({ 'c.spec.ts': [['x', 'passed']] }), listing: one, step: functional, exit: 0 },
    {
      report: junit({ 'b.spec.ts': [['toy › looks', 'passed']] }),
      listing: listing(root, { 'b.spec.ts': 1 }),
      step: step(['e2e/b.spec.ts'], true),
      exit: 0,
    },
  ])
    assert.throws(() => runner.read(input), { name: 'PlaywrightReportRefusal' });
  const unproven = playwrightRunner({ root, environment: {}, platform: 'win32' });
  assert.throws(
    () =>
      unproven.read({
        report: junit({ 'a.spec.ts': [['toy › looks', 'passed']] }),
        listing: one,
        step: step(['e2e/a.spec.ts'], true),
        exit: 0,
      }),
    { name: 'PlaywrightReportRefusal' },
  );
});
