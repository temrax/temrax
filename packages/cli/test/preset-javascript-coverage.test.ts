import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands } from '../src/presets/javascript.ts';
import { inspectScriptLink } from '../src/presets/javascript-scripts.ts';

function plannedScripts(scripts: Record<string, string>, manifest: Record<string, unknown> = {}) {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ scripts, ...manifest }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
  };
  const result = commands({
    paths: Object.keys(files).sort(),
    read: (file) => files[file] ?? null,
  });
  assert.ok(typeof result !== 'string', String(result));
  return result.commands.map(({ tool, args = [] }) => {
    assert.equal(tool, 'npm');
    assert.ok(args.includes('run'));
    return args[args.indexOf('run') + 1];
  });
}

test('Jest coverage replaces only the matching suite', () => {
  const manifest = { jest: { coverageThreshold: { global: { lines: 80 } } } };
  const coverage = 'jest --coverage --selectProjects unit';
  assert.deepEqual(plannedScripts({ test: 'jest', 'test:coverage': coverage }, manifest), [
    'test',
    'test:coverage',
  ]);
  assert.deepEqual(
    plannedScripts({ test: 'jest', 'test:coverage': 'jest --ci --runInBand --coverage' }, manifest),
    ['test:coverage'],
  );
  assert.deepEqual(
    plannedScripts(
      {
        test: 'jest --selectProjects integration',
        'test:unit': 'jest --selectProjects=unit',
        'test:coverage': coverage,
      },
      manifest,
    ),
    ['test', 'test:coverage'],
  );
});

test('matching coverage keeps the original choice of script', () => {
  const test = 'jest --selectProjects unit';
  assert.deepEqual(plannedScripts({ test, 'test:coverage': `${test} --coverage` }), [
    'test:coverage',
  ]);
});

test('a shared config does not make project-specific coverage a full run', () => {
  const test = 'jest --config jest.config.cjs';
  assert.deepEqual(
    plannedScripts({ test, 'test:coverage': `${test} --coverage --selectProjects unit` }),
    ['test', 'test:coverage'],
  );
});

for (const [label, primary, extra] of [
  [
    'Playwright grep and inverse grep',
    'playwright test --grep-invert @smoke',
    'playwright test --grep @smoke',
  ],
  ['Playwright short grep', 'playwright test -g @fast', 'playwright test --grep=@slow'],
  [
    'Node name and skip patterns',
    'node --test --test-skip-pattern=integration',
    'node --test --test-name-pattern=integration',
  ],
  [
    'Node repeated patterns',
    'node --test --test-name-pattern unit',
    'node --test --test-name-pattern unit --test-name-pattern api',
  ],
  [
    'Node underscored patterns',
    'node --test --test_skip_pattern=unit',
    'node --test --test_name_pattern=unit',
  ],
  ['Jest ignore patterns', 'jest --testPathIgnorePatterns integration', 'jest integration'],
  ['Jest ignore patterns on the second script', 'jest', 'jest --testPathIgnorePatterns=unit'],
  ['Vitest directories', 'vitest run --dir unit', 'vitest run integration'],
  [
    'Vitest directories within a project',
    'vitest run --project api --dir=unit',
    'vitest run --project api --dir=integration',
  ],
] as const) {
  test(`compare ${label} before dropping a script`, () => {
    assert.deepEqual(plannedScripts({ test: primary, 'test:extra': extra }), [
      'test',
      'test:extra',
    ]);
    assert.deepEqual(plannedScripts({ test: primary, 'test:extra': primary }), ['test']);
  });
}

test('only Vitest keeps distinct spellings of the same filter', () => {
  for (const [test, extra] of [
    ['playwright test -g @fast', 'playwright test --grep=@fast'],
    ['node --test --test-name-pattern=unit', 'node --test --test-name-pattern unit'],
    ['jest --testPathIgnorePatterns=unit', 'jest --testPathIgnorePatterns unit'],
    ['vitest run --dir unit', 'vitest run --dir=unit'],
  ] as const) {
    assert.deepEqual(
      plannedScripts({ test, 'test:extra': extra }),
      test.startsWith('vitest') ? ['test', 'test:extra'] : ['test'],
      test,
    );
  }
});

test('streamdown keeps coverage when the flag precedes run', () => {
  const test = 'vitest run';
  assert.deepEqual(plannedScripts({ test, 'test:coverage': 'vitest --coverage run' }), [
    'test',
    'test:coverage',
  ]);
  assert.deepEqual(
    plannedScripts({ test, 'test:coverage': 'vitest --coverage run --project web' }),
    ['test', 'test:coverage'],
  );
});

test('the Vitest run keyword is distinct from project names and paths', () => {
  for (const tool of ['vitest', './node_modules/.bin/vitest']) {
    const coverage = inspectScriptLink(tool + ' --coverage=true run');
    assert.equal(coverage.kind, 'runner');
    assert.equal(coverage.addRun, false);
    assert.deepEqual(coverage.args, ['--coverage=true']);
    for (const flag of ['--project', '--']) {
      const selected = inspectScriptLink(tool + ' --coverage ' + flag + ' run');
      assert.equal(selected.kind, 'runner');
      assert.deepEqual(selected.args, ['--coverage', flag, 'run']);
    }
  }
});
