// Plan scripts only. No package manager or browser is started.
import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

function plan(scripts: Record<string, string>, extra: Record<string, string> = {}) {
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
  return answer.commands.map((command) => {
    const args = command.args ?? [];
    const run = args.indexOf('run');
    assert.notEqual(run, -1, JSON.stringify(command));
    return args[run + 1];
  });
}

test('keep both Vitest project groups, each without its visible-window repeat', () => {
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
    ['test-one', 'test-two'],
  );
});

test('prefer the headless command even if the visible window was planned first', () => {
  assert.deepEqual(
    plan({ test: 'vitest --browser.headless=false', 'test:ci': 'vitest --browser.headless=true' }),
    ['test:ci'],
  );
});

test('a Vitest coverage alias does not repeat the wrapped unit suite', () => {
  assert.deepEqual(
    plan({
      test: 'pnpm test:node',
      'test:node': 'cross-env TEST_MODE=node pnpm test:unit',
      'test:unit': 'cross-env TZ=UTC vitest',
      'test:coverage:page': 'pnpm test:unit run --coverage --coverage.reporter html',
    }),
    ['test:node'],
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

test('a full run covers the exclusion but keeps the other configuration', () => {
  assert.deepEqual(
    plan(
      {
        test: 'vitest run',
        'test:subset': "vitest run --exclude='**/slow/**'",
        'test:other': 'vitest run --config other.ts',
      },
      { 'other.ts': 'export default {}' },
    ),
    ['test', 'test:other'],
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
  ['vitest', '--coverage.enabled'],
  ['vitest', '--browser.headless=true'],
  ['vitest', '--browser.headless false'],
  ['vitest', '--exclude slow/**'],
] as const) {
  test(`${runner} ${option} does not conceal a different shard`, () => {
    assert.deepEqual(plan({ test: runner, 'test:extra': runner + ' ' + option }), ['test']);
    assert.deepEqual(plan({ test: runner, 'test:extra': runner + ' ' + option + ' --shard=2/3' }), [
      'test',
      'test:extra',
    ]);
  });
}

test('Vitest exclusions only narrow the same unrestricted configuration', () => {
  const exclude = '--exclude=slow/**';
  const full = 'vitest --config one.ts';
  const filtered = full + ' ' + exclude;
  const files = { 'one.ts': 'export default {}', 'two.ts': 'export default {}' };
  assert.deepEqual(plan({ test: full, 'test:part': filtered }, files), ['test']);
  for (const [first, second] of [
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
