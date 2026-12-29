// V1.357: Real JavaScript projects (react-hook-form, vercel/swr, moment/luxon, radashi-org/radashi).
// Tests each of the ordered mechanisms with its refusal/valid twin:
//   1. pnpm 11 verify-deps-before-run disabled in runCommand child env for pnpm tools only
//   2. TZ forwarded in stepEnvironment on POSIX and Windows (with Claim 8 ambiguity check)
//   3. pnpm Playwright uses --use-stderr (not --silent) and init prints one browser-tests note
//   4. isTargetCovered proves equality only after stripping non-selecting flags (no silent omissions)
//   5. Root deno.json refusal and AVA/tap/node --test fallback wording
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { watchCommands } from '../src/commands/answer.ts';
import { indexPath } from '../src/commands/judge.ts';
import { runCommand, type RunnableCommand } from '../src/commands/run-command.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as jsCommands } from '../src/presets/javascript.ts';
import { commandWords } from '../src/commands/command-line.ts';
import { stepEnvironment } from '../src/verify-plan.ts';
import { gitPath, makeWorld } from './support/world.ts';

function fakePnpmTool(dir: string, name: string): string {
  if (process.platform === 'win32') {
    const file = join(dir, `${name}.cmd`);
    writeFileSync(
      file,
      [
        '@echo off',
        `set "VAL=%pnpm_config_verify_deps_before_run%"`,
        `if "%VAL%"=="" set "VAL=unset"`,
        `if "%~1"=="--silent" exit /b 1`,
        `if "%~1"=="--use-stderr" if "%~2"=="--pass" (echo banner on stderr 1>&2 & echo ^<testsuite name="pw" tests="1" failures="0"^>^<testcase name="ok"/^>^</testsuite^> & exit /b 0)`,
        `if "%~1"=="--use-stderr" (echo ERR_PNPM_FAIL browser missing 1>&2 & exit /b 1)`,
        `echo ^<testsuite name="env" tests="1" failures="0"^>^<testcase name="verify-deps=%VAL%"/^>^</testsuite^>`,
      ].join('\r\n') + '\r\n',
    );
    return realpathSync.native(file);
  }
  const file = join(dir, name);
  writeFileSync(
    file,
    [
      '#!/bin/sh',
      'val="${pnpm_config_verify_deps_before_run:-unset}"',
      'if [ "$1" = "--silent" ]; then exit 1; fi',
      'if [ "$1" = "--use-stderr" ] && [ "$2" = "--pass" ]; then printf "banner on stderr\\n" >&2; printf \'<testsuite name="pw" tests="1" failures="0"><testcase name="ok"/></testsuite>\\n\'; exit 0; fi',
      'if [ "$1" = "--use-stderr" ]; then printf "ERR_PNPM_FAIL browser missing\\n" >&2; exit 1; fi',
      'printf \'<testsuite name="env" tests="1" failures="0"><testcase name="verify-deps=%s"/></testsuite>\\n\' "$val"',
    ].join('\n') + '\n',
  );
  chmodSync(file, 0o755);
  return realpathSync.native(file);
}

