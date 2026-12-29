import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { run } from '../src/cli.ts';
import { checkCommands, recognizedCommands } from '../src/commands/setup.ts';
import { runCure } from '../src/cures.ts';
import { classifyPushFailure } from '../src/git-push.ts';
import { githubSite } from '../src/github-site.ts';
import { init } from '../src/init.ts';
import { CliRefusal, EXIT } from '../src/outcome.ts';
import { CTEST_SCRIPT } from '../src/presets/cpp.ts';
import * as goPreset from '../src/presets/go.ts';
import { UNITTEST_SCRIPT } from '../src/presets/python-unittest.ts';
import { profile as NEXTEST_PROFILE } from '../src/presets/rust.ts';
import { VERIFY_OPERATIONS } from '../src/verify.ts';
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
  const { root, host } = makeHost(t);
  writeFiles(root, {
    'go.mod': 'module example.com/big\n\ngo 1.24\n',
    'a_test.go': 'package big\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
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

  const overlongCommand = {
    name: 'go',
    tool: 'go',
    args: ['test', '-json', ...Array.from({ length: 65 }, (_, i) => `./pkg${i + 1}`)],
    format: 'go-json' as const,
    reports: 'stdout' as const,
  };
  await assert.rejects(
    () =>
      init(['--repository', root], host, () => ({
        setup: { commands: [overlongCommand], environment: [] },
        observed: [
          {
            project: { folder: '.', preset: goPreset },
            answer: { commands: [overlongCommand], environment: [] },
          },
        ],
        notCovered: [],
        notes: [],
        notRun: [],
      })),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'invalid_option');
      assert.match(error.message, /^Automatic setup /u);
      assert.doesNotMatch(error.message, /^--test-command takes a program/u);
      assert.match(error.message, /go test -json/u);
      assert.match(error.message, /--test-format go-json/u);
      return true;
    },
  );

  // Unknown format produced by automatic setup also names the preset hint instead of --test-format.
  const unknownFormatCommand = {
    name: 'go',
    tool: 'go',
    args: ['test', '-json', './...'],
    format: 'unknown-reader',
    reports: 'stdout' as const,
  };
  await assert.rejects(
    () =>
      init(['--repository', root], host, () => ({
        setup: { commands: [unknownFormatCommand], environment: [] },
        observed: [
          {
            project: { folder: '.', preset: goPreset },
            answer: { commands: [unknownFormatCommand], environment: [] },
          },
        ],
        notCovered: [],
        notes: [],
        notRun: [],
      })),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'invalid_option');
      assert.match(error.message, /^Automatic setup produced a report format/u);
      assert.match(error.message, /--test-format go-json/u);
      return true;
    },
  );

  // Caller counterpart: explicit invalid --test-command / --test-format still gets the caller option message.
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
  assert.throws(
    () =>
      checkCommands(
        '{"schemaVersion":10,"evidence":{"stack":{"adapter":"command","commands":[{"name":"bad","tool":"go","args":["test"],"format":"unknown-reader","reports":"stdout"}]}}}',
      ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'invalid_option');
      assert.match(error.message, /^Temrax has no reader for the report format in --test-format/u);
      return true;
    },
  );
});

