import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

/** What the advice has to say, and that it prints nothing to copy. */
function isAdvice(text: string) {
  assert.match(text, /on the default branch/u);
  assert.match(
    text,
    /the build, the type check .*tsconfig\.json.*every other check, and all tests/u,
  );
  assert.doesNotMatch(text, /--test-command ["']|temrax init|test:temrax/u);
}

for (const [lock, scripts] of [
  ['package-lock.json', build],
  [
    'pnpm-lock.yaml',
    { test: 'tsc && node --import ./setup.mjs --test --test-timeout=5000 dist/a.js dist/b.js' },
  ],
  ['yarn.lock', { build: 'tsc', pretest: 'yarn run build', test: 'node --test "dist/*.test.js"' }],
  [
    'package-lock.json',
    {
      ...build,
      pretest: 'tsc -p prepare.json',
      test: 'npm run build && tsc -p test.json && node --test dist/*.js',
    },
  ],
  ['package-lock.json', { ...build, posttest: 'tsc' }],
  ['package-lock.json', { ...build, 'test:temrax': 'node other.js' }],
  ['package-lock.json', { test: 'tsc && (node --test)' }],
  [
    'package-lock.json',
    { test: 'run-s build test:*', build: 'tsc', 'test:unit': 'node --test a.js' },
  ],
  ['package-lock.json', { test: 'sh -c "tsc && node --test"' }],
  ['package-lock.json', { ...build, test: build.test + ' && tsc' }],
  [
    'package-lock.json',
    { ...build, test: 'npm run build && node --test --test-reporter=spec dist/*.js' },
  ],
  [
    'package-lock.json',
    { ...build, test: 'npm run build && node --test a.js && node --test b.js' },
  ],
  ['package-lock.json', { ...build, test: 'npm run build && unknown && node --test dist/*.js' }],
  ['package-lock.json', { ...build, test: 'tsc # compile && node --test dist/*.js' }],
  ['package-lock.json', { ...build, test: 'tsc && unknown | other && node --test dist/*.js' }],
] as const) {
  test(`V1.461: no ready command for ${lock} and ${Object.values(scripts).join(', ')}`, () => {
    const answer = preset(scripts, lock);
    assert.ok(typeof answer === 'string');
    isAdvice(answer);
    assert.doesNotMatch(answer, /runs only|not part of it/u);
  });
}

test('V1.419: the adapter says what has to stay checked, and keeps unrelated hints', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-node-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const problem = (scripts: Record<string, string>) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    return suiteProblem('node', root);
  };
  assert.equal(problem({ test: 'mocha' })?.hint, cures.scriptUnread);
  assert.equal(problem({ test: 'node --test dist/*.js' })?.hint, cures.noNodeTest);
  // A quoted pattern is no step.
  const quoted = problem({ test: 'node --test --test-name-pattern="cart|tax"' });
  assert.doesNotMatch(quoted?.hint ?? '', /without a build or another step/u);
  const pretest = problem({ pretest: 'tsc', test: 'node --test dist/*.js' });
  assert.deepEqual(pretest?.runners, []);
  const inside = problem(build);
  assert.deepEqual(inside?.runners, [{ runner: 'node', reason: 'script_unread' }]);
  for (const answer of [
    pretest,
    inside,
    // Without paths, with a runner option, with a check behind it or a wrapper in front.
    problem({ test: 'tsc && node --test' }),
    problem({ test: 'tsc && node --test --test-reporter=spec' }),
    problem({ test: 'tsc && node --test a.js && echo done' }),
    problem({ test: 'tsc && c8 node --test', posttest: 'eslint .' }),
    // In parentheses, in a shell of its own, in the background and behind another script.
    problem({ test: 'tsc && (node --test)' }),
    problem({ test: 'sh -c "tsc && node --test"' }),
    problem({ test: 'tsc & node --test' }),
    problem({ test: 'npm run all', all: 'tsc && npm run unit', unit: 'node --test' }),
    problem({ test: 'npm run unit', preunit: 'tsc', unit: 'node --test' }),
    problem({ test: 'run-s build test:*', build: 'tsc', 'test:unit': 'node --test a.js' }),
    problem({ test: 'tsc\nnode --test' }),
    problem({ test: 'cross-env A=1 node --test' }),
  ]) {
    assert.match(
      answer!.hint,
      /^Temrax reads only a plain "node --test" script, without a build or another step\./u,
    );
    isAdvice(answer!.hint);
  }
});

test('V1.461: node --test in a workspace behind a script of the root gets the advice', (t) => {
  // run.js can check more than the workspace, and a command for the workspace would end that.
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'node run.js' },
    }),
    'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
    'run.js': '',
    'packages/a/package.json': JSON.stringify({ name: 'a', scripts: { test: 'node --test' } }),
    'packages/a/cart.test.js': '',
  };
  const answer = commands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  assert.ok(typeof answer === 'string');
  isAdvice(answer);
  const root = mkdtempSync(join(tmpdir(), 'temrax-node-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'packages/a'), { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  // Verification stops at the workspace and says the same.
  const workspace = suiteProblem('node', root)!;
  assert.deepEqual(workspace.runners, [{ runner: 'node', reason: 'member_tests' }]);
  isAdvice(workspace.hint);
  // A workspace that never names --test keeps its text.
  writeFileSync(
    join(root, 'packages/a/package.json'),
    JSON.stringify({ name: 'a', scripts: { test: 'node cart.js' } }),
  );
  assert.equal(suiteProblem('node', root)!.hint, cures.testsUnread);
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