test('V1.357 M1: runCommand disables pnpm verify-deps-before-run for pnpm commands only', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'temrax-v1357-pnpm-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const reports = join(dir, 'reports');
  const world = makeWorld(t, {
    candidateFiles: { 'package.json': '{"name":"react-hook-form"}\n' },
  });
  const pnpmBin = fakePnpmTool(dir, 'pnpm');
  const upperPnpmBin = fakePnpmTool(dir, 'PNPM');
  const otherBin = fakePnpmTool(dir, 'other-runner');

  // Save and restore any case-variant of pnpm_config_verify_deps_before_run in process.env
  // so the test is independent of the caller's shell environment.
  const savedEnv = Object.entries(process.env).filter(
    ([k]) => k.toLowerCase() === 'pnpm_config_verify_deps_before_run',
  );
  const clearPnpmVerifyEnv = () => {
    for (const k of Object.keys(process.env)) {
      if (k.toLowerCase() === 'pnpm_config_verify_deps_before_run') delete process.env[k];
    }
  };
  t.after(() => {
    clearPnpmVerifyEnv();
    for (const [k, v] of savedEnv) {
      if (v !== undefined) process.env[k] = v;
    }
  });
  clearPnpmVerifyEnv();

  const pnpmReport = join(reports, 'pnpm.json');
  const pnpmCmd: RunnableCommand = {
    name: 'jest',
    cwd: '.',
    start: pnpmBin,
    file: pnpmBin,
    args: ['run', 'test'],
    format: 'junit-xml',
    reports: 'stdout',
    git: gitPath(),
  };
  const pnpmExit = await runCommand(pnpmCmd, pnpmReport, world.repository);
  assert.equal(pnpmExit, 0);
  const pnpmOut = readFileSync(join(reports, 'pnpm', 'copies', '0'), 'utf8');
  assert.match(pnpmOut, /verify-deps=false/u);

  // Case-variant pnpm executable and pre-set conflicting uppercase env key are normalized to false.
  process.env.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN = 'true';
  const upperReport = join(reports, 'upper.json');
  const upperCmd: RunnableCommand = {
    name: 'jest-upper',
    cwd: '.',
    start: upperPnpmBin,
    file: upperPnpmBin,
    args: ['run', 'test'],
    format: 'junit-xml',
    reports: 'stdout',
    git: gitPath(),
  };
  const upperExit = await runCommand(upperCmd, upperReport, world.repository);
  assert.equal(upperExit, 0);
  const upperOut = readFileSync(join(reports, 'upper', 'copies', '0'), 'utf8');
  assert.match(upperOut, /verify-deps=false/u);

  // Twin: non-pnpm commands preserve the controlled env without injecting false.
  clearPnpmVerifyEnv();
  process.env.pnpm_config_verify_deps_before_run = 'keep-caller';
  const otherReport = join(reports, 'other.json');
  const otherCmd: RunnableCommand = {
    name: 'unit',
    cwd: '.',
    start: otherBin,
    file: otherBin,
    args: [],
    format: 'junit-xml',
    reports: 'stdout',
    git: gitPath(),
  };
  const otherExit = await runCommand(otherCmd, otherReport, world.repository);
  assert.equal(otherExit, 0);
  const otherOut = readFileSync(join(reports, 'other', 'copies', '0'), 'utf8');
  assert.match(otherOut, /verify-deps=keep-caller/u);
});

test('V1.357 M3: stepEnvironment forwards TZ like LANG and preserves ambiguity/scrubbing rules', () => {
  assert.deepEqual(
    stepEnvironment('linux', {
      PATH: '/usr/bin',
      LANG: 'en_US.UTF-8',
      TZ: 'America/New_York',
      API_SECRET: 'must-stay-out',
    }),
    {
      LANG: 'en_US.UTF-8',
      PATH: '/usr/bin',
      TZ: 'America/New_York',
    },
  );
  // POSIX compares exact spelling: lowercase tz is not forwarded.
  assert.deepEqual(stepEnvironment('linux', { PATH: '/usr/bin', tz: 'America/New_York' }), {
    PATH: '/usr/bin',
  });
  // Windows forwards TZ under its canonical spelling and refuses conflicting spellings (Claim 8).
  assert.deepEqual(stepEnvironment('win32', { PATH: 'C:\\bin', tz: 'America/New_York' }), {
    PATH: 'C:\\bin',
    TZ: 'America/New_York',
  });
  assert.equal(
    stepEnvironment('win32', { PATH: 'C:\\bin', TZ: 'America/New_York', tz: 'UTC' }),
    null,
  );
});

