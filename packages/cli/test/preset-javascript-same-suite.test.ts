// Plan scripts only. No package manager or browser is started.
import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

function scriptPlan(scripts: Record<string, string>, extra: Record<string, string> = {}) {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'sample', scripts }),
    'package-lock.json': '{"lockfileVersion":3}',
    'test/example.test.ts': '',
    ...extra,
  };
  const answer = commands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof answer === 'string') assert.fail(answer);
  return answer;
}

function plan(scripts: Record<string, string>, extra: Record<string, string> = {}) {
  return scriptPlan(scripts, extra).commands.map((command) => {
    const args = command.args ?? [];
    const run = args.indexOf('run');
    assert.notEqual(run, -1, JSON.stringify(command));
    return args[run + 1];
  });
}

test('Vitest accounts for a coverage wrapper around npm test', () => {
  const scripts = {
    test: 'vitest run',
    'test:coverage': 'c8 --check-coverage --lines 90 npm test',
  };
  const result = scriptPlan(scripts);
  assert.equal(result.commands[0]?.args?.[1], 'test');
  assert.ok(result.notRun?.some((item) => item.reason.includes('"test:coverage"')));
});

test('Vitest keeps the full suite when a call adds a shard or a wrapper', () => {
  for (const test of ['npm run test:unit -- --shard=1/2', 'cross-env MODE=fast pnpm test:unit']) {
    const keys = plan({ test, 'test:unit': 'vitest run' });
    assert.equal(keys.length, 2, test);
    assert.equal(keys[1], 'test:unit');
  }
  const nested = scriptPlan({
    test: 'npm run test:mid -- --shard=1/2',
    'test:mid': 'npm run test:base -- --coverage',
    'test:base': 'vitest run',
  });
  assert.deepEqual(
    nested.commands.map((c) =>
      c.args?.filter((arg) => arg === '--coverage' || arg.startsWith('--shard')),
    ),
    [['--coverage', '--shard=1/2'], [], ['--coverage']],
  );
  const ci = scriptPlan({
    test: 'vitest run a',
    'test:ci': 'npm run test:unit -- src/a',
    'test:unit': 'vitest run',
  });
  assert.deepEqual(
    ci.commands.map((c) => c.args?.includes('src/a')),
    [false, true, false],
  );
});

test('Vitest keeps the root suite when a member selects one project', () => {
  const root = { test: 'vitest run src', 'test:unit': 'vitest run --config unit.ts' };
  assert.deepEqual(
    plan(root, {
      'package.json': JSON.stringify({
        private: true,
        scripts: root,
        devDependencies: { vitest: '4.1.10' },
      }),
      'pnpm-lock.yaml': 'lockfileVersion: "9.0"\n',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/a/package.json': JSON.stringify({
        name: 'a',
        scripts: { test: 'pnpm -w test:unit --project a' },
      }),
      'unit.ts': 'export default {}',
      'src/a.test.ts': '',
    }),
    ['test', 'test', 'test:unit'],
  );
});

test('Vitest names a selected nested script when the full run is outside the workspace', () => {
  for (const selection of [' -- src/a', '']) {
    const result = scriptPlan(
      { test: 'npm --prefix child run test:unit' + selection },
      {
        'child/package.json': JSON.stringify({
          scripts: { 'test:unit': 'vitest run' },
          devDependencies: { vitest: '4.1.10' },
        }),
        'child/test/a.test.ts': '',
      },
    );
    assert.equal(result.commands.length, 1);
    assert.equal(
      result.notRun?.some(
        (item) => item.folder === 'child' && item.reason.includes('"test:unit"'),
      ) ?? false,
      Boolean(selection),
    );
  }
});

test('Vitest does not repeat a plain npm run test:unit call', () => {
  assert.deepEqual(plan({ test: 'npm run test:unit', 'test:unit': 'vitest run' }), ['test:unit']);
});

test('Vitest keeps a wrapper that enforces coverage', () => {
  assert.deepEqual(
    plan({ test: 'vitest run', 'test:coverage': 'c8 --check-coverage --lines 90 vitest run' }),
    ['test', 'test:coverage'],
  );
});

