// V1.357: Real JavaScript projects (react-hook-form, vercel/swr, moment/luxon, radashi-org/radashi).
// Tests each of the ordered mechanisms with its refusal/valid twin:
//   1. pnpm 11 verify-deps-before-run disabled in runCommand child env for pnpm tools only
//   2. TZ forwarded in stepEnvironment on POSIX and Windows (with Claim 8 ambiguity check)
//   3. Browser suites (Playwright) beside unit tests go to notRun with a finished JSON entry for
//      evidence.stack.commands; solo Playwright runs with pnpm --use-stderr
//   4. isTargetCovered and mergeConfig upgrade prove selection equality (no silent omissions)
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

test('V1.357 M2b: browser suite beside unit tests goes to notRun with finished JSON entry, while solo Playwright runs with pnpm --use-stderr', async (t) => {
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
        '@testcontainers/postgresql': '10.18.0',
      },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'scripts/jest/jest.config.js': 'module.exports = {};\n',
    'playwright.config.ts':
      "export default { webServer: { command: 'pnpm start', port: 3000 } };\n",
    'src/__tests__/useForm.test.tsx': 'test("ok", () => {});\n',
    'app/e2e/basic.spec.ts': 'import { test } from "@playwright/test";\n',
  };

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

  const extractBrowserEntry = (reason: string) => {
    const match =
      /add (\{.+?\}) to "evidence\.stack\.commands" and "PLAYWRIGHT_BROWSERS_PATH" to "evidence\.stack\.environment" in temrax\.config\.json/u.exec(
        reason,
      );
    assert.ok(match, `expected finished JSON command entry, got: ${reason}`);
    return JSON.parse(match[1]!) as {
      name: string;
      tool: string;
      args?: string[];
      cwd?: string;
      format: string;
      reports: unknown;
    };
  };

  // 1. Unit tests + Playwright + Testcontainers: initial `temrax init` writes ONLY unit tests
  //    (keeping DOCKER_HOST) and prints ONE notRun line with the finished JSON entry.
  const { world: rhfWorld, initRepo: rhfRepo } = makeGitRepo('rhf-both', mixedFiles);
  assert.equal(
    await run(['init', '--repository', rhfRepo], rhfWorld.host),
    EXIT.passed,
    rhfWorld.lines.at(-1),
  );
  const firstAnswer = JSON.parse(rhfWorld.lines.at(-1)!) as {
    notRun?: { reason: string }[];
  };
  assert.equal(firstAnswer.notRun?.length, 1, JSON.stringify(firstAnswer.notRun));
  const pwReason = firstAnswer.notRun![0]!.reason;
  assert.match(pwReason, /"e2e"/u);
  assert.ok(!pwReason.includes('temrax init '), `must not suggest a second init: ${pwReason}`);
  const pwEntry = extractBrowserEntry(pwReason);
  assert.equal(pwEntry.tool, 'pnpm');
  assert.equal(pwEntry.format, 'junit-xml');
  assert.equal(pwEntry.reports, 'stdout');
  assert.ok(pwEntry.args?.includes('--use-stderr'));

  // 2. Pasting the exact printed JSON entry into the ALREADY-WRITTEN temrax.config.json
  //    (keeping DOCKER_HOST and existing settings) passes repeat `temrax init` with both commands.
  const cfgPath = join(rhfRepo, 'temrax.config.json');
  const savedCfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as {
    schemaVersion: number;
    evidence: {
      stack: {
        adapter: string;
        commands: Record<string, unknown>[];
        environment?: string[];
      };
    };
    operation?: { merge: string };
  };
  assert.equal(savedCfg.evidence.stack.adapter, 'command');
  assert.equal(savedCfg.evidence.stack.commands.length, 1);
  assert.deepEqual(savedCfg.evidence.stack.environment, ['DOCKER_HOST']);
  savedCfg.evidence.stack.commands.push(pwEntry);
  savedCfg.evidence.stack.environment = [
    ...(savedCfg.evidence.stack.environment ?? []),
    'PLAYWRIGHT_BROWSERS_PATH',
  ];
  savedCfg.schemaVersion = 11;
  savedCfg.operation = { merge: 'owner' };
  writeFileSync(cfgPath, JSON.stringify(savedCfg, null, 2) + '\n', 'utf8');
  execFileSync(gitPath(), ['add', '-A'], { cwd: rhfRepo, stdio: 'ignore' });
  execFileSync(gitPath(), ['commit', '-m', 'Add Playwright entry'], {
    cwd: rhfRepo,
    stdio: 'ignore',
  });
  const repeatExit = await run(['init', '--repository', rhfRepo], rhfWorld.host);
  assert.equal(repeatExit, EXIT.passed, rhfWorld.lines.at(-1));
  const afterRepeat = JSON.parse(readFileSync(cfgPath, 'utf8')) as typeof savedCfg;
  assert.equal(afterRepeat.evidence.stack.commands.length, 2);
  assert.deepEqual(afterRepeat.evidence.stack.environment, [
    'DOCKER_HOST',
    'PLAYWRIGHT_BROWSERS_PATH',
  ]);
  assert.deepEqual(afterRepeat.operation, { merge: 'owner' });

  // 3. Single-package node --test (with space in filename) + Playwright: initial `temrax init`
  //    switches to command stack with ONLY the node command (never legacy adapter "node" that
  //    would run Playwright automatically), and pasting the JSON entry works cleanly.
  const nodePwFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'node-plus-pw',
      scripts: {
        test: 'node --test "test files/a.test.mjs"',
        e2e: 'playwright test',
      },
      devDependencies: { '@playwright/test': '1.61.1' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'playwright.config.ts': 'export default {};\n',
    'test files/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
    'e2e/app.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const { world: nodeWorld, initRepo: nodeRepo } = makeGitRepo('node-pw', nodePwFiles);
  assert.equal(
    await run(['init', '--repository', nodeRepo], nodeWorld.host),
    EXIT.passed,
    nodeWorld.lines.at(-1),
  );
  const nodeCfgPath = join(nodeRepo, 'temrax.config.json');
  const nodeCfg = JSON.parse(readFileSync(nodeCfgPath, 'utf8')) as {
    evidence: {
      stack: { adapter: string; commands: Record<string, unknown>[]; environment?: string[] };
    };
  };
  assert.equal(nodeCfg.evidence.stack.adapter, 'command');
  assert.equal(nodeCfg.evidence.stack.commands.length, 1);
  assert.ok(
    (nodeCfg.evidence.stack.commands[0]!['args'] as string[]).includes('test files/a.test.mjs'),
  );
  const nodeAnswer = JSON.parse(nodeWorld.lines.at(-1)!) as { notRun?: { reason: string }[] };
  assert.equal(nodeAnswer.notRun?.length, 1, JSON.stringify(nodeAnswer.notRun));
  const nodePwEntry = extractBrowserEntry(nodeAnswer.notRun![0]!.reason);
  nodeCfg.evidence.stack.commands.push(nodePwEntry);
  nodeCfg.evidence.stack.environment = ['PLAYWRIGHT_BROWSERS_PATH'];
  writeFileSync(nodeCfgPath, JSON.stringify(nodeCfg, null, 2) + '\n', 'utf8');
  execFileSync(gitPath(), ['add', '-A'], { cwd: nodeRepo, stdio: 'ignore' });
  execFileSync(gitPath(), ['commit', '-m', 'Add Playwright'], { cwd: nodeRepo, stdio: 'ignore' });
  assert.equal(
    await run(['init', '--repository', nodeRepo], nodeWorld.host),
    EXIT.passed,
    nodeWorld.lines.at(-1),
  );

  // 3b. Pre-existing v7 legacy "adapter": "node" config (even with required checks) that later
  //     adds Playwright keeps its saved config untouched and points to docs/design/test-commands.md
  //     rather than telling the owner to overwrite evidence.stack and drop existing checks.
  const { world: legacyWorld, initRepo: legacyRepo } = makeGitRepo('node-legacy-upgrade', {
    'package.json': JSON.stringify({
      name: 'legacy-node-app',
      scripts: { test: 'node --test' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
  });
  assert.equal(
    await run(['init', '--repository', legacyRepo], legacyWorld.host),
    EXIT.passed,
    legacyWorld.lines.at(-1),
  );
  const legacyCfgPath = join(legacyRepo, 'temrax.config.json');
  const initialLegacyCfg = JSON.parse(readFileSync(legacyCfgPath, 'utf8')) as {
    schemaVersion: number;
    evidence?: { stack?: Record<string, unknown> };
  };
  assert.equal(initialLegacyCfg.schemaVersion, 7);
  assert.equal(initialLegacyCfg.evidence?.stack, undefined);
  // Commit initial v7 setup, then add Playwright suite to the repo and re-run `temrax init`.
  writeFileSync(
    join(legacyRepo, 'package.json'),
    JSON.stringify({
      name: 'legacy-node-app',
      scripts: { test: 'node --test', e2e: 'playwright test' },
      devDependencies: { '@playwright/test': '1.61.1' },
    }),
    'utf8',
  );
  writeFileSync(join(legacyRepo, 'playwright.config.ts'), 'export default {};\n', 'utf8');
  mkdirSync(join(legacyRepo, 'e2e'), { recursive: true });
  writeFileSync(
    join(legacyRepo, 'e2e/app.spec.ts'),
    'import { test } from "@playwright/test";\n',
    'utf8',
  );
  execFileSync(gitPath(), ['add', '-A'], { cwd: legacyRepo, stdio: 'ignore' });
  execFileSync(gitPath(), ['commit', '-m', 'Add Playwright to legacy node repo'], {
    cwd: legacyRepo,
    stdio: 'ignore',
  });
  assert.equal(
    await run(['init', '--repository', legacyRepo], legacyWorld.host),
    EXIT.passed,
    legacyWorld.lines.at(-1),
  );
  const legacyAnswer = JSON.parse(legacyWorld.lines.at(-1)!) as { notRun?: { reason: string }[] };
  assert.equal(legacyAnswer.notRun?.length, 1, JSON.stringify(legacyAnswer.notRun));
  const legacyReason = legacyAnswer.notRun![0]!.reason;
  assert.match(legacyReason, /built-in "node" adapter.*docs\/design\/test-commands\.md/u);
  assert.ok(
    !legacyReason.includes('set "schemaVersion"'),
    `must not advise overwriting evidence.stack: ${legacyReason}`,
  );
  assert.equal(readFileSync(legacyCfgPath, 'utf8').includes('"schemaVersion": 7'), true);

  // 3c. Fresh root node --test + static playwright.config.ts + unparseable shell-syntax test:e2e
  //     must NOT retain legacy adapter "node" (which would run Playwright implicitly).
  const { world: unparseableWorld, initRepo: unparseableRepo } = makeGitRepo(
    'node-unparseable-pw',
    {
      'package.json': JSON.stringify({
        name: 'node-unparseable-pw',
        scripts: { test: 'node --test', 'test:e2e': 'pnpm dev & playwright test' },
        devDependencies: { '@playwright/test': '1.61.1' },
      }),
      'package-lock.json': '{"lockfileVersion":3}\n',
      'playwright.config.ts': 'export default {};\n',
      'test/a.test.mjs': 'import test from "node:test"; test("ok", () => {});\n',
    },
  );
  assert.equal(
    await run(['init', '--repository', unparseableRepo], unparseableWorld.host),
    EXIT.passed,
    unparseableWorld.lines.at(-1),
  );
  const unparseableCfg = JSON.parse(
    readFileSync(join(unparseableRepo, 'temrax.config.json'), 'utf8'),
  ) as { evidence: { stack: { adapter: string; commands?: unknown[] } } };
  assert.equal(unparseableCfg.evidence.stack.adapter, 'command');
  assert.equal(unparseableCfg.evidence.stack.commands?.length, 1);

  // 4. Subfolder JS project without root package.json (frontend/package.json):
  //    project.repository.folder seeds cwdPrefix so the printed JSON carries cwd: "frontend".
  const subfolderFiles: Record<string, string> = {
    'README.md': '# App\n',
    'frontend/package.json': JSON.stringify({
      name: 'frontend',
      scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.61.1' },
    }),
    'frontend/package-lock.json': '{"lockfileVersion":3}\n',
    'frontend/playwright.config.ts': 'export default {};\n',
    'frontend/src/sum.test.ts': 'import { test } from "vitest";\n',
    'frontend/e2e/home.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const { world: subWorld, initRepo: subRepo } = makeGitRepo('subfolder-pw', subfolderFiles);
  assert.equal(
    await run(['init', '--repository', subRepo], subWorld.host),
    EXIT.passed,
    subWorld.lines.at(-1),
  );
  const subAnswer = JSON.parse(subWorld.lines.at(-1)!) as {
    notRun?: { folder: string; reason: string }[];
  };
  assert.equal(subAnswer.notRun?.length, 1, JSON.stringify(subAnswer.notRun));
  assert.equal(subAnswer.notRun![0]!.folder, 'frontend');
  const subPwEntry = extractBrowserEntry(subAnswer.notRun![0]!.reason);
  assert.equal(subPwEntry.cwd, 'frontend');
  const subCfgPath = join(subRepo, 'temrax.config.json');
  const subCfg = JSON.parse(readFileSync(subCfgPath, 'utf8')) as {
    evidence: {
      stack: { adapter: string; commands: Record<string, unknown>[]; environment?: string[] };
    };
  };
  subCfg.evidence.stack.commands.push(subPwEntry);
  subCfg.evidence.stack.environment = ['PLAYWRIGHT_BROWSERS_PATH'];
  writeFileSync(subCfgPath, JSON.stringify(subCfg, null, 2) + '\n', 'utf8');
  execFileSync(gitPath(), ['add', '-A'], { cwd: subRepo, stdio: 'ignore' });
  execFileSync(gitPath(), ['commit', '-m', 'Add frontend Playwright'], {
    cwd: subRepo,
    stdio: 'ignore',
  });
  assert.equal(
    await run(['init', '--repository', subRepo], subWorld.host),
    EXIT.passed,
    subWorld.lines.at(-1),
  );

  // 4. Nested subproject adoption (root package.json without tests, Vitest + Playwright in web/):
  //    the printed JSON entry carries cwd: "web" so pasting it into root temrax.config.json works.
  const nestedFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'root-wrapper', private: true }),
    'web/package.json': JSON.stringify({
      name: 'web-app',
      scripts: { test: 'vitest run', 'test:e2e': 'playwright test' },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.61.1' },
    }),
    'web/package-lock.json': '{"lockfileVersion":3}\n',
    'web/playwright.config.ts': 'export default {};\n',
    'web/src/sum.test.ts': 'import { test } from "vitest";\n',
    'web/e2e/home.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const { world: nestedWorld, initRepo: nestedRepo } = makeGitRepo('nested-pw', nestedFiles);
  assert.equal(
    await run(['init', '--repository', nestedRepo], nestedWorld.host),
    EXIT.passed,
    nestedWorld.lines.at(-1),
  );
  const nestedAnswer = JSON.parse(nestedWorld.lines.at(-1)!) as {
    notRun?: { folder: string; reason: string }[];
  };
  assert.equal(nestedAnswer.notRun?.length, 1, JSON.stringify(nestedAnswer.notRun));
  assert.equal(nestedAnswer.notRun![0]!.folder, 'web');
  const nestedPwEntry = extractBrowserEntry(nestedAnswer.notRun![0]!.reason);
  assert.equal(nestedPwEntry.cwd, 'web');
  const nestedCfgPath = join(nestedRepo, 'temrax.config.json');
  const nestedCfg = JSON.parse(readFileSync(nestedCfgPath, 'utf8')) as {
    evidence: {
      stack: { adapter: string; commands: Record<string, unknown>[]; environment?: string[] };
    };
  };
  nestedCfg.evidence.stack.commands.push(nestedPwEntry);
  nestedCfg.evidence.stack.environment = ['PLAYWRIGHT_BROWSERS_PATH'];
  writeFileSync(nestedCfgPath, JSON.stringify(nestedCfg, null, 2) + '\n', 'utf8');
  execFileSync(gitPath(), ['add', '-A'], { cwd: nestedRepo, stdio: 'ignore' });
  execFileSync(gitPath(), ['commit', '-m', 'Add nested Playwright'], {
    cwd: nestedRepo,
    stdio: 'ignore',
  });
  assert.equal(
    await run(['init', '--repository', nestedRepo], nestedWorld.host),
    EXIT.passed,
    nestedWorld.lines.at(-1),
  );

  // 5. Solo Playwright twin (no unit suite) stays configured automatically with pnpm --use-stderr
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

  // 5. Vitest mergeConfig upgrade must require empty non-config selections (never overwrite
  //    sharded commands even when both scripts pass the same --shard=1/2 or different shards).
  for (const [label, wideShard] of [
    ['different shards', '--shard=2/2'],
    ['same shard on widened config', '--shard=1/2'],
  ] as const) {
    const mergeShardFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'vitest-merge-shards',
        scripts: {
          test: 'vitest run --config vitest.base.ts --shard=1/2',
          'test:wide': `vitest run --config vitest.wide.ts ${wideShard}`,
        },
        devDependencies: { vitest: '3.2.4' },
      }),
      'package-lock.json': '{"lockfileVersion":3}\n',
      'vitest.base.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
      'vitest.wide.ts':
        'import { mergeConfig } from "vitest/config"; import base from "./vitest.base.ts"; export default mergeConfig(base, { test: { include: ["src/**/*.test.ts", "extra/**/*.test.ts"] } });\n',
      'src/a.test.ts': 'import { test } from "vitest";\n',
      'extra/b.test.ts': 'import { test } from "vitest";\n',
    };
    const mergeShardPlan = jsCommands({
      paths: Object.keys(mergeShardFiles).sort(),
      read: (path) => mergeShardFiles[path] ?? null,
    });
    if (typeof mergeShardPlan === 'string') assert.fail(mergeShardPlan);
    assert.equal(mergeShardPlan.commands.length, 2, `${label}: ${JSON.stringify(mergeShardPlan)}`);
    assert.ok(
      mergeShardPlan.commands.some((cmd) => cmd.args?.includes('test')),
      label,
    );
    assert.ok(
      mergeShardPlan.commands.some((cmd) => cmd.args?.includes('test:wide')),
      label,
    );
  }

  // 6. Negative Vitest --project filters ("*" plus "!integration") must NOT cover --project integration.
  const negProjectFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'vitest-neg-project',
      scripts: {
        test: 'vitest run --project "*" --project "!integration"',
        'test:integration': 'vitest run --project integration',
      },
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'vitest.config.ts': 'export default {};\n',
    'src/a.test.ts': 'import { test } from "vitest";\n',
  };
  const negProjectPlan = jsCommands({
    paths: Object.keys(negProjectFiles).sort(),
    read: (path) => negProjectFiles[path] ?? null,
  });
  if (typeof negProjectPlan === 'string') assert.fail(negProjectPlan);
  assert.equal(negProjectPlan.commands.length, 2, JSON.stringify(negProjectPlan));
  assert.ok(negProjectPlan.commands.some((cmd) => cmd.args?.includes('test:integration')));

  // 7. Vitest --project matching does no glob expansion: neither "unit?" vs "unit*" nor "unit*" vs "unit-a"
  //    treats the second script as covered; only identical sets of written project names deduplicate.
  for (const [label, existingProject, candidateProject] of [
    ['glob vs glob', '"unit?"', '"unit*"'],
    ['glob vs literal', '"unit*"', 'unit-a'],
  ] as const) {
    const projectFiles: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'vitest-project-no-glob',
        scripts: {
          test: `vitest run --project ${existingProject}`,
          'test:other': `vitest run --project ${candidateProject}`,
        },
        devDependencies: { vitest: '3.2.4' },
      }),
      'package-lock.json': '{"lockfileVersion":3}\n',
      'vitest.config.ts': 'export default {};\n',
      'src/a.test.ts': 'import { test } from "vitest";\n',
    };
    const projectPlan = jsCommands({
      paths: Object.keys(projectFiles).sort(),
      read: (path) => projectFiles[path] ?? null,
    });
    if (typeof projectPlan === 'string') assert.fail(projectPlan);
    assert.equal(projectPlan.commands.length, 2, `${label}: ${JSON.stringify(projectPlan)}`);
    assert.ok(
      projectPlan.commands.some((cmd) => cmd.args?.includes('test:other')),
      label,
    );
  }

  // Valid twin: identical set of written --project names (regardless of order) still deduplicates.
  const sameProjectSetFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'vitest-same-project-set',
      scripts: {
        test: 'vitest run --project unit --project integration',
        'test:cov': 'vitest run --project integration --project unit --coverage',
      },
      devDependencies: { vitest: '3.2.4' },
    }),
    'package-lock.json': '{"lockfileVersion":3}\n',
    'vitest.config.ts': 'export default {};\n',
    'src/a.test.ts': 'import { test } from "vitest";\n',
  };
  const sameProjectSetPlan = jsCommands({
    paths: Object.keys(sameProjectSetFiles).sort(),
    read: (path) => sameProjectSetFiles[path] ?? null,
  });
  if (typeof sameProjectSetPlan === 'string') assert.fail(sameProjectSetPlan);
  assert.equal(sameProjectSetPlan.commands.length, 1, JSON.stringify(sameProjectSetPlan));
});

