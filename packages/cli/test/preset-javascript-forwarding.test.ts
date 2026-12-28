import assert from 'node:assert/strict';
import test from 'node:test';
import { commands } from '../src/presets/javascript.ts';

const managers = [
  ['npm', 'package-lock.json', '{"lockfileVersion":3}'],
  ['pnpm', 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n"],
  ['yarn', 'yarn.lock', '# yarn lockfile v1\n'],
  ['bun', 'bun.lock', '{}'],
] as const;

function plan([manager, lock, contents]: (typeof managers)[number], inner: string) {
  const files: Record<string, string> = {
    [lock]: contents,
    'package.json': JSON.stringify({
      scripts: {
        test: `${manager} run lint && ${manager} run test-ci`,
        lint: 'eslint lib test',
        'test-ci': inner,
      },
      devDependencies: { mocha: '11.0.0', nyc: '17.0.0' },
    }),
  };
  return commands({ paths: Object.keys(files).sort(), read: (file) => files[file] ?? null });
}

for (const entry of managers) {
  const [manager] = entry;
  test(`${manager} sends report options to the Mocha script and names the omitted lint step`, () => {
    const result = plan(
      entry,
      'nyc --reporter=lcov --reporter=text mocha --require test/support/env',
    );
    assert.ok(result && typeof result !== 'string');
    assert.deepEqual(result.commands, [
      {
        name: 'mocha-test-ci',
        tool: manager,
        args: [
          'run',
          'test-ci',
          ...(manager === 'npm' ? ['--'] : []),
          '--reporter',
          'xunit',
          '--reporter-options',
          'output={reports}/mocha-test-ci.xml',
        ],
        format: 'junit-xml',
        reports: [{ files: '{reports}/mocha-test-ci.xml' }],
      },
    ]);
    assert.deepEqual(result.notRun, [
      { folder: '.', file: 'package.json', reason: 'skips check step "lint" in "test"' },
    ]);
  });
}

test('setup refuses ambiguous, unresolved or option-terminated inner scripts', () => {
  for (const inner of ['mocha && jest', 'unknown-test-wrapper', 'mocha --', 'vitest run --']) {
    const result = plan(managers[0], inner);
    assert.ok(typeof result === 'string' && result.length > 0, inner);
  }
});