test('Vitest keeps a different coverage provider', () => {
  assert.deepEqual(
    plan({
      test: 'vitest run --coverage',
      'test:istanbul': 'vitest run --coverage --coverage.provider=istanbul',
    }),
    ['test', 'test:istanbul'],
  );
});

test('an automatic Vitest command cannot cover an explicit JavaScript configuration', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      scripts: { 'test:js': 'vitest run --config vitest.config.js' },
      devDependencies: { vitest: '4.1.10' },
    }),
    'package-lock.json': '{"lockfileVersion":3}',
    'vitest.config.ts': 'export default {}',
    'vitest.config.js': "export default {test:{environment:'jsdom'}}",
    'test/a.test.ts': '',
  };
  const result = commands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof result === 'string') assert.fail(result);
  assert.deepEqual(
    result.commands.map((c) => c.tool),
    ['npx', 'npm'],
  );
  assert.equal(result.commands[1]!.args?.[1], 'test:js');
});

test('word-for-word identical Vitest commands with a wrapper run once', () => {
  const command = 'c8 --check-coverage --lines 90 vitest run';
  assert.deepEqual(plan({ test: command, 'test:alias': command }), ['test']);
});

test('identical config files in different folders can load different relative imports', () => {
  const config = "import base from './base'; export default base;";
  assert.deepEqual(
    plan(
      {
        test: 'vitest run -c a/vitest.config.ts',
        'test:other': 'vitest run -c b/vitest.config.ts',
      },
      {
        'a/vitest.config.ts': config,
        'b/vitest.config.ts': config,
        'a/base.ts': "export default { test: { environment: 'node' } }",
        'b/base.ts': "export default { test: { environment: 'jsdom' } }",
      },
    ),
    ['test', 'test:other'],
  );
});

test('a filtered Vitest run keeps coverage thresholds imported by the config', () => {
  assert.deepEqual(
    plan(
      { test: 'vitest run src', 'test:coverage': 'vitest run src --coverage' },
      {
        'src/a.test.ts': '',
        'vitest.config.ts': "import base from './base'; export default base;",
        'base.ts': 'export default { test: { coverage: { thresholds: { lines: 90 } } } }',
      },
    ),
    ['test', 'test:coverage'],
  );
});

test('Vitest keeps both explicit configs beside the default command', () => {
  assert.deepEqual(
    plan(
      {
        test: 'vitest run',
        'test:app': 'vitest run --config vite.config.ts',
        'test:alias': 'vitest run --config ./vitest.config.ts',
      },
      {
        'vite.config.ts': "export default { test: { environment: 'jsdom' } }",
        'vitest.config.ts': 'export default {}',
      },
    ),
    ['test', 'test:alias', 'test:app'],
  );
});

test('a Vitest root changes where the implicit configuration is found', () => {
  assert.deepEqual(
    plan(
      {
        test: 'vitest run --root app',
        'test:other': 'vitest run --root app --config ../vitest.config.ts',
        'test:alias': 'vitest run --config vitest.config.ts --root app',
      },
      {
        'vitest.config.ts': 'export default {}',
        'app/vitest.config.ts': 'export default {}',
        'app/a.test.ts': '',
      },
    ),
    ['test', 'test:alias', 'test:other'],
  );
});

test('Vitest scripts in different packages resolve the same config name locally', () => {
  const unit = 'vitest run --config vitest.unit.config.ts';
  const root = { test: 'vitest run', 'test:unit': unit };
  assert.deepEqual(
    plan(root, {
      'package.json': JSON.stringify({
        private: true,
        scripts: root,
        workspaces: ['packages/*'],
        devDependencies: { vitest: '4.1.10' },
      }),
      'packages/a/package.json': JSON.stringify({ name: 'a', scripts: { 'test:unit': unit } }),
      'vitest.unit.config.ts': 'export default {}',
      'packages/a/vitest.unit.config.ts': "export default { test: { environment: 'jsdom' } }",
      'packages/a/a.test.ts': '',
    }),
    ['test', 'test:unit', 'test:unit'],
  );
});