test('V1.319 (2): push_failed reports only a closed sanitized reason and never leaks raw Git stderr or credentials', async (t) => {
  const secretToken = 'gh' + 'p_' + 'SUPER_SECRET_TOKEN_987654321';
  const secretUser = 'private-user-xyz';
  const rawLeak = 'INTERNAL_SERVER_TRACE_DO_NOT_PRINT';
  const credUrl = ['https://', secretUser, ':', secretToken, '@gitlab.example/team/app.git'].join(
    '',
  );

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
  const gitlabCredUrl = ['https://', 'alice', ':', secretPass, '@gitlab.com/org/repo.git'].join('');
  git(root, ['remote', 'add', 'origin', gitlabCredUrl]);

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

  // Pinned Enterprise host mismatch: never advise --github-host for non-init or already-pinned repos.
  git(root, ['remote', 'remove', 'origin']);
  git(root, ['remote', 'add', 'origin', 'https://other.example.org/org/repo.git']);
  writeFiles(root, {
    'temrax.config.json': JSON.stringify({
      schemaVersion: 10,
      githubHost: 'ghe.example.org',
    }),
  });
  git(root, ['add', 'temrax.config.json']);
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'pin']);
  for (const purpose of ['api', { confirm: 'other.example.org' }] as const) {
    await assert.rejects(githubSite(repo, purpose), (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'github_host_mismatch');
      assert.doesNotMatch(error.message, /pass --github-host/u);
      assert.match(error.message, /update githubHost on the default branch/u);
      return true;
    });
  }
});