test('V1.357 M2b: browser suite beside unit tests goes to notRun with working init command, while solo Playwright runs with pnpm --use-stderr', async (t) => {
  const mixedFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'react-hook-form',
      scripts: {
        test: 'jest --config ./scripts/jest/jest.config.js',
        e2e: 'playwright test',
      },
      devDependencies: {
        jest: '30.4.2',
        '@playwright/test': '1.61.1',
      },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'scripts/jest/jest.config.js': 'module.exports = {};\n',
    'playwright.config.ts':
      "export default { webServer: { command: 'pnpm start', port: 3000 } };\n",
    'src/__tests__/useForm.test.tsx': 'test("ok", () => {});\n',
    'app/e2e/basic.spec.ts': 'import { test } from "@playwright/test";\n',
  };

  // 1. Unit tests + Playwright browser suite -> configures ONLY unit tests and prints one notRun line
  //    with the finished `temrax init ...` command to include both.
  const mixedPlan = jsCommands({
    paths: Object.keys(mixedFiles).sort(),
    read: (path) => mixedFiles[path] ?? null,
  });
  if (typeof mixedPlan === 'string') assert.fail(mixedPlan);
  assert.deepEqual(
    mixedPlan.commands.map((cmd) => cmd.name),
    ['jest'],
  );
  assert.equal(mixedPlan.notRun?.length, 1, JSON.stringify(mixedPlan.notRun));
  const pwNotRun = mixedPlan.notRun![0]!;
  assert.match(pwNotRun.reason, /"e2e"/u);
  assert.match(pwNotRun.reason, /pnpm --use-stderr run e2e/u);
  const initCmdMatch = /to include both, run: temrax (init .+)$/u.exec(pwNotRun.reason);
  assert.ok(initCmdMatch, `expected ready temrax init command, got: ${pwNotRun.reason}`);

  // 2. Typing the printed `temrax init ...` command as it stands configures BOTH unit + Playwright.
  const makeGitRepo = (name: string, files: Record<string, string>) => {
    const world = makeWorld(t, {});
    const initRepo = join(world.home, name);
    for (const [rel, body] of Object.entries(files)) {
      const dest = join(initRepo, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, body, 'utf8');
    }
    execFileSync(gitPath(), ['init', '-b', 'main'], { cwd: initRepo, stdio: 'ignore' });
    execFileSync(gitPath(), ['config', 'user.name', 'Test'], { cwd: initRepo, stdio: 'ignore' });
    execFileSync(gitPath(), ['config', 'user.email', 'test@example.invalid'], {
      cwd: initRepo,
      stdio: 'ignore',
    });
    execFileSync(gitPath(), ['add', '-A'], { cwd: initRepo, stdio: 'ignore' });
    execFileSync(gitPath(), ['commit', '-m', 'Initial'], { cwd: initRepo, stdio: 'ignore' });
    return { world, initRepo };
  };

  const { world: combinedWorld, initRepo: combinedRepo } = makeGitRepo('rhf-both', mixedFiles);
  const printedArgv = commandWords(initCmdMatch[1]!);
  assert.ok(
    printedArgv && printedArgv[0] === 'init',
    `could not parse printed args: ${initCmdMatch[1]}`,
  );
  const combinedExit = await run(
    [...printedArgv, '--repository', combinedRepo],
    combinedWorld.host,
  );
  assert.equal(combinedExit, EXIT.passed, combinedWorld.lines.at(-1));
  const combinedCfg = JSON.parse(
    readFileSync(join(combinedRepo, 'temrax.config.json'), 'utf8'),
  ) as {
    evidence: {
      stack: {
        commands: { tool: string; args: string[]; format: string; reports: unknown }[];
        environment?: string[];
      };
    };
  };
  assert.equal(combinedCfg.evidence.stack.commands.length, 2);
  assert.equal(combinedCfg.evidence.stack.commands[0]!.format, 'jest-json');
  assert.equal(combinedCfg.evidence.stack.commands[1]!.format, 'junit-xml');
  assert.equal(combinedCfg.evidence.stack.commands[1]!.reports, 'stdout');
  assert.ok(combinedCfg.evidence.stack.commands[1]!.args.includes('--use-stderr'));
  assert.ok(combinedCfg.evidence.stack.environment?.includes('PLAYWRIGHT_BROWSERS_PATH'));

  // 3. Already set-up projects keep every saved command (including Playwright) on repeat `temrax init`.
  const repeatExit = await run(['init', '--repository', combinedRepo], combinedWorld.host);
  assert.equal(repeatExit, EXIT.passed, combinedWorld.lines.at(-1));
  const afterRepeatCfg = JSON.parse(
    readFileSync(join(combinedRepo, 'temrax.config.json'), 'utf8'),
  ) as {
    evidence: { stack: { commands: unknown[] } };
  };
  assert.equal(afterRepeatCfg.evidence.stack.commands.length, 2);

  // 4. Solo Playwright twin (no unit suite) stays configured automatically with pnpm --use-stderr
  //    so failing runs surface errors in diagnostics and passing runs keep stdout JUnit XML pure.
  const soloPwFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'solo-playwright',
      scripts: { 'test:e2e': 'playwright test' },
      devDependencies: { '@playwright/test': '1.61.1' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'playwright.config.ts':
      "export default { webServer: { command: 'pnpm start', port: 3000 } };\n",
    'e2e/basic.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const soloPlan = jsCommands({
    paths: Object.keys(soloPwFiles).sort(),
    read: (path) => soloPwFiles[path] ?? null,
  });
  if (typeof soloPlan === 'string') assert.fail(soloPlan);
  assert.equal(soloPlan.commands.length, 1);
  const pw = soloPlan.commands[0]!;
  assert.equal(pw.name, 'playwright');
  assert.equal(pw.tool, 'pnpm');
  assert.equal(pw.reports, 'stdout');
  assert.ok(
    pw.args?.includes('--use-stderr'),
    `expected --use-stderr in pnpm Playwright args, got: ${JSON.stringify(pw.args)}`,
  );
  assert.ok(
    !pw.args?.includes('--silent'),
    `expected no --silent in pnpm Playwright args, got: ${JSON.stringify(pw.args)}`,
  );

  // Failing Playwright command emitted by the preset surfaces its stderr error instead of silence.
  const errDir = mkdtempSync(join(tmpdir(), 'temrax-v1357-pw-err-'));
  t.after(() => rmSync(errDir, { recursive: true, force: true }));
  const pnpmBin = fakePnpmTool(errDir, 'pnpm');
  const rawReportRoot = join(errDir, 'reports');
  mkdirSync(rawReportRoot, { recursive: true });
  const reportRoot = realpathSync.native(rawReportRoot);
  const reportFile = join(reportRoot, ...indexPath(pw.name).split('/'));
  mkdirSync(dirname(reportFile), { recursive: true });
  const keptDir = join(errDir, 'kept');
  const pwWorld = makeWorld(t, { candidateFiles: soloPwFiles });
  const pwCmd: RunnableCommand = {
    name: pw.name,
    cwd: pw.cwd ?? '.',
    start: pnpmBin,
    file: pnpmBin,
    args: pw.args ?? [],
    format: pw.format,
    reports: pw.reports,
    git: gitPath(),
  };
  const pwExit = await runCommand(pwCmd, reportFile, pwWorld.repository);
  assert.equal(pwExit, 1);
  const diag = watchCommands(
    reportRoot,
    [{ name: pw.name, format: pw.format }],
    () => undefined,
    () => null,
  );
  try {
    const pwAnswer = diag.answer({ folder: keptDir, passed: new Set() }).commands?.[0];
    assert.ok(pwAnswer, 'expected diagnostics for failing Playwright command');
    assert.ok(pwAnswer.output, 'expected saved output file instead of silence');
    assert.match(readFileSync(pwAnswer.output, 'utf8'), /ERR_PNPM_FAIL browser missing/u);
    assert.ok(
      pwAnswer.problems.some((problem) => /ERR_PNPM_FAIL browser missing/u.test(problem)),
      `expected failing error in problems, got: ${JSON.stringify(pwAnswer.problems)}`,
    );
  } finally {
    diag[Symbol.dispose]();
  }

  // Passing twin: --use-stderr keeps stderr banners out of the stdout JUnit XML copy.
  const pwPassReport = join(reportRoot, 'pw-pass.json');
  const pwPassExit = await runCommand(
    { ...pwCmd, name: 'pw-pass', args: ['--use-stderr', '--pass'] },
    pwPassReport,
    pwWorld.repository,
  );
  assert.equal(pwPassExit, 0);
  const pwPassOut = readFileSync(join(reportRoot, 'pw-pass', 'copies', '0'), 'utf8');
  assert.match(pwPassOut, /<testsuite name="pw"/u);
  assert.ok(!pwPassOut.includes('banner on stderr'), 'stderr banner must not enter stdout XML');
});