test('keep both Vitest project groups and their distinct window options', () => {
  const first = 'vitest --project alpha --project beta';
  const second = 'vitest --project gamma --project delta';
  assert.deepEqual(
    plan({
      test: 'npm run test-one && npm run test-two',
      'test-one': first,
      'test-two': second,
      'test-one-window': first + ' --browser.headless=false',
      'test-two-window': second + ' --browser.headless=false',
    }),
    ['test-one', 'test-two', 'test-one-window', 'test-two-window'],
  );
});

test('headless and visible Vitest commands are different', () => {
  assert.deepEqual(
    plan({ test: 'vitest --browser.headless=false', 'test:ci': 'vitest --browser.headless=true' }),
    ['test', 'test:ci'],
  );
});

test('a Vitest coverage alias keeps the forwarded coverage flag beside the wrapped unit suite', () => {
  assert.deepEqual(
    plan({
      test: 'pnpm test:node',
      'test:node': 'cross-env TEST_MODE=node pnpm test:unit',
      'test:unit': 'cross-env TZ=UTC vitest',
      'test:coverage:page': 'pnpm test:unit run --coverage --coverage.reporter html',
    }),
    ['test:node', 'test:unit', 'test:unit'],
  );
});

test('a different worker count and repeated Jest reporters do not add a CI suite', () => {
  assert.deepEqual(
    plan({
      test: 'jest',
      'test-ci': 'jest --maxWorkers=2 --ci --reporters="default" --reporters="junit"',
    }),
    ['test'],
  );
});

test('a full run keeps both a different selection and another configuration', () => {
  assert.deepEqual(
    plan(
      {
        test: 'vitest run',
        'test:subset': "vitest run --exclude='**/slow/**'",
        'test:other': 'vitest run --config other.ts',
      },
      { 'other.ts': 'export default {}' },
    ),
    ['test', 'test:other', 'test:subset'],
  );
});

for (const [runner, option] of [
  ['jest', '--maxWorkers 50%'],
  ['vitest', '--workers=2'],
  ['vitest', '--threads'],
  ['vitest', '--no-threads'],
  ['vitest', '--pool forks'],
  ['vitest', '--reporter verbose'],
  ['jest', '--reporters junit'],
  ['vitest', '--outputFile.junit=out.xml'],
  ['vitest', '--coverage.reporter html'],
  ['vitest', '--coverage.reportsDirectory=out'],
  ['vitest', '--coverage.provider v8'],
  ['vitest', '--coverage.clean=false'],
  ['vitest', '--browser.headless=true'],
  ['vitest', '--browser.headless false'],
] as const) {
  test(`${runner} ${option} does not conceal a different shard`, () => {
    assert.deepEqual(
      plan({ test: runner, 'test:extra': runner + ' ' + option }),
      runner === 'vitest' ? ['test', 'test:extra'] : ['test'],
    );
    assert.deepEqual(plan({ test: runner, 'test:extra': runner + ' ' + option + ' --shard=2/3' }), [
      'test',
      'test:extra',
    ]);
  });
}

test('an inline Vitest threshold keeps the command that can fail the build', () => {
  assert.deepEqual(
    plan({
      test: 'vitest run',
      'test:coverage': 'vitest run --coverage --coverage.thresholds.lines=80',
    }),
    ['test', 'test:coverage'],
  );
});

test('enabling coverage keeps configured Vitest thresholds active', () => {
  assert.deepEqual(
    plan(
      { test: 'vitest run', 'test:coverage': 'vitest run --coverage.enabled' },
      {
        'vitest.config.ts': 'export default { test: { coverage: { thresholds: { lines: 80 } } } }',
      },
    ),
    ['test', 'test:coverage'],
  );
});