test('V1.319 (4): --help and -h behind known subcommands print help and exit 0, while unknown subcommands still refuse', async (t) => {
  const { host, lines } = makeHost(t);
  for (const argv of [
    ['verify', 'run', '--help'],
    ['verify', 'run', '-h'],
    ['verify', 'plan', '--help'],
    ['verify', '--ci-shard', '--help'],
    ['verify', '--ci-shard', '-h'],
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

  // Subcommands that already have their own dedicated help (like `observe session`) keep it intact.
  for (const flag of ['--help', '-h'] as const) {
    const exit = await run(['observe', 'session', flag], host);
    assert.equal(exit, EXIT.passed, `observe session ${flag}`);
    assert.match(lines.at(-1)!, /^temrax observe session --role /u);
  }

  // Every VERIFY_OPERATIONS key accepts both --help and -h.
  for (const op of Object.keys(VERIFY_OPERATIONS)) {
    for (const flag of ['--help', '-h'] as const) {
      const exit = await run(['verify', op, flag], host);
      assert.equal(exit, EXIT.passed, `verify ${op} ${flag}`);
      assert.ok(lines.at(-1)!.includes('temrax verify'), `verify ${op} ${flag}`);
    }
  }

  // `verify run --help` specifically names --repository, --base, digest options, and enforcing prefix.
  await run(['verify', 'run', '--help'], host);
  const verifyRunHelp = lines.at(-1)!;
  assert.match(verifyRunHelp, /temrax verify run/u);
  assert.match(verifyRunHelp, /--repository <dir>/u);
  assert.match(verifyRunHelp, /--base <commit>/u);
  assert.match(verifyRunHelp, /--approval <digest>/u);
  assert.match(verifyRunHelp, /--known-failing <digest>.*requires --approval/u);
  assert.match(verifyRunHelp, /--enforcing <prefix>/u);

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

  // Nested .NET folder with spaces in .csproj path preserves --test-folder and single quoted --project arg.
  const nested = makeHost(t);
  writeFiles(nested.root, {
    'backend/global.json': JSON.stringify({
      sdk: { version: '10.0.100' },
      test: { runner: 'Microsoft.Testing.Platform' },
    }),
    'backend/Directory.Build.targets':
      '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
    'backend/My Tests/App.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
    'backend/My Tests/UnitTests.cs': 'public class UnitTests { [Fact] public void Passes() {} }\n',
  });
  git(nested.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(nested.root, ['add', '--all']);
  git(nested.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const nestedExit = await run(['init', '--repository', nested.root], nested.host);
  assert.equal(nestedExit, EXIT.refused);
  const nestedAnswer = JSON.parse(nested.lines.at(-1)!);
  assert.equal(nestedAnswer.refusal, 'stack_unknown');
  assert.match(nestedAnswer.message, /--project '\.\/My Tests\/App\.Tests\.csproj'/u);
  assert.match(nestedAnswer.message, /--test-folder backend/u);
  const nestedArgs = extractInitArgs(nestedAnswer.message);
  assert.ok(nestedArgs !== null, nestedAnswer.message);
  const nestedRt = await run(['init', '--repository', nested.root, ...nestedArgs!], nested.host);
  assert.equal(nestedRt, EXIT.passed, nested.lines.at(-1));
  const nestedCfg = JSON.parse(readFileSync(join(nested.root, 'temrax.config.json'), 'utf8'));
  assert.equal(nestedCfg.evidence.stack.commands[0].cwd, 'backend');
  assert.ok(
    nestedCfg.evidence.stack.commands[0].args.includes('./My Tests/App.Tests.csproj'),
    JSON.stringify(nestedCfg.evidence.stack.commands[0].args),
  );

  // Two nested .NET folders under a root global.json run from repo root and keep the folder prefix in --project.
  const multi = makeHost(t);
  writeFiles(multi.root, {
    'global.json': JSON.stringify({
      sdk: { version: '10.0.100' },
      test: { runner: 'Microsoft.Testing.Platform' },
    }),
    'a/Directory.Build.targets':
      '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
    'a/My Tests/App.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
    'a/My Tests/UnitTests.cs': 'public class UnitTests { [Fact] public void Passes() {} }\n',
    'b/Directory.Build.targets':
      '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
    'b/Other.Tests/Other.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
    'b/Other.Tests/OtherTests.cs': 'public class OtherTests { [Fact] public void Passes() {} }\n',
  });
  git(multi.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(multi.root, ['add', '--all']);
  git(multi.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const multiExit = await run(['init', '--repository', multi.root], multi.host);
  assert.equal(multiExit, EXIT.refused);
  const multiAnswer = JSON.parse(multi.lines.at(-1)!);
  assert.equal(multiAnswer.refusal, 'stack_unknown');
  assert.match(multiAnswer.message, /--project '\.\/a\/My Tests\/App\.Tests\.csproj'/u);
  assert.doesNotMatch(multiAnswer.message, /--test-folder/u);
  const multiArgs = extractInitArgs(multiAnswer.message);
  assert.ok(multiArgs !== null, multiAnswer.message);
  const multiRt = await run(['init', '--repository', multi.root, ...multiArgs!], multi.host);
  assert.equal(multiRt, EXIT.passed, multi.lines.at(-1));
  const multiCfg = JSON.parse(readFileSync(join(multi.root, 'temrax.config.json'), 'utf8'));
  assert.equal(multiCfg.evidence.stack.commands[0].cwd, undefined);
  assert.ok(
    multiCfg.evidence.stack.commands[0].args.includes('./a/My Tests/App.Tests.csproj'),
    JSON.stringify(multiCfg.evidence.stack.commands[0].args),
  );

  // Project path containing cmd.exe `%NAME%` falls back to project-less MTP hint (no shell expansion).
  const pct = makeHost(t);
  writeFiles(pct.root, {
    'global.json': JSON.stringify({
      sdk: { version: '10.0.100' },
      test: { runner: 'Microsoft.Testing.Platform' },
    }),
    'Directory.Build.targets':
      '<Project><Import Project="eng/$(ProjectType).targets" /></Project>\n',
    'App%OS%.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ProjectType>Test</ProjectType></PropertyGroup></Project>\n',
    'UnitTests.cs': 'public class UnitTests { [Fact] public void Passes() {} }\n',
  });
  git(pct.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(pct.root, ['add', '--all']);
  git(pct.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const pctExit = await run(['init', '--repository', pct.root], pct.host);
  assert.equal(pctExit, EXIT.refused);
  const pctAnswer = JSON.parse(pct.lines.at(-1)!);
  assert.equal(pctAnswer.refusal, 'stack_unknown');
  assert.doesNotMatch(pctAnswer.message, /%OS%/u);
  assert.doesNotMatch(pctAnswer.message, /--project /u);
  assert.match(pctAnswer.message, /--report-trx/u);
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
  assert.match(refusalMessage, /python -B -m pytest -o cache_dir=\{reports\}\/pytest-cache/u);
  assert.match(refusalMessage, /scripts\/pod-scheduler/u);

  const extracted = extractInitArgs(refusalMessage);
  assert.ok(extracted !== null, `expected combined copyable line in: ${refusalMessage}`);
  const rtExit = await run(['init', '--repository', root, ...extracted!], host);
  assert.equal(rtExit, EXIT.passed, lines.at(-1));
  const written = JSON.parse(readFileSync(join(root, 'temrax.config.json'), 'utf8'));
  const tools = written.evidence.stack.commands.map((c: { tool: string }) => c.tool);
  assert.ok(tools.includes('go'), `must keep covered go suite: ${JSON.stringify(tools)}`);
  assert.ok(tools.includes('python'), `must include python suite: ${JSON.stringify(tools)}`);
  const pyCmd = written.evidence.stack.commands.find((c: { tool: string }) => c.tool === 'python');
  assert.equal(pyCmd.cwd, 'scripts/pod-scheduler');
  assert.ok(pyCmd.args.includes('cache_dir={reports}/pytest-cache'));

  // Preserves command.cwd for a non-root workspace member (e.g. direct Mocha workspace package) instead of dropping to root.
  const mocha = makeHost(t);
  writeFiles(mocha.root, {
    'package.json': JSON.stringify({
      name: 'mono',
      private: true,
      workspaces: ['packages/*'],
    }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
    'packages/sub/package.json': JSON.stringify({
      name: 'sub',
      devDependencies: { mocha: '10.0.0' },
    }),
    'packages/sub/test/a.test.js': 'it("ok", () => {});\n',
    'tools/tests/test_one.py': 'def test_one(): pass\n',
    'tools/tests/test_two.py': 'def test_two(): pass\n',
  });
  git(mocha.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(mocha.root, ['add', '--all']);
  git(mocha.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  let mochaMessage = '';
  assert.throws(
    () =>
      recognizedCommands(
        mocha.root,
        [
          'package.json',
          'package-lock.json',
          'packages/sub/package.json',
          'packages/sub/test/a.test.js',
          'tools/tests/test_one.py',
          'tools/tests/test_two.py',
        ],
        null,
      ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'stack_unsupported');
      mochaMessage = error.message;
      return true;
    },
  );
  assert.match(mochaMessage, /--test-folder packages\/sub/u);
  assert.match(mochaMessage, /--test-folder tools/u);
  const mochaArgs = extractInitArgs(mochaMessage);
  assert.ok(mochaArgs !== null, mochaMessage);
  const mochaRt = await run(['init', '--repository', mocha.root, ...mochaArgs!], mocha.host);
  assert.equal(mochaRt, EXIT.passed, mocha.lines.at(-1));
  const mochaCfg = JSON.parse(readFileSync(join(mocha.root, 'temrax.config.json'), 'utf8'));
  const mochaCmd = mochaCfg.evidence.stack.commands.find((c: { tool: string }) => c.tool === 'npx');
  assert.equal(mochaCmd?.cwd, 'packages/sub');

  // Full init on nested workspace under frontend/ with Mocha member packages/sub preserves
  // normalized cwd (frontend/packages/sub, never frontend/frontend/packages/sub) and round-trips.
  const nestedMocha = makeHost(t);
  writeFiles(nestedMocha.root, {
    'frontend/package.json': JSON.stringify({
      name: 'frontend',
      private: true,
      workspaces: ['packages/*'],
    }),
    'frontend/package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
    'frontend/packages/sub/package.json': JSON.stringify({
      name: 'sub',
      devDependencies: { mocha: '10.0.0' },
    }),
    'frontend/packages/sub/test/a.test.js': 'it("ok", () => {});\n',
    'tools/tests/test_one.py': 'def test_one(): pass\n',
    'tools/tests/test_two.py': 'def test_two(): pass\n',
  });
  git(nestedMocha.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(nestedMocha.root, ['add', '--all']);
  git(nestedMocha.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const nestedExit = await run(['init', '--repository', nestedMocha.root], nestedMocha.host);
  assert.equal(nestedExit, EXIT.refused, nestedMocha.lines.at(-1));
  const nestedAnswer = JSON.parse(nestedMocha.lines.at(-1)!);
  assert.equal(nestedAnswer.refusal, 'stack_unsupported');
  assert.match(nestedAnswer.message, /--test-folder frontend\/packages\/sub/u);
  assert.doesNotMatch(nestedAnswer.message, /frontend\/frontend\/packages\/sub/u);
  assert.match(nestedAnswer.message, /--test-folder tools/u);
  const nestedArgs = extractInitArgs(nestedAnswer.message);
  assert.ok(nestedArgs !== null, nestedAnswer.message);
  const nestedRt = await run(
    ['init', '--repository', nestedMocha.root, ...nestedArgs!],
    nestedMocha.host,
  );
  assert.equal(nestedRt, EXIT.passed, nestedMocha.lines.at(-1));
  const nestedCfg = JSON.parse(readFileSync(join(nestedMocha.root, 'temrax.config.json'), 'utf8'));
  const nestedCmd = nestedCfg.evidence.stack.commands.find(
    (c: { tool: string }) => c.tool === 'npx',
  );
  assert.equal(nestedCmd?.cwd, 'frontend/packages/sub');

  // coveredWins === true (2 covered Go test files + 1 markerless Python test): init still succeeds
  // with the Go setup, and notRun carries the combined copyable line that round-trips cleanly.
  const goWins = makeHost(t);
  writeFiles(goWins.root, {
    'go.mod': 'module example.com/gowins\n\ngo 1.24\n',
    'a_test.go': 'package gowins\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    'b_test.go': 'package gowins\nimport "testing"\nfunc TestB(t *testing.T) {}\n',
    'scripts/test_helper.py': 'def test_helper(): assert True\n',
  });
  git(goWins.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(goWins.root, ['add', '--all']);
  git(goWins.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const goWinsExit = await run(['init', '--repository', goWins.root], goWins.host);
  assert.equal(goWinsExit, EXIT.passed, goWins.lines.at(-1));
  const goWinsAnswer = JSON.parse(goWins.lines.at(-1)!);
  assert.equal(goWinsAnswer.stack, 'command');
  assert.equal(goWinsAnswer.notRun?.length, 1, JSON.stringify(goWinsAnswer.notRun));
  const notRunReason = String(goWinsAnswer.notRun[0].reason);
  assert.match(notRunReason, /go test/u);
  assert.match(notRunReason, /python -B -m pytest -o cache_dir=\{reports\}\/pytest-cache/u);
  const goWinsArgs = extractInitArgs(notRunReason);
  assert.ok(goWinsArgs !== null, notRunReason);
  rmSync(join(goWins.root, 'temrax.config.json'));
  const goWinsRt = await run(['init', '--repository', goWins.root, ...goWinsArgs!], goWins.host);
  assert.equal(goWinsRt, EXIT.passed, goWins.lines.at(-1));
  const goWinsCfg = JSON.parse(readFileSync(join(goWins.root, 'temrax.config.json'), 'utf8'));
  const goWinsTools = goWinsCfg.evidence.stack.commands.map((c: { tool: string }) => c.tool);
  assert.ok(goWinsTools.includes('go'), JSON.stringify(goWinsTools));
  assert.ok(goWinsTools.includes('python'), JSON.stringify(goWinsTools));

  // Retained built-in Node adapter WITH an explicit representable script (`scripts.test = "node --test"`)
  // keeps exit 0, stack "node", and exact notRun wording, while surfacing the combined line via notes
  // (which directly replaces the untouched default temrax.config.json when run).
  const keptWithScript = makeHost(t);
  writeFiles(keptWithScript.root, {
    'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: {} }),
    'test/a.test.js': 'import test from "node:test"; test("ok", () => {});\n',
    'utils/tests/test_case0.py': 'def test_case0(): assert True\n',
  });
  git(keptWithScript.root, ['init', '--quiet', '--initial-branch', 'main']);
  git(keptWithScript.root, ['add', '--all']);
  git(keptWithScript.root, [
    '-c',
    'user.name=Test',
    '-c',
    'user.email=t@example.invalid',
    'commit',
    '-qm',
    'init',
  ]);
  const keptScriptExit = await run(
    ['init', '--repository', keptWithScript.root],
    keptWithScript.host,
  );
  assert.equal(keptScriptExit, EXIT.passed, keptWithScript.lines.at(-1));
  const keptScriptAnswer = JSON.parse(keptWithScript.lines.at(-1)!);
  assert.equal(keptScriptAnswer.stack, 'node');
  assert.equal(
    keptScriptAnswer.notRun?.[0]?.reason,
    'has Python test files without a Python project file (pyproject.toml, pytest.ini, requirements.txt, or setup.py)',
  );
  assert.equal(keptScriptAnswer.notes?.length, 1, JSON.stringify(keptScriptAnswer.notes));
  const keptNote = String(keptScriptAnswer.notes[0]);
  assert.match(keptNote, /npm run test/u);
  assert.match(keptNote, /python -B -m pytest -o cache_dir=\{reports\}\/pytest-cache/u);
  const keptScriptArgs = extractInitArgs(keptNote);
  assert.ok(keptScriptArgs !== null, keptNote);
  rmSync(join(keptWithScript.root, 'temrax.config.json'));
  const keptScriptRt = await run(
    ['init', '--repository', keptWithScript.root, ...keptScriptArgs!],
    keptWithScript.host,
  );
  assert.equal(keptScriptRt, EXIT.passed, keptWithScript.lines.at(-1));
  const keptScriptCfg = JSON.parse(
    readFileSync(join(keptWithScript.root, 'temrax.config.json'), 'utf8'),
  );
  assert.equal(keptScriptCfg.evidence.stack.adapter, 'command');
  const keptScriptTools = keptScriptCfg.evidence.stack.commands.map(
    (c: { tool: string }) => c.tool,
  );
  assert.ok(keptScriptTools.includes('npm'), JSON.stringify(keptScriptTools));
  assert.ok(keptScriptTools.includes('python'), JSON.stringify(keptScriptTools));

  // Built-in kept adapter without explicit commands declines a combined line instead of dropping the built-in suite.
  const keptNode = makeHost(t);
  writeFiles(keptNode.root, {
    'package.json': JSON.stringify({ name: 'shop' }),
    'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
    'go.mod': 'module example.com/shop\n\ngo 1.24\n',
    'bench_test.go': 'package shop\nimport "testing"\nfunc TestBench(t *testing.T) {}\n',
    'tools/tests/test_one.py': 'def test_one(): pass\n',
    'tools/tests/test_two.py': 'def test_two(): pass\n',
    'tools/tests/test_three.py': 'def test_three(): pass\n',
  });
  assert.throws(
    () =>
      recognizedCommands(
        keptNode.root,
        [
          'package.json',
          'test/a.test.mjs',
          'go.mod',
          'bench_test.go',
          'tools/tests/test_one.py',
          'tools/tests/test_two.py',
          'tools/tests/test_three.py',
        ],
        'node',
      ),
    (error: unknown) => {
      assert.ok(error instanceof CliRefusal);
      assert.equal(error.code, 'stack_unsupported');
      assert.doesNotMatch(error.message, /for example: temrax init/u);
      return true;
    },
  );

  // Unrepresentable command shapes decline a combined line cleanly instead of emitting an incomplete command.
  const unrepresentableCases: readonly {
    readonly label: string;
    readonly command: TestCommandConfig;
  }[] = [
    {
      label: 'paths scope',
      command: {
        name: 'custom',
        tool: 'go',
        args: ['test', '-json', './...'],
        format: 'go-json',
        reports: 'stdout',
        paths: ['src/'],
      },
    },
    {
      label: 'multi-report',
      command: {
        name: 'custom',
        tool: 'pytest',
        args: ['--junitxml={reports}/a.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/a.xml' }, { files: '{reports}/b.xml' }],
      },
    },
    {
      label: 'optional report',
      command: {
        name: 'custom',
        tool: 'pytest',
        args: ['--junitxml={reports}/a.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/a.xml', optional: true }],
      },
    },
    {
      label: 'module report',
      command: {
        name: 'custom',
        tool: 'mvn',
        args: ['test'],
        format: 'junit-xml',
        reports: [{ files: 'target/*.xml', modules: ['{module}/a'] }],
      },
    },
    {
      label: 'non-./ wrapper',
      command: {
        name: 'custom',
        tool: 'gradle',
        wrapper: ['gradlew'],
        args: ['test'],
        format: 'junit-xml',
        reports: [{ files: 'build/test-results/*.xml' }],
      },
    },
    {
      label: 'generated CTEST_SCRIPT',
      command: {
        name: 'custom',
        tool: 'node',
        args: [CTEST_SCRIPT],
        format: 'junit-xml',
        reports: [{ files: '{reports}/ctest.xml' }],
      },
    },
    {
      label: 'generated UNITTEST_SCRIPT',
      command: {
        name: 'custom',
        tool: 'python',
        args: [UNITTEST_SCRIPT],
        format: 'junit-xml',
        reports: [{ files: '{reports}/py.xml' }],
      },
    },
    {
      label: 'generated NEXTEST_PROFILE',
      command: {
        name: 'custom',
        tool: 'cargo',
        args: ['nextest', 'run', '--config-file', NEXTEST_PROFILE],
        format: 'junit-xml',
        reports: [{ files: '{reports}/nextest.xml' }],
      },
    },
    {
      label: 'shell metacharacter in arg',
      command: {
        name: 'custom',
        tool: 'go',
        args: ['test', 'a;b'],
        format: 'go-json',
        reports: 'stdout',
      },
    },
    {
      label: 'shell metacharacter in report',
      command: {
        name: 'custom',
        tool: 'pytest',
        args: ['test'],
        format: 'junit-xml',
        reports: [{ files: 'out/$bad.xml' }],
      },
    },
    {
      label: 'cmd.exe %NAME% expansion in arg',
      command: {
        name: 'custom',
        tool: 'dotnet',
        args: ['test', '--project', './App%OS%.Tests.csproj'],
        format: 'trx',
        reports: [{ files: '{reports}/dotnet.trx' }],
      },
    },
    {
      label: 'cmd.exe %NAME% expansion in report',
      command: {
        name: 'custom',
        tool: 'pytest',
        args: ['test'],
        format: 'junit-xml',
        reports: [{ files: 'out/%NAME%.xml' }],
      },
    },
    {
      label: 'shell ! expansion in arg',
      command: {
        name: 'custom',
        tool: 'go',
        args: ['test', './pkg!1'],
        format: 'go-json',
        reports: 'stdout',
      },
    },
  ];
  for (const item of unrepresentableCases) {
    const decline = makeHost(t);
    writeFiles(decline.root, {
      'marker.txt': 'ok\n',
      'tools/tests/test_one.py': 'def test_one(): pass\n',
      'tools/tests/test_two.py': 'def test_two(): pass\n',
    });
    assert.throws(
      () =>
        recognizedCommands(
          decline.root,
          ['marker.txt', 'tools/tests/test_one.py', 'tools/tests/test_two.py'],
          null,
          [
            {
              folder: '.',
              preset: {
                title: 'Custom',
                markers: ['marker.txt'],
                commands: () => ({ commands: [item.command], environment: [], testFiles: 1 }),
              },
            },
          ],
        ),
      (error: unknown) => {
        assert.ok(error instanceof CliRefusal, item.label);
        assert.equal(error.code, 'stack_unsupported', item.label);
        assert.doesNotMatch(error.message, /for example: temrax init/u, item.label);
        return true;
      },
      item.label,
    );
  }
});
