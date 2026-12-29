// V1.357: Real JavaScript projects (react-hook-form, vercel/swr, moment/luxon, radashi-org/radashi).
// Tests each of the five ordered mechanisms with its refusal/valid twin:
//   1. pnpm 11 verify-deps-before-run disabled in runCommand child env for pnpm tools only
//   2. TZ forwarded in stepEnvironment on POSIX and Windows (with Claim 8 ambiguity check)
//   3. Separate test:build scripts moved to notRun when unit tests exist (kept if sole test script)
//   4. pnpm Playwright uses --use-stderr (not --silent) and init prints one browser-tests note
//   5. Root deno.json refusal clarifies passing the real test command when deno.json is only for publishing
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

test('V1.357 M2a: vercel/swr layout moves test:build to notRun while keeping Jest and Playwright', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'swr',
      packageManager: 'pnpm@10.33.0',
      scripts: {
        build: 'bunchee',
        test: 'jest',
        'test:build': 'jest --config jest.config.build.js',
        'test:e2e': 'playwright test -c test/e2e/playwright.config.ts',
      },
      devDependencies: {
        jest: '30.2.0',
        '@playwright/test': '1.57.0',
      },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'jest.config.js': 'module.exports = {};\n',
    'jest.config.build.js': 'module.exports = {};\n',
    'test/e2e/playwright.config.ts':
      "export default { webServer: { command: 'pnpm dev:e2e', port: 3000 } };\n",
    'test/use-swr.test.tsx': 'test("ok", () => {});\n',
    'test/e2e/basic.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const plan = jsCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof plan === 'string') assert.fail(plan);

  assert.deepEqual(
    plan.commands.map((cmd) => cmd.name),
    ['jest', 'playwright'],
  );
  assert.ok(
    plan.notRun?.some(
      (entry) => entry.file === 'package.json' && entry.reason.includes('"test:build"'),
    ),
    `expected test:build in notRun, got: ${JSON.stringify(plan.notRun)}`,
  );
});

test('V1.357 M2a twin: test:build stays planned when it is the only test script', () => {
  const files: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'build-only-pkg',
      scripts: {
        'test:build': 'mocha build-tests/*.test.js',
      },
      devDependencies: {
        mocha: '11.0.0',
      },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'build-tests/output.test.js': 'it("ok", () => {});\n',
  };
  const plan = jsCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof plan === 'string') assert.fail(plan);
  assert.equal(plan.commands.length, 1);
  assert.ok(
    plan.commands[0]!.args?.some((arg) => arg === 'test:build' || arg.includes('build-tests')),
    `expected test:build command to stay planned when sole script, got: ${JSON.stringify(plan.commands[0])}`,
  );
  assert.equal(plan.notRun?.some((entry) => entry.reason.includes('"test:build"')) ?? false, false);
});

test('V1.357 M2b: react-hook-form layout uses pnpm --use-stderr for Playwright and prints one init browser-tests note', async (t) => {
  const files: Record<string, string> = {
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

  const plan = jsCommands({
    paths: Object.keys(files).sort(),
    read: (path) => files[path] ?? null,
  });
  if (typeof plan === 'string') assert.fail(plan);

  const pw = plan.commands.find((cmd) => cmd.name === 'playwright');
  assert.ok(pw, 'expected Playwright command to stay included by default');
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
  const pwWorld = makeWorld(t, { candidateFiles: files });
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

  const browserNote = plan.notes?.find((note) => /Browser tests.*Playwright/u.test(note));
  assert.ok(
    browserNote,
    `expected one-line browser tests note, got: ${JSON.stringify(plan.notes)}`,
  );
  assert.match(browserNote, /browsers/u);
  assert.match(browserNote, /--test-command/u);
  assert.ok(!browserNote.includes('\n'), 'browser tests note must be a single line');

  // Verify `temrax init` surfaces the browser-tests note in both terminal output and JSON notes.
  const shown: string[] = [];
  const world = makeWorld(t, {});
  const initRepo = join(world.home, 'rhf-init');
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
  const exit = await run(['init', '--repository', initRepo], {
    ...world.host,
    terminal: () => ({
      show: (text: string) => {
        shown.push(text);
      },
      ask: async () => '',
    }),
  });
  assert.equal(exit, EXIT.passed, world.lines.at(-1));
  const json = JSON.parse(world.lines.at(-1)!) as { notes?: string[] };
  assert.ok(
    json.notes?.some((note) => /Browser tests.*Playwright/u.test(note)),
    `expected browser tests note in init JSON, got: ${JSON.stringify(json.notes)}`,
  );
  assert.ok(
    shown.some((text) => /Browser tests.*Playwright/u.test(text)),
    `expected browser tests note in init terminal output, got: ${JSON.stringify(shown)}`,
  );

  // Repeated `temrax init --json` on unchanged saved commands retains the browser-tests note.
  const repeatExit = await run(['init', '--json', '--repository', initRepo], world.host);
  assert.equal(repeatExit, EXIT.passed, world.lines.at(-1));
  const repeatJson = JSON.parse(world.lines.at(-1)!) as { notes?: string[] };
  assert.ok(
    repeatJson.notes?.some((note) => /Browser tests.*Playwright/u.test(note)),
    `expected browser tests note on repeated init --json, got: ${JSON.stringify(repeatJson.notes)}`,
  );
});

test('V1.357 accounting: sole test:build under parent build, multiple build variants, and distinct node --test selections stay planned', () => {
  // 1. Dep-only Mocha + build:check calling test:build must not skip the sole test:build script.
  const parentBuildFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'parent-build-only',
      scripts: {
        build: 'tsc',
        'test:build': 'mocha checks/build.test.mjs',
        'build:check': 'npm run build && npm run test:build',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'checks/build.test.mjs': 'it("ok", () => {});\n',
  };
  const parentBuildPlan = jsCommands({
    paths: Object.keys(parentBuildFiles).sort(),
    read: (path) => parentBuildFiles[path] ?? null,
  });
  if (typeof parentBuildPlan === 'string') assert.fail(parentBuildPlan);
  assert.ok(
    parentBuildPlan.commands.some((cmd) => cmd.args?.includes('test:build')),
    `expected sole test:build planned despite build:check, got: ${JSON.stringify(parentBuildPlan.commands)}`,
  );

  // 2. Two test:build:* variants with no unit tests must both stay planned (first must not hide second).
  const multiBuildFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'multi-build-only',
      scripts: {
        'test:build:cjs': 'mocha checks/cjs.test.cjs',
        'test:build:esm': 'mocha checks/esm.test.mjs',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'checks/cjs.test.cjs': 'it("cjs", () => {});\n',
    'checks/esm.test.mjs': 'it("esm", () => {});\n',
  };
  const multiBuildPlan = jsCommands({
    paths: Object.keys(multiBuildFiles).sort(),
    read: (path) => multiBuildFiles[path] ?? null,
  });
  if (typeof multiBuildPlan === 'string') assert.fail(multiBuildPlan);
  assert.ok(
    multiBuildPlan.commands.some((cmd) => cmd.args?.includes('test:build:cjs')),
    `expected test:build:cjs planned, got: ${JSON.stringify(multiBuildPlan.commands)}`,
  );
  assert.ok(
    multiBuildPlan.commands.some((cmd) => cmd.args?.includes('test:build:esm')),
    `expected test:build:esm planned, got: ${JSON.stringify(multiBuildPlan.commands)}`,
  );

  // 3. Distinct node --test positional selections must never silently drop the second script.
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