test('coverage switches, file filters and unknown coverage options stay distinct', () => {
  for (const option of [
    '--coverage.enabled',
    '--coverage.enabled --shard=2/3',
    '--coverage.enabled=true',
    '--coverage.thresholds.functions 90',
    '--coverage.include src/**',
    '--coverage.exclude=vendor/**',
    '--coverage.unknown',
  ]) {
    assert.deepEqual(
      plan({ test: 'vitest', 'test:extra': 'vitest ' + option }),
      ['test', 'test:extra'],
      option,
    );
  }
  assert.deepEqual(
    plan({ test: 'jest', 'test:extra': 'jest --coverage --coverageThreshold=limits' }),
    ['test', 'test:extra'],
  );
});

test('Vitest keeps distinct exclusion patterns and configurations', () => {
  const exclude = '--exclude=slow/**';
  const full = 'vitest --config one.ts';
  const filtered = full + ' ' + exclude;
  const files = { 'one.ts': 'export default {}', 'two.ts': 'export default {}' };
  assert.deepEqual(plan({ test: filtered, 'test:part': filtered }, files), ['test']);
  for (const [first, second] of [
    [full, filtered],
    [full, full + ' --exclude slow/** --shard=2/3'],
    [filtered, full],
    [full + ' --shard=1/2', filtered],
    [full, 'vitest --config two.ts ' + exclude],
    [full, full + ' --config two.ts ' + exclude],
    [filtered, filtered + '-more'],
  ] as const) {
    assert.deepEqual(plan({ test: first, 'test:other': second }, files), ['test', 'test:other']);
  }
});

test('a Jest CLI ignore pattern can replace an existing exclusion', () => {
  assert.deepEqual(
    plan(
      { test: 'jest', 'test:more': 'jest --ci --maxWorkers=2 --testPathIgnorePatterns unit' },
      { 'jest.config.js': "module.exports = { testPathIgnorePatterns: ['integration'] }" },
    ),
    ['test', 'test:more'],
  );
});

test('keep selection values, unknown options and the end of options intact', () => {
  for (const selector of [
    '--project run',
    '--exclude=!special',
    '--exclude --shard=1/2',
    '--pool --shard=1/2',
    '--workersExtra=2',
    '--reporterFilter=unit',
    '--browser.headless=maybe',
    '-- --pool forks',
    '--threads --project example',
    '--coverage.reporter=html --dir slow',
  ]) {
    assert.deepEqual(
      plan({ test: 'vitest', 'test:more': 'vitest ' + selector }),
      ['test', 'test:more'],
      selector,
    );
  }
  assert.deepEqual(
    plan({
      test: 'vitest --project run',
      'test:more': 'vitest --project unit --browser.headless=false',
    }),
    ['test', 'test:more'],
  );
  assert.deepEqual(
    plan({
      test: 'pnpm test:unit',
      'test:unit': 'vitest',
      'test:more': 'pnpm test:unit run --coverage --coverage.reporter html --shard=1/2',
    }),
    ['test:unit', 'test:unit'],
  );
});

function nodePlan(scripts: Record<string, string>, paths: string[]) {
  const files = new Map(paths.map((path) => [path, '']));
  files.set('package.json', JSON.stringify({ name: 'sample', scripts }));
  files.set('package-lock.json', '{"lockfileVersion":3}');
  return commands({ paths: [...files.keys()].sort(), read: (file) => files.get(file) ?? null });
}

test('a wrapped second script cannot block the main Node suite or hide its own omission', () => {
  const paths = ['checks/one.test.js', 'more/extra.test.js'];
  const wrapped = 'c8 --all node --test more/*.test.js';
  const answer = nodePlan(
    { test: 'node --test checks/*.test.js', 'test:coverage': wrapped },
    paths,
  );
  if (typeof answer === 'string') assert.fail(answer);
  assert.equal(answer.commands.length, 1);
  assert.ok(answer.commands[0]?.args?.includes('checks/*.test.js'));
  assert.ok(
    answer.notRun?.some(
      (item) => item.reason.includes('"test:coverage"') && item.reason.includes('wrapper'),
    ),
  );
  assert.match(
    String(nodePlan({ test: wrapped }, paths)),
    /cannot forward report flags after a wrapper/u,
  );
});

