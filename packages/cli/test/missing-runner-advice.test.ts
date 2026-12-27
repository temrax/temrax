import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCure } from '../src/cures.ts';

const answer = (problem: string, exit = 1, failed: string[] = []) =>
  runCure(
    'red_evidence',
    [],
    [{ name: 'tests', problems: [problem], failed, flaky: [], stillRunning: [], exit }],
  );

const cases = [
  [
    'error: no such command: `nextest`\n\nhelp: view all installed commands',
    'cargo install cargo-nextest --locked',
    'error: no such command: `nextest-extra`',
  ],
  [
    'Unable to find the `simple-phpunit` script in `vendor/symfony/phpunit-bridge/bin/`.\nPlease run `composer update` before running this command.',
    'composer install',
    'Unable to find the `other` script in `vendor/bin/`.',
  ],
  [
    'bundler: command not found: rspec\nInstall missing gem executables with `bundle install`',
    'bundle install',
    'bundler: command not found: rspec-helper',
  ],
  ['No module named pytest', 'python -m pytest --version', 'No module named pytest_cov'],
] as const;

for (const [problem, install, other] of cases) {
  test(`the missing runner points to ${install} only on its own failure`, () => {
    const advice = answer(problem);
    assert.ok(advice);
    assert.ok(advice.includes(install), advice);
    assert.doesNotMatch(advice, /composer update|does not compile|commit, push/u);
    for (const neighbour of [answer(other), answer(problem, 0), answer(problem, 1, ['adds'])])
      assert.ok(!neighbour?.includes(install), neighbour ?? undefined);
  });
}