test('V1.357 round 1 fixes: unparseable e2e alias avoids fabricated Playwright entry and mixed nested projects exclude Playwright', () => {
  // 1. Root unit test + unparseable non-test-prefixed `e2e` script + root playwright.config.ts:
  //    must NOT fabricate a bare Playwright JSON entry alongside the unparseable `e2e` notice.
  const e2eShellFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'root-unparseable-e2e',
      scripts: {
        test: 'vitest run',
        e2e: 'pnpm dev & playwright test',
      },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.50.0' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'vitest.config.ts': 'export default {};\n',
    'playwright.config.ts': 'export default {};\n',
    'src/a.test.ts': 'import { test } from "vitest";\n',
    'e2e/app.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const e2eShellPlan = jsCommands({
    paths: Object.keys(e2eShellFiles).sort(),
    read: (path) => e2eShellFiles[path] ?? null,
  });
  if (typeof e2eShellPlan === 'string') assert.fail(e2eShellPlan);
  assert.equal(e2eShellPlan.commands.length, 1);
  assert.ok(!e2eShellPlan.environment.includes('PLAYWRIGHT_BROWSERS_PATH'));
  assert.ok(
    e2eShellPlan.notRun?.some((entry) => entry.reason.includes('"e2e"')),
    `expected honest e2e notRun, got: ${JSON.stringify(e2eShellPlan.notRun)}`,
  );
  assert.ok(
    !(e2eShellPlan.notRun ?? []).some((entry) => entry.reason.includes('evidence.stack.commands')),
    `must not fabricate bare Playwright JSON entry: ${JSON.stringify(e2eShellPlan.notRun)}`,
  );

  // Valid twin: playwright:install helper is NOT a test script, so root playwright.config.ts still emits its JSON entry.
  const installHelperFiles: Record<string, string> = {
    'package.json': JSON.stringify({
      name: 'root-playwright-install-helper',
      scripts: {
        test: 'vitest run',
        'playwright:install': 'playwright install --with-deps',
      },
      devDependencies: { vitest: '3.2.4', '@playwright/test': '1.50.0' },
    }),
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    'vitest.config.ts': 'export default {};\n',
    'playwright.config.ts': 'export default {};\n',
    'src/a.test.ts': 'import { test } from "vitest";\n',
    'e2e/app.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const installHelperPlan = jsCommands({
    paths: Object.keys(installHelperFiles).sort(),
    read: (path) => installHelperFiles[path] ?? null,
  });
  if (typeof installHelperPlan === 'string') assert.fail(installHelperPlan);
  assert.equal(installHelperPlan.commands.length, 1);
  assert.ok(
    installHelperPlan.notRun?.some(
      (entry) =>
        entry.file === 'playwright.config.ts' && entry.reason.includes('"evidence.stack.commands"'),
    ),
    `expected root playwright.config.ts JSON entry, got: ${JSON.stringify(installHelperPlan.notRun)}`,
  );

  // 2. Root without tests adopting nested `api/` (Vitest) + nested `web/` (solo Playwright):
  //    combined result keeps only unit tests in `api/` and moves `web/` Playwright to `notRun` with rebased cwd.
  const nestedMixedFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'root-container', private: true }),
    'api/package.json': JSON.stringify({
      name: 'api',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.2.4' },
    }),
    'api/package-lock.json': '{"lockfileVersion":3}\n',
    'api/vitest.config.ts': 'export default {};\n',
    'api/src/a.test.ts': 'import { test } from "vitest";\n',
    'web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.50.0' },
    }),
    'web/package-lock.json': '{"lockfileVersion":3}\n',
    'web/playwright.config.ts': 'export default {};\n',
    'web/e2e/home.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const nestedMixedPlan = jsCommands({
    paths: Object.keys(nestedMixedFiles).sort(),
    read: (path) => nestedMixedFiles[path] ?? null,
  });
  if (typeof nestedMixedPlan === 'string') assert.fail(nestedMixedPlan);
  assert.equal(nestedMixedPlan.commands.length, 1, JSON.stringify(nestedMixedPlan));
  assert.equal(nestedMixedPlan.commands[0]!.cwd, 'api');
  assert.ok(!nestedMixedPlan.environment.includes('PLAYWRIGHT_BROWSERS_PATH'));
  const webNotRun = nestedMixedPlan.notRun?.find((entry) => entry.folder === 'web');
  assert.ok(
    webNotRun,
    `expected web Playwright in notRun: ${JSON.stringify(nestedMixedPlan.notRun)}`,
  );
  assert.match(webNotRun.reason, /"cwd":"web"/u);
  assert.match(webNotRun.reason, /"evidence\.stack\.commands"/u);
  assert.match(webNotRun.reason, /PLAYWRIGHT_BROWSERS_PATH/u);

  // Subfolder twin: repository.folder = "frontend" rebases nested web Playwright cwd to "frontend/web".
  const nestedSubfolderPaths = Object.keys(nestedMixedFiles)
    .map((p) => `frontend/${p}`)
    .sort();
  const nestedSubfolderPlan = jsCommands({
    paths: Object.keys(nestedMixedFiles).sort(),
    read: (path) => nestedMixedFiles[path] ?? null,
    repository: {
      folder: 'frontend',
      paths: nestedSubfolderPaths,
      read: (path) =>
        path.startsWith('frontend/')
          ? (nestedMixedFiles[path.slice('frontend/'.length)] ?? null)
          : null,
    },
  });
  if (typeof nestedSubfolderPlan === 'string') assert.fail(nestedSubfolderPlan);
  assert.equal(nestedSubfolderPlan.commands.length, 1);
  assert.ok(!nestedSubfolderPlan.environment.includes('PLAYWRIGHT_BROWSERS_PATH'));
  const subWebNotRun = nestedSubfolderPlan.notRun?.find((entry) => entry.folder === 'web');
  assert.ok(subWebNotRun);
  assert.match(subWebNotRun.reason, /"cwd":"frontend\/web"/u);

  // Solo nested Playwright twin: root with ONLY nested `web/` Playwright stays configured automatically.
  const nestedSoloPwFiles: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'root-container', private: true }),
    'web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.50.0' },
    }),
    'web/package-lock.json': '{"lockfileVersion":3}\n',
    'web/playwright.config.ts': 'export default {};\n',
    'web/e2e/home.spec.ts': 'import { test } from "@playwright/test";\n',
  };
  const nestedSoloPwPlan = jsCommands({
    paths: Object.keys(nestedSoloPwFiles).sort(),
    read: (path) => nestedSoloPwFiles[path] ?? null,
  });
  if (typeof nestedSoloPwPlan === 'string') assert.fail(nestedSoloPwPlan);
  assert.equal(nestedSoloPwPlan.commands.length, 1);
  assert.equal(nestedSoloPwPlan.commands[0]!.cwd, 'web');
  assert.equal(nestedSoloPwPlan.commands[0]!.reports, 'stdout');
  assert.ok(nestedSoloPwPlan.environment.includes('PLAYWRIGHT_BROWSERS_PATH'));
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
  // A line for the tests alone would leave out "npm run lint".
  assert.match(nodePlan, /one command that runs all suites together/u);
  assert.doesNotMatch(nodePlan, /--test-command "/u);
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