test('V1.357 accounting: distinct selections (node positionals, shards, vitest configs) stay covered or named while identical selections deduplicate', () => {
  // 1. Distinct node --test positional selections must never silently drop the second script.
  const nodeSplitFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'node-two-suites',
      scripts: {
        'test:a': 'node --test test/a.mjs',
        'test:b': 'node --test test/b.mjs',
      },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/a.mjs': 'import test from "node:test"; test("a", () => {});\n',
    'test/b.mjs': 'import test from "node:test"; test("b", () => {});\n',
  };
  const nodeSplitPlan = jsCommands({
    paths: Object.keys(nodeSplitFiles).sort(),
    read: (path) => nodeSplitFiles[path] ?? null,
  });
  if (typeof nodeSplitPlan === 'string') assert.fail(nodeSplitPlan);
  const allArgs = nodeSplitPlan.commands.map((cmd) => (cmd.args ?? []).join(' '));
  assert.ok(
    allArgs.some((args) => args.includes('test/a.mjs')),
    `expected test/a.mjs planned, got: ${JSON.stringify(allArgs)}`,
  );
  assert.ok(
    allArgs.some((args) => args.includes('test/b.mjs')),
    `expected test/b.mjs planned, got: ${JSON.stringify(allArgs)}`,
  );

  // 4. Sharded node --test scripts must never treat shard 2/2 as covered by shard 1/2.
  const shardFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'node-sharded',
      scripts: {
        test: 'node --test --test-shard=1/2',
        'test:second': 'node --test --test-shard=2/2',
      },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/a.test.mjs': 'import test from "node:test"; test("a", () => {});\n',
  };
  const shardPlan = jsCommands({
    paths: Object.keys(shardFiles).sort(),
    read: (path) => shardFiles[path] ?? null,
  });
  if (typeof shardPlan === 'string') assert.fail(shardPlan);
  const shardArgs = shardPlan.commands.map((cmd) => (cmd.args ?? []).join(' '));
  assert.ok(
    shardArgs.some((args) => args.includes('run test ') || args.includes('--test-shard=1/2')),
    `expected shard 1/2 planned, got: ${JSON.stringify(shardArgs)}`,
  );
  assert.ok(
    shardArgs.some(
      (args) => args.includes('run test:second ') || args.includes('--test-shard=2/2'),
    ),
    `expected shard 2/2 planned, got: ${JSON.stringify(shardArgs)}`,
  );

  // 5. Vitest --project shortcut must not treat the same project name under a different --config as covered.
  const vitestCfgFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'vitest-two-configs',
      scripts: {
        test: 'vitest run --project unit --config configs/node.ts',
        'test:dom': 'vitest run --project unit --config configs/dom.ts',
      },
      devDependencies: { vitest: '3.2.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'configs/node.ts': 'export default { test: { projects: [{ test: { name: "unit" } }] } };\n',
    'configs/dom.ts': 'export default { test: { projects: [{ test: { name: "unit" } }] } };\n',
    'test/a.test.ts': 'import { test } from "vitest"; test("a", () => {});\n',
  };
  const vitestCfgPlan = jsCommands({
    paths: Object.keys(vitestCfgFiles).sort(),
    read: (path) => vitestCfgFiles[path] ?? null,
  });
  if (typeof vitestCfgPlan === 'string') assert.fail(vitestCfgPlan);
  const vitestArgs = vitestCfgPlan.commands.map((cmd) => (cmd.args ?? []).join(' '));
  assert.ok(
    vitestArgs.some((args) => args.includes('test')),
    `expected root test planned, got: ${JSON.stringify(vitestArgs)}`,
  );
  assert.ok(
    vitestArgs.some((args) => args.includes('test:dom')),
    `expected test:dom under configs/dom.ts planned, got: ${JSON.stringify(vitestArgs)}`,
  );

  // 4. Valid twin: identical selection differing only by non-selecting flags (--coverage) still deduplicates.
  const dedupFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'vitest-same-selection',
      scripts: {
        test: 'vitest run',
        'test:cov': 'vitest run --coverage',
      },
      devDependencies: { vitest: '3.2.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/a.test.ts': 'import { test } from "vitest"; test("a", () => {});\n',
  };
  const dedupPlan = jsCommands({
    paths: Object.keys(dedupFiles).sort(),
    read: (path) => dedupFiles[path] ?? null,
  });
  if (typeof dedupPlan === 'string') assert.fail(dedupPlan);
  assert.equal(dedupPlan.commands.length, 1);
  assert.equal(
    dedupPlan.notRun?.some((entry) => entry.reason.includes('"test:cov"')) ?? false,
    false,
  );
});

