import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { checkCommands, recognizedCommands } from '../src/commands/setup.ts';
import { runCure } from '../src/cures.ts';
import { classifyPushFailure } from '../src/git-push.ts';
import { githubSite } from '../src/github-site.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { writeFiles } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

function extractInitArgs(message: string): readonly string[] | null {
  const match = /temrax init ((?:--test-[a-z]+ (?:"[^"]*"|'[^']*'|[^\s`,;)]+)\s*)+)/u.exec(message);
  if (!match) return null;
  const raw = match[1]!.trim().replace(/\.$/u, '');
  const tokens: string[] = [];
  const tokenPattern = /"([^"]*)"|'([^']*)'|(\S+)/gu;
  for (const part of raw.matchAll(tokenPattern)) {
    tokens.push((part[1] ?? part[2] ?? part[3]!).replace(/[,;)`]+$/u, ''));
  }
  return tokens.length > 0 ? tokens : null;
}

test('V1.319 (1): preset-generated schema refusal in init does not blame caller --test-command flags and names Go hint', async (t) => {
  const { root, host, lines } = makeHost(t);
  const files: Record<string, string> = {
    'go.mod': 'module example.com/big\n\ngo 1.24\n',
    'e2e/smoke_test.go': 'package e2e\nimport "testing"\nfunc TestSmoke(t *testing.T) {}\n',
  };
  for (let i = 1; i <= 70; i += 1) {
    files[`pkg${String(i).padStart(2, '0')}/a_test.go`] =
      `package pkg${i}\nimport "testing"\nfunc TestA(t *testing.T) {}\n`;
  }
  writeFiles(root, files);
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  git(root, ['add', '--all']);
  git(root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);

  const exit = await run(['init', '--repository', root], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'invalid_option');
  assert.match(answer.message, /^Automatic setup /u);
  assert.doesNotMatch(answer.message, /^--test-command takes a program/u);
  assert.match(answer.message, /go test -json/u);
  assert.match(answer.message, /--test-format go-json/u);

  // Caller counterpart: explicit invalid --test-command still gets the caller option message.
  assert.throws(
    () =>
      checkCommands(
        '{"schemaVersion":10,"evidence":{"stack":{"adapter":"command","commands":[{"name":"bad","tool":"","args":[],"format":"junit-xml","reports":[{"files":"a.xml"}]}]}}}',
      ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'invalid_option');
      assert.match(error.message, /^--test-command takes a program on PATH/u);
      return true;
    },
  );
});

test('V1.319 (2): push_failed reports only a closed sanitized reason and never leaks raw Git stderr or credentials', async (t) => {
  const secretToken = 'gh' + 'p_' + 'SUPER_SECRET_TOKEN_987654321';
  const secretUser = 'private-user-xyz';
  const rawLeak = 'INTERNAL_SERVER_TRACE_DO_NOT_PRINT';
  const credUrl = `https://${secretUser}:${secretToken}@gitlab.example/team/app.git`;

  const cases = [
    {
      label: 'not allowed',
      stderr: `remote: Write access to ${credUrl} not granted.\nremote: ${rawLeak}\n`,
      expectedWord: /\bnot allowed\b/iu,
      expectedStep: /write access|permissions/iu,
    },
    {
      label: 'hook refused',
      stderr: `remote: pre-receive check failed for ${credUrl}: ${rawLeak}\n! [remote rejected] head -> main (hook failed)\n`,
      expectedWord: /\bhook refused\b/iu,
      expectedStep: /git fetch origin/u,
    },
    {
      label: 'protected',
      stderr: `remote: ruleset check rejected push to ${credUrl}: ${rawLeak}\n`,
      expectedWord: /\bprotected\b/iu,
      expectedStep: /git fetch origin/u,
    },
    {
      label: 'unknown',
      stderr: `fatal: unable to push to ${credUrl}: ${rawLeak}\n`,
      expectedWord: /\bunknown\b/iu,
      expectedStep: /git fetch origin/u,
    },
  ] as const;

  for (const item of cases) {
    const setup = await gitHostSetup(t, { origin: 'https://gitlab.example/team/app.git' });
    assert.equal(classifyPushFailure(item.stderr), 'push_failed', item.label);
    const remote = makeFakeRemote({
      defaultBranch: 'main',
      targetTip: setup.world.base,
      branchName: setup.branch,
      branchTip: setup.world.head,
      pushOutcome: () => ({ exit: 1, stdout: '', stderr: item.stderr }),
    });
    const res = await setup.invoke({
      ...setup.world.host,
      gitPush: () => remote.runner,
    });
    assert.equal(res.exit, EXIT.refused, item.label);
    assert.equal(res.answer.refusal, 'push_failed', item.label);
    assert.match(res.answer.message, item.expectedWord, `${item.label}: ${res.answer.message}`);
    assert.match(res.answer.message, item.expectedStep, `${item.label}: ${res.answer.message}`);
    assert.ok(!res.answer.message.includes(secretToken), 'must never leak password/token');
    assert.ok(!res.answer.message.includes(secretUser), 'must never leak username');
    assert.ok(!res.answer.message.includes(rawLeak), 'must never leak raw Git stderr');
    assert.doesNotMatch(
      res.answer.message,
      /\(moved\b/iu,
      'push_failed must never claim moved as a fact (moved is stale_base)',
    );
  }
});

test('V1.319 (3): github_host_mismatch names what needs GitHub, the actual host, and the next step without leaking credentials', async (t) => {
  const { root } = makeHost(t);
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  writeFiles(root, { 'README.md': 'hello\n' });
  git(root, ['add', '--all']);
  git(root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const secretPass = 'secret-pass-4242';
  git(root, ['remote', 'add', 'origin', `https://alice:${secretPass}@gitlab.com/org/repo.git`]);

  const repo = { repository: root, git: gitPath() };
  await assert.rejects(githubSite(repo, 'api'), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'github_host_mismatch');
    assert.match(error.message, /requires a single origin on github\.com/u);
    assert.match(error.message, /gitlab\.com/u);
    assert.match(error.message, /git remote -v/u);
    assert.ok(!error.message.includes(secretPass), 'must not leak URL credentials');
    assert.ok(!error.message.includes('alice'), 'must not leak URL username');
    return true;
  });

  // Multiple origins counterpart (remote === null -> github_host_mismatch).
  git(root, ['config', '--add', 'remote.origin.url', 'https://github.com/org/repo.git']);
  await assert.rejects(githubSite(repo, 'api'), (error: unknown) => {
    assert.ok(error instanceof CliRefusal);
    assert.equal(error.code, 'github_host_mismatch');
    assert.match(error.message, /requires a single origin on github\.com/u);
    assert.match(error.message, /git remote -v/u);
    return true;
  });
});

test('V1.319 (4): --help and -h behind known subcommands print help and exit 0, while unknown subcommands still refuse', async (t) => {
  const { host, lines } = makeHost(t);
  for (const argv of [
    ['verify', 'run', '--help'],
    ['verify', 'run', '-h'],
    ['verify', 'plan', '--help'],
    ['observe', 'emit', '--help'],
    ['observe', 'hook', '--help'],
    ['slot', 'run', '--help'],
    ['slot', 'status', '--help'],
    ['team', 'check', '--help'],
    ['image', 'check', '--help'],
    ['gate', 'records', '--help'],
    ['review', 'status', '--help'],
    ['host', 'unmark', '--help'],
    ['route', 'status', '--help'],
  ] as const) {
    const before = lines.length;
    const exit = await run(argv, host);
    assert.equal(exit, EXIT.passed, argv.join(' '));
    assert.equal(lines.length, before + 1, argv.join(' '));
    assert.ok(lines.at(-1)!.includes(`temrax ${argv[0]}`), `${argv.join(' ')} -> ${lines.at(-1)}`);
  }

  // `verify run --help` specifically names --repository and --base.
  await run(['verify', 'run', '--help'], host);
  const verifyRunHelp = lines.at(-1)!;
  assert.match(verifyRunHelp, /temrax verify run/u);
  assert.match(verifyRunHelp, /--repository/u);
  assert.match(verifyRunHelp, /--base/u);

  // Refusal counterpart: unknown subcommand with --help still refuses.
  const unknownExit = await run(['verify', 'bogus', '--help'], host);
  assert.equal(unknownExit, EXIT.refused);
});

test('V1.319 (5): .NET stack_unknown on Microsoft.Testing.Platform repo prints --report-trx instead of VSTest --logger trx and round-trips', async (t) => {
  const { root, host, lines } = makeHost(t);
  writeFiles(root, {
    'global.json': JSON.stringify({
      sdk: { version: '10.0.100' },
      test: { runner: 'Microsoft.Testing.Platform' },
    }),
    'Directory.Build.targets':
      '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
    'test/Core.Tests/Core.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
    'test/Core.Tests/UnitTests.cs': 'public class UnitTests { [Fact] public void Passes() {} }\n',
  });
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  git(root, ['add', '--all']);
  git(root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);

  const exit = await run(['init', '--repository', root], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!);
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /Microsoft\.Testing\.Platform/u);
  assert.match(answer.message, /--report-trx/u);
  assert.doesNotMatch(answer.message, /--logger trx/u);

  const extracted = extractInitArgs(answer.message);
  assert.ok(extracted !== null, `expected copyable line in: ${answer.message}`);
  const rtExit = await run(['init', '--repository', root, ...extracted!], host);
  assert.equal(rtExit, EXIT.passed, lines.at(-1));
});

test('V1.319 (6): build-stopped hint mentions updating temrax.config.json on the default branch if the command is wrong', () => {
  const hint = runCure(
    'red_evidence',
    [],
    [
      {
        name: 'rust-7',
        exit: 101,
        failed: [],
        flaky: [],
        problems: [
          'The command ended with exit code 101 before writing any test report.',
          'error[E0433]: cannot find module or crate `atomic_maybe_uninit`',
        ],
        stillRunning: [],
        output: '/tmp/output-rust-7.log',
      },
    ],
  );
  assert.ok(hint !== null);
  assert.match(hint, /^The build stopped before the tests ran\./u);
  assert.match(hint, /temrax\.config\.json/u);
  assert.match(hint, /default branch/u);
});

test('V1.319 (7): markerless Python tests alongside covered suites emit a combined copyable init line that round-trips without dropping covered suites', async (t) => {
  const { root, host, lines } = makeHost(t);
  writeFiles(root, {
    'go.mod': 'module example.com/bench\n\ngo 1.24\n',
    'bench_test.go': 'package bench\nimport "testing"\nfunc TestBench(t *testing.T) {}\n',
    'scripts/pod-scheduler/tests/test_config_loader.py': 'def test_loader(): assert True\n',
    'scripts/pod-scheduler/tests/test_runner.py': 'def test_runner(): assert True\n',
  });
  git(root, ['init', '--quiet', '--initial-branch', 'main']);
  git(root, ['add', '--all']);
  git(root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);

  let refusalMessage = '';
  assert.throws(
    () =>
      recognizedCommands(
        root,
        [
          'go.mod',
          'bench_test.go',
          'scripts/pod-scheduler/tests/test_config_loader.py',
          'scripts/pod-scheduler/tests/test_runner.py',
        ],
        null,
      ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'stack_unsupported');
      refusalMessage = error.message;
      return true;
    },
  );
  assert.match(refusalMessage, /go test/u);
  assert.match(refusalMessage, /python -B -m pytest/u);
  assert.match(refusalMessage, /scripts\/pod-scheduler/u);

  const extracted = extractInitArgs(refusalMessage);
  assert.ok(extracted !== null, `expected combined copyable line in: ${refusalMessage}`);
  const rtExit = await run(['init', '--repository', root, ...extracted!], host);
  assert.equal(rtExit, EXIT.passed, lines.at(-1));
  const written = JSON.parse(readFileSync(join(root, 'temrax.config.json'), 'utf8'));
  const tools = written.evidence.stack.commands.map((c: { tool: string }) => c.tool);
  assert.ok(tools.includes('go'), `must keep covered go suite: ${JSON.stringify(tools)}`);
  assert.ok(tools.includes('python'), `must include python suite: ${JSON.stringify(tools)}`);
});
