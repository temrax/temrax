import assert from 'node:assert/strict';
import { commandNotices } from '../src/commands/team-summary.ts';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { git } from './support/gate-world.ts';
import { command, configuration } from './support/test-command.ts';
import { project, fixture } from './support/team-runner.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('changed commands run under both sets of rules and the failing set blocks', async (t) => {
  const f = fixture(t, project('workflow-pr'), project('workflow-pr', 'fails'));
  const answer = await f.check(
    { ...f.pull, status: 'success' },
    { GITHUB_TOKEN: 'absent-from-command' },
  );
  assert.equal(answer.reason, 'red_evidence', JSON.stringify(answer));
  assert.equal(answer.failedRules, 'change');
  for (const command of answer.commands) {
    assert.ok(
      !('output' in command || 'reports' in command || 'tail' in command || 'reasons' in command),
    );
  }
  // The verifier retries a red case once within the same run.
  assert.deepEqual(answer.runs, { base: 1, change: 1 });
  assert.deepEqual(f.calls(), ['original false', 'fails false', 'fails false']);
  assert.deepEqual(
    answer.commands.map((item: { rules: string }) => item.rules),
    ['base', 'change'],
  );
  const text = readFileSync(f.summary, 'utf8');
  for (const fact of [
    f.head,
    f.commit,
    f.base,
    'original, rules of main',
    'fails, rules of this pull request',
    'keeps',
  ])
    assert.ok(text.includes(fact), fact);
  assert.match(text, /Temrax \d+\.\d+\.\d+/u);
  assert.match(text, /Failed: rules of this pull request/u);
  assert.deepEqual(answer.notices, []);
});
test('a missing selected tool still reports omitted paths in JSON and the summary', async (t) => {
  const f = fixture(t, {
    ...configuration([
      command({ name: 'web', tool: 'missing-temrax-tool', paths: ['change.txt'] }),
      command({ name: 'other', paths: ['other/'] }),
    ]),
    teamCheck: 'workflow-pr',
  });
  const answer = await f.check();
  assert.equal(answer.reason, 'tool_missing');
  assert.deepEqual(answer.skippedCommands, [
    { name: 'other', rules: 'base', reason: 'No changed path matched this command.' },
  ]);
  assert.match(readFileSync(f.summary, 'utf8'), /other, rules of main: No changed path matched/u);
  assert.throws(f.calls);
});

for (const selected of ['first', 'fails'])
  test(`path selection distinguishes a skipped command from a stop after ${selected}`, async (t) => {
    const f = fixture(t, {
      ...configuration([
        command({ name: selected, args: ['suite.mjs', selected], paths: ['change.txt'] }),
        command({ name: 'other', args: ['suite.mjs', 'other'], paths: ['other/'] }),
      ]),
      teamCheck: 'workflow-pr',
    });
    const answer = await f.check();
    assert.equal(answer.outcome, selected === 'first' ? 'passed' : 'blocked');
    assert.deepEqual(
      answer.commands.map((item: { name: string }) => item.name),
      [selected],
    );
    assert.deepEqual(answer.skippedCommands, [
      { name: 'other', rules: 'base', reason: 'No changed path matched this command.' },
    ]);
    assert.equal(answer.remaining, undefined);
    const text = readFileSync(f.summary, 'utf8');
    assert.ok(text.includes('other, rules of main: No changed path matched this command.'));
    assert.doesNotMatch(text, /more command did not run/u);
  });

test('only the base can authorize additional command variables, including on setup', async (t) => {
  const requested = (name: string) => ({
    ...configuration([command({ name, args: ['suite.mjs', name] })], ['SAMPLE_VAR']),
    teamCheck: 'workflow-pr',
  });
  for (const original of [undefined, project('workflow-pr')]) {
    const f = fixture(t, original, requested('proposed'));
    const answer = await f.check(undefined, { SAMPLE_VAR: 'absent-from-command' });
    assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
    assert.deepEqual(
      f.calls(),
      original ? ['original false', 'proposed false'] : ['proposed false'],
    );
  }
  const allowed = fixture(t, requested('original'), requested('environment'));
  const answer = await allowed.check(undefined, { SAMPLE_VAR: 'allowed' });
  assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  assert.deepEqual(allowed.calls(), ['original false', 'environment false']);
});