test('V1.357 M2b twin: unit-tests-only project does not emit browser-tests note', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'luxon-like',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/date.test.js': 'test("ok", () => {});\n',
  };
  const plan = jsCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof plan === 'string') assert.fail(plan);
  assert.equal(plan.notes?.some((note) => /Playwright/u.test(note)) ?? false, false);
});

test('V1.357 T4: radashi layout with publishing deno.json explains passing the actual test command', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'radashi',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '2.1.9' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'vitest.config.ts': 'export default {};\n',
    'deno.json': JSON.stringify({
      name: '@radashi-org/radashi',
      exports: './src/mod.ts',
      publish: { include: ['src'] },
    }),
    'src/tests/array.test.ts': 'import { test } from "vitest";\n',
  };
  const plan = jsCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof plan !== 'string')
    assert.fail(`expected refusal string, got: ${JSON.stringify(plan)}`);
  assert.match(plan, /Found Deno configuration \(deno\.json\)/u);
  assert.match(plan, /publishing/u);
  assert.match(plan, /actual test command/u);
  assert.match(plan, /Deno tests/u);

  // Twin: without root deno.json, the same Radashi layout plans Vitest cleanly.
  const withoutDeno = { ...files };
  delete withoutDeno['deno.json'];
  const validPlan = jsCommands({
    paths: Object.keys(withoutDeno).sort(),
    read: (path) => withoutDeno[path] ?? null,
  });
  if (typeof validPlan === 'string') assert.fail(validPlan);
  assert.equal(validPlan.commands.length, 1);
  assert.equal(validPlan.commands[0]!.tool, 'pnpm');
  assert.deepEqual(validPlan.commands[0]!.reports, [{ files: '{reports}/vitest.xml' }]);
});

