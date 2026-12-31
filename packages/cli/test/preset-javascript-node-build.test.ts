import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cures } from '../src/cures.ts';
import { commands } from '../src/presets/javascript.ts';
import { suiteProblem } from '../src/suite-problem.ts';

function preset(scripts: Record<string, string>, lock = 'package-lock.json') {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      scripts,
      devDependencies: scripts['test']?.includes('vitest') ? { vitest: '3.0.0' } : {},
    }),
    [lock]: lock === 'yarn.lock' ? '# yarn lockfile v1\n' : '{}',
    'test/a.test.ts': '',
  };
  return commands({ paths: Object.keys(files).sort(), read: (path) => files[path] ?? null });
}

const build = { build: 'tsc', test: 'npm run build && node --test dist/test/*.test.js' };

for (const [lock, scripts, line, command] of [
  [
    'package-lock.json',
    build,
    '"test:temrax": "npm run build && node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml dist/test/*.test.js"',
    'temrax init --test-command "npm run test:temrax" --test-reports "temrax-report.xml"',
  ],
  [
    'pnpm-lock.yaml',
    { test: 'tsc && node --import ./setup.mjs --test --test-timeout=5000 dist/a.js dist/b.js' },
    '"test:temrax": "tsc && node --import ./setup.mjs --test --test-reporter=junit --test-reporter-destination=temrax-report.xml --test-timeout=5000 dist/a.js dist/b.js"',
    'temrax init --test-command "pnpm run test:temrax" --test-reports "temrax-report.xml"',
  ],
  [
    'yarn.lock',
    { build: 'tsc', pretest: 'yarn run build', test: 'node --test "dist/*.test.js"' },
    '"test:temrax": "yarn run build && node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml \\"dist/*.test.js\\""',
    'temrax init --test-command "yarn run test:temrax" --test-reports "temrax-report.xml"',
  ],
  [
    'package-lock.json',
    {
      ...build,
      pretest: 'tsc -p prepare.json',
      test: 'npm run build && tsc -p test.json && node --test dist/*.js',
    },
    '"test:temrax": "tsc -p prepare.json && npm run build && tsc -p test.json && node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml dist/*.js"',
    'temrax init --test-command "npm run test:temrax" --test-reports "temrax-report.xml"',
  ],
] as const) {
  test(`V1.419: keep the build and test paths for ${lock} and ${scripts.test}`, () => {
    const answer = preset(scripts, lock);
    assert.ok(typeof answer === 'string');
    assert.ok(answer.split('\n').includes(line), answer);
    assert.match(answer, /Add temrax-report\.xml to \.gitignore/u);
    assert.ok(answer.split('\n').includes(command));
    assert.match(answer, /default branch first/u);
    assert.doesNotMatch(answer, /runs only|not part of it/u);
  });
}

test('V1.419: the adapter names the script, the report and the order, and keeps unrelated hints', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-node-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const problem = (scripts: Record<string, string>) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    return suiteProblem('node', root);
  };
  assert.equal(problem({ test: 'mocha' })?.hint, cures.scriptUnread);
  assert.equal(problem({ test: 'node --test dist/*.js' })?.hint, cures.noNodeTest);
  assert.equal(problem({ test: 'tsc && node --test a.js && echo done' })?.hint, cures.scriptUnread);
  const hint = (script: string) =>
    [
      'Temrax reads no build step before "node --test". Add this entry to "scripts" in package.json.',
      `"test:temrax": "${script}"`,
      'Add temrax-report.xml to .gitignore and run',
      'temrax init --test-command "npm run test:temrax" --test-reports "temrax-report.xml"',
      'The default branch decides how a change is tested, so land this setup there first, with "test:temrax" running the tests it has today. Then use the entry above in this branch.',
    ].join('\n');
  const reported =
    'node --test --test-reporter=junit --test-reporter-destination=temrax-report.xml';
  assert.deepEqual(problem({ pretest: 'tsc', test: 'node --test dist/*.js' }), {
    runners: [],
    hint: hint(`tsc && ${reported} dist/*.js`),
  });
  assert.deepEqual(problem(build), {
    runners: [{ runner: 'node', reason: 'script_unread' }],
    hint: hint(`npm run build && ${reported} dist/test/*.test.js`),
  });
  writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
  assert.match(problem(build)!.hint, /--test-command "pnpm run test:temrax"/u);
});

test('V1.419: never offer an incomplete or conflicting script', () => {
  for (const scripts of [
    { ...build, posttest: 'tsc' },
    { ...build, 'test:temrax': 'node other.js' },
    { ...build, test: build.test + ' && tsc' },
    { ...build, test: 'npm run build && node --test --test-reporter=spec dist/*.js' },
    { ...build, test: 'npm run build && node --test a.js && node --test b.js' },
    { ...build, test: 'npm run build && unknown && node --test dist/*.js' },
    { ...build, test: 'tsc # compile && node --test dist/*.js' },
    { ...build, test: 'tsc && unknown | other && node --test dist/*.js' },
  ]) {
    const answer = preset(scripts);
    assert.ok(typeof answer === 'string');
    assert.doesNotMatch(answer, /test:temrax|temrax-report\.xml/u);
  }
});

test('V1.419: plain Node keeps its adapter and Vitest still forwards through npm', () => {
  const plain = preset({ test: 'node --test test/*.test.ts' });
  assert.ok(typeof plain !== 'string' && plain.keepAdapter);
  assert.deepEqual(plain.commands[0]?.args, [
    '--test-reporter=junit',
    '--test-reporter-destination={reports}/node.xml',
    '--test',
    'test/*.test.ts',
  ]);
  const vitest = preset({ build: 'tsc', test: 'npm run build && vitest run' });
  assert.ok(typeof vitest !== 'string' && !vitest.keepAdapter);
  assert.equal(vitest.commands[0]?.tool, 'npm');
  assert.deepEqual(vitest.commands[0]?.args, [
    'run',
    'test',
    '--',
    '--reporter=junit',
    '--outputFile={reports}/vitest.xml',
  ]);
});