test('a full Jest suite keeps its script unless the project requires coverage', () => {
  const scripts = {
    test: 'jest --silent=false',
    'test:coverage': 'jest --silent=false --coverage',
  };
  assert.deepEqual(plan(scripts), ['test']);
  assert.deepEqual(
    plan(scripts, {
      'jest.config.js': 'module.exports = { coverageThreshold: { global: { lines: 75 } } }',
    }),
    ['test:coverage'],
  );
  assert.deepEqual(
    plan({ test: 'vitest --silent=false', 'test:coverage': 'vitest --silent=false --coverage' }),
    ['test', 'test:coverage'],
  );
  assert.deepEqual(
    plan({ test: 'jest --silent=false', 'test:more': 'jest --silent --shard=1/2' }),
    ['test', 'test:more'],
  );
});

test('Jest handle diagnostics leave full-suite coverage and genuine filters unchanged', () => {
  const main = 'jest --runInBand --detectOpenHandles';
  assert.deepEqual(
    plan({
      test: main,
      'test:folder': main + ' checks/slow',
      'test:live': 'USE_LIVE=1 ' + main + ' checks/live',
    }),
    ['test'],
  );
  assert.deepEqual(plan({ test: main + ' --shard=1/2', 'test:all': main }), ['test', 'test:all']);
});

test('Node file patterns cover only nonempty matches in the tracked files', () => {
  const paths = ['checks/one/a.test.js', 'checks/two/b.test.js', 'checks/extra.test.mjs'];
  const full = 'node --test checks/**/*.test.js checks/*.test.mjs';
  const subset = 'node --test checks/one/*.test.js checks/two/*.test.js';
  const result = nodePlan(
    {
      test: full,
      'test:part': subset,
      'test:file': 'node --test checks/extra.test.mjs',
      'test:coverage': 'c8 --all ' + subset,
    },
    paths,
  );
  if (typeof result === 'string') assert.fail(result);
  assert.equal(result.commands.length, 1);
  assert.ok(result.notRun?.some((item) => item.reason.includes('"test:coverage"')));
  const separate = nodePlan({ test: subset, 'test:all': full }, paths);
  if (typeof separate === 'string') assert.fail(separate);
  assert.equal(separate.commands.length, 2);
  for (const second of [
    'node --test checks/one/*.test.js checks/missing/*.test.js',
    'node --test --test-name-pattern=one checks/one/*.test.js',
    'node --test checks/one/a.test.js checks/extra.test.mjs',
    'node --test checks/one/*.test.js checks/other.test.js',
  ]) {
    const answer = nodePlan(
      { test: 'node --test checks/**/*.test.js', 'test:other': second },
      paths,
    );
    if (typeof answer === 'string') assert.fail(answer);
    assert.equal(answer.commands.length, 2, second);
  }
});

test('a filtered Node run cannot stand in for a file matched by its glob', () => {
  const answer = nodePlan(
    {
      test: 'node --test --test-name-pattern=one checks/*.test.js',
      'test:file': 'node --test checks/a.test.js',
    },
    ['checks/a.test.js'],
  );
  if (typeof answer === 'string') assert.fail(answer);
  assert.equal(answer.commands.length, 2);
});

test('the same explicit Jest config still runs the whole suite, unless it sets a threshold', () => {
  const scripts = {
    test: 'jest --config checks.cjs',
    'test:coverage': 'jest --config checks.cjs --coverage',
  };
  assert.deepEqual(plan(scripts, { 'checks.cjs': 'module.exports = {}' }), ['test']);
  assert.deepEqual(
    plan(scripts, { 'checks.cjs': 'module.exports = { coverageThreshold: {global:{lines:80}} }' }),
    ['test:coverage'],
  );
});

test('a headless replacement cannot discard required coverage', () => {
  const scripts = {
    test: 'vitest --browser.headless=false --coverage',
    'test:ci': 'vitest --browser.headless=true',
  };
  assert.deepEqual(
    plan(scripts, {
      'vitest.config.ts': 'export default {test:{coverage:{thresholds:{lines:75}}}}',
    }),
    ['test', 'test:ci'],
  );
});