test('new wrapper rules check the original paths before either run', async (t) => {
  const proposed = {
    ...configuration([command({ tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'] })]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, project('workflow-pr'), proposed, { mvnw: '#!/bin/sh\nexit 0\n' });
  const answer = await f.check();
  assert.equal(answer.reason, 'wrapper_changed');
  assert.match(
    readFileSync(f.summary, 'utf8'),
    /Deliver the other changes first\..*\(wrapper_changed\)/u,
  );
  assert.equal(answer.failedRules, 'change');
  assert.throws(f.calls);
});

test('a proposed wrapper list cannot authorize its own changes', async (t) => {
  for (const policy of ['workflow-queue', 'workflow-pr', undefined]) {
    const proposed = {
      ...configuration([
        command({
          tool: './mvnw',
          wrapper: ['mvnw', 'mvnw.cmd', 'temrax.config.json', 'change.txt'],
        }),
      ]),
      teamCheck: policy ?? 'workflow-pr',
    };
    const f = fixture(t, policy && project(policy), proposed, { mvnw: '# changed wrapper\n' });
    const answer = await f.check();
    assert.equal(answer.outcome, 'blocked', policy ?? 'setup');
    assert.equal(answer.reason, 'wrapper_changed');
    assert.equal(answer.failedRules, 'change');
    assert.throws(f.calls);
  }
});

test('a changed package script is visible beside a passing run', async (t) => {
  const config = {
    ...configuration([command({ tool: 'npm', args: ['--offline', '--silent', 'test'] })]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, config, undefined, {
    'package.json': JSON.stringify({ scripts: { test: 'node suite.mjs script' } }),
  });
  const answer = await f.check();
  assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  assert.deepEqual(f.calls(), ['script false']);
  assert.equal(git(f.repository, ['diff', '--name-only', f.base, f.commit]), 'package.json');
  assert.deepEqual(answer.runs, { base: 1, change: 0 });
  assert.deepEqual(answer.notices, [{ code: 'command_inputs_changed', files: ['package.json'] }]);
  const text = readFileSync(f.summary, 'utf8');
  assert.match(
    text,
    /This pull request changes files that decide what a test command of main does\. That is no fault; it is named so that a reviewer sees it:\npackage\.json/u,
  );
  assert.doesNotMatch(text, /command_inputs_changed/u);
});

test('identical verification base and head run both commands including a wrapper', async (t) => {
  const proposed = {
    ...configuration([
      command({ name: 'first', args: ['suite.mjs', 'first'] }),
      command({ name: 'second', tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'], args: ['second'] }),
    ]),
    teamCheck: 'workflow-pr',
  };
  const f = fixture(t, project('workflow-pr'), proposed);
  const answer = await f.check();
  assert.equal(answer.outcome, 'passed', JSON.stringify(answer));
  assert.deepEqual(answer.runs, { base: 1, change: 1 });
  assert.deepEqual(f.calls().sort(), ['first false', 'original false', 'second false']);
  assert.deepEqual(answer.notices, []);
  const text = readFileSync(f.summary, 'utf8');
  for (const fact of [
    f.head,
    f.commit,
    f.base,
    'original, rules of main',
    'first, rules of this pull request',
    'second, rules of this pull request',
  ])
    assert.ok(text.includes(fact), fact);
  assert.match(text, /Temrax \d+\.\d+\.\d+/u);
  assert.ok(!text.includes('keeps'));
  assert.match(text, /first, rules of this pull request: passed, 2 tests passed, 1 skipped/u);
  assert.equal(text.match(/passed, 1 test passed, 0 skipped/gu)?.length, 2);
  assert.deepEqual(
    Object.fromEntries(
      answer.commands.map(
        ({ name, passed, skipped }: { name: string; passed: number; skipped: number }) => [
          name,
          [passed, skipped],
        ],
      ),
    ),
    { original: [1, 0], first: [2, 1], second: [1, 0] },
  );
  assert.deepEqual(
    answer.commands.map((entry: { outcome: string }) => entry.outcome),
    ['passed', 'passed', 'passed'],
  );
});

test('command notices use the tool folder and declared wrapper paths', () => {
  for (const [tool, input] of [
    ['npm', 'package.json'],
    ['mvn', '.mvn/jvm.config'],
    ['gradle', 'gradle.properties'],
    ['dotnet', 'Directory.Build.props'],
    ['composer', 'composer.json'],
    ['python', 'pytest.ini'],
    ['make', 'Makefile'],
    ['uv', 'pyproject.toml'],
    ['poetry', 'pyproject.toml'],
  ] as const) {
    const files = ['app/' + input];
    assert.deepEqual(
      commandNotices([command({ tool, cwd: 'app' })], [input, ...files, 'app/extra.txt']),
      [{ code: 'command_inputs_changed', files }],
    );
  }
  assert.deepEqual(
    commandNotices([command({ wrapper: ['.mvn/wrapper/'] })], ['.mvn/wrapper/script']),
    [{ code: 'command_inputs_changed', files: ['.mvn/wrapper/script'] }],
  );
});
