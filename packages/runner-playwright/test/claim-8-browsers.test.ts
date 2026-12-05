// Claim 8 at Playwright's `browsers.json` (read through the runner's capture conditions): a file
// that is no JSON, no document of the fixed form or without the two entries the capture needs
// leaves the image step `capture_unproven` and the functional step qualified, beside the valid twin
// that proves the conditions. Only a climbing revision is shown in `runner.test.ts`. The project,
// store and browsers are invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import { playwrightRunner, playwrightTestCommand } from '@temrax/runner-playwright';

const platform = 'linux';
const BROWSERS = 'node_modules/@playwright/test/node_modules/playwright-core/browsers.json';
const entry = (name: string, revision: unknown = '1000', more: Record<string, unknown> = {}) => ({
  name,
  revision,
  browserVersion: '100.0.1',
  ...more,
});
const valid = {
  browsers: [entry('chromium'), entry('chromium-headless-shell')],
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

/** A project whose `browsers.json` holds `text` (or no file when `null`) and a store with the build. */
function world(t: TestContext, text: string | null) {
  const root = folder(t, {
    'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } }),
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
    ...(text === null ? {} : { [BROWSERS]: text }),
    'playwright.config.ts': configuration,
    'e2e/a.spec.ts': '',
    'e2e/a.spec.ts-snapshots/page-chromium-linux.png': 'toy-image',
  });
  const store = folder(t, { 'chromium_headless_shell-1000/marker': '' });
  return playwrightRunner({
    root,
    environment: { PLAYWRIGHT_BROWSERS_PATH: store },
    platform,
    architecture: 'x64',
  });
}

function step(name: 'functional' | 'image') {
  const members = ['e2e/a.spec.ts'];
  const capture = name === 'image';
  const label = `playwright-${name}`;
  return identifyStep({
    label,
    class: 'test',
    testKind: 'playwright',
    runner: 'playwright',
    members,
    command: playwrightTestCommand({ name, members, capture }),
    inputs: 'repository',
    outputs: [`.temrax/reports/${label}.json`],
    resources: [],
    needs: { window: false, capture },
    fixed: false,
    risks: [],
    criteria: [],
  });
}

test('claim 8 at browsers.json: a malformed, non-JSON or incomplete file proves no capture; the valid twins prove it', (t) => {
  const text = JSON.stringify(valid);
  const refused: [string, string | null][] = [
    ['no file', null],
    ['an empty file', ''],
    ['text that is no JSON', 'browsers: chromium'],
    ['a cut document', text.slice(0, -5)],
    ['a byte order mark', '\uFEFF' + text],
    ['a document of another type', '[]'],
    ['a scalar', '1000'],
    ['null', 'null'],
    ['no browser list', JSON.stringify({ other: [] })],
    ['a browser list that is no array', JSON.stringify({ browsers: {} })],
    ['an entry that is no object', JSON.stringify({ browsers: ['chromium'] })],
    [
      'an entry without a name',
      JSON.stringify({ browsers: [{ revision: '1000' }, ...valid.browsers] }),
    ],
    [
      'a name that is no string',
      JSON.stringify({ browsers: [entry('chromium'), entry('x', '1000', { name: 7 })] }),
    ],
    [
      'a revision that is a number',
      JSON.stringify({ browsers: [entry('chromium'), entry('chromium-headless-shell', 1000)] }),
    ],
    [
      'a revision that is no digits',
      JSON.stringify({ browsers: [entry('chromium'), entry('chromium-headless-shell', '10x0')] }),
    ],
    [
      'a revision of thirteen digits',
      JSON.stringify({
        browsers: [entry('chromium'), entry('chromium-headless-shell', '1'.repeat(13))],
      }),
    ],
    [
      'an empty revision',
      JSON.stringify({ browsers: [entry('chromium'), entry('chromium-headless-shell', '')] }),
    ],
    [
      'a browser version that is a number',
      JSON.stringify({
        browsers: [
          entry('chromium'),
          entry('chromium-headless-shell', '1000', { browserVersion: 100 }),
        ],
      }),
    ],
    ['no headless shell', JSON.stringify({ browsers: [entry('chromium')] })],
    ['no chromium', JSON.stringify({ browsers: [entry('chromium-headless-shell')] })],
    ['an empty list', JSON.stringify({ browsers: [] })],
  ];
  for (const [name, content] of refused) {
    const runner = world(t, content);
    // The image step is refused with the code, the functional step does not need the capture.
    assert.deepEqual(
      runner.qualify(step('image')),
      { outcome: 'blocked', reason: 'capture_unproven' },
      name,
    );
    assert.deepEqual(
      runner.qualify(step('functional')),
      { outcome: 'qualified', reason: null },
      name,
    );
  }
  // The valid twin proves the conditions; so does one without browser versions and with extra
  // entries and keys, which the file carries for browsers the capture does not use.
  const twins = [
    text,
    JSON.stringify({
      comment: 'invented',
      browsers: [
        entry('chromium', '1000', { browserVersion: undefined }),
        entry('chromium-headless-shell', '1000', { browserVersion: undefined }),
        entry('firefox', 'x', { installByDefault: false }),
      ],
    }),
    JSON.stringify(valid, null, 2) + '\n',
  ];
  for (const [index, content] of twins.entries()) {
    const runner = world(t, content);
    assert.deepEqual(
      runner.qualify(step('image')),
      { outcome: 'qualified', reason: null },
      `twin ${index}`,
    );
  }
});