test('V1.357 T8: AVA, tap, and node --test fallback refusals mention test paths and XML adapters/wrappers', () => {
  // tap refusal (npm/ini shape)
  const tapFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'ini',
      scripts: { test: 'tap' },
      devDependencies: { tap: '21.0.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/foo.js': 'import t from "tap";\n',
  };
  const tapPlan = jsCommands({
    paths: Object.keys(tapFiles).sort(),
    read: (path) => tapFiles[path] ?? null,
  });
  if (typeof tapPlan !== 'string') assert.fail(`expected refusal, got: ${JSON.stringify(tapPlan)}`);
  assert.match(tapPlan, /has no preset for tap yet/u);
  assert.match(tapPlan, /AVA or tap/u);
  assert.match(tapPlan, /adapter or wrapper script/u);
  assert.match(tapPlan, /test paths/u);

  // AVA refusal (escape-string-regexp shape: xo && ava && tsd)
  const avaFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'escape-string-regexp',
      scripts: { test: 'xo && ava && tsd' },
      devDependencies: { ava: '6.0.0', xo: '0.60.0', tsd: '0.31.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test.js': 'import test from "ava";\n',
  };
  const avaPlan = jsCommands({
    paths: Object.keys(avaFiles).sort(),
    read: (path) => avaFiles[path] ?? null,
  });
  if (typeof avaPlan !== 'string') assert.fail(`expected refusal, got: ${JSON.stringify(avaPlan)}`);
  assert.match(avaPlan, /AVA or tap/u);
  assert.match(avaPlan, /adapter or wrapper script/u);
  assert.match(avaPlan, /test paths/u);

  // node --test refusal with lifecycle posttest hook (npm/validate-npm-package-name shape)
  const nodeFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'validate-npm-package-name',
      scripts: {
        test: 'node --test test/*.js',
        posttest: 'npm run lint',
        lint: 'node scripts/lint.js',
      },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/index.js': 'import test from "node:test";\n',
  };
  const nodePlan = jsCommands({
    paths: Object.keys(nodeFiles).sort(),
    read: (path) => nodeFiles[path] ?? null,
  });
  if (typeof nodePlan !== 'string')
    assert.fail(`expected refusal, got: ${JSON.stringify(nodePlan)}`);
  assert.match(nodePlan, /posttest/u);
  assert.match(nodePlan, /--test-reporter=junit/u);
  assert.match(nodePlan, /test paths/u);
  assert.match(nodePlan, /usual tests/u);

  // Valid twin: plain node --test without build/posttest hook plans cleanly without refusal.
  const plainNodeFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'plain-node',
      scripts: { test: 'node --test tests/unit.test.mjs' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'tests/unit.test.mjs': 'import test from "node:test";\n',
  };
  const plainNodePlan = jsCommands({
    paths: Object.keys(plainNodeFiles).sort(),
    read: (path) => plainNodeFiles[path] ?? null,
  });
  if (typeof plainNodePlan === 'string') assert.fail(plainNodePlan);
  assert.equal(plainNodePlan.commands.length, 1);
  assert.equal(plainNodePlan.commands[0]!.tool, 'node');
});
