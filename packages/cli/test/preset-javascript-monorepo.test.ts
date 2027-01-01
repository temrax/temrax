// `temrax init` for JavaScript and TypeScript: workspaces, task runners, `&&` chains, and monorepo cases.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { commands as javascriptCommands } from '../src/presets/javascript.ts';
import {
  before,
  NPM_LOCK_V3,
  PNPM_LOCK_V9,
  project,
  YARN_CLASSIC_LOCK,
} from './support/preset-javascript.ts';
import { decideProject } from './support/setup-decision.ts';
import { command } from './support/test-command.ts';

test('V1.114 C1: nested package.json outside workspaces follows side-part rules, names notRun, skips markers and .github, and adopts wrapper subprojects', async (t) => {
  // 1. .github CI helpers without tests, bare {"type":"module"} markers, and zero-test nested folders are skipped.
  const skippedHelpers = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/app.test.ts': '',
    '.github/actions/release/package.json': JSON.stringify({
      name: 'ci-helper',
      scripts: { build: 'tsc' },
    }),
    'bridge/package.json': JSON.stringify({ type: 'commonjs' }),
    'bridge/helper.test.ts': '',
    'apps/plugins/package.json': JSON.stringify({
      private: true,
      type: 'module',
      description: 'marker only',
    }),
    'apps/plugins/plugin.test.ts': '',
    'tools/e2e-empty/package.json': JSON.stringify({
      name: 'e2e-empty',
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
  });
  const skippedRes = await skippedHelpers.init();
  assert.equal(skippedRes.exit, EXIT.passed, JSON.stringify(skippedRes.answer));
  assert.equal(skippedRes.answer.notRun, undefined);

  // 1b. A .github helper package WITH test files is named under notRun (never silently dropped).
  const githubWithTests = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/app.test.ts': '',
    '.github/actions/check/package.json': JSON.stringify({
      name: 'ci-check',
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    '.github/actions/check/check.test.js': '',
  });
  const ghRes = await githubWithTests.init();
  assert.equal(ghRes.exit, EXIT.passed, JSON.stringify(ghRes.answer));
  assert.ok(
    (ghRes.answer.notRun as { folder: string; file: string; reason: string }[]).some(
      (entry) =>
        entry.folder === '.github/actions/check' &&
        entry.file === '.github/actions/check/package.json' &&
        entry.reason.includes('--test-folder .github/actions/check'),
    ),
    JSON.stringify(ghRes.answer.notRun),
  );

  // 2. Side nested project with <= test files than main part does NOT stop init and is named in notRun
  //    with folder, file, true reason, and fitting --test-command ... --test-folder line (not Jest).
  const sideSmaller = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/a.test.ts': '',
    'src/b.test.ts': '',
    'sdks/vscode/package.json': JSON.stringify({
      name: 'vscode-ext',
      scripts: { test: 'bun test' },
    }),
    'sdks/vscode/ext.test.ts': '',
    'scripts/bridge/package.json': JSON.stringify({
      name: 'bridge',
      scripts: { start: 'node bridge.js' },
    }),
    'scripts/bridge/bridge.test.js': '',
  });
  const sideRes = await sideSmaller.init();
  assert.equal(sideRes.exit, EXIT.passed, JSON.stringify(sideRes.answer));
  const sideNotRun = sideRes.answer.notRun as {
    folder: string;
    file: string;
    reason: string;
  }[];
  assert.equal(sideNotRun.length, 2, JSON.stringify(sideNotRun));
  assert.equal(sideNotRun[0]!.folder, 'scripts/bridge');
  assert.equal(sideNotRun[0]!.file, 'scripts/bridge/package.json');
  assert.match(sideNotRun[0]!.reason, /no test script.*--test-folder scripts\/bridge/u);
  assert.doesNotMatch(sideNotRun[0]!.reason, /\bjest\b/u);
  assert.equal(sideNotRun[1]!.folder, 'sdks/vscode');
  assert.equal(sideNotRun[1]!.file, 'sdks/vscode/package.json');
  assert.match(sideNotRun[1]!.reason, /bun test.*--test-folder sdks\/vscode/u);

  // 3. Refusal twin (Rule 1 boundary): nested project with strictly MORE test files than main refuses,
  //    naming the nested folder and its own runner (not root's runner).
  const nestedLarger = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/a.test.ts': '',
    'subapp/package.json': JSON.stringify({
      name: 'subapp',
      scripts: { test: 'node --test' },
    }),
    'subapp/one.test.js': '',
    'subapp/two.test.js': '',
  });
  const largerRes = await nestedLarger.init();
  assert.equal(largerRes.exit, EXIT.refused, JSON.stringify(largerRes.answer));
  assert.match(
    String(largerRes.answer.message),
    /nested JavaScript project.*subapp.*node --test.*--test-folder subapp/u,
  );

  // 4. Rule 3 (main part first): when main test script fails, refuse speaking about main, never side folder.
  const mainFirst = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node scripts/custom-runner.mjs' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/main.test.ts': '',
    'compiler/package.json': JSON.stringify({
      name: 'compiler',
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'compiler/a.test.ts': '',
    'compiler/b.test.ts': '',
  });
  const mainRes = await mainFirst.init();
  assert.equal(mainRes.exit, EXIT.refused, JSON.stringify(mainRes.answer));
  assert.doesNotMatch(String(mainRes.answer.message), /compiler/u);
  assert.match(String(mainRes.answer.message), /launcher of your own/u);

  // 5. Root wrapper package.json with no tests + runnable nested project (langflow/firecrawl shape)
  //    adopts the nested project in its own cwd, and refuses cleanly if nested cannot be configured.
  const wrapperRepo = decideProject(t, {
    'package.json': JSON.stringify({ name: 'monolith-root', private: true }),
    'src/frontend/package.json': JSON.stringify({
      name: 'frontend',
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'src/frontend/package-lock.json': NPM_LOCK_V3,
    'src/frontend/src/app.test.ts': '',
    'tools/side/package.json': JSON.stringify({ name: 'side', scripts: { start: 'node s.js' } }),
    'tools/side/side.test.js': '',
  });
  const wrapRes = await wrapperRepo.init();
  assert.equal(wrapRes.exit, EXIT.passed, JSON.stringify(wrapRes.answer));
  assert.equal(wrapperRepo.stack().adapter, 'command');
  assert.equal(wrapperRepo.stack().commands!.length, 1);
  assert.equal(wrapperRepo.stack().commands![0]!.cwd, 'src/frontend');
  assert.equal(wrapperRepo.stack().commands![0]!.format, 'jest-json');
  assert.ok(
    (wrapRes.answer.notRun as { folder: string }[]).some((entry) => entry.folder === 'tools/side'),
  );

  // Refusal twin for root wrapper: nested subproject with unhandled script refuses naming that folder.
  const wrapperBad = decideProject(t, {
    'package.json': JSON.stringify({ name: 'monolith-root', private: true }),
    'src/frontend/package.json': JSON.stringify({
      name: 'frontend',
      scripts: { test: 'node custom.mjs' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'src/frontend/src/app.test.ts': '',
  });
  const wrapBadRes = await wrapperBad.init();
  assert.equal(wrapBadRes.exit, EXIT.refused, JSON.stringify(wrapBadRes.answer));
  assert.match(
    String(wrapBadRes.answer.message),
    /src\/frontend.*vitest run.*--test-folder src\/frontend/u,
  );

  // Refusal twin for root wrapper (career-ops shape): when root has MORE uncovered test files than
  // an adoptable nested subproject, refuse speaking about root tests instead of silently dropping both.
  const wrapperRootLarger = decideProject(t, {
    'package.json': JSON.stringify({ name: 'career-ops-shape', private: true }),
    'tests/one.test.mjs': '',
    'tests/two.test.mjs': '',
    'web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'node --test "tests/*.test.mjs"' },
    }),
    'web/tests/web.test.mjs': '',
  });
  const rootLargerRes = await wrapperRootLarger.init();
  assert.equal(rootLargerRes.exit, EXIT.refused, JSON.stringify(rootLargerRes.answer));
  assert.match(String(rootLargerRes.answer.message), /tests\/one\.test\.mjs/u);

  // 6. Nested deno.json with fewer/equal test files goes to notRun; root deno.json still refuses.
  const nestedDeno = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/a.test.ts': '',
    'src/b.test.ts': '',
    'adapters/deno/deno.json': '{ "tasks": { "test": "deno test" } }\n',
    'adapters/deno/deno.test.ts': '',
  });
  const denoRes = await nestedDeno.init();
  assert.equal(denoRes.exit, EXIT.passed, JSON.stringify(denoRes.answer));
  assert.ok(
    (denoRes.answer.notRun as { folder: string; reason: string }[]).some(
      (entry) =>
        entry.folder === 'adapters/deno' &&
        /deno test.*--test-folder adapters\/deno/u.test(entry.reason),
    ),
  );
});

test('V1.114 Round 2: C4 (prep, hops, own launchers), C8 (unused side runners), C10 (extra scripts), C9 (competing lockfiles), and svelte workspace adapter', async (t) => {
  // C4a: preparation steps before a real runner run through PM script (deepseek/Wand-Enhancer/codex shape).
  for (const [label, scripts, runner] of [
    ['tsc before jest', { test: 'tsc --noEmit && jest' }, 'jest'],
    [
      'build script hop before vitest',
      { test: 'pnpm run build:bridge && vitest run', 'build:bridge': 'node scripts/build.mjs' },
      'vitest',
    ],
    [
      'prep script hop before vitest',
      { test: 'npm run test:prepare && vitest run', 'test:prepare': 'node scripts/check.mjs' },
      'vitest',
    ],
  ] as const) {
    const prep = project(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0', jest: '30.5.2' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    const res = await prep.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(prep.stack().adapter, 'command', label);
    assert.equal(prep.stack().commands![0]!.tool, 'pnpm', label);
    assert.equal(prep.stack().commands![0]!.format, runner === 'jest' ? 'jest-json' : 'junit-xml');
  }

  // C4b: pnpm --workspace-root hop (material-ui), npm --prefix (ponytail), npm --workspaces (aspnetcore).
  const muiHop = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { 'test:unit': 'cross-env TZ=UTC vitest' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/mui-material/package.json': JSON.stringify({
      name: '@mui/material',
      scripts: { test: 'pnpm --workspace-root test:unit --project material' },
    }),
  });
  const muiRes = await muiHop.init();
  assert.equal(muiRes.exit, EXIT.passed, JSON.stringify(muiRes.answer));
  assert.equal(muiHop.stack().commands!.length, 2);
  assert.ok(muiHop.stack().commands![1]!.args!.includes('test:unit'));
  assert.ok(muiHop.stack().commands![0]!.args!.includes('./packages/mui-material'));
  assert.ok(muiHop.stack().commands![0]!.args!.includes('--run'));

  const ponytail = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test tests/*.test.js && npm test --prefix pi-extension' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/root.test.js': '',
    'pi-extension/package.json': JSON.stringify({
      name: 'pi-extension',
      scripts: { test: 'node --test ./test/*.test.js' },
    }),
    'pi-extension/test/ext.test.js': '',
  });
  const ponyRes = await ponytail.init();
  assert.equal(ponyRes.exit, EXIT.passed, JSON.stringify(ponyRes.answer));
  assert.equal(ponytail.stack().commands!.length, 2);
  assert.equal(ponytail.stack().commands![1]!.cwd, 'pi-extension');
  assert.equal(ponyRes.answer.notRun, undefined, 'covered --prefix folder is not listed in notRun');

  const npmWs = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'npm run test --workspaces --if-present' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/a/package.json': JSON.stringify({
      name: '@app/a',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/b/package.json': JSON.stringify({ name: '@app/b' }),
  });
  const npmWsRes = await npmWs.init();
  assert.equal(npmWsRes.exit, EXIT.passed, JSON.stringify(npmWsRes.answer));
  assert.equal(npmWs.stack().commands!.length, 1);
  assert.ok(npmWs.stack().commands![0]!.args!.includes('--workspace=packages/a'));

  // C4c: own launcher refusal says the exact sentence and never suggests Jest without Jest.
  for (const [label, scripts] of [
    ['node script launcher', { test: 'node scripts/test-all.mjs' }],
    ['bun script launcher', { test: 'bun scripts/test-lanes.ts' }],
    [
      'three.js run-all with lint + custom launcher',
      {
        test: 'npm-run-all lint-core test-custom',
        'lint-core': 'eslint src',
        'test-custom': 'node utils/test.mjs',
      },
    ],
  ] as const) {
    const launcher = project(t, {
      'package.json': JSON.stringify({ scripts }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const lRes = await launcher.init();
    assert.equal(lRes.exit, EXIT.refused, label);
    assert.match(
      String(lRes.answer.message),
      /`test` is a launcher of your own and Temrax cannot tell whether it writes a JUnit XML report it reads; name the test command and report path with --test-command and --test-reports \(adding a JUnit XML report option first if it does not write one\)\./u,
      label,
    );
    assert.doesNotMatch(String(lRes.answer.message), /\bjest\b/iu, label);
  }

  // C8: unsupported runner in devDependencies only refuses when reached by test; else notRun (bootstrap/vue shape).
  const bootstrap = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm-run-all lint js-test',
        lint: 'eslint .',
        'js-test': 'vitest run',
        'css-test': 'jasmine',
      },
      devDependencies: { vitest: '4.0.0', jasmine: '5.1.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'js/tests/a.test.js': '',
  });
  const bsRes = await bootstrap.init();
  assert.equal(bsRes.exit, EXIT.passed, JSON.stringify(bsRes.answer));
  assert.equal(bootstrap.stack().commands!.length, 1);
  assert.ok(
    (bsRes.answer.notRun as { reason: string }[]).some((entry) => entry.reason.includes('jasmine')),
  );
  assert.ok(
    (bsRes.answer.notRun as { reason: string }[]).some(
      (entry) => entry.reason.includes('skips check step') && entry.reason.includes('"lint"'),
    ),
    JSON.stringify(bsRes.answer.notRun),
  );

  // Refusal twin for C8: jasmine as the main test script still refuses without fake Jest advice.
  const jasmineMain = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jasmine' },
      devDependencies: { jasmine: '5.1.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const jmRes = await jasmineMain.init();
  assert.equal(jmRes.exit, EXIT.refused);
  assert.match(String(jmRes.answer.message), /no preset for jasmine/u);
  assert.doesNotMatch(String(jmRes.answer.message), /\bjest\b/iu);

  // C10: extra test:* scripts never stop a working plain test script (axios/immich shape).
  const axiosImmich = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:smoke:cjs:vitest': 'npm --prefix tests/smoke/cjs run custom',
        'test:medium:ui': 'playwright test --ui',
        'test:shell': 'vitest run || echo ok',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/a.test.ts': '',
  });
  const axRes = await axiosImmich.init();
  assert.equal(axRes.exit, EXIT.passed, JSON.stringify(axRes.answer));
  const axNotRun = (axRes.answer.notRun as { reason: string }[]).map((e) => e.reason);
  assert.ok(axNotRun.some((r) => r.includes('test:smoke:cjs:vitest')));
  assert.ok(axNotRun.some((r) => r.includes('test:shell')));
  assert.ok(
    axNotRun.some((r) => r.includes('test:medium:ui') && r.includes('interactive or debug mode')),
    `interactive :ui script named: ${JSON.stringify(axNotRun)}`,
  );
  assert.equal(axiosImmich.stack().commands!.length, 1);

  // C9: competing lockfiles choose packageManager or package-lock.json, drop legacy adapter, and name ignored lockfile.
  const coolify = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'node --test' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'bun.lock': '{ "lockfileVersion": 2 }\n',
    'tests/a.test.js': '',
  });
  const coolRes = await coolify.init();
  assert.equal(coolRes.exit, EXIT.passed, JSON.stringify(coolRes.answer));
  assert.equal(
    coolify.stack().adapter,
    'command',
    'competing lockfiles do not keep legacy node adapter',
  );
  assert.equal(coolify.stack().commands![0]!.tool, 'npm');
  assert.ok(
    (coolRes.answer.notRun as { file: string; reason: string }[]).some(
      (entry) => entry.file === 'bun.lock' && entry.reason.includes('competing lockfile'),
    ),
  );

  assert.match(coolify.shown.join('\n'), /Ignored competing lockfile "bun\.lock"/u);
  assert.doesNotMatch(coolify.shown.join('\n'), /tests .*do not run.*bun\.lock/u);

  const declaredPnpm = project(t, {
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.15.0',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const dpRes = await declaredPnpm.init();
  assert.equal(dpRes.exit, EXIT.passed, JSON.stringify(dpRes.answer));
  assert.equal(declaredPnpm.stack().commands![0]!.tool, 'pnpm');
  assert.ok(
    (dpRes.answer.notRun as { file: string }[]).some((entry) => entry.file === 'package-lock.json'),
  );

  assert.match(declaredPnpm.shown.join('\n'), /Ignored competing lockfile "package-lock\.json"/u);
  assert.doesNotMatch(declaredPnpm.shown.join('\n'), /tests .*do not run.*package-lock\.json/u);

  // svelte: pnpm-workspace.yaml monorepo does not keep legacy single-package node adapter.
  const svelteShape = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.1.11' },
    }),
    'pnpm-workspace.yaml': 'minimumReleaseAge: 2880\npackages:\n  - "packages/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/svelte/package.json': JSON.stringify({ name: 'svelte' }),
  });
  const svRes = await svelteShape.init();
  assert.equal(svRes.exit, EXIT.passed, JSON.stringify(svRes.answer));
  assert.equal(svelteShape.stack().adapter, 'command');
  // Nothing keeps it from a verification but the program itself, on a computer without it.
  assert.ok([undefined, cures.notOnPath('pnpm')].includes(svRes.answer.hint as string | undefined));

  // Follow-up from #594 reading:
  // (1) planNestedSubprojects keeps the subproject's true refusal reason in both refusal and notRun.
  const karmaNestedRefusal = project(t, {
    'package.json': JSON.stringify({ name: 'wrapper', private: true }),
    'sub/package.json': JSON.stringify({
      name: 'sub',
      scripts: { test: 'karma start' },
      devDependencies: { karma: '6.4.4' },
    }),
    'sub/a.test.js': '',
  });
  const knRefRes = await karmaNestedRefusal.init();
  assert.equal(knRefRes.exit, EXIT.refused, JSON.stringify(knRefRes.answer));
  assert.match(String(knRefRes.answer.message), /sub.*no preset for karma/u);

  const karmaNestedNotRun = project(t, {
    'package.json': JSON.stringify({ name: 'wrapper', private: true }),
    'app/package.json': JSON.stringify({
      name: 'app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'app/package-lock.json': NPM_LOCK_V3,
    'app/a.test.ts': '',
    'app/b.test.ts': '',
    'legacy/package.json': JSON.stringify({
      name: 'legacy',
      scripts: { test: 'karma start' },
      devDependencies: { karma: '6.4.4' },
    }),
    'legacy/c.test.js': '',
  });
  const knNotRunRes = await karmaNestedNotRun.init();
  assert.equal(knNotRunRes.exit, EXIT.passed, JSON.stringify(knNotRunRes.answer));
  assert.ok(
    (knNotRunRes.answer.notRun as { folder: string; reason: string }[]).some(
      (entry) => entry.folder === 'legacy' && /no preset for karma/u.test(entry.reason),
    ),
    JSON.stringify(knNotRunRes.answer.notRun),
  );

  // (3) Nested comparison excludes workspace member files already placed in notRun.
  const excludedMemberCount = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: 'core',
      scripts: { test: 'vitest run' },
    }),
    'packages/core/core.test.ts': '',
    'packages/e2e/package.json': JSON.stringify({
      name: 'e2e',
      scripts: { 'test:e2e': 'playwright test' },
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'packages/e2e/playwright.config.ts': 'export default {};\n',
    'packages/e2e/one.spec.ts': '',
    'packages/e2e/two.spec.ts': '',
    'packages/e2e/three.spec.ts': '',
    'side/package.json': JSON.stringify({
      name: 'side',
      scripts: { test: 'bun test' },
    }),
    'side/a.test.ts': '',
    'side/b.test.ts': '',
  });
  // Core has 1 covered test file (e2e's 3 are in notRun), while side has 2 > 1 -> must refuse!
  const exRes = await excludedMemberCount.init();
  assert.equal(exRes.exit, EXIT.refused, JSON.stringify(exRes.answer));
  assert.match(String(exRes.answer.message), /nested JavaScript project.*side/u);

  // N2 (23:34Z): plain "test": "vitest run" (tmagic-editor, vmux) and pnpm-workspace.yaml with
  // packages: [.] (nest-admin) always write explicit commands rather than keeping the old node adapter.
  const nestAdmin = project(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'src/app.spec.ts': '',
  });
  const naRes = await nestAdmin.init();
  assert.equal(naRes.exit, EXIT.passed, JSON.stringify(naRes.answer));
  assert.equal(nestAdmin.stack().adapter, 'command');
  assert.equal(nestAdmin.stack().commands![0]!.tool, 'pnpm');

  const nestAdminNode = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'node --test' } }),
    'pnpm-workspace.yaml': 'packages:\n  - .\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'test/a.test.js': '',
  });
  const naNodeRes = await nestAdminNode.init();
  assert.equal(naNodeRes.exit, EXIT.passed, JSON.stringify(naNodeRes.answer));
  assert.equal(nestAdminNode.stack().adapter, 'command');

  // N4 (23:34Z): searchkit shape — root `test` filters `./packages/*`, leaving out `e2e`
  // (which has its own `playwright test` script). `e2e` must NOT get a command and MUST be named under notRun.
  const searchkitShape = project(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'pnpm --filter ./packages/* test' },
      devDependencies: { jest: '30.5.2', '@playwright/test': '1.66.1' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "e2e"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/core/package.json': JSON.stringify({
      name: '@searchkit/core',
      scripts: { test: 'jest' },
    }),
    'packages/core/core.test.ts': '',
    'e2e/package.json': JSON.stringify({
      name: '@searchkit/e2e',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'e2e/playwright.config.ts': 'export default {};\n',
    'e2e/search.spec.ts': '',
  });
  const skRes = await searchkitShape.init();
  assert.equal(skRes.exit, EXIT.passed, JSON.stringify(skRes.answer));
  assert.equal(searchkitShape.stack().commands!.length, 1);
  assert.equal(searchkitShape.stack().commands![0]!.format, 'jest-json');
  assert.ok(
    (skRes.answer.notRun as { folder: string; reason: string }[]).some(
      (entry) =>
        entry.folder === 'e2e' &&
        /not selected by the root "test" script/u.test(entry.reason) &&
        entry.reason.includes('--test-folder e2e'),
    ),
    JSON.stringify(skRes.answer.notRun),
  );

  // Typical C4 shapes: pnpm --dir <dir> (devpush), bun run --filter (markdown-to-jsx), and
  // lint && unknown-runner chain (mercurius) naming the test runner rather than the lint link.
  const devpushShape = project(t, {
    'package.json': JSON.stringify({ scripts: { test: 'pnpm --dir app test' } }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'app/package.json': JSON.stringify({
      name: 'app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'app/src/app.test.ts': '',
  });
  const dpHopRes = await devpushShape.init();
  assert.equal(dpHopRes.exit, EXIT.passed, JSON.stringify(dpHopRes.answer));
  assert.equal(devpushShape.stack().commands!.length, 1);
  assert.equal(devpushShape.stack().commands![0]!.cwd, 'app');

  const bunFilterShape = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'bun run --filter lib test' },
    }),
    'bun.lock': '{ "lockfileVersion": 1 }\n',
    'packages/lib/package.json': JSON.stringify({
      name: 'lib',
      scripts: { test: 'bun test' },
    }),
    'packages/lib/index.test.ts': '',
    'packages/e2e/package.json': JSON.stringify({
      name: 'e2e',
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.66.1' },
    }),
    'packages/e2e/playwright.config.ts': 'export default {};\n',
  });
  const bfRes = await bunFilterShape.init();
  assert.equal(bfRes.exit, EXIT.passed, JSON.stringify(bfRes.answer));
  assert.equal(bunFilterShape.stack().commands!.length, 1);
  assert.equal(bunFilterShape.stack().commands![0]!.tool, 'bun');
  assert.equal(bunFilterShape.stack().commands![0]!.cwd, 'packages/lib');
  assert.ok(
    (bfRes.answer.notRun as { folder: string }[]).some((entry) => entry.folder === 'packages/e2e'),
  );

  const mercuriusShape = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        lint: 'eslint .',
        unit: 'borp "test/*.test.js"',
        test: 'npm run lint && npm run unit',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/a.test.js': '',
  });
  const mercRes = await mercuriusShape.init();
  assert.equal(mercRes.exit, EXIT.refused, JSON.stringify(mercRes.answer));
  assert.match(String(mercRes.answer.message), /npm run unit/u);
  assert.doesNotMatch(String(mercRes.answer.message), /\blint\b/iu);
  assert.doesNotMatch(String(mercRes.answer.message), /\bjest\b/iu);

  // Harness follow-ups:
  // (a) MMM-Remote-Control: pure check/lint/spelling links before unwrapped positional `node --test <globs>`
  const mmmShape = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        lint: 'eslint && prettier . --check',
        'test:spelling': 'cspell .',
        test: 'node --run lint && node --run test:spelling && node --test tests/**/*.test.js',
      },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/unit/a.test.js': '',
  });
  const mmmRes = await mmmShape.init();
  assert.equal(mmmRes.exit, EXIT.passed, JSON.stringify(mmmRes.answer));
  assert.equal(mmmShape.stack().commands![0]!.tool, 'node');
  assert.ok(mmmShape.stack().commands![0]!.args!.includes('tests/**/*.test.js'));
  const mmmCheckNotes = (mmmRes.answer.notRun as { reason: string }[]).filter((entry) =>
    entry.reason.includes('skips check'),
  );
  assert.equal(mmmCheckNotes.length, 1, 'skipped checks combined into one notRun line');
  assert.match(mmmCheckNotes[0]!.reason, /"lint", "test:spelling"/u);

  // (b) dopamine: node --experimental-vm-modules node_modules/jest/bin/jest.js recognized as Jest
  const dopamineShape = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        'test:main': 'jest -w 1',
        'test:esm': 'node --experimental-vm-modules node_modules/jest/bin/jest.js -w 1',
        test: 'npm run test:main && npm run test:esm',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const dopRes = await dopamineShape.init();
  assert.equal(dopRes.exit, EXIT.passed, JSON.stringify(dopRes.answer));
  assert.equal(dopamineShape.stack().commands!.length, 2);
  assert.ok(dopamineShape.stack().commands!.every((cmd) => cmd.format === 'jest-json'));

  // (c) vuejs/vue: root vitest script with basename positional arg (`vitest run compiler-sfc`) covers workspace member
  const vueMemberShape = project(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: {
        'ts-check': 'tsc --noEmit',
        test: 'npm run ts-check && npm run test:unit && npm run test:sfc',
        'test:unit': 'vitest run test/unit',
        'test:sfc': 'vitest run compiler-sfc',
        'test:transition': 'karma start',
      },
      devDependencies: { vitest: '4.0.0', karma: '6.4.4' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'packages/compiler-sfc/package.json': JSON.stringify({ name: '@vue/compiler-sfc' }),
    'packages/compiler-sfc/test/compile.spec.ts': '',
  });
  const vmRes = await vueMemberShape.init();
  assert.equal(vmRes.exit, EXIT.passed, JSON.stringify(vmRes.answer));
  assert.equal(vueMemberShape.stack().commands!.length, 2);
  assert.ok(
    (vmRes.answer.notRun as { reason: string }[]).some((entry) => entry.reason.includes('karma')),
  );
  assert.ok(
    (vmRes.answer.notRun as { reason: string }[]).some(
      (entry) => entry.reason.includes('skips check step') && entry.reason.includes('"ts-check"'),
    ),
    JSON.stringify(vmRes.answer.notRun),
  );

  // (d) twbs/bootstrap: npm-run-all with build steps (dist, docs-build) refuses honestly naming the build step (not own launcher).
  const bootstrapShape = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        lint: 'eslint .',
        dist: 'npm-run-all css js',
        css: 'sass scss/bootstrap.scss:dist/css/bootstrap.css',
        js: 'node build/build-plugins.mjs',
        'js-typecheck-dist': 'tsc --noEmit',
        'docs-build': 'node build/docs.mjs',
        'docs-lint': 'node build/docs-lint.mjs',
        'js-test': 'npm-run-all js-test-unit js-test-integration',
        'js-test-unit': 'vitest run --config js/tests/vitest.config.mts',
        'js-test-integration': 'rolldown --config js/tests/integration/rolldown.bundle.mjs',
        'css-test': 'jasmine',
        test: 'npm-run-all lint dist js-typecheck-dist js-test docs-build docs-lint',
      },
      devDependencies: { vitest: '4.0.0', jasmine: '5.1.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const bsRunAllRes = await bootstrapShape.init();
  assert.equal(bsRunAllRes.exit, EXIT.refused, JSON.stringify(bsRunAllRes.answer));
  assert.doesNotMatch(String(bsRunAllRes.answer.message), /launcher of your own/u);
  assert.match(String(bsRunAllRes.answer.message), /css|dist|sass/u);

  // (e) vuejs/vue: chain mixing build:types (`rimraf temp && tsc --emitDeclarationOnly`) with real vitest suites refuses naming rimraf (not own launcher).
  const vueBuildChain = project(t, {
    'package.json': JSON.stringify({
      scripts: {
        'ts-check': 'tsc --noEmit',
        build: 'node scripts/build.js',
        'build:types': 'rimraf temp && tsc --emitDeclarationOnly',
        'test:types': 'npm run build:types && tsc -p ./types/tsconfig.json',
        'test:unit': 'vitest run test/unit',
        'test:e2e': 'npm run build && vitest run test/e2e',
        test: 'npm run ts-check && npm run test:types && npm run test:unit && npm run test:e2e',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const vbRes = await vueBuildChain.init();
  assert.equal(vbRes.exit, EXIT.refused, JSON.stringify(vbRes.answer));
  assert.doesNotMatch(String(vbRes.answer.message), /launcher of your own/u);
  assert.match(String(vbRes.answer.message), /rimraf temp|build:types/u);
});

test('V1.114 Round 2 READING-602: pure-check rule (M1/M2), combined notRun (S1), hooks (S3), turbo dependsOn (S4), cycles (S5), wrapped hops (S6)', async (t) => {
  // M1: build and generation links are NEVER skipped silently.
  const m1Refusals: readonly [string, Record<string, string>, Record<string, string>, RegExp][] = [
    [
      'tsc without --noEmit before positional node --test',
      { test: 'tsc && node --test dist/**/*.test.js' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\btsc\b/u,
    ],
    [
      'npm run build before positional node --test',
      {
        build: 'esbuild src/index.ts --outdir=dist',
        test: 'npm run build && node --test dist/test/',
      },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\bbuild\b/u,
    ],
    [
      'npm run build before two test scripts',
      {
        build: 'tsc',
        'test:unit': 'vitest run unit',
        'test:e2e': 'vitest run e2e',
        test: 'npm run build && npm run test:unit && npm run test:e2e',
      },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\bbuild\b/u,
    ],
    [
      'prisma generate before two test scripts',
      {
        'db:generate': 'prisma generate',
        'test:unit': 'vitest run unit',
        'test:int': 'vitest run int',
        test: 'npm run db:generate && npm run test:unit && npm run test:int',
      },
      { 'package-lock.json': NPM_LOCK_V3 },
      /prisma generate|db:generate/u,
    ],
    [
      'run-s build test:*',
      { build: 'tsup', 'test:unit': 'vitest run', test: 'run-s build test:*' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\bbuild\b/u,
    ],
    [
      'npm-run-all build test:unit',
      { build: 'vite build', 'test:unit': 'vitest run', test: 'npm-run-all build test:unit' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\bbuild\b/u,
    ],
    [
      'run-s clean generate test:unit test:int',
      {
        clean: 'rimraf dist',
        generate: 'graphql-codegen',
        'test:unit': 'vitest run unit',
        'test:int': 'vitest run int',
        test: 'run-s clean generate test:unit test:int',
      },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\bclean\b|rimraf/u,
    ],
    [
      'yarn build (webpack) before two test scripts',
      {
        build: 'webpack',
        'test:unit': 'jest unit',
        'test:e2e': 'jest e2e',
        test: 'yarn build && yarn test:unit && yarn test:e2e',
      },
      { 'yarn.lock': YARN_CLASSIC_LOCK },
      /\bbuild\b|webpack/u,
    ],
    [
      'eslint --fix before positional node --test is not pure',
      { test: 'eslint --fix . && node --test dist/test/' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /eslint --fix/u,
    ],
    [
      'prettier --write before positional node --test is not pure',
      { test: 'prettier --write . && node --test dist/test/' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /prettier --write/u,
    ],
    [
      'tsc --noEmit --emitDeclarationOnly is not pure',
      { test: 'tsc --noEmit --emitDeclarationOnly && node --test dist/test/' },
      { 'package-lock.json': NPM_LOCK_V3 },
      /emitDeclarationOnly/u,
    ],
    [
      'pure lint script with build prelint hook is not pure',
      {
        prelint: 'tsc',
        lint: 'eslint .',
        'test:unit': 'vitest run unit',
        'test:int': 'vitest run int',
        test: 'npm run lint && npm run test:unit && npm run test:int',
      },
      { 'package-lock.json': NPM_LOCK_V3 },
      /\blint\b|\btsc\b/u,
    ],
  ];
  for (const [label, scripts, lock, pattern] of m1Refusals) {
    const repo = decideProject(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0', jest: '30.5.2' },
      }),
      ...lock,
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.refused, `${label}: ${JSON.stringify(res.answer)}`);
    assert.match(String(res.answer.message), pattern, label);
  }

  // M1 valid counterparts: single trailing runner keeps the whole script (build runs); pure checks skip + name in ONE line.
  for (const [label, scripts] of [
    [
      'npm run build && npm run test:unit',
      { build: 'tsc', 'test:unit': 'vitest run', test: 'npm run build && npm run test:unit' },
    ],
    ['npx tsc && jest', { test: 'npx tsc && jest' }],
    ['tsc && node --test (flag-only)', { test: 'tsc && node --test' }],
  ] as const) {
    const repo = decideProject(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0', jest: '30.5.2' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const res = await repo.init();
    assert.equal(res.exit, EXIT.passed, `${label}: ${JSON.stringify(res.answer)}`);
    assert.equal(repo.stack().adapter, 'command', label);
    assert.equal(repo.stack().commands![0]!.tool, 'npm', label);
    assert.ok(repo.stack().commands![0]!.args!.includes('test'), label);
  }

  const purePositional = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'eslint . && tsc --noEmit && node --test dist/**/*.test.js' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const ppRes = await purePositional.init();
  assert.equal(ppRes.exit, EXIT.passed, JSON.stringify(ppRes.answer));
  assert.equal(purePositional.stack().commands![0]!.tool, 'node');
  const ppCheckNotes = (ppRes.answer.notRun as { reason: string }[]).filter((e) =>
    e.reason.includes('skips check'),
  );
  assert.equal(ppCheckNotes.length, 1);
  assert.match(ppCheckNotes[0]!.reason, /"eslint \.", "tsc --noEmit"/u);

  // M2: never trust script name alone (run-s test:other, lint holding jest, extra test:check, test:code).
  const m2Other = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        'test:unit': 'jest -c unit.config.js',
        'test:other': 'jest -c other.config.js',
        test: 'run-s test:unit test:other',
      },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const m2OtherRes = await m2Other.init();
  assert.equal(m2OtherRes.exit, EXIT.passed, JSON.stringify(m2OtherRes.answer));
  assert.equal(m2Other.stack().commands!.length, 2);

  const m2LintJest = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        lint: 'eslint . && jest -c jest.rules.config.js',
        'test:unit': 'jest -c unit.config.js',
        test: 'run-s lint test:unit',
      },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const m2LintRes = await m2LintJest.init();
  assert.equal(m2LintRes.exit, EXIT.passed, JSON.stringify(m2LintRes.answer));
  assert.equal(m2LintJest.stack().commands!.length, 2);
  assert.ok(m2LintJest.stack().commands!.some((cmd) => cmd.args!.includes('lint')));

  const m2ExtraCheck = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:check': 'jest -c jest.check.js',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const m2ExtraRes = await m2ExtraCheck.init();
  assert.equal(m2ExtraRes.exit, EXIT.passed, JSON.stringify(m2ExtraRes.answer));
  assert.equal(m2ExtraCheck.stack().commands!.length, 2);
  assert.ok(m2ExtraCheck.stack().commands!.some((cmd) => cmd.args!.includes('test:check')));

  const m2CodeLint = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        'test:code': 'jest',
        'test:lint': 'eslint .',
        'test:fmt': 'prettier --check .',
        test: 'run-s test:code test:lint test:fmt',
      },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const m2CodeRes = await m2CodeLint.init();
  assert.equal(m2CodeRes.exit, EXIT.passed, JSON.stringify(m2CodeRes.answer));
  assert.equal(m2CodeLint.stack().commands!.length, 1);
  assert.ok(m2CodeLint.stack().commands![0]!.args!.includes('test:code'));
  const m2CheckNotes = (m2CodeRes.answer.notRun as { reason: string }[]).filter((e) =>
    e.reason.includes('skips check'),
  );
  assert.equal(m2CheckNotes.length, 1);
  assert.match(m2CheckNotes[0]!.reason, /"test:lint", "test:fmt"/u);

  // Should 3: pretest / posttest lifecycle hooks.
  const s3PretestPositional = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { pretest: 'tsc', test: 'node --test dist/test/' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s3PosRes = await s3PretestPositional.init();
  assert.equal(s3PosRes.exit, EXIT.refused, JSON.stringify(s3PosRes.answer));
  assert.match(String(s3PosRes.answer.message), /"pretest"/u);

  const s3PretestSplit = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        pretest: 'npm run build',
        build: 'esbuild src/index.ts --outdir=dist',
        'test:unit': 'vitest run unit',
        'test:int': 'vitest run int',
        test: 'npm run test:unit && npm run test:int',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s3SplitRes = await s3PretestSplit.init();
  assert.equal(s3SplitRes.exit, EXIT.refused, JSON.stringify(s3SplitRes.answer));
  assert.match(String(s3SplitRes.answer.message), /"pretest"/u);

  const s3PretestPure = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { pretest: 'eslint .', test: 'node --test dist/test/' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s3PureRes = await s3PretestPure.init();
  assert.equal(s3PureRes.exit, EXIT.passed, JSON.stringify(s3PureRes.answer));
  assert.equal(s3PretestPure.stack().adapter, 'command');
  assert.equal(s3PretestPure.stack().commands![0]!.tool, 'node');
  assert.ok(
    (s3PureRes.answer.notRun as { reason: string }[]).some(
      (entry) => entry.reason.includes('skips check') && entry.reason.includes('"pretest"'),
    ),
    JSON.stringify(s3PureRes.answer.notRun),
  );

  const s3PretestFlagOnly = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { pretest: 'tsc', test: 'node --test' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s3FlagRes = await s3PretestFlagOnly.init();
  assert.equal(s3FlagRes.exit, EXIT.passed, JSON.stringify(s3FlagRes.answer));
  assert.equal(
    s3PretestFlagOnly.stack().adapter,
    'command',
    'pretest forces npm run test instead of legacy direct node',
  );
  assert.equal(s3PretestFlagOnly.stack().commands![0]!.tool, 'npm');

  const s3PretestRunner = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { pretest: 'jest', test: 'vitest run' },
      devDependencies: { jest: '30.5.2', vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s3RunRes = await s3PretestRunner.init();
  assert.equal(s3RunRes.exit, EXIT.refused, JSON.stringify(s3RunRes.answer));
  assert.match(String(s3RunRes.answer.message), /"pretest"/u);

  // Should 4: turbo.json dependsOn adds ONE notRun note naming the dependency and build command.
  const s4Turbo = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      scripts: { build: 'turbo run build', test: 'turbo run test' },
      devDependencies: { turbo: '2.5.0', vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'turbo.json': JSON.stringify({ tasks: { test: { dependsOn: ['^build'] } } }),
    'packages/a/package.json': JSON.stringify({ name: '@app/a', scripts: { test: 'vitest run' } }),
    'packages/b/package.json': JSON.stringify({ name: '@app/b', scripts: { test: 'vitest run' } }),
  });
  const s4Res = await s4Turbo.init();
  assert.equal(s4Res.exit, EXIT.passed, JSON.stringify(s4Res.answer));
  assert.equal(s4Turbo.stack().commands!.length, 2);
  const s4Notes = (s4Res.answer.notRun as { file: string; reason: string }[]).filter(
    (entry) => entry.file === 'turbo.json',
  );
  assert.equal(s4Notes.length, 1);
  assert.match(s4Notes[0]!.reason, /\^build.*pnpm run build.*temrax deliver/u);

  // Should 5: cyclic && chain refuses cleanly instead of overflowing the call stack.
  for (const [label, scripts] of [
    [
      'chain-plus-hop cycle',
      { test: 'npm run a && npm run b', a: 'npm run b && npm run test', b: 'npm run a' },
    ],
    [
      'pure chain cycle',
      {
        test: 'npm run a && npm run b',
        a: 'npm run b && npm run test',
        b: 'npm run a && npm run test',
      },
    ],
  ] as const) {
    const s5Cycle = decideProject(t, {
      'package.json': JSON.stringify({ scripts }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const s5Res = await s5Cycle.init();
    assert.equal(s5Res.exit, EXIT.refused, `${label}: ${JSON.stringify(s5Res.answer)}`);
    assert.match(String(s5Res.answer.message), /cycles back/u, label);
  }

  // Should 6: env assignment in front of a named script hop in a && chain refuses cleanly (no double-run).
  const s6EnvHop = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        'test:unit': 'jest unit',
        'test:int': 'jest int',
        test: 'NODE_ENV=test npm run test:unit && npm run test:int',
      },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s6Res = await s6EnvHop.init();
  assert.equal(s6Res.exit, EXIT.refused, JSON.stringify(s6Res.answer));
  assert.match(String(s6Res.answer.message), /NODE_ENV=test npm run test:unit.*test:unit/u);

  // Valid counterpart for Should 6: env assignment in front of a build prep hop before one trailing runner keeps whole script.
  const s6PrepHop = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        build: 'esbuild src/index.ts --outdir=dist',
        test: 'NODE_ENV=production npm run build && vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const s6PrepRes = await s6PrepHop.init();
  assert.equal(s6PrepRes.exit, EXIT.passed, JSON.stringify(s6PrepRes.answer));
  assert.equal(s6PrepHop.stack().commands!.length, 1);
  assert.ok(s6PrepHop.stack().commands![0]!.args!.includes('test'));

  // V1.115 F5: jest --ci=false / --no-ci omits --ci so snapshot libraries do not break.
  for (const script of ['jest --ci=false', 'jest --no-ci'] as const) {
    const noCi = decideProject(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { jest: '30.5.2' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const noCiRes = await noCi.init();
    assert.equal(noCiRes.exit, EXIT.passed, `${script}: ${JSON.stringify(noCiRes.answer)}`);
    const args = noCi.stack().commands![0]!.args!;
    assert.ok(!args.includes('--ci'), `${script}: should omit --ci`);
    assert.ok(args.includes('--json'), `${script}: keeps --json`);
  }

  // V1.115 F6: jest --bail / -b refuses cleanly so red runs never lose their JSON report; --bail=false / --bail=0 pass.
  for (const script of ['jest --bail', 'jest -b', 'jest --bail=1'] as const) {
    const bail = decideProject(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { jest: '30.5.2' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const bailRes = await bail.init();
    assert.equal(bailRes.exit, EXIT.refused, `${script}: ${JSON.stringify(bailRes.answer)}`);
    assert.match(String(bailRes.answer.message), /(?:-b|--bail).*contradicts/u, script);
  }
  for (const script of ['jest --bail=false', 'jest --bail=0'] as const) {
    const noBail = decideProject(t, {
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { jest: '30.5.2' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const noBailRes = await noBail.init();
    assert.equal(noBailRes.exit, EXIT.passed, `${script}: ${JSON.stringify(noBailRes.answer)}`);
  }

  // V1.115 F7: dynamic playwright.config.* (process.env, external import, testMatch) uses explicit command adapter instead of legacy stack: "node".
  for (const [label, configText] of [
    [
      'process.env in playwright.config.ts',
      "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ retries: process.env.CI ? 2 : 0 });\n",
    ],
    [
      'external import in playwright.config.ts',
      "import path from 'node:path';\nexport default { testDir: path.join('.', 'tests') };\n",
    ],
    ['testMatch in playwright.config.ts', "export default { testMatch: '**/*.spec.ts' };\n"],
  ] as const) {
    // The first row runs the whole command: only it shows what the written file passes on.
    const decide = label.startsWith('process.env') ? project : decideProject;
    const dynPw = decide(t, {
      'package.json': JSON.stringify({
        scripts: { test: 'playwright test' },
        devDependencies: { '@playwright/test': '1.66.1' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'playwright.config.ts': configText,
    });
    const dynRes = await dynPw.init();
    assert.equal(dynRes.exit, EXIT.passed, `${label}: ${JSON.stringify(dynRes.answer)}`);
    assert.equal(dynPw.stack().adapter, 'command', label);
    assert.equal(dynPw.stack().commands![0]!.reports, 'stdout', label);
    assert.ok(dynPw.stack().environment!.includes('PLAYWRIGHT_BROWSERS_PATH'), label);
  }

  // READING-602 second look: extra test:* scripts with unknown programs or :ui/:watch/:debug/:headed names
  // without an explicit dev flag in their own command text are named under notRun, never skipped silently.
  const extraUnknown = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:integration': 'node scripts/int-tests.js',
        'test:ui': 'node scripts/ui-tests.js',
        'test:watch': 'vitest --watch',
        'test:headed': 'playwright test --headed',
        'test:debug': 'playwright test --debug',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.66.1' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const euRes = await extraUnknown.init();
  assert.equal(euRes.exit, EXIT.passed, JSON.stringify(euRes.answer));
  const euNotRun = (euRes.answer.notRun as { reason: string }[]).map((entry) => entry.reason);
  assert.ok(
    euNotRun.some(
      (r) =>
        r === 'has a separate "test:integration" script that Temrax does not run automatically',
    ),
    JSON.stringify(euNotRun),
  );
  assert.ok(
    euNotRun.some(
      (r) => r === 'has a separate "test:ui" script that Temrax does not run automatically',
    ),
    JSON.stringify(euNotRun),
  );
  assert.ok(
    euNotRun.some((r) => r.includes('"test:watch"') && r.includes('interactive or debug mode')),
    JSON.stringify(euNotRun),
  );
  assert.ok(
    euNotRun.some((r) => r.includes('"test:headed"') && r.includes('interactive or debug mode')),
    JSON.stringify(euNotRun),
  );
  assert.ok(
    euNotRun.some((r) => r.includes('"test:debug"') && r.includes('interactive or debug mode')),
    JSON.stringify(euNotRun),
  );
  assert.equal(extraUnknown.stack().commands!.length, 1);

  const extraUiShell = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:ui': 'jest -c int.config.js | tee out.txt',
      },
      devDependencies: { vitest: '4.0.0', jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const usRes = await extraUiShell.init();
  assert.equal(usRes.exit, EXIT.passed, JSON.stringify(usRes.answer));
  const usNotRun = (usRes.answer.notRun as { reason: string }[]).map((entry) => entry.reason);
  assert.ok(
    usNotRun.some((r) => r.includes('"test:ui"') && r.includes('shell syntax')),
    JSON.stringify(usNotRun),
  );
});

test('V1.109: Mocha preset (.mocharc.*, loaders, multiple spec folders, built-in vs custom reporters)', async (t) => {
  // 1. cucumber/gherkin shape: .mocharc.json with TypeScript loader (tsx) and bare mocha script.
  const gherkin = decideProject(t, {
    'javascript/package.json': JSON.stringify({
      name: '@cucumber/gherkin',
      scripts: { test: 'mocha' },
      devDependencies: { mocha: '11.0.0', tsx: '4.19.0' },
    }),
    'javascript/package-lock.json': NPM_LOCK_V3,
    'javascript/.mocharc.json': JSON.stringify({
      'node-option': ['import=tsx'],
      extension: ['ts', 'tsx'],
      recursive: true,
      timeout: 10000,
    }),
  });
  const gherkinRes = await gherkin.init();
  assert.equal(gherkinRes.exit, EXIT.passed, JSON.stringify(gherkinRes.answer));
  assert.deepEqual(gherkin.stack().commands, [
    {
      name: 'mocha',
      cwd: 'javascript',
      tool: 'npm',
      args: [
        'run',
        'test',
        '--',
        '--reporter',
        'xunit',
        '--reporter-options',
        'output={reports}/mocha.xml',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/mocha.xml' }],
    },
  ]);

  // 2. expressjs/express shape: --require loader, built-in --reporter spec, multiple spec folders,
  //    plus test-tap (covered duplicate with another built-in display reporter) and nyc test-cov.
  const express = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'express',
      scripts: {
        test: 'mocha --require test/support/env --reporter spec --check-leaks test/ test/acceptance/',
        'test-tap':
          'mocha --require test/support/env --reporter tap --check-leaks test/ test/acceptance/',
        'test-ci':
          'nyc --exclude examples --exclude test --reporter=lcovonly --reporter=text npm test',
        'test-cov': 'nyc --reporter=html mocha test/',
      },
      devDependencies: { mocha: '10.8.2', nyc: '17.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const expressRes = await express.init();
  assert.equal(expressRes.exit, EXIT.passed, JSON.stringify(expressRes.answer));
  assert.equal(express.stack().adapter, 'command');
  assert.equal(express.stack().commands!.length, 1);
  assert.deepEqual(express.stack().commands![0]!.args, [
    'run',
    'test',
    '--',
    '--reporter',
    'xunit',
    '--reporter-options',
    'output={reports}/mocha.xml',
  ]);

  // 3. TypeScript via cross-env + -r ts-node/register and config-only Mocha (root & workspace member).
  const tsLoader = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'cross-env TS_NODE_PROJECT=spec/tsconfig.json mocha -r ts-node/register "spec/**/*.spec.ts" -R dot',
      },
      devDependencies: { mocha: '11.0.0', 'ts-node': '10.9.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal((await tsLoader.init()).exit, EXIT.passed);
  assert.equal(tsLoader.stack().commands![0]!.tool, 'npm');

  const configOnly = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: '@acme/core',
      devDependencies: { mocha: '11.0.0' },
    }),
    'packages/core/.mocharc.yml': 'recursive: true\nreporter: spec\n',
  });
  const cfgRes = await configOnly.init();
  assert.equal(cfgRes.exit, EXIT.passed, JSON.stringify(cfgRes.answer));
  assert.equal(configOnly.stack().commands![0]!.cwd, 'packages/core');
  assert.deepEqual(configOnly.stack().commands![0]!.args, [
    '--no-install',
    'mocha',
    '--reporter',
    'xunit',
    '--reporter-options',
    'output={reports}/mocha-packages-core.xml',
  ]);

  // 4. Refusal twins: custom reporters, reporter-options, watch, dry-run, bare `--`, nyc main script.
  const refusals: readonly [string, Record<string, string>, RegExp][] = [
    [
      'custom CLI reporter path',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha --reporter ./reporter.cjs test/*.js' },
          devDependencies: { mocha: '11.0.0' },
        }),
      },
      /reporter.*mocha --reporter xunit/u,
    ],
    [
      'CLI --reporter-options',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha --reporter xunit --reporter-options output=junit.xml' },
          devDependencies: { mocha: '11.0.0' },
        }),
      },
      /reporter-options.*mocha --reporter xunit/u,
    ],
    [
      '.mocharc.json custom reporter',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        '.mocharc.json': JSON.stringify({ reporter: 'mochawesome' }),
      },
      /custom reporter "mochawesome".*mocha --reporter xunit/u,
    ],
    [
      '.mocharc.yml reporter-option',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        '.mocharc.yml': 'reporter: xunit\nreporter-option:\n  - output=out.xml\n',
      },
      /reporter options.*mocha --reporter xunit/u,
    ],
    [
      '.mocharc.cjs dynamic reporter and watch',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        '.mocharc.cjs': 'module.exports = { reporter: process.env.REPORTER };\n',
      },
      /custom reporter.*mocha --reporter xunit/u,
    ],
    [
      'package.json#mocha watch mode',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          mocha: { watch: true },
          devDependencies: { mocha: '11.0.0' },
        }),
      },
      /watch mode.*mocha --reporter xunit/u,
    ],
    [
      'CLI bare -- separator',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha -- test/' },
          devDependencies: { mocha: '11.0.0' },
        }),
      },
      /contradicts a single run.*mocha --reporter xunit/u,
    ],
    [
      'CLI --pass-on-failing-test-suite',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha --pass-on-failing-test-suite' },
          devDependencies: { mocha: '11.0.0' },
        }),
      },
      /contradicts a single run.*mocha --reporter xunit/u,
    ],
    [
      'nyc wrapping mocha with custom reporter still refuses',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'nyc --reporter=lcov mocha --reporter ./custom.cjs test/*.js' },
          devDependencies: { mocha: '11.0.0', nyc: '17.0.0' },
        }),
      },
      /reporter.*mocha --reporter xunit/u,
    ],
  ];
  for (const [label, files, pattern] of refusals) {
    const bad = decideProject(t, { 'package-lock.json': NPM_LOCK_V3, ...files });
    const res = await bad.init();
    assert.equal(res.exit, EXIT.refused, label);
    assert.match(String(res.answer.message), pattern, label);
  }
});

test('V1.109: pnpm regex scripts (zustand), vuejs/core test-dts + Vitest browser projects, pnpm 10+ offline flag, zero-test notCovered, and Point 6', async (t) => {
  // 2. pmndrs/zustand shape: pnpm run "/^test:.*/" with check scripts + vitest + pnpm@11.
  const zustand = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'zustand',
      packageManager: 'pnpm@11.3.0',
      scripts: {
        test: 'pnpm run "/^test:.*/"',
        'test:format': 'prettier . --list-different',
        'test:types': 'tsc --noEmit',
        'test:lint': 'eslint .',
        'test:spec': 'vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const zuRes = await zustand.init();
  assert.equal(zuRes.exit, EXIT.passed, JSON.stringify(zuRes.answer));
  assert.equal(zustand.stack().adapter, 'command');
  assert.deepEqual(zustand.stack().commands, [
    {
      name: 'javascript-test-spec',
      tool: 'pnpm',
      args: [
        '--config.manage-package-manager-versions=false',
        '--config.verify-deps-before-run=false',
        'run',
        'test:spec',
        '--reporter=junit',
        '--outputFile={reports}/javascript-test-spec.xml',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/javascript-test-spec.xml' }],
    },
  ]);

  // Refusal twin: regex matching no test script or matching an unknown runner still refuses.
  for (const [label, scripts] of [
    ['regex matching only checks', { test: 'pnpm run "/^test:.*/"', 'test:lint': 'eslint .' }],
    ['regex matching unknown runner', { test: 'pnpm run "/^test:.*/"', 'test:foo': 'custom-tool' }],
    ['regex matching nothing', { test: 'pnpm run "/^spec:.*/"', 'test:unit': 'vitest run' }],
  ] as const) {
    const bad = decideProject(t, {
      'package.json': JSON.stringify({ scripts, devDependencies: { vitest: '4.0.0' } }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    assert.equal((await bad.init()).exit, EXIT.refused, label);
  }

  // 3. vuejs/core shape: test-dts build+typecheck -> notRun, test-e2e browser -> notRun,
  //    test-unit --project unit* selected over bare test: vitest, test-coverage covered, pnpm@12 flag.
  const vue = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'vue-core',
      packageManager: 'pnpm@12.29.0',
      scripts: {
        'build-dts': 'tsc -p tsconfig.build.json --noCheck && rollup -c rollup.dts.config.js',
        test: 'vitest',
        'test-unit': 'vitest --project unit*',
        'test-e2e':
          'node scripts/build.js vue -f global -d && vitest --project e2e --project e2e-browser',
        'test-dts': 'run-s build-dts test-dts-only',
        'test-dts-only': 'tsc -p dts-test/tsconfig.json',
        'test-coverage': 'vitest run --project unit* --coverage',
      },
      devDependencies: { vitest: '4.0.0', '@vitest/browser-playwright': '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': `export default {
      test: {
        projects: [
          { test: { name: 'unit' } },
          { test: { name: 'e2e' } },
          { test: { name: 'e2e-browser', browser: { enabled: true } } },
        ],
      },
    };\n`,
  });
  const vueRes = await vue.init();
  assert.equal(vueRes.exit, EXIT.passed, JSON.stringify(vueRes.answer));
  assert.deepEqual(vue.stack().commands!.map(scriptKeyOfCommand), ['test-unit', 'test-coverage']);
  assert.deepEqual(vue.stack().commands![0]!.args, [
    '--config.manage-package-manager-versions=false',
    '--config.verify-deps-before-run=false',
    'run',
    'test-unit',
    '--run',
    '--reporter=junit',
    '--outputFile={reports}/vitest-test-unit.xml',
  ]);
  const vueNotRun = (vueRes.answer.notRun as { reason: string }[]).map((entry) => entry.reason);
  assert.ok(
    vueNotRun.some((r) => r.includes('runs type or build checks') && r.includes('"test-dts"')),
    JSON.stringify(vueNotRun),
  );
  assert.ok(
    vueNotRun.some((r) => r.includes('runs type or build checks') && r.includes('"test-dts-only"')),
    JSON.stringify(vueNotRun),
  );
  assert.ok(
    vueNotRun.some((r) => r.includes('"test-e2e"')),
    JSON.stringify(vueNotRun),
  );

  // Browser project in vitest.config.ts WITHOUT a test-unit script appends --project <unit>.
  const vueNoUnitScript = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': `export default {
      test: {
        projects: [
          { test: { name: 'node' } },
          { test: { name: 'browser', browser: { enabled: true } } },
        ],
      },
    };\n`,
  });
  const noUnitRes = await vueNoUnitScript.init();
  assert.equal(noUnitRes.exit, EXIT.passed, JSON.stringify(noUnitRes.answer));
  assert.ok(vueNoUnitScript.stack().commands![0]!.args!.includes('--project'));
  assert.ok(vueNoUnitScript.stack().commands![0]!.args!.includes('node'));
  assert.ok(
    (noUnitRes.answer.notRun as { file: string; reason: string }[]).some(
      (entry) => entry.file === 'vitest.config.ts' && entry.reason.includes('browser'),
    ),
  );

  // Refusal twin: test-dts build step as the MAIN test script still refuses.
  const mainDts = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        'build-dts': 'tsc --noCheck && rollup -c',
        test: 'run-s build-dts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.equal((await mainDts.init()).exit, EXIT.refused);

  // 4. packageManager pnpm 10+ offline flag vs pnpm 9 unchanged.
  const memos = decideProject(t, {
    'go.mod': 'module example.com/memos\ngo 1.24\n',
    'store/store_test.go': 'package store\nimport "testing"\nfunc TestStore(t *testing.T) {}\n',
    'web/package.json': JSON.stringify({
      name: 'memos-web',
      packageManager: 'pnpm@11.0.1',
      scripts: {
        test: 'vitest run',
        'test:offline': 'vite build && playwright test --config tests/offline/playwright.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'web/pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const memosRes = await memos.init();
  assert.equal(memosRes.exit, EXIT.passed, JSON.stringify(memosRes.answer));
  const memosJs = memos.stack().commands!.find((cmd) => cmd.cwd === 'web');
  assert.ok(memosJs);
  assert.equal(memosJs.args![0], '--config.manage-package-manager-versions=false');
  assert.equal(memosJs.args![1], '--config.verify-deps-before-run=false');
  assert.equal(
    memos.stack().commands!.filter((cmd) => cmd.cwd === 'web').length,
    1,
    'no bogus rootless playwright command emitted when only test:offline exists',
  );

  const pnpm9 = decideProject(t, {
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.15.0',
      scripts: { test: 'node --test' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const pnpm9Res = await pnpm9.init();
  assert.equal(pnpm9Res.exit, EXIT.passed);
  assert.equal(pnpm9Res.answer.stack, 'node', 'pnpm 9 keeps legacy Node adapter');

  // 5. JavaScript folder without tests is listed under notCovered instead of silently omitted.
  const kavita = project(t, {
    'go.mod': 'module example.com/api\ngo 1.24\n',
    'api_test.go': 'package api\nimport "testing"\nfunc TestApi(t *testing.T) {}\n',
    'UI/Web/package.json': JSON.stringify({ name: 'web-ui', scripts: { build: 'ng build' } }),
  });
  const kavRes = await kavita.init();
  assert.equal(kavRes.exit, EXIT.passed, JSON.stringify(kavRes.answer));
  assert.deepEqual(kavRes.answer.notCovered, [{ technology: 'JavaScript', folder: 'UI/Web' }]);

  // More JS tests than Go tests: a missing JS runner must still refuse.
  const kavBad = decideProject(t, {
    'go.mod': 'module example.com/api\ngo 1.24\n',
    'api_test.go': 'package api\nimport "testing"\nfunc TestApi(t *testing.T) {}\n',
    'UI/Web/package.json': JSON.stringify({ name: 'web-ui', scripts: { build: 'ng build' } }),
    'UI/Web/src/app.spec.ts': 'export {};\n',
    'UI/Web/src/view.spec.ts': 'export {};\n',
  });
  assert.equal((await kavBad.init()).exit, EXIT.refused);

  // 6. vp test run, bun run --filter, and test:*-only packages.
  const vpProj = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'vp test run' },
      devDependencies: { 'vite-plus': '0.1.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const vpRes = await vpProj.init();
  assert.equal(vpRes.exit, EXIT.passed, JSON.stringify(vpRes.answer));
  assert.deepEqual(vpProj.stack().commands![0]!.args, [
    'run',
    'test',
    '--reporter=junit',
    '--outputFile={reports}/vitest.xml',
  ]);

  const bunFilter = decideProject(t, {
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'bun run --filter @acme/web test' },
    }),
    'bun.lock': '{ "lockfileVersion": 2 }\n',
    'packages/web/package.json': JSON.stringify({
      name: '@acme/web',
      scripts: { test: 'bun test' },
    }),
    'packages/docs/package.json': JSON.stringify({ name: '@acme/docs' }),
  });
  const bunRes = await bunFilter.init();
  assert.equal(bunRes.exit, EXIT.passed, JSON.stringify(bunRes.answer));
  assert.deepEqual(bunFilter.stack().commands, [
    {
      name: 'bun-packages-web',
      tool: 'bun',
      cwd: 'packages/web',
      args: [
        'run',
        'test',
        '--reporter=junit',
        '--reporter-outfile={reports}/bun-packages-web.xml',
      ],
      format: 'junit-xml',
      reports: [{ files: '{reports}/bun-packages-web.xml' }],
    },
  ]);

  const testStarOnly = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        'test:e2e': 'cypress run',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '4.0.0', cypress: '15.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const starRes = await testStarOnly.init();
  assert.equal(starRes.exit, EXIT.passed, JSON.stringify(starRes.answer));
  assert.deepEqual(testStarOnly.stack().commands!.map(scriptKeyOfCommand), [null, 'test:unit']);
  assert.deepEqual(starRes.answer.notRun, [
    {
      technology: 'JavaScript',
      folder: '.',
      file: 'package.json',
      reason: 'runs cypress in its separate "test:e2e" script, not in "test"',
    },
  ]);

  const nodeStarOnly = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { 'test:unit': 'node --test "test/*.test.mjs"' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const nodeStarRes = await nodeStarOnly.init();
  assert.equal(nodeStarRes.exit, EXIT.passed, JSON.stringify(nodeStarRes.answer));
  assert.equal(nodeStarOnly.stack().commands![0]!.tool, 'node');
  assert.ok(nodeStarOnly.stack().commands![0]!.args!.includes('test/*.test.mjs'));

  // Separate Playwright test:* script with --config (even with webServer) runs as on main,
  // while build && playwright test stays in notRun.
  const pwWebServer = decideProject(t, {
    'package.json': JSON.stringify({
      packageManager: 'pnpm@10.33.0',
      scripts: {
        test: 'vp test run',
        'test:drawings': 'playwright test --config tests/browser/playwright.config.ts',
      },
      devDependencies: { 'vite-plus': '0.1.0', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'tests/browser/playwright.config.ts':
      'export default { webServer: { command: "pnpm exec vite", url: "http://localhost:3074" } };\n',
  });
  const pwWebServerRes = await pwWebServer.init();
  assert.equal(pwWebServerRes.exit, EXIT.passed, JSON.stringify(pwWebServerRes.answer));
  assert.equal(pwWebServer.stack().commands!.length, 1);
  assert.ok(
    pwWebServerRes.answer.notRun?.some(
      (e: { reason: string }) =>
        e.reason.includes('"test:drawings"') &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(pwWebServerRes.answer.notRun),
  );

  const pwNoServer = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:drawings': 'playwright test --config tests/browser/playwright.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'tests/browser/playwright.config.ts': 'export default { testDir: "." };\n',
  });
  const pwNoServerRes = await pwNoServer.init();
  assert.equal(pwNoServerRes.exit, EXIT.passed, JSON.stringify(pwNoServerRes.answer));
  assert.equal(pwNoServer.stack().commands!.length, 1);
  assert.ok(
    pwNoServerRes.answer.notRun?.some(
      (e: { reason: string }) =>
        e.reason.includes('"test:drawings"') &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(pwNoServerRes.answer.notRun),
  );

  // V1.109 + READING-602: pnpm regex skips pure checks visibly in one notRun line and refuses matched build scripts.
  const regexPure = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm run "/^test:.*/"',
        'test:spec': 'vitest run',
        'test:types': 'tsc --noEmit',
        'test:lint': 'eslint .',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const regexPureRes = await regexPure.init();
  assert.equal(regexPureRes.exit, EXIT.passed, JSON.stringify(regexPureRes.answer));
  assert.equal(regexPure.stack().commands!.length, 1);
  const regexNotes = (regexPureRes.answer.notRun as { reason: string }[]).filter((e) =>
    e.reason.includes('skips check'),
  );
  assert.equal(regexNotes.length, 1, JSON.stringify(regexPureRes.answer.notRun));
  assert.match(regexNotes[0]!.reason, /"test:lint", "test:types"/u);

  const regexBuild = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm run "/^test:.*/"',
        'test:spec': 'vitest run',
        'test:build': 'tsc',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const regexBuildRes = await regexBuild.init();
  assert.equal(regexBuildRes.exit, EXIT.refused, JSON.stringify(regexBuildRes.answer));
  assert.match(String(regexBuildRes.answer.message), /\btsc\b|test:build/u);

  // V1.109 + READING-602 item 4: Jest appends --bail=0 (closing jest.config.* and package.json#jest bail).
  const jestBailCfg = decideProject(t, {
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      jest: { bail: true },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const jbcRes = await jestBailCfg.init();
  assert.equal(jbcRes.exit, EXIT.passed, JSON.stringify(jbcRes.answer));
  assert.ok(jestBailCfg.stack().commands![0]!.args!.includes('--bail=0'));

  // V1.109 + READING-602 item 4: workspace build task before workspace test task names the build under notRun.
  for (const [label, rootTest, buildCmd] of [
    ['turbo build && test', 'turbo run build && turbo run test', 'turbo run build'],
    ['pnpm -r build && test', 'pnpm -r build && pnpm -r test', 'pnpm -r build'],
  ] as const) {
    const wsBuildTest = decideProject(t, {
      'package.json': JSON.stringify({
        private: true,
        scripts: { test: rootTest },
      }),
      'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
      'pnpm-lock.yaml': PNPM_LOCK_V9,
      'packages/a/package.json': JSON.stringify({
        name: '@ws/a',
        scripts: { build: 'tsc', test: 'vitest run' },
        devDependencies: { vitest: '4.0.0' },
      }),
      'packages/b/package.json': JSON.stringify({
        name: '@ws/b',
        scripts: { build: 'tsc', test: 'vitest run' },
        devDependencies: { vitest: '4.0.0' },
      }),
    });
    const wbtRes = await wsBuildTest.init();
    assert.equal(wbtRes.exit, EXIT.passed, `${label}: ${JSON.stringify(wbtRes.answer)}`);
    assert.equal(wsBuildTest.stack().commands!.length, 2, label);
    assert.ok(
      wsBuildTest.stack().commands!.every((cmd) => cmd.args!.includes('--filter')),
      label,
    );
    assert.ok(
      (wbtRes.answer.notRun as { reason: string }[]).some(
        (entry) =>
          entry.reason.includes(buildCmd) && entry.reason.includes('before temrax deliver'),
      ),
      `${label}: ${JSON.stringify(wbtRes.answer.notRun)}`,
    );
  }

  // V1.109 silent-gap guard: an own test launcher in front of a trailing runner (vscode-peacock / riteway) refuses.
  for (const [label, scripts] of [
    [
      'vscode-peacock just-test launcher before vitest',
      {
        'test-compile': 'tsc -p ./',
        'just-test': 'node ./out/test/runTest.js',
        'test:unit': 'vitest run',
        test: 'npm run test-compile && npm run just-test && npm run test:unit',
      },
    ],
    [
      'riteway node source/test.js before vitest',
      {
        test: 'node source/test.js && vitest run',
      },
    ],
  ] as const) {
    const launcherPrep = decideProject(t, {
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '4.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    const lpRes = await launcherPrep.init();
    assert.equal(lpRes.exit, EXIT.refused, `${label}: ${JSON.stringify(lpRes.answer)}`);
  }
});

function planPure(files: Record<string, string>) {
  const paths = Object.keys(files).sort();
  return javascriptCommands({
    paths,
    read: (file) => files[file] ?? null,
  });
}

function argsOf(cmd: { readonly args?: readonly string[] }): readonly string[] {
  return cmd.args ?? [];
}

function scriptKeyOfCommand(cmd: {
  readonly tool: string;
  readonly args?: readonly string[];
}): string | null {
  const args = argsOf(cmd);
  const runIdx = args.indexOf('run');
  if (
    runIdx >= 0 &&
    (cmd.tool === 'npm' || cmd.tool === 'pnpm' || cmd.tool === 'yarn' || cmd.tool === 'bun')
  ) {
    return args[runIdx + 1] ?? null;
  }
  return null;
}

test('READING-613: fixed cases for M1–M4, Shoulds 1–5/7–9, and end-of-preset test account', () => {
  // M1: second script of same runner with different positional paths / scope never vanishes.
  for (const [label, files, expectedScripts] of [
    [
      'Mocha unit + integration',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'mocha test/unit',
            'test:integration': 'mocha test/integration --timeout 10000',
          },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      ['test', 'test:integration'],
    ],
    [
      'Mocha unit + e2e',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha test/unit', 'test:e2e': 'mocha test/e2e' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      ['test', 'test:e2e'],
    ],
    [
      'Mocha unit + e2e inside workspace member',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        'packages/api/package.json': JSON.stringify({
          name: '@acme/api',
          scripts: { test: 'mocha test/unit', 'test:e2e': 'mocha test/e2e' },
        }),
      },
      ['test', 'test:e2e'],
    ],
    [
      'Mocha test -> test:unit + test:all superset',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'npm run test:unit',
            'test:unit': 'mocha test/unit',
            'test:all': 'mocha test/unit test/integration',
          },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      ['test:unit', 'test:all'],
    ],
    [
      'Jest scoped root + integration',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'jest src/unit', 'test:integration': 'jest src/int' },
          devDependencies: { jest: '30.5.2' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      ['test', 'test:integration'],
    ],
    [
      'Vitest scoped root + integration',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'vitest run src/unit', 'test:integration': 'vitest run src/int' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
      ['test', 'test:integration'],
    ],
  ] as const) {
    const res = planPure(files);
    assert.equal(typeof res, 'object', `${label}: ${String(res)}`);
    assert.ok(typeof res !== 'string');
    const keys = res.commands.map(scriptKeyOfCommand).sort();
    assert.deepEqual(keys, [...expectedScripts].sort(), label);
  }

  // M2: packages with only test:* scripts keep whole-suite Jest/Vitest (like main) and run all Mocha scripts.
  const m2Jest = planPure({
    'package.json': JSON.stringify({
      scripts: { 'test:client': 'jest client', 'test:server': 'jest server' },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m2Jest !== 'string', String(m2Jest));
  assert.equal(m2Jest.commands.length, 1);
  assert.equal(m2Jest.commands[0]!.tool, 'npx');
  assert.ok(argsOf(m2Jest.commands[0]!).includes('jest'));

  const m2Vitest = planPure({
    'package.json': JSON.stringify({
      scripts: { 'test:unit': 'vitest run src', 'test:integration': 'vitest run integration' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m2Vitest !== 'string', String(m2Vitest));
  assert.deepEqual(m2Vitest.commands.map(scriptKeyOfCommand), [
    null,
    'test:integration',
    'test:unit',
  ]);
  assert.equal(m2Vitest.commands[0]!.tool, 'npx');
  assert.ok(argsOf(m2Vitest.commands[0]!).includes('vitest'));

  const m2MochaRoot = planPure({
    'package.json': JSON.stringify({
      scripts: { 'test:unit': 'mocha test/unit', 'test:e2e': 'mocha test/e2e' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m2MochaRoot !== 'string', String(m2MochaRoot));
  assert.deepEqual(m2MochaRoot.commands.map(scriptKeyOfCommand).sort(), ['test:e2e', 'test:unit']);

  const m2MochaMember = planPure({
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/api/package.json': JSON.stringify({
      name: '@acme/api',
      scripts: { 'test:unit': 'mocha test/unit', 'test:int': 'mocha test/int' },
    }),
  });
  assert.ok(typeof m2MochaMember !== 'string', String(m2MochaMember));
  assert.deepEqual(m2MochaMember.commands.map(scriptKeyOfCommand).sort(), [
    'test:int',
    'test:unit',
  ]);

  // M3: Vitest projects — never select --project from partial/unreadable config, never drop unit projects.
  const m3ExtraUnit = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:unit': 'vitest run --project unit' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': `export default { test: { projects: [
      { test: { name: 'unit' } },
      { test: { name: 'integration' } },
      { test: { name: 'browser', browser: { enabled: true } } },
    ] } };\n`,
  });
  assert.ok(typeof m3ExtraUnit !== 'string', String(m3ExtraUnit));
  const m3ExtraMain = m3ExtraUnit.commands.find((c) => scriptKeyOfCommand(c) === 'test');
  assert.ok(m3ExtraMain, JSON.stringify(m3ExtraUnit.commands));
  assert.ok(argsOf(m3ExtraMain).includes('unit') && argsOf(m3ExtraMain).includes('integration'));
  assert.ok(m3ExtraUnit.notRun?.some((e) => e.reason.includes('browser')));

  for (const [label, config] of [
    [
      'glob entry alongside inline objects',
      `export default { test: { projects: ['packages/*', { test: { name: 'unit' } }, { test: { name: 'browser', browser: { enabled: true } } }] } };\n`,
    ],
    [
      'unnamed project entry',
      `export default { test: { projects: [{ test: { environment: 'node' } }, { test: { name: 'browser', browser: { enabled: true } } }] } };\n`,
    ],
    [
      'object name { label: "unit" }',
      `export default { test: { projects: [{ test: { name: { label: 'unit' } } }, { test: { name: 'browser', browser: { enabled: true } } }] } };\n`,
    ],
    [
      'variable entry unitProject',
      `export default { test: { projects: [unitProject, { test: { name: 'browser', browser: { enabled: true } } }] } };\n`,
    ],
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '4.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'vitest.config.ts': config,
    });
    assert.ok(typeof res !== 'string', `${label}: ${String(res)}`);
    assert.ok(
      !argsOf(res.commands[0]!).includes('--project'),
      `${label}: should not inject --project`,
    );
  }

  // M3: e2e project omitted alongside browser must BOTH be named; plugins alias({ name: 'shim' }) ignored;
  // browser: { enabled: false } with coverage: { enabled: true } stays a unit project.
  const m3Accurate = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': `export default { test: { projects: [
      { plugins: [alias({ name: 'shim' })], test: { name: 'unit', browser: { enabled: false }, coverage: { enabled: true } } },
      { test: { name: 'e2e' } },
      { test: { name: 'browser', browser: { enabled: true } } },
    ] } };\n`,
  });
  assert.ok(typeof m3Accurate !== 'string', String(m3Accurate));
  assert.ok(argsOf(m3Accurate.commands[0]!).includes('unit'));
  assert.ok(!argsOf(m3Accurate.commands[0]!).includes('shim'));
  const m3Notes = (m3Accurate.notRun ?? []).map((e) => e.reason).join('\n');
  assert.ok(m3Notes.includes('e2e') && m3Notes.includes('browser'), m3Notes);

  // M3 accountForTests: root test with explicit --project unit names unrun integration project.
  const m3ExplicitProj = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run --project unit' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': `export default { test: { projects: [
      { test: { name: 'unit' } },
      { test: { name: 'integration' } },
    ] } };\n`,
  });
  assert.ok(typeof m3ExplicitProj !== 'string', String(m3ExplicitProj));
  assert.ok(m3ExplicitProj.notRun?.some((e) => e.reason.includes('integration')));

  // M4: c8/nyc non-equivalent scripts and declared-but-unrun Mocha are never silent.
  const m4C8Node = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest', 'test:ci': 'c8 node test/run-integration.js' },
      devDependencies: { jest: '30.5.2', c8: '10.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m4C8Node !== 'string', String(m4C8Node));
  assert.ok(m4C8Node.notRun?.some((e) => e.reason.includes('"test:ci"')));

  const m4NycJestCfg = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest', 'test:ci': 'nyc jest -c jest.ci.config.js' },
      devDependencies: { jest: '30.5.2', nyc: '17.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m4NycJestCfg !== 'string', String(m4NycJestCfg));
  assert.deepEqual(m4NycJestCfg.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:ci']);

  const m4NycMocha = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'mocha test/unit', 'test:ci': 'nyc mocha test/unit test/integration' },
      devDependencies: { mocha: '11.0.0', nyc: '17.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m4NycMocha !== 'string', String(m4NycMocha));
  assert.deepEqual(m4NycMocha.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:ci']);

  const m4DeclaredMocha = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', e2e: 'mocha e2e/**/*.js' },
      devDependencies: { vitest: '4.0.0', mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof m4DeclaredMocha !== 'string', String(m4DeclaredMocha));
  assert.ok(m4DeclaredMocha.notRun?.some((e) => e.reason.includes('"e2e"')));
  assert.ok(
    m4DeclaredMocha.notRun?.some((e) =>
      e.reason.includes('declares mocha, but no test script that Temrax runs starts it'),
    ),
  );

  // Should 1a: Vitest test:e2e with config runs as command (as on main); with build step goes to notRun.
  const s1VitestE2e = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:e2e': 'vitest run --config vitest.e2e.config.ts' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof s1VitestE2e !== 'string', String(s1VitestE2e));
  assert.deepEqual(s1VitestE2e.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:e2e']);

  const s1VitestBuildE2e = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:e2e': 'vite build && vitest run --config vitest.e2e.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof s1VitestBuildE2e !== 'string', String(s1VitestBuildE2e));
  assert.equal(s1VitestBuildE2e.commands.length, 1);
  assert.ok(s1VitestBuildE2e.notRun?.some((e) => e.reason.includes('"test:e2e"')));

  // Should 2: root .mocharc.json shared by members emits only the member command, no root npx mocha.
  const s2RootMocharc = planPure({
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ recursive: true }),
    'packages/a/package.json': JSON.stringify({
      name: '@acme/a',
      scripts: { test: 'mocha' },
    }),
  });
  assert.ok(typeof s2RootMocharc !== 'string', String(s2RootMocharc));
  assert.equal(s2RootMocharc.commands.length, 1);
  assert.ok(argsOf(s2RootMocharc.commands[0]!).includes('--workspace=packages/a'));

  // Should 3 + Should 9: Mocha extends, spread/require/import, quoted YAML keys, ancestor .mocharc.*, YAML list reporter.
  for (const [label, files, pattern] of [
    [
      '.mocharc.json extends',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.json': JSON.stringify({ extends: './base.json' }),
      },
      /extends/u,
    ],
    [
      '.mocharc.cjs spread + require',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.cjs': 'module.exports = { ...require("./base") };\n',
      },
      /loads or spreads/u,
    ],
    [
      '.mocharc.mjs import',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.mjs': 'import base from "./base.mjs";\nexport default base;\n',
      },
      /loads or spreads/u,
    ],
    [
      '.mocharc.yml quoted watch key',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.yml': '"watch": true\n',
      },
      /watch mode/u,
    ],
    [
      'workspace member inheriting ancestor root .mocharc.json with watch',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.json': JSON.stringify({ watch: true }),
        'packages/a/package.json': JSON.stringify({
          name: '@acme/a',
          scripts: { test: 'mocha' },
        }),
      },
      /watch mode/u,
    ],
    [
      '.mocharc.yml list reporter wording (Should 9)',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'mocha' },
          devDependencies: { mocha: '11.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
        '.mocharc.yml': 'reporter:\n  - spec\n',
      },
      /list or non-string value/u,
    ],
  ] as const) {
    const res = planPure(files);
    assert.equal(typeof res, 'string', `${label}: expected refusal`);
    assert.match(String(res), pattern, label);
  }

  // Should 5: nyc and c8 unwrap cleanly around Mocha (and cross-env Mocha).
  for (const script of [
    'nyc --reporter=lcov mocha test/*.js',
    'c8 -r text mocha test/*.js',
    'nyc cross-env NODE_ENV=test mocha test/*.js',
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({
        scripts: { test: script },
        devDependencies: { mocha: '11.0.0', nyc: '17.0.0', c8: '10.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
    });
    assert.ok(typeof res !== 'string', `${script}: ${String(res)}`);
    assert.equal(res.commands.length, 1);
    assert.equal(res.commands[0]!.tool, 'npm');
    assert.ok(argsOf(res.commands[0]!).includes('xunit'));
  }

  // Should 4, 7, 8: workspace integration launcher, pnpm regex flags, and integration/e2e prep launchers refuse.
  for (const [label, files] of [
    [
      'Should 4: pnpm -r run integration with node launcher',
      {
        'package.json': JSON.stringify({
          private: true,
          scripts: { test: 'pnpm -r run integration && pnpm -r test' },
        }),
        'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'packages/a/package.json': JSON.stringify({
          name: '@ws/a',
          scripts: { integration: 'node int/run.js', test: 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
      },
    ],
    [
      'Should 7: pnpm run regex with flags',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'pnpm run "/^test:.*/i"', 'test:unit': 'vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
      },
    ],
    [
      'Should 8a: node scripts/integration.js before vitest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'node scripts/integration.js && vitest run' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
    [
      'Should 8b: npm run e2e before vitest',
      {
        'package.json': JSON.stringify({
          scripts: { test: 'npm run e2e && vitest run', e2e: 'node e2e/run.js' },
          devDependencies: { vitest: '4.0.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
  ] as const) {
    const res = planPure(files);
    assert.equal(typeof res, 'string', `${label}: expected refusal`);
  }
});

test('READING-613: seeded generator proves every test-like script, Vitest project, and declared runner is run or named', () => {
  // Deterministic Mulberry32 PRNG.
  let state = 0x613_2026;
  const nextInt = (max: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % max;
  };
  const pick = <T>(items: readonly T[]): T => items[nextInt(items.length)]!;

  const mainChoices = [
    null,
    'jest',
    'jest src/unit',
    'vitest run',
    'vitest run src/unit',
    'mocha test/unit',
    'nyc mocha test/unit',
    'node --test',
    'bun test',
    'npm run test:unit',
  ] as const;
  const extraKeys = [
    'test:unit',
    'test:integration',
    'test:e2e',
    'test:ci',
    'test:cov',
    'test:spec',
    'e2e',
    'integration',
    'spec:api',
    'verify',
    'qa',
    'test:watch',
    'build',
    'lint',
  ] as const;
  const extraBodies = [
    'jest',
    'jest src/int',
    'jest -c jest.ci.config.js',
    'vitest run',
    'vitest run int/',
    'vitest run --config vitest.e2e.config.ts',
    'mocha test/unit',
    'mocha test/int',
    'mocha test/unit test/int',
    'nyc mocha test/int',
    'c8 node scripts/int.js',
    'nyc npm test',
    'playwright test',
    'cypress run',
    'node scripts/custom.js',
    'vitest --watch',
    'eslint .',
    'tsc --noEmit',
    'jest -c int.config.js | tee log.txt',
  ] as const;
  const runnerDeps = ['jest', 'vitest', 'mocha', '@playwright/test', 'cypress'] as const;
  const testLikeKeyRe =
    /(?:^|[^a-zA-Z])(?:tests?|specs?|e2e|integration|cypress|playwright)(?:$|[^a-zA-Z])/u;
  const runnerWordRe = /\b(?:jest|vitest|mocha|playwright|cypress|bun\s+test|node\s+--test)\b/u;

  let passedCount = 0;
  for (let seed = 0; seed < 240; seed += 1) {
    const pmChoice = pick(['npm', 'pnpm', 'yarn', 'bun'] as const);
    const scripts: Record<string, string> = {};
    const mainScript = pick(mainChoices);
    if (mainScript) scripts['test'] = mainScript;
    const extrasCount = 1 + nextInt(5);
    for (let i = 0; i < extrasCount; i += 1) {
      const k = pick(extraKeys);
      if (!(k in scripts)) scripts[k] = pick(extraBodies);
    }
    if (mainScript === 'npm run test:unit' && !scripts['test:unit']) {
      scripts['test:unit'] = pick(['mocha test/unit', 'vitest run', 'jest src/unit'] as const);
    }

    const devDependencies: Record<string, string> = {};
    for (const dep of runnerDeps) {
      const word = dep === '@playwright/test' ? 'playwright' : dep;
      if (Object.values(scripts).some((s) => s.includes(word)) || nextInt(5) === 0) {
        devDependencies[dep] = '1.0.0';
      }
    }

    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: `gen-${seed}`, scripts, devDependencies }),
    };
    if (pmChoice === 'npm') files['package-lock.json'] = NPM_LOCK_V3;
    else if (pmChoice === 'pnpm') files['pnpm-lock.yaml'] = PNPM_LOCK_V9;
    else if (pmChoice === 'yarn') files['yarn.lock'] = YARN_CLASSIC_LOCK;
    else files['bun.lock'] = '{ "lockfileVersion": 2 }\n';

    let vitestComplete = false;
    let vitestProjects: string[] = [];
    if ('vitest' in devDependencies && nextInt(4) === 0) {
      const kind = nextInt(3);
      if (kind === 0) {
        vitestComplete = true;
        vitestProjects = ['unit', 'integration', 'browser'];
        files['vitest.config.ts'] = `export default { test: { projects: [
          { test: { name: 'unit' } },
          { test: { name: 'integration' } },
          { test: { name: 'browser', browser: { enabled: true } } },
        ] } };\n`;
      } else if (kind === 1) {
        vitestComplete = true;
        vitestProjects = ['unit', 'e2e', 'e2e-browser'];
        files['vitest.config.ts'] = `export default { test: { projects: [
          { test: { name: 'unit' } },
          { test: { name: 'e2e' } },
          { test: { name: 'e2e-browser', browser: { enabled: true } } },
        ] } };\n`;
      } else {
        vitestComplete = false;
        files['vitest.config.ts'] = `export default { test: { projects: [
          'packages/*',
          { test: { name: 'unit' } },
          { test: { name: 'browser', browser: { enabled: true } } },
        ] } };\n`;
      }
    }

    const answer = planPure(files);
    if (typeof answer === 'string' || answer.commands.length === 0) continue;
    passedCount += 1;

    const plannedScripts = new Set(
      answer.commands.map(scriptKeyOfCommand).filter((k): k is string => k !== null),
    );
    const notRunReasons = (answer.notRun ?? []).map((entry) => entry.reason);
    const notRunText = notRunReasons.join('\n');

    const commandRunsRunner = (runner: string) =>
      answer.commands.some((cmd) => {
        const key = scriptKeyOfCommand(cmd);
        const body = key ? (scripts[key] ?? '') : '';
        const args = argsOf(cmd);
        if (runner === 'jest') return cmd.format === 'jest-json';
        if (runner === 'playwright') return cmd.reports === 'stdout';
        if (runner === 'mocha') return args.includes('xunit') || body.includes('mocha');
        if (runner === 'vitest') {
          return (
            args.includes('--reporter=junit') && args.some((a) => a.startsWith('--outputFile='))
          );
        }
        return false;
      });

    const hasWholeSuiteRunner = (runner: 'jest' | 'vitest') =>
      answer.commands.some((cmd) => {
        const key = scriptKeyOfCommand(cmd);
        if (key) {
          const body = scripts[key] ?? '';
          return runner === 'jest' ? body === 'jest' : body === 'vitest run';
        }
        return cmd.tool === 'npx' && argsOf(cmd).includes(runner);
      });

    // 1. Strict 2-answer rule (03:01Z Point 1 & Point 2): EVERY test-like script (including interactive
    //    or check scripts) is run or explicitly named in notRun; no emitted command runs an interactive/debugger script.
    for (const cmd of answer.commands) {
      const k = scriptKeyOfCommand(cmd);
      const b = k ? (scripts[k] ?? '') : '';
      assert.ok(
        !/\b(?:--inspect(?:-brk)?|inspect|--debug|--ui|--watch|--headed)\b/u.test(b),
        `seed=${seed}: emitted command must never run interactive/debugger script "${k}": "${b}".\nanswer=${JSON.stringify(answer)}`,
      );
    }
    for (const [key, value] of Object.entries(scripts)) {
      const isTestLike = testLikeKeyRe.test(key) || runnerWordRe.test(value);
      if (!isTestLike) continue;

      const directlyRun =
        plannedScripts.has(key) ||
        (key === 'test' && answer.commands.length > 0) ||
        answer.commands.some((cmd) => {
          const plannedKey = scriptKeyOfCommand(cmd);
          return plannedKey !== null && scripts[plannedKey] === value;
        });
      const namedInNotRun = notRunReasons.some((r) => r.includes(`"${key}"`));
      const coveredHop =
        value === 'nyc npm test' &&
        (plannedScripts.has('test') ||
          (scripts['test'] === 'npm run test:unit' && plannedScripts.has('test:unit')));
      const coveredByWhole =
        (value === 'jest' || value === 'jest src/int') && hasWholeSuiteRunner('jest')
          ? true
          : (value === 'vitest run' || value === 'vitest run int/') && hasWholeSuiteRunner('vitest')
            ? true
            : value === 'playwright test' && commandRunsRunner('playwright')
              ? true
              : /^(?:nyc )?mocha /u.test(value) &&
                answer.commands.some((cmd) => {
                  const k = scriptKeyOfCommand(cmd);
                  const b = k ? (scripts[k] ?? '') : '';
                  const candPaths = value
                    .replace(/^(?:nyc )?mocha /u, '')
                    .split(/\s+/u)
                    .filter(Boolean);
                  const runPaths = /^(?:nyc )?mocha /u.test(b)
                    ? b
                        .replace(/^(?:nyc )?mocha /u, '')
                        .split(/\s+/u)
                        .filter(Boolean)
                    : [];
                  return candPaths.length > 0 && candPaths.every((p) => runPaths.includes(p));
                });
      const coveredDirectNodeOrBun =
        (value === 'node --test' &&
          answer.commands.some(
            (c) => c.tool === 'node' || argsOf(c).some((a) => a.includes('node.xml')),
          )) ||
        (value === 'bun test' &&
          answer.commands.some(
            (c) => c.tool === 'bun' && argsOf(c).some((a) => a.includes('bun.xml')),
          ));

      assert.ok(
        directlyRun || namedInNotRun || coveredHop || coveredByWhole || coveredDirectNodeOrBun,
        `seed=${seed}: script "${key}": "${value}" was neither run nor named.\nfiles=${JSON.stringify(files)}\nanswer=${JSON.stringify(answer)}`,
      );
    }

    // 2. Every declared runner in devDependencies is either run by a command or named in notRun.
    for (const dep of Object.keys(devDependencies)) {
      const runner = dep === '@playwright/test' ? 'playwright' : dep;
      const run = commandRunsRunner(runner);
      const named = notRunText.toLowerCase().includes(runner) || notRunText.includes(dep);
      assert.ok(
        run || named,
        `seed=${seed}: devDependency "${dep}" was neither run nor named.\nfiles=${JSON.stringify(files)}\nanswer=${JSON.stringify(answer)}`,
      );
    }

    // 3. Vitest config projects: incomplete config never injects --project; complete config accounts for every project.
    if (files['vitest.config.ts']) {
      const vitestCmds = answer.commands.filter(
        (cmd) =>
          argsOf(cmd).includes('--reporter=junit') &&
          argsOf(cmd).some((a) => a.startsWith('--outputFile=')),
      );
      if (!vitestComplete) {
        assert.ok(
          vitestCmds.every((cmd) => !argsOf(cmd).includes('--project')),
          `seed=${seed}: incomplete vitest config must not inject --project.\nanswer=${JSON.stringify(answer)}`,
        );
      } else if (
        vitestCmds.length > 0 &&
        vitestCmds.every((cmd) => argsOf(cmd).includes('--project'))
      ) {
        const selected = new Set<string>();
        for (const cmd of vitestCmds) {
          const args = argsOf(cmd);
          for (let i = 0; i < args.length - 1; i += 1) {
            if (args[i] === '--project') selected.add(args[i + 1]!);
          }
        }
        for (const proj of vitestProjects) {
          assert.ok(
            selected.has(proj) || notRunText.includes(proj),
            `seed=${seed}: Vitest project "${proj}" was neither selected nor named.\nanswer=${JSON.stringify(answer)}`,
          );
        }
      }
    }
  }
  assert.ok(
    passedCount >= 80,
    `expected at least 80 non-refused generated projects, got ${passedCount}`,
  );
});

test('READING-613 second look (03:01Z): debugger conflicts, strict 2-answer account, and Should 2 with member test files', () => {
  // 1. Debugger scripts (--inspect-brk, mocha inspect, node --inspect-brk ... jest) are named, NEVER run.
  const mochaDebug = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha',
        'test:debug': 'mocha --inspect-brk',
        'test:inspect': 'mocha inspect',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof mochaDebug !== 'string', String(mochaDebug));
  assert.equal(mochaDebug.commands.length, 1);
  assert.equal(scriptKeyOfCommand(mochaDebug.commands[0]!), 'test');
  const mdNotRun = (mochaDebug.notRun ?? []).map((e) => e.reason);
  assert.ok(
    mdNotRun.some((r) => r.includes('"test:debug"')),
    JSON.stringify(mdNotRun),
  );
  assert.ok(
    mdNotRun.some((r) => r.includes('"test:inspect"')),
    JSON.stringify(mdNotRun),
  );

  const nestDebug = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'jest',
        'test:debug': 'node --inspect-brk node_modules/jest/bin/jest.js --runInBand',
      },
      devDependencies: { jest: '30.5.2' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof nestDebug !== 'string', String(nestDebug));
  assert.equal(nestDebug.commands.length, 1);
  assert.ok(nestDebug.notRun?.some((e) => e.reason.includes('"test:debug"')));

  // 2a. -u on Mocha (interface flag!) and flags on unknown tools are NOT silently dropped.
  const mochaUiFlag = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'mocha -u tdd test/unit',
        integration: 'mocha -u tdd test/integration',
        'test:api': 'newman run c.json -u',
        'integration:debug': 'node it/run.js --debug',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof mochaUiFlag !== 'string', String(mochaUiFlag));
  const mufNotRun = (mochaUiFlag.notRun ?? []).map((e) => e.reason);
  assert.ok(
    mufNotRun.some((r) => r.includes('"integration"')),
    JSON.stringify(mufNotRun),
  );
  assert.ok(
    mufNotRun.some((r) => r.includes('"test:api"')),
    JSON.stringify(mufNotRun),
  );
  assert.ok(
    mufNotRun.some((r) => r.includes('"integration:debug"')),
    JSON.stringify(mufNotRun),
  );

  // 2b. Excluded workspace member without a test file or test script, holding "e2e": "node e2e/run.js", is named.
  const excludedE2e = planPure({
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
      scripts: { test: 'pnpm --filter @acme/a test' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'packages/a/package.json': JSON.stringify({
      name: '@acme/a',
      scripts: { test: 'vitest run' },
    }),
    'packages/b/package.json': JSON.stringify({
      name: '@acme/b',
      scripts: { e2e: 'node e2e/run.js' },
    }),
  });
  assert.ok(typeof excludedE2e !== 'string', String(excludedE2e));
  assert.ok(
    excludedE2e.notRun?.some((e) => e.folder === 'packages/b' && e.reason.includes('"e2e"')),
    JSON.stringify(excludedE2e.notRun),
  );

  // 2c. Nothing planned with test-like scripts refuses instead of claiming withoutTests.
  for (const [label, scripts] of [
    ['integration launcher only', { integration: 'node int/run.js' }],
    ['cypress e2e script only', { e2e: 'cypress run' }],
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({ name: 'unrun-only', scripts }),
      'package-lock.json': NPM_LOCK_V3,
    });
    assert.equal(typeof res, 'string', `${label}: expected refusal, got ${JSON.stringify(res)}`);
  }

  // 2d. Known runner or test word ANYWHERE in a non-test-named script is caught and named.
  const anywhere = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        ui: 'xvfb-run mocha ui/**/*.js',
        api: 'start-server-and-test start 3000 "jest api"',
        db: 'docker compose run --rm app jest db',
        verify: 'react-scripts test --watchAll=false',
        ci: 'ng test',
        contracts: 'hardhat test',
        mobile: 'detox test',
        unit2: 'tsx --test src',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof anywhere !== 'string', String(anywhere));
  const anyNotRun = (anywhere.notRun ?? []).map((e) => e.reason);
  for (const key of ['ui', 'api', 'db', 'verify', 'ci', 'contracts', 'mobile', 'unit2']) {
    assert.ok(
      anyNotRun.some((r) => r.includes(`"${key}"`)),
      `expected "${key}" to be named in notRun: ${JSON.stringify(anyNotRun)}`,
    );
  }

  // 3. Should 2 main form: root .mocharc.json + member "test": "mocha" + member test file -> NO root npx mocha!
  for (const [label, rootDeps, memberDeps] of [
    ['mocha in root devDependencies', { mocha: '11.0.0' }, {}],
    ['mocha in member devDependencies', {}, { mocha: '11.0.0' }],
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['packages/*'],
        devDependencies: rootDeps,
      }),
      'package-lock.json': NPM_LOCK_V3,
      '.mocharc.json': JSON.stringify({ recursive: true, require: ['test/setup.js'] }),
      'packages/a/package.json': JSON.stringify({
        name: '@acme/a',
        scripts: { test: 'mocha' },
        devDependencies: memberDeps,
      }),
      'packages/a/test/a.test.js': 'it("works", () => {});\n',
    });
    assert.ok(typeof res !== 'string', `${label}: ${String(res)}`);
    assert.equal(res.commands.length, 1, `${label}: ${JSON.stringify(res.commands)}`);
    assert.ok(argsOf(res.commands[0]!).includes('--workspace=packages/a'), label);
  }
});

test('V1.143: nested Vitest browser projects refuse cleanly and member test scripts are never listed twice in notRun', () => {
  // 1. date-fns shape: root vitest.config.ts uses projects: ["pkgs/*"], nested pkgs/core/vitest.config.ts
  // enables Playwright browser mode -> refuses naming the nested config instead of running Chromium.
  const dateFnsShape = planPure({
    'package.json': JSON.stringify({
      private: true,
      devDependencies: { vitest: '5.0.1' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "pkgs/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };\n',
    'pkgs/core/package.json': JSON.stringify({
      name: '@acme/core',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pkgs/core/vitest.config.ts': [
      'export default {',
      '  test: {',
      '    name: "core",',
      '    projects: [',
      '      { test: { name: "main", include: ["src/**/test.ts"] } },',
      '      { test: { name: "browser", browser: { enabled: true, provider: playwright() } } },',
      '    ],',
      '  },',
      '};',
    ].join('\n'),
    'pkgs/core/src/a.test.ts': 'export {};\n',
    'pkgs/core/src/b.test.ts': 'export {};\n',
    'pkgs/utc/package.json': JSON.stringify({
      name: '@acme/utc',
      scripts: { test: 'env TZ=Asia/Kolkata vitest' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pkgs/utc/src/utc.test.ts': 'export {};\n',
  });
  assert.equal(typeof dateFnsShape, 'string', String(dateFnsShape));
  assert.match(String(dateFnsShape), /pkgs\/core\/vitest\.config\.ts/u);
  assert.match(String(dateFnsShape), /--project/u);

  // 2. Nested config with top-level browser: { enabled: true } (no inner projects) also refuses.
  const nestedTopLevelBrowser = planPure({
    'package.json': JSON.stringify({
      private: true,
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "pkgs/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };\n',
    'pkgs/web/package.json': JSON.stringify({ name: '@acme/web' }),
    'pkgs/web/vitest.config.ts': 'export default { test: { browser: { enabled: true } } };\n',
  });
  assert.equal(typeof nestedTopLevelBrowser, 'string', String(nestedTopLevelBrowser));
  assert.match(String(nestedTopLevelBrowser), /pkgs\/web\/vitest\.config\.ts/u);

  // 3. Direct member Vitest browser config without --project refuses.
  const directMemberBrowser = planPure({
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/ui/package.json': JSON.stringify({
      name: '@acme/ui',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/ui/vitest.config.ts':
      'export default { test: { browser: { enabled: true, provider: playwright() } } };\n',
  });
  assert.equal(typeof directMemberBrowser, 'string', String(directMemberBrowser));
  assert.match(String(directMemberBrowser), /packages\/ui\/vitest\.config\.ts/u);

  // 4. Valid counterpart A: nested Vitest config with browser explicitly disabled (or unit-only) passes,
  // AND skipped member "test" script (pkgs/utc) appears ONCE in notRun, never twice.
  const unitOnlyNested = planPure({
    'package.json': JSON.stringify({
      private: true,
      devDependencies: { vitest: '5.0.1' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "pkgs/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };\n',
    'pkgs/core/package.json': JSON.stringify({
      name: '@acme/core',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pkgs/core/vitest.config.ts':
      'export default { test: { name: "core", browser: { enabled: false, provider: playwright() } } };\n',
    'pkgs/core/src/a.test.ts': 'export {};\n',
    'pkgs/core/src/b.test.ts': 'export {};\n',
    'pkgs/utc/package.json': JSON.stringify({
      name: '@acme/utc',
      scripts: { test: 'env TZ=Asia/Kolkata vitest' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pkgs/utc/src/utc.test.ts': 'export {};\n',
  });
  assert.ok(typeof unitOnlyNested !== 'string', String(unitOnlyNested));
  assert.deepEqual(unitOnlyNested.commands.map(scriptKeyOfCommand), [null, 'test']);
  const utcEntries = (unitOnlyNested.notRun ?? []).filter((entry) => entry.folder === 'pkgs/utc');
  assert.equal(utcEntries.length, 1, JSON.stringify(unitOnlyNested.notRun));

  // 5. Valid counterpart B: root script already narrows with --project passes even when nested config has browser.
  const narrowedRoot = planPure({
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'vitest run --project main' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pnpm-workspace.yaml': 'packages:\n  - "pkgs/*"\n',
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };\n',
    'pkgs/core/package.json': JSON.stringify({ name: '@acme/core' }),
    'pkgs/core/vitest.config.ts': [
      'export default {',
      '  test: {',
      '    projects: [',
      '      { test: { name: "main" } },',
      '      { test: { name: "browser", browser: { enabled: true } } },',
      '    ],',
      '  },',
      '};',
    ].join('\n'),
  });
  assert.ok(typeof narrowedRoot !== 'string', String(narrowedRoot));
  assert.equal(narrowedRoot.commands.length, 1);

  // 6. Valid counterpart C: browser config outside root projects glob does not false-refuse.
  const unrelatedBrowser = planPure({
    'package.json': JSON.stringify({
      private: true,
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '5.0.1' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default { test: { projects: ["pkgs/*"] } };\n',
    'pkgs/core/vitest.config.ts': 'export default { test: { name: "core" } };\n',
    'other/vitest.config.ts': 'export default { test: { browser: { enabled: true } } };\n',
  });
  assert.ok(typeof unrelatedBrowser !== 'string', String(unrelatedBrowser));

  // 7. Member Vitest config with complete inline [unit, browser] projects selects unit --project
  // and lists browser in notRun, matching root Vitest behavior.
  const memberInlineBrowser = planPure({
    'package.json': JSON.stringify({
      private: true,
      workspaces: ['packages/*'],
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/app/package.json': JSON.stringify({
      name: '@acme/app',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/app/vitest.config.ts': [
      'export default {',
      '  test: {',
      '    projects: [',
      '      { test: { name: "unit" } },',
      '      { test: { name: "browser", browser: { enabled: true, provider: playwright() } } },',
      '    ],',
      '  },',
      '};',
    ].join('\n'),
  });
  assert.ok(typeof memberInlineBrowser !== 'string', String(memberInlineBrowser));
  assert.equal(memberInlineBrowser.commands.length, 1);
  assert.ok(argsOf(memberInlineBrowser.commands[0]!).includes('--project'));
  assert.ok(argsOf(memberInlineBrowser.commands[0]!).includes('unit'));
  assert.ok(
    (memberInlineBrowser.notRun ?? []).some(
      (entry) =>
        entry.folder === 'packages/app' &&
        entry.file === 'packages/app/vitest.config.ts' &&
        entry.reason.includes('browser'),
    ),
  );
});

test('V1.114 follow-up: multi-hop wrapped pnpm/yarn scripts (MUI shape) and watch-named bare Vitest scripts (Axios shape)', async (t) => {
  // 1. MUI shape: pnpm multi-hop through cross-env wrapper + workspace-root member + test:browser env scope
  //    + build-dependent test:regressions:run sub-script + skipped member notRun deduplication.
  const mui = planPure({
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'pnpm@10.33.0',
      scripts: {
        test: 'pnpm test:node',
        'test:node': 'cross-env TEST_SCOPE=node pnpm test:unit',
        'test:browser': 'cross-env TEST_SCOPE=browser pnpm test:unit',
        'test:unit': 'cross-env TZ=UTC vitest',
        'test:regressions':
          'cross-env NODE_ENV=production pnpm test:regressions:build && pnpm test:regressions:run && prettier --write "docs/**/*.json"',
        'test:regressions:build': 'vite build test/regressions',
        'test:regressions:run': 'vitest run -r ./test/regressions/',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'vitest.config.mts':
      'export default { test: { projects: process.env.TEST_SCOPE === "browser" ? ["b"] : ["n"] } };\n',
    'packages/mui-material/package.json': JSON.stringify({
      name: '@mui/material',
      scripts: { test: 'pnpm --workspace-root test:unit --project "*:@mui/material"' },
    }),
    'packages/mui-types/package.json': JSON.stringify({
      name: '@mui/types',
      scripts: { test: 'node scripts/check-types.mjs' },
    }),
    'packages/mui-material/src/Button.test.tsx': 'export {};\n',
    'packages/mui-material/src/Box.test.tsx': 'export {};\n',
  });
  assert.ok(typeof mui !== 'string', String(mui));
  assert.deepEqual(mui.commands.map(scriptKeyOfCommand), ['test:node', 'test', 'test:unit']);
  assert.ok(argsOf(mui.commands[1]!).includes('./packages/mui-material'));
  assert.equal(mui.commands[0]!.tool, 'pnpm');
  assert.ok(argsOf(mui.commands[0]!).includes('test:node'), JSON.stringify(mui.commands[0]!.args));
  assert.ok(argsOf(mui.commands[0]!).includes('--run'), JSON.stringify(mui.commands[0]!.args));
  assert.ok(
    mui.notRun?.some((e) => e.reason.includes('"test:browser"') && e.reason.includes('browser')),
    JSON.stringify(mui.notRun),
  );
  assert.ok(
    mui.notRun?.some(
      (e) =>
        e.reason.includes('"test:regressions:run"') &&
        e.reason.includes('requires build steps in "test:regressions"'),
    ),
    JSON.stringify(mui.notRun),
  );
  assert.equal(
    (mui.notRun ?? []).filter((e) => e.folder === 'packages/mui-types').length,
    1,
    `skipped member should appear once in notRun: ${JSON.stringify(mui.notRun)}`,
  );

  // Valid yarn multi-hop wrapped script.
  const yarnHop = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'yarn test:node',
        'test:node': 'cross-env TEST_SCOPE=node yarn test:unit',
        'test:unit': 'cross-env TZ=UTC vitest',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
  });
  assert.ok(typeof yarnHop !== 'string', String(yarnHop));
  assert.deepEqual(yarnHop.commands.map(scriptKeyOfCommand), ['test:node', 'test:unit']);
  assert.equal(yarnHop.commands[0]!.tool, 'yarn');
  assert.ok(argsOf(yarnHop.commands[0]!).includes('test:node'));

  // Refusal twin 1: npm wrapped hop without `--` refuses because npm swallows forwarded flags.
  const npmWrapped = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:node',
        'test:node': 'cross-env TEST_SCOPE=node npm run test:unit',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal(typeof npmWrapped, 'string', JSON.stringify(npmWrapped));

  // Refusal twin 2: depth-3 hop still refuses as nested too deeply.
  const tooDeep = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm a',
        a: 'pnpm b',
        b: 'pnpm c',
        c: 'vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.equal(typeof tooDeep, 'string', JSON.stringify(tooDeep));
  assert.match(String(tooDeep), /too deeply/u);

  // Refusal twin 3: wrapped hop whose target expands to multiple commands refuses.
  const wrappedMulti = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'cross-env TZ=UTC pnpm test:both',
        'test:both': 'vitest run unit && vitest run int',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.equal(typeof wrappedMulti, 'string', JSON.stringify(wrappedMulti));

  // 2. Axios shape: watch-named bare Vitest script (`test:vitest:watch: "vitest"`) beside a project-scoped
  //    unit run goes to notRun as interactive, `bun test --cwd tests/smoke/bun` never hops into root `test`,
  //    and secondary `--prefix` hops into nested non-workspace packages stay in notRun (not emitted as
  //    uninstalled sub-package commands).
  const axios = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:vitest',
        'test:vitest': 'vitest run',
        'test:vitest:watch': 'vitest',
        'test:smoke:bun': 'bun test --cwd tests/smoke/bun',
        'test:bun': 'bun test',
        'test:module:cjs': 'npm --prefix tests/module/cjs run test:module:cjs',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/unit/a.test.js': 'test("a", () => {});\n',
    'test/unit/b.test.js': 'test("b", () => {});\n',
    'tests/module/cjs/package.json': JSON.stringify({
      scripts: { 'test:module:cjs': 'mocha "tests/**/*.module.test.cjs"' },
      devDependencies: { mocha: '9.2.2' },
    }),
    'tests/module/cjs/tests/a.module.test.cjs': 'it("cjs", () => {});\n',
    'vitest.config.ts': `export default {
      test: {
        projects: [
          { test: { name: 'unit' } },
          { test: { name: 'browser', browser: { enabled: true } } },
        ],
      },
    };\n`,
  });
  assert.ok(typeof axios !== 'string', String(axios));
  assert.equal(axios.commands.length, 1, JSON.stringify(axios.commands));
  assert.ok(argsOf(axios.commands[0]!).includes('test:vitest'));
  assert.ok(
    axios.notRun?.some(
      (e) => e.reason.includes('"test:vitest:watch"') && e.reason.includes('interactive'),
    ),
    JSON.stringify(axios.notRun),
  );
  assert.ok(
    axios.notRun?.some((e) => e.reason.includes('"test:smoke:bun"') && e.reason.includes('Bun')),
    JSON.stringify(axios.notRun),
  );
  assert.ok(
    axios.notRun?.some((e) => e.reason.includes('"test:bun"') && e.reason.includes('Bun')),
    JSON.stringify(axios.notRun),
  );
  assert.ok(
    axios.notRun?.some(
      (e) => e.reason.includes('"test:module:cjs"') && e.reason.includes('tests/module/cjs'),
    ),
    JSON.stringify(axios.notRun),
  );

  // 3. Secondary Playwright script with remote baseURL and no webServer (material-ui `test:e2e-website`)
  //    goes to notRun beside unit tests, while a local baseURL or webServer config still runs.
  const remotePw = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:e2e-website':
          'playwright test test/e2e-website --config test/e2e-website/playwright.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/e2e-website/playwright.config.ts':
      "export default { use: { baseURL: process.env.URL || 'https://example.org' } };\n",
  });
  assert.ok(typeof remotePw !== 'string', String(remotePw));
  assert.equal(remotePw.commands.length, 1, JSON.stringify(remotePw.commands));
  assert.ok(
    remotePw.notRun?.some(
      (e) =>
        e.reason.includes('"test:e2e-website"') &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(remotePw.notRun),
  );

  // Secondary Playwright scripts beside unit tests always go to notRun with the finished include way.
  const localPw = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:e2e-local': 'playwright test --config test/e2e/playwright.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/e2e/playwright.config.ts':
      "export default { use: { baseURL: 'http://localhost:3000' } };\n",
  });
  assert.ok(typeof localPw !== 'string', String(localPw));
  assert.equal(localPw.commands.length, 1, JSON.stringify(localPw.commands));
  assert.ok(
    localPw.notRun?.some(
      (e) =>
        e.reason.includes('"test:e2e-local"') &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(localPw.notRun),
  );

  const fusionPw = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:e2e': 'playwright test --config=e2e/playwright.config.ts',
      },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'e2e/playwright.config.ts':
      'export default { testDir: "./specs", // webServer: { command: "pnpm dev" }\n};\n',
  });
  assert.ok(typeof fusionPw !== 'string', String(fusionPw));
  assert.equal(fusionPw.commands.length, 1, JSON.stringify(fusionPw.commands));
  assert.ok(
    fusionPw.notRun?.some(
      (e) =>
        e.reason.includes('"test:e2e"') &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(fusionPw.notRun),
  );

  const rootNoServerPw = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'playwright.config.ts': 'export default { testDir: "./e2e" };\n',
  });
  assert.ok(typeof rootNoServerPw !== 'string', String(rootNoServerPw));
  assert.equal(rootNoServerPw.commands.length, 1, JSON.stringify(rootNoServerPw.commands));
  assert.ok(
    rootNoServerPw.notRun?.some(
      (e) =>
        e.file === 'playwright.config.ts' &&
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(rootNoServerPw.notRun),
  );

  for (const [label, configText] of [
    [
      'unquoted webServer',
      "export default { use: { baseURL: 'http://localhost:3000' }, webServer: { command: 'npm run dev', port: 3000 } };\n",
    ],
    [
      'quoted webServer',
      "export default { use: { baseURL: 'http://localhost:3000' }, 'webServer': { command: 'npm run dev', port: 3000 } };\n",
    ],
  ] as const) {
    const withWebServerPw = planPure({
      'package.json': JSON.stringify({
        scripts: {
          test: 'vitest run',
          'test:e2e': 'playwright test --config test/e2e/playwright.config.ts',
        },
        devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'test/e2e/playwright.config.ts': configText,
    });
    assert.ok(typeof withWebServerPw !== 'string', `${label}: ${String(withWebServerPw)}`);
    assert.equal(
      withWebServerPw.commands.length,
      1,
      `${label}: ${JSON.stringify(withWebServerPw.commands)}`,
    );
    assert.ok(
      withWebServerPw.notRun?.some(
        (e) =>
          e.reason.includes('"test:e2e"') &&
          e.reason.includes('browser tests (Playwright)') &&
          e.reason.includes('evidence.stack.commands'),
      ),
      `${label}: ${JSON.stringify(withWebServerPw.notRun)}`,
    );
  }

  for (const [label, configText] of [
    [
      'webServer: undefined',
      "export default { use: { baseURL: 'http://localhost:3000' }, webServer: undefined };\n",
    ],
    [
      'webServer: []',
      "export default { use: { baseURL: 'http://localhost:3000' }, webServer: [] };\n",
    ],
  ] as const) {
    const emptyWebServerPw = planPure({
      'package.json': JSON.stringify({
        scripts: {
          test: 'vitest run',
          'test:e2e': 'playwright test --config test/e2e/playwright.config.ts',
        },
        devDependencies: { vitest: '4.0.0', '@playwright/test': '1.52.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'test/e2e/playwright.config.ts': configText,
    });
    assert.ok(typeof emptyWebServerPw !== 'string', `${label}: ${String(emptyWebServerPw)}`);
    assert.equal(
      emptyWebServerPw.commands.length,
      1,
      `${label}: ${JSON.stringify(emptyWebServerPw.commands)}`,
    );
    assert.ok(
      emptyWebServerPw.notRun?.some(
        (e) =>
          e.reason.includes('"test:e2e"') &&
          e.reason.includes('browser tests (Playwright)') &&
          e.reason.includes('evidence.stack.commands'),
      ),
      `${label}: ${JSON.stringify(emptyWebServerPw.notRun)}`,
    );
  }

  // Solo Playwright declaring a local baseURL without webServer refuses cleanly rather than running
  // against a server nobody starts, while a self-contained solo Playwright suite (no baseURL) runs.
  const soloLocalFiles = {
    'package.json': JSON.stringify({
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'playwright.config.ts': "export default { use: { baseURL: 'http://localhost:3000' } };\n",
    'e2e/cart.spec.ts':
      "import { test } from '@playwright/test';\ntest('cart', async ({ page }) => { await page.goto('/cart'); });\n",
  };
  const soloLocalPlan = planPure(soloLocalFiles);
  assert.ok(typeof soloLocalPlan !== 'string', String(soloLocalPlan));
  assert.deepEqual(soloLocalPlan.commands, []);
  assert.equal(soloLocalPlan.keepAdapter, false);
  assert.ok(
    soloLocalPlan.notRun?.some(
      (e) => e.file === 'playwright.config.ts' && e.reason.includes('webServer'),
    ),
    JSON.stringify(soloLocalPlan.notRun),
  );
  const soloLocalNoServer = project(t, soloLocalFiles);
  const soloLocalRes = await soloLocalNoServer.init();
  assert.equal(soloLocalRes.exit, EXIT.refused, JSON.stringify(soloLocalRes.answer));
  assert.match(String(soloLocalRes.answer.message), /playwright\.config\.ts.*webServer/u);

  const soloSelfContained = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'playwright.config.ts': "export default { testDir: './e2e' };\n",
    'e2e/self.spec.ts': "import { test } from '@playwright/test';\ntest('ok', async () => {});\n",
  });
  assert.ok(typeof soloSelfContained !== 'string', String(soloSelfContained));
  assert.equal(soloSelfContained.commands.length, 1, JSON.stringify(soloSelfContained.commands));

  // Valid twin: root `"test": "vitest"` (not watch-named) still runs with `--run`.
  const bareRoot = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof bareRoot !== 'string', String(bareRoot));
  assert.equal(bareRoot.commands.length, 1);
  assert.ok(argsOf(bareRoot.commands[0]!).includes('--run'));

  // 4. READING-629 Must: env-wrapped secondary suites (Prettier shape + test:jsdom shape) are named in notRun.
  const prettierShape = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'jest',
        'test:production': 'cross-env NODE_ENV=production yarn test',
        'test:dev-package': 'cross-env INSTALL_PACKAGE=1 yarn test',
        'test:production-standalone': 'cross-env NODE_ENV=production TEST_STANDALONE=1 yarn test',
        'test:production:browser': 'cross-env NODE_ENV=production TEST_BROWSER=1 yarn test',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'yarn.lock': '# yarn lockfile v1\n',
  });
  assert.ok(typeof prettierShape !== 'string', String(prettierShape));
  assert.equal(prettierShape.commands.length, 1);
  for (const scriptName of [
    'test:production',
    'test:dev-package',
    'test:production-standalone',
    'test:production:browser',
  ]) {
    assert.ok(
      prettierShape.notRun?.some((e) => e.reason.includes(`"${scriptName}"`)),
      `missing ${scriptName}: ${JSON.stringify(prettierShape.notRun)}`,
    );
  }

  const jsdomShape = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'cross-env TEST_SCOPE=node pnpm test:unit',
        'test:unit': 'vitest run',
        'test:jsdom': 'cross-env TEST_SCOPE=jsdom pnpm test:unit',
        'test:browser': 'cross-env TEST_SCOPE=browser pnpm test:unit',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.ok(typeof jsdomShape !== 'string', String(jsdomShape));
  assert.deepEqual(jsdomShape.commands.map(scriptKeyOfCommand), [
    'test',
    'test:jsdom',
    'test:unit',
  ]);
  assert.ok(
    !jsdomShape.notRun?.some((e) => e.reason.includes('"test:jsdom"')),
    JSON.stringify(jsdomShape.notRun),
  );
  assert.ok(
    jsdomShape.notRun?.some(
      (e) => e.reason.includes('"test:browser"') && e.reason.includes('browser or end-to-end'),
    ),
    JSON.stringify(jsdomShape.notRun),
  );
  assert.ok(
    !jsdomShape.notRun?.some((e) => e.reason.includes('"test:unit"')),
    JSON.stringify(jsdomShape.notRun),
  );

  // 5. READING-629 Should 1: a build-prep test script that IS planned (root `test` or extra `test:*`,
  //    in either alphabetical order) does not mark its called inner script in notRun.
  const plannedBuildPrep = planPure({
    'package.json': JSON.stringify({
      scripts: {
        build: 'tsc',
        test: 'npm run build && npm run test:unit',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof plannedBuildPrep !== 'string', String(plannedBuildPrep));
  assert.equal(plannedBuildPrep.commands.length, 1);
  assert.ok(
    !plannedBuildPrep.notRun?.some((e) => e.reason.includes('"test:unit"')),
    JSON.stringify(plannedBuildPrep.notRun),
  );

  const plannedExtraBuildPrep = planPure({
    'package.json': JSON.stringify({
      scripts: {
        build: 'tsc',
        test: 'vitest run tests/unit',
        'test:regressions': 'npm run build && npm run test:regressions:run',
        'test:regressions:run': 'vitest run tests/regressions',
        'test:alpha': 'vitest run tests/alpha',
        'test:beta': 'npm run build && npm run test:alpha',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof plannedExtraBuildPrep !== 'string', String(plannedExtraBuildPrep));
  assert.deepEqual(plannedExtraBuildPrep.commands.map(scriptKeyOfCommand).sort(), [
    'test',
    'test:beta',
    'test:regressions',
  ]);
  assert.ok(
    !plannedExtraBuildPrep.notRun?.some((e) => e.reason.includes('"test:regressions:run"')),
    JSON.stringify(plannedExtraBuildPrep.notRun),
  );
  assert.ok(
    !plannedExtraBuildPrep.notRun?.some((e) => e.reason.includes('"test:alpha"')),
    JSON.stringify(plannedExtraBuildPrep.notRun),
  );

  // 6. A wrapper with project and coverage options leaves the unmodified suite to run.
  const wrappedHopArgs = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'cross-env A=1 pnpm test:unit --project unit --coverage',
        'test:unit': 'vitest',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.ok(typeof wrappedHopArgs !== 'string', String(wrappedHopArgs));
  assert.deepEqual(wrappedHopArgs.commands.map(scriptKeyOfCommand), ['test', 'test:unit']);
  assert.ok(argsOf(wrappedHopArgs.commands[0]!).includes('test'));

  // 7. A workspace-root hop in a member is a separate command even with the same project.
  const sameProjectMember = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm test:unit --project a',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/a/package.json': JSON.stringify({
      name: '@acme/a',
      scripts: { test: 'pnpm --workspace-root test:unit --project a' },
    }),
  });
  assert.ok(typeof sameProjectMember !== 'string', String(sameProjectMember));
  assert.equal(sameProjectMember.commands.length, 3, JSON.stringify(sameProjectMember.commands));
  assert.ok(!argsOf(sameProjectMember.commands[2]!).includes('--project'));

  // 8. READING-629 Should 4: hop passing `--watch` is refused as conflicting (never emitted with `--watch --run`)
  //    and named as interactive when secondary.
  const watchHopRoot = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'pnpm test:unit --watch',
        'test:unit': 'vitest',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.equal(typeof watchHopRoot, 'string', JSON.stringify(watchHopRoot));
  assert.match(String(watchHopRoot), /--watch/u);

  const watchHopSecondary = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run',
        'test:w': 'cross-env A=1 pnpm test:unit --watch',
        'test:unit': 'vitest',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.ok(typeof watchHopSecondary !== 'string', String(watchHopSecondary));
  assert.deepEqual(watchHopSecondary.commands.map(scriptKeyOfCommand), ['test', 'test:unit']);
  assert.ok(
    watchHopSecondary.notRun?.some(
      (e) => e.reason.includes('"test:w"') && e.reason.includes('interactive'),
    ),
    JSON.stringify(watchHopSecondary.notRun),
  );
});

test('V1.148 JavaScript: helper scripts, dep-only runners, member pnpm exec, and member browser/e2e/visual Vitest', () => {
  // 1. Helper scripts expecting an argument (dopamine shape: dangling `-t`, argless `test-file`)
  //    go to notRun beside unit tests; a named suite with positional files still runs, and a
  //    dangling flag as the sole test script refuses.
  const dopamine = planPure({
    'package.json': JSON.stringify({
      scripts: {
        'test:main': 'jest -w 1 --testPathIgnorePatterns /node_modules/ image-processor\\.spec',
        'test:esm':
          'node --experimental-vm-modules node_modules/jest/bin/jest.js -w 1 image-processor\\.spec',
        test: 'npm run test:main && npm run test:esm',
        'test-block': 'npx jest -w 1 --verbose -t',
        'test-file': 'npx jest -w 1 --verbose -i',
        'test:file-upload': 'jest test/upload.test.ts',
        'test-metadata-editor': 'node --test scripts/test-metadata-editor.cjs',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof dopamine !== 'string', String(dopamine));
  assert.deepEqual(
    dopamine.commands.map((c) => c.name).sort(),
    ['jest-test-esm', 'jest-test-file-upload', 'jest-test-main', 'node-test-metadata-editor'],
    JSON.stringify(dopamine.commands),
  );
  assert.ok(
    dopamine.notRun?.some((e) => e.reason.includes('"test-block"') && e.reason.includes('helper')),
    JSON.stringify(dopamine.notRun),
  );
  assert.ok(
    dopamine.notRun?.some((e) => e.reason.includes('"test-file"') && e.reason.includes('helper')),
    JSON.stringify(dopamine.notRun),
  );

  const danglingOnly = planPure({
    'package.json': JSON.stringify({
      scripts: { 'test:block': 'jest -t' },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal(typeof danglingOnly, 'string', JSON.stringify(danglingOnly));

  // Codex 2 finding 2: missing value before another flag (`jest -t --verbose`) is also a helper
  // (goes to notRun beside unit tests), supplying the value (`jest -t sum --verbose`) keeps the
  // filtered suite, and a main `test` script with a missing value (`jest -t`) refuses.
  const midFlagHelper = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'jest',
        'test-block': 'jest -t --verbose',
        'test-filtered': 'jest -t sum --verbose',
      },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.ok(typeof midFlagHelper !== 'string', String(midFlagHelper));
  assert.deepEqual(
    midFlagHelper.commands.map((c) => c.name).sort(),
    ['jest', 'jest-test-filtered'],
    JSON.stringify(midFlagHelper.commands),
  );
  assert.ok(
    midFlagHelper.notRun?.some(
      (e) => e.reason.includes('"test-block"') && e.reason.includes('helper'),
    ),
    JSON.stringify(midFlagHelper.notRun),
  );

  const rootDangling = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest -t' },
      devDependencies: { jest: '29.7.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal(typeof rootDangling, 'string', JSON.stringify(rootDangling));

  // Codex 2 finding 1: unrelated Jest test file + dep-only @playwright/test (no Playwright config,
  // script, or @playwright/test import) must NOT schedule a phantom Playwright command; a real
  // @playwright/test spec file twin DOES schedule Playwright.
  const jestWithDepOnlyPlaywright = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.50.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/math.test.js': "test('adds', () => expect(1 + 1).toBe(2));\n",
  });
  assert.ok(typeof jestWithDepOnlyPlaywright !== 'string', String(jestWithDepOnlyPlaywright));
  assert.deepEqual(
    jestWithDepOnlyPlaywright.commands.map((c) => c.name),
    ['jest'],
    JSON.stringify(jestWithDepOnlyPlaywright.commands),
  );
  assert.ok(
    jestWithDepOnlyPlaywright.notRun?.some((e) => e.reason.includes('@playwright/test')),
    JSON.stringify(jestWithDepOnlyPlaywright.notRun),
  );

  const jestWithRealPlaywrightSpec = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.50.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/math.test.js': "test('adds', () => expect(1 + 1).toBe(2));\n",
    'e2e/home.spec.ts': "import { test } from '@playwright/test';\ntest('home', async () => {});\n",
  });
  assert.ok(typeof jestWithRealPlaywrightSpec !== 'string', String(jestWithRealPlaywrightSpec));
  assert.deepEqual(
    jestWithRealPlaywrightSpec.commands.map((c) => c.name),
    ['jest'],
    JSON.stringify(jestWithRealPlaywrightSpec.commands),
  );
  assert.ok(
    jestWithRealPlaywrightSpec.notRun?.some(
      (e) =>
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(jestWithRealPlaywrightSpec.notRun),
  );

  // Solo Playwright with runtime import (no unit suite) still schedules Playwright.
  const soloRealPlaywrightSpec = planPure({
    'package.json': JSON.stringify({
      devDependencies: { '@playwright/test': '1.50.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'e2e/home.spec.ts': "import { test } from '@playwright/test';\ntest('home', async () => {});\n",
  });
  assert.ok(typeof soloRealPlaywrightSpec !== 'string', String(soloRealPlaywrightSpec));
  assert.deepEqual(
    soloRealPlaywrightSpec.commands.map((c) => c.name),
    ['playwright'],
    JSON.stringify(soloRealPlaywrightSpec.commands),
  );

  // Codex 2 follow-up findings:
  // (a) Unused vitest devDependency beside a Jest-only suite (no vitest config/script) stays in
  //     notRun instead of emitting a phantom `npx --no-install vitest run`.
  const jestWithUnusedVitestDep = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0', vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/math.test.js': "import { test } from '@jest/globals';\ntest('adds', () => {});\n",
  });
  assert.ok(typeof jestWithUnusedVitestDep !== 'string', String(jestWithUnusedVitestDep));
  assert.deepEqual(
    jestWithUnusedVitestDep.commands.map((c) => c.name),
    ['jest'],
    JSON.stringify(jestWithUnusedVitestDep.commands),
  );
  assert.ok(
    jestWithUnusedVitestDep.notRun?.some((e) => e.reason.includes('vitest')),
    JSON.stringify(jestWithUnusedVitestDep.notRun),
  );

  // (b) Type-only imports from @playwright/test (`import type { Page }` or `import { type Page }`)
  //     do not schedule a phantom Playwright suite; a mixed runtime+type import twin DOES.
  const jestWithTypeOnlyPlaywright = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.50.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/math.test.ts':
      "import type { Page } from '@playwright/test';\nimport { type Locator } from '@playwright/test';\nexport type Pair = [Page, Locator];\n",
  });
  assert.ok(typeof jestWithTypeOnlyPlaywright !== 'string', String(jestWithTypeOnlyPlaywright));
  assert.deepEqual(
    jestWithTypeOnlyPlaywright.commands.map((c) => c.name),
    ['jest'],
    JSON.stringify(jestWithTypeOnlyPlaywright.commands),
  );
  assert.ok(
    jestWithTypeOnlyPlaywright.notRun?.some((e) => e.reason.includes('@playwright/test')),
    JSON.stringify(jestWithTypeOnlyPlaywright.notRun),
  );

  // (c) TypeScript import() type queries and semicolon-less import type after a Jest import
  //     also stay Jest-only (no phantom Playwright).
  for (const [label, source] of [
    [
      'import() type query',
      "import { test } from '@jest/globals'\ntype P = import('@playwright/test').Page\ntype M = typeof import('@playwright/test')\ntest('ok', () => {})\n",
    ],
    [
      'semicolon-less import type after Jest import',
      "import { test } from '@jest/globals'\nimport type { Page } from '@playwright/test'\ntest('ok', () => {})\n",
    ],
  ] as const) {
    const typeRefOnly = planPure({
      'package.json': JSON.stringify({
        scripts: { test: 'jest' },
        devDependencies: { jest: '29.7.0', '@playwright/test': '1.50.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'test/math.test.ts': source,
    });
    assert.ok(typeof typeRefOnly !== 'string', `${label}: ${String(typeRefOnly)}`);
    assert.deepEqual(
      typeRefOnly.commands.map((c) => c.name),
      ['jest'],
      `${label}: ${JSON.stringify(typeRefOnly.commands)}`,
    );
    assert.ok(
      typeRefOnly.notRun?.some((e) => e.reason.includes('@playwright/test')),
      `${label}: ${JSON.stringify(typeRefOnly.notRun)}`,
    );
  }

  const jestWithMixedPlaywrightImport = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.50.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/math.test.ts':
      "import { test, type Page } from '@playwright/test';\ntest('ok', async ({ page }: { page: Page }) => void page);\n",
  });
  assert.ok(
    typeof jestWithMixedPlaywrightImport !== 'string',
    String(jestWithMixedPlaywrightImport),
  );
  assert.deepEqual(
    jestWithMixedPlaywrightImport.commands.map((c) => c.name),
    ['jest'],
    JSON.stringify(jestWithMixedPlaywrightImport.commands),
  );
  assert.ok(
    jestWithMixedPlaywrightImport.notRun?.some(
      (e) =>
        e.reason.includes('browser tests (Playwright)') &&
        e.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(jestWithMixedPlaywrightImport.notRun),
  );

  // 2. No synthetic runner planned from a dependency alone without config, script, or test files
  //    (llama.cpp ui/lib/demo and hermes-agent ui-tui/packages/hermes-ink shapes). When a pnpm
  //    member DOES have vitest.config.ts and installs vitest locally (not at root), emit pnpm exec.
  const demoDepOnly = planPure({
    'package.json': JSON.stringify({
      scripts: { check: 'tsc --noEmit' },
      devDependencies: { '@playwright/test': '1.50.0', typescript: '5.9.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/index.ts': 'export const x = 1;\n',
  });
  assert.ok(typeof demoDepOnly !== 'string', String(demoDepOnly));
  assert.equal(demoDepOnly.commands.length, 0);
  assert.deepEqual(demoDepOnly.withoutTests, ['.']);

  const hermesShape = planPure({
    'package.json': JSON.stringify({ name: 'hermes', private: true }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - ui-tui/packages/*\n',
    'apps/web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'ui-tui/packages/hermes-ink/package.json': JSON.stringify({
      name: 'hermes-ink',
      scripts: { check: 'tsc --noEmit' },
      devDependencies: { vitest: '4.0.0' },
    }),
    'ui-tui/packages/hermes-ink/src/index.ts': 'export {};\n',
  });
  assert.ok(typeof hermesShape !== 'string', String(hermesShape));
  assert.equal(hermesShape.commands.length, 1, JSON.stringify(hermesShape.commands));
  assert.ok(
    hermesShape.notRun?.some(
      (e) => e.folder === 'ui-tui/packages/hermes-ink' && e.reason.includes('vitest'),
    ),
    JSON.stringify(hermesShape.notRun),
  );

  const pnpmMemberConfigOnly = planPure({
    'package.json': JSON.stringify({ name: 'ws', private: true }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/ink/package.json': JSON.stringify({
      name: 'ink',
      devDependencies: { vitest: '4.0.0' },
    }),
    'packages/ink/vitest.config.ts': 'export default {};\n',
    'packages/ink/src/a.test.ts': 'export {};\n',
  });
  assert.ok(typeof pnpmMemberConfigOnly !== 'string', String(pnpmMemberConfigOnly));
  assert.equal(pnpmMemberConfigOnly.commands.length, 1);
  assert.equal(pnpmMemberConfigOnly.commands[0]!.tool, 'pnpm');
  assert.ok(argsOf(pnpmMemberConfigOnly.commands[0]!).includes('exec'));

  // 3. Separate member Vitest test:e2e / test:browser / test:visual scripts go to notRun beside
  //    that member's unit test script (dify shape), while a unit script like test:core still runs.
  const difyShape = planPure({
    'package.json': JSON.stringify({ name: 'dify', private: true, packageManager: 'pnpm@10.0.0' }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - cli\n  - web\n  - e2e\n  - packages/*\n',
    'cli/package.json': JSON.stringify({
      name: 'cli',
      scripts: {
        test: 'vp test',
        'test:e2e': 'vp test --config vitest.e2e.config.ts',
        'test:extra': 'vp test run --config vitest.extra.config.ts',
      },
      devDependencies: { 'vite-plus': '0.1.0' },
    }),
    'e2e/package.json': JSON.stringify({
      name: 'e2e',
      scripts: {
        e2e: 'node ./scripts/run-cucumber.ts',
        'test:unit': 'vp test run',
      },
      devDependencies: { '@playwright/test': '1.50.0', 'vite-plus': '0.1.0' },
    }),
    'e2e/tests/readiness.test.ts':
      "import type { Page } from '@playwright/test';\nexport type P = Page;\n",
    'web/package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'vp test --project unit', 'test:browser': 'vp test --project browser' },
      devDependencies: { 'vite-plus': '0.1.0' },
    }),
    'packages/dify-ui/package.json': JSON.stringify({
      name: 'dify-ui',
      scripts: {
        test: 'vp test --project unit',
        'test:visual': 'vp test run --project visual --passWithNoTests',
      },
      devDependencies: { 'vite-plus': '0.1.0' },
    }),
  });
  assert.ok(typeof difyShape !== 'string', String(difyShape));
  assert.equal(difyShape.commands.length, 5, JSON.stringify(difyShape.commands));
  for (const scriptName of ['test:e2e', 'test:browser', 'test:visual']) {
    assert.ok(
      difyShape.notRun?.some(
        (e) => e.reason.includes(`"${scriptName}"`) && e.reason.includes('not in unit tests'),
      ),
      `missing ${scriptName}: ${JSON.stringify(difyShape.notRun)}`,
    );
  }
});

test('V1.145: refusal lines extract real unit scripts, avoid broken examples, and explain own launchers', () => {
  // 1. Visible clean unit script reached from root test chain prints exact repo-derived line:
  //    vuejs/vue shape (pnpm 8, test:unit inside mixed chain).
  const vueShape = planPure({
    'package.json': JSON.stringify({
      packageManager: 'pnpm@8.9.2',
      scripts: {
        test: 'npm run ts-check && npm run test:types && npm run test:unit && npm run test:e2e',
        'ts-check': 'tsc --noEmit',
        'test:types': 'rimraf temp && tsc -p ./types/tsconfig.json',
        'test:unit': 'vitest run test/unit',
        'test:e2e': 'vitest run test/e2e',
      },
      devDependencies: { vitest: '1.6.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.ts': 'export default {};\n',
  });
  assert.equal(typeof vueShape, 'string');
  assert.match(
    String(vueShape),
    /--test-command "pnpm run test:unit --reporter=junit --outputFile=\{reports\}\/vitest-test-unit\.xml" --test-reports "\{reports\}\/vitest-test-unit\.xml"\. This runs only "test:unit"; "ts-check", "test:types", and "test:e2e" are not part of it\./u,
  );
  assert.doesNotMatch(String(vueShape), /npx --no-install/u);

  //    twbs/bootstrap shape (npm-run-all -> js-test -> js-test-unit with Vitest Playwright browser mode).
  const bootstrapShape = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm-run-all lint dist js-test',
        lint: 'eslint .',
        dist: 'rolldown',
        'js-test': 'npm-run-all --parallel js-test-unit js-test-integration',
        'js-test-unit': 'vitest run --config js/tests/vitest.config.mts --coverage',
        'js-test-integration': 'rolldown --config js/tests/integration.mjs',
      },
      devDependencies: { vitest: '4.0.0', '@vitest/browser-playwright': '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'js/tests/vitest.config.mts':
      "import { playwright } from '@vitest/browser-playwright';\nexport default { test: { browser: { enabled: true, provider: playwright() } } };\n",
  });
  assert.equal(typeof bootstrapShape, 'string');
  assert.match(
    String(bootstrapShape),
    /--test-command "npm run js-test-unit -- --reporter=junit --outputFile=\{reports\}\/vitest-js-test-unit\.xml" --test-reports "\{reports\}\/vitest-js-test-unit\.xml" --test-environment PLAYWRIGHT_BROWSERS_PATH\. This runs only "js-test-unit"; "lint", "dist", and "js-test-integration" are not part of it\./u,
  );

  //    immerjs/immer regression shape (leading direct vitest run before build/flow).
  const immerShape = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'vitest run && yarn test:build && yarn test:flow',
        'test:build': 'yarn build && vitest run',
        'test:flow': 'flow',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'yarn.lock': YARN_CLASSIC_LOCK,
    'vitest.config.ts': 'export default {};\n',
  });
  assert.equal(typeof immerShape, 'string');
  assert.match(
    String(immerShape),
    /--test-command "npx --no-install vitest run --reporter=junit --outputFile=\{reports\}\/vitest\.xml" --test-reports "\{reports\}\/vitest\.xml"\. This runs only the first step of "test"; "test:build" and "test:flow" are not part of it\./u,
  );

  //    Omitted build/generation links (both script hops and raw commands) are explicitly named.
  const buildAndSuites = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run build && npm run test:unit && npm run test:e2e',
        build: 'tsc -b',
        'test:unit': 'vitest run',
        'test:e2e': 'vitest run test/e2e',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': 'export default {};\n',
  });
  assert.equal(typeof buildAndSuites, 'string');
  assert.match(
    String(buildAndSuites),
    /This runs only "test:unit"; "build" and "test:e2e" are not part of it\./u,
  );

  const rawBuildBeforeUnit = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'tsc -b && npm run test:unit && node scripts/e2e.js',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': 'export default {};\n',
  });
  assert.equal(typeof rawBuildBeforeUnit, 'string');
  assert.match(
    String(rawBuildBeforeUnit),
    /This runs only "test:unit"; "tsc -b" and "node scripts\/e2e\.js" are not part of it\./u,
  );

  //    Never print a script line when env values stand in front along the path from `test`.
  for (const [label, scripts] of [
    [
      'cross-env in chain before unit script',
      {
        test: 'cross-env SUITE=fast npm run test:unit && node scripts/e2e.js',
        'test:unit': 'vitest run',
      },
    ],
    [
      'inline env var before unit script',
      {
        test: 'NODE_ENV=test npm run test:unit',
        'test:unit': 'vitest run',
      },
    ],
    [
      'chained wrapped hop with npm',
      {
        test: 'npm run test:node',
        'test:node': 'cross-env TEST_SCOPE=node npm run test:unit',
        'test:unit': 'vitest run',
      },
    ],
    [
      'env var in front of npm-run-all',
      {
        test: 'NODE_ENV=test npm-run-all test:unit test:e2e',
        'test:unit': 'vitest run',
        'test:e2e': 'node scripts/e2e.js',
      },
    ],
  ] as const) {
    const wrappedRes = planPure({
      'package.json': JSON.stringify({
        scripts,
        devDependencies: { vitest: '3.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'vitest.config.ts': 'export default {};\n',
    });
    assert.equal(typeof wrappedRes, 'string', label);
    assert.doesNotMatch(String(wrappedRes), /--test-command "/u, label);
    assert.match(String(wrappedRes), /--test-command and --test-reports\./u, label);
  }

  //    Vitest browser mode with a non-Playwright provider (webdriverio) notes the browser requirement,
  //    while disabled browser mode beside enabled coverage does not trigger Playwright or a browser note.
  const wdioBrowser = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:unit && node scripts/e2e.js',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'export default { test: { browser: { enabled: true, provider: "webdriverio" } } };\n',
  });
  assert.equal(typeof wdioBrowser, 'string');
  assert.match(String(wdioBrowser), /--test-command "npm run test:unit/u);
  assert.doesNotMatch(String(wdioBrowser), /PLAYWRIGHT_BROWSERS_PATH/u);
  assert.match(
    String(wdioBrowser),
    /browser mode with another provider, so that browser must be installed\./u,
  );

  const disabledBrowserWithCoverage = planPure({
    'package.json': JSON.stringify({
      scripts: {
        test: 'npm run test:unit && node scripts/e2e.js',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'export default { test: { browser: { enabled: false, provider: "playwright" }, coverage: { enabled: true } } };\n',
  });
  assert.equal(typeof disabledBrowserWithCoverage, 'string');
  assert.match(String(disabledBrowserWithCoverage), /--test-command "npm run test:unit/u);
  assert.doesNotMatch(
    String(disabledBrowserWithCoverage),
    /PLAYWRIGHT_BROWSERS_PATH|browser mode/u,
  );

  // 2. Never fabricate broken npx lines on Yarn PnP, member-only monorepos (n8n), or live server wrappers (shadcn-ui).
  const yarnPnp = planPure({
    'package.json': JSON.stringify({
      packageManager: 'yarn@4.5.0',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '2.0.0' },
    }),
    'yarn.lock': '__metadata:\n  version: 8\n',
  });
  assert.equal(typeof yarnPnp, 'string');
  assert.match(String(yarnPnp), /Plug'n'Play/u);
  assert.doesNotMatch(String(yarnPnp), /--test-command "/u);

  const n8nShape = planPure({
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'turbo run test' },
      devDependencies: { turbo: '2.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'vitest.workspace.ts': 'export default ["packages/*"];\n',
    'packages/utils/package.json': JSON.stringify({
      name: '@n8n/utils',
      scripts: { test: 'custom-runner' },
      devDependencies: { vitest: '2.0.0' },
    }),
  });
  assert.equal(typeof n8nShape, 'string');
  assert.doesNotMatch(String(n8nShape), /npx --no-install/u);
  assert.match(String(n8nShape), /--test-command and --test-reports\./u);

  const turboWithRootVitest = planPure({
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'pnpm@10.0.0',
      scripts: { test: 'turbo run test' },
      devDependencies: { turbo: '2.0.0', vitest: '2.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/utils/package.json': JSON.stringify({
      name: '@mono/utils',
      scripts: { test: 'custom-runner' },
    }),
  });
  assert.equal(typeof turboWithRootVitest, 'string');
  assert.doesNotMatch(String(turboWithRootVitest), /npx --no-install/u);
  assert.match(String(turboWithRootVitest), /--test-command and --test-reports\./u);

  const shadcnShape = planPure({
    'package.json': JSON.stringify({
      private: true,
      packageManager: 'pnpm@10.0.0',
      scripts: {
        test: 'pnpm --filter=v4 registry:build && start-server-and-test v4:dev http://localhost:4000 test:dev',
        'test:dev': 'turbo run test --force --only',
      },
      devDependencies: { turbo: '2.0.0', vitest: '2.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'vitest.config.ts': 'export default {};\n',
    'apps/v4/package.json': JSON.stringify({
      name: 'v4',
      scripts: { 'registry:build': 'pnpm build' },
    }),
  });
  assert.equal(typeof shadcnShape, 'string');
  assert.doesNotMatch(String(shadcnShape), /npx --no-install/u);
  assert.match(String(shadcnShape), /--test-command and --test-reports\./u);

  // 3. Own launchers (react, archify, uptime-kuma, paperclip, vscode shapes) get the 1-sentence
  //    own-launcher refusal naming JUnit XML, never a broken npx line and never mentioning jest;
  //    a build script followed by a real unit runner is NOT misclassified as an own launcher.
  for (const [label, files] of [
    [
      'react shape with member jest config',
      {
        'package.json': JSON.stringify({
          private: true,
          workspaces: ['packages/*'],
          scripts: { test: 'node ./scripts/jest/jest-cli.js' },
          devDependencies: { jest: '29.7.0' },
        }),
        'yarn.lock': YARN_CLASSIC_LOCK,
        'packages/hooks/package.json': JSON.stringify({ name: 'hooks' }),
        'packages/hooks/jest.config.js': 'module.exports = {};\n',
      },
    ],
    [
      'uptime-kuma shape with node --run custom backend + playwright',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'node --run test-backend && node --run test-e2e',
            'test-backend': 'cross-env TEST_BACKEND=1 node extra/run-backend-tests.mjs',
            'test-e2e': 'playwright test',
          },
          devDependencies: { '@playwright/test': '1.50.0' },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
    [
      'paperclip shape with preflight + custom node vitest wrapper',
      {
        'package.json': JSON.stringify({
          packageManager: 'pnpm@9.15.4',
          scripts: {
            test: 'pnpm run test:run',
            'test:run': 'pnpm run preflight && node scripts/run-vitest-stable.mjs',
            preflight: 'node scripts/preflight.mjs',
          },
          devDependencies: { vitest: '3.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'vitest.config.ts': 'export default {};\n',
      },
    ],
    [
      'vscode shape with node -e refusal and member mocharc',
      {
        'package.json': JSON.stringify({
          private: true,
          scripts: {
            test: 'node -e "console.error(\'Run ./scripts/test.sh\'); process.exit(1)"',
          },
          devDependencies: { mocha: '11.0.0' },
        }),
        'pnpm-lock.yaml': PNPM_LOCK_V9,
        'pnpm-workspace.yaml': 'packages:\n  - extensions/*\n',
        'extensions/ext/package.json': JSON.stringify({ name: 'ext' }),
        'extensions/ext/.mocharc.js': 'module.exports = { reporter: "spec" };\n',
      },
    ],
    [
      'custom launcher that already passes junit options',
      {
        'package.json': JSON.stringify({
          scripts: {
            test: 'node scripts/test.js --reporter junit --output reports/junit.xml',
          },
        }),
        'package-lock.json': NPM_LOCK_V3,
      },
    ],
  ] as const) {
    const ans = planPure(files);
    assert.equal(typeof ans, 'string', label);
    assert.match(
      String(ans),
      /`test` is a launcher of your own and Temrax cannot tell whether it writes a JUnit XML report it reads; name the test command and report path with --test-command and --test-reports/u,
      label,
    );
    assert.doesNotMatch(String(ans), /writes no JUnit XML report/u, label);
    assert.doesNotMatch(String(ans), /--test-command "/u, label);
    assert.doesNotMatch(String(ans), /\bjest\b/iu, label);
  }

  const buildBeforeRunner = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'node scripts/build.js && vitest --watch' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.equal(typeof buildBeforeRunner, 'string');
  assert.doesNotMatch(String(buildBeforeRunner), /launcher of your own/u);
});

test('V1.175: avoid broken bare Mocha examples on workspace member refusals, mismatched scripts, and build-gated suites', async (t) => {
  // 1. Workspace member refusal without quotes around `<member>/package.json` (open-api shape):
  //    must not print bare root `npx --no-install mocha` (which runs 0 tests in root).
  const openApi = project(t, {
    'package.json': JSON.stringify({
      name: 'open-api-monorepo',
      workspaces: ['packages/*'],
      scripts: {
        pretest: 'npm run build',
        test: 'npm test --workspaces --if-present',
        build: 'tsc -b packages/*/tsconfig.json',
      },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/express-openapi/package.json': JSON.stringify({
      name: 'express-openapi',
      scripts: { test: '../../bin/mocha' },
    }),
  });
  const openApiRes = await openApi.init();
  assert.equal(openApiRes.exit, EXIT.refused);
  assert.match(
    String(openApiRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(openApiRes.answer.message), /npx --no-install mocha/u);

  // 1b. Workspace member refusal without quotes around `<member>/package.json` with root Vitest
  //     (and root Jest) still eligible without `namesMemberManifest`: must return generic advice,
  //     never unrelated root Vitest or Jest.
  for (const [depName, forbidden] of [
    ['vitest', /npx --no-install vitest/u],
    ['jest', /npx --no-install jest/u],
  ] as const) {
    const memberWithRootRunner = project(t, {
      'package.json': JSON.stringify({
        name: `member-refusal-${depName}`,
        workspaces: ['packages/*'],
        scripts: { test: 'npm test --workspaces --if-present' },
        devDependencies: { [depName]: '3.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'packages/api/package.json': JSON.stringify({
        name: 'api',
        scripts: { test: '../../bin/mocha' },
      }),
    });
    const res = await memberWithRootRunner.init();
    assert.equal(res.exit, EXIT.refused, depName);
    assert.match(
      String(res.answer.message),
      /Name its test command with --test-command and --test-reports\./u,
      depName,
    );
    assert.doesNotMatch(String(res.answer.message), forbidden, depName);
  }

  // 2. Non-Mocha `test` script (`web-test-runner`) with secondary `test:node` Mocha script:
  //    never emit broken bare `npx --no-install mocha`; emit the exact `test:node` script with
  //    explicit disclosure that `test` is omitted.
  const styleDict = project(t, {
    'package.json': JSON.stringify({
      name: 'style-dictionary-shape',
      scripts: {
        test: 'web-test-runner --coverage',
        'test:node': 'mocha -r mocha-hooks.mjs "./__tests__/**/*.test.js"',
      },
      devDependencies: { mocha: '11.0.0', '@web/test-runner': '0.18.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '__tests__/tokens.test.js': 'it("works", () => {});\n',
  });
  const styleDictRes = await styleDict.init();
  assert.equal(styleDictRes.exit, EXIT.refused);
  assert.match(
    String(styleDictRes.answer.message),
    /--test-command "npm run test:node -- --reporter xunit --reporter-options output=\{reports\}\/mocha-test-node\.xml" --test-reports "\{reports\}\/mocha-test-node\.xml"\. This runs only "test:node"; "test" is not part of it\./u,
  );
  assert.doesNotMatch(String(styleDictRes.answer.message), /npx --no-install mocha/u);

  const mochaInFilename = project(t, {
    'package.json': JSON.stringify({
      name: 'mocha-config-filename',
      scripts: { test: 'web-test-runner --config web-test-runner.mocha.config.mjs' },
      devDependencies: { mocha: '11.0.0', '@web/test-runner': '0.18.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'spec/a.js': 'it("works", () => {});\n',
  });
  const mochaInFilenameRes = await mochaInFilename.init();
  assert.equal(mochaInFilenameRes.exit, EXIT.refused);
  assert.match(
    String(mochaInFilenameRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(mochaInFilenameRes.answer.message), /npx --no-install mocha/u);

  // 2b. Piped Mocha command with explicit target (`spec/*.js`) or loader-only `.mocharc.json`
  //     without `spec`: bare `npx --no-install mocha` would drop the target, so stay generic.
  const pipedExplicitTarget = project(t, {
    'package.json': JSON.stringify({
      name: 'piped-mocha-explicit-target',
      scripts: { test: 'mocha "spec/*.js" | tee results.log' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'spec/a.js': 'it("works", () => {});\n',
    'test/helper.js': 'export const helper = true;\n',
  });
  const pipedTargetRes = await pipedExplicitTarget.init();
  assert.equal(pipedTargetRes.exit, EXIT.refused);
  assert.match(
    String(pipedTargetRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(pipedTargetRes.answer.message), /npx --no-install mocha/u);

  const loaderOnlyMochaRc = project(t, {
    'package.json': JSON.stringify({
      name: 'loader-only-mocharc',
      scripts: { test: 'mocha test/*.test.ts | tee mocha.log' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ loader: 'ts-node/esm' }),
    'test/basic.test.ts': 'it("works", () => {});\n',
  });
  const loaderOnlyRes = await loaderOnlyMochaRc.init();
  assert.equal(loaderOnlyRes.exit, EXIT.refused);
  assert.match(
    String(loaderOnlyRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(loaderOnlyRes.answer.message), /npx --no-install mocha/u);

  const loaderOnlyNoCliTarget = project(t, {
    'package.json': JSON.stringify({
      name: 'loader-only-mocharc-bare',
      scripts: { test: 'mocha | tee mocha.log' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ loader: 'ts-node/esm' }),
    'test/basic.test.ts': 'it("works", () => {});\n',
  });
  const loaderOnlyBareRes = await loaderOnlyNoCliTarget.init();
  assert.equal(loaderOnlyBareRes.exit, EXIT.refused);
  assert.match(
    String(loaderOnlyBareRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(loaderOnlyBareRes.answer.message), /npx --no-install mocha/u);

  // 2c. Non-`*.test.*` filenames (`test/basic.ts`, `spec/basic.js`), unmatched `.mocharc` `spec`,
  //     and `.mocharc.yml` `extension: [ts]` with only `.js` files must all stay generic.
  for (const [label, extraFiles] of [
    [
      'loader-only .mocharc.json with test/basic.ts',
      {
        '.mocharc.json': JSON.stringify({ loader: 'ts-node/esm' }),
        'test/basic.ts': 'it("works", () => {});\n',
      },
    ],
    [
      'spec/basic.js without test/ folder',
      {
        'spec/basic.js': 'it("works", () => {});\n',
      },
    ],
    [
      'unmatched spec pattern in .mocharc.json',
      {
        '.mocharc.json': JSON.stringify({ spec: 'spec/*.test.ts' }),
        'test/basic.test.ts': 'it("works", () => {});\n',
      },
    ],
    [
      '.mocharc.yml extension: [ts] with only test/basic.test.js',
      {
        '.mocharc.yml': 'extension: [ts]\n',
        'test/basic.test.js': 'it("works", () => {});\n',
      },
    ],
  ] as const) {
    const unmatched = project(t, {
      'package.json': JSON.stringify({
        name: 'unmatched-mocha-selection',
        scripts: { test: 'mocha | tee mocha.log' },
        devDependencies: { mocha: '11.0.0' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      ...extraFiles,
    });
    const res = await unmatched.init();
    assert.equal(res.exit, EXIT.refused, label);
    assert.match(
      String(res.answer.message),
      /Name its test command with --test-command and --test-reports\./u,
      label,
    );
    assert.doesNotMatch(String(res.answer.message), /npx --no-install mocha/u, label);
  }

  // Valid counterpart for `.mocharc.yml` `extension: [ts]`: matching `test/basic.test.ts` prints bare Mocha.
  const yamlExtMatch = project(t, {
    'package.json': JSON.stringify({
      name: 'yaml-ext-match',
      scripts: { test: 'mocha | tee mocha.log' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.yml': 'extension: [ts]\n',
    'test/basic.test.ts': 'it("works", () => {});\n',
  });
  const yamlExtRes = await yamlExtMatch.init();
  assert.equal(yamlExtRes.exit, EXIT.refused);
  assert.match(
    String(yamlExtRes.answer.message),
    /--test-command "npx --no-install mocha --reporter xunit --reporter-options output=\{reports\}\/mocha\.xml" --test-reports "\{reports\}\/mocha\.xml"/u,
  );

  // 3. Build-gated refusal (`tsc --build`) without a clean standalone unit script (8bitworkshop
  //    shape): must not fall back to bare Mocha or bare Vitest skipping the build.
  const eightBit = project(t, {
    'package.json': JSON.stringify({
      name: 'eightbit-shape',
      scripts: {
        test: 'npm run tsbuild && npm run test-node',
        tsbuild: 'tsc --build tsconfig.json test/tsconfig.json',
        'test-node': 'NODE_PATH=$(pwd) mocha --recursive test/cli gen/test',
      },
      devDependencies: { mocha: '11.0.0', typescript: '5.8.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/cli/basic.js': 'it("works", () => {});\n',
  });
  const eightBitRes = await eightBit.init();
  assert.equal(eightBitRes.exit, EXIT.refused);
  assert.match(
    String(eightBitRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(eightBitRes.answer.message), /npx --no-install mocha/u);

  const buildGatedWithVitest = project(t, {
    'package.json': JSON.stringify({
      name: 'build-gated-vitest-shape',
      scripts: {
        test: 'npm run tsbuild && npm run test-dist',
        tsbuild: 'tsc --build tsconfig.json',
        'test-dist': 'NODE_PATH=$(pwd) vitest run',
      },
      devDependencies: { vitest: '3.0.0', typescript: '5.8.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const buildVitestRes = await buildGatedWithVitest.init();
  assert.equal(buildVitestRes.exit, EXIT.refused);
  assert.match(
    String(buildVitestRes.answer.message),
    /Name its test command with --test-command and --test-reports\./u,
  );
  assert.doesNotMatch(String(buildVitestRes.answer.message), /npx --no-install vitest/u);

  // 4. Valid counterpart A: root Mocha project with top-level `test/*.js` (or `.mocharc.json`
  //    declaring `spec` without explicit CLI target args) still prints bare Mocha.
  const validMocha = project(t, {
    'package.json': JSON.stringify({
      name: 'valid-mocha-root',
      scripts: { test: 'testcafe chrome testcafe/' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/basic.test.js': 'it("works", () => {});\n',
  });
  const validMochaRes = await validMocha.init();
  assert.equal(validMochaRes.exit, EXIT.refused);
  assert.match(
    String(validMochaRes.answer.message),
    /--test-command "npx --no-install mocha --reporter xunit --reporter-options output=\{reports\}\/mocha\.xml" --test-reports "\{reports\}\/mocha\.xml"/u,
  );
  const reentered = await validMocha.init(
    '--test-command',
    'npx --no-install mocha --reporter xunit --reporter-options output={reports}/mocha.xml',
    '--test-reports',
    '{reports}/mocha.xml',
  );
  assert.equal(reentered.exit, EXIT.passed, JSON.stringify(reentered.answer));

  const validMochaRc = project(t, {
    'package.json': JSON.stringify({
      name: 'valid-mocharc-spec',
      scripts: { test: 'mocha | tee mocha.log' },
      devDependencies: { mocha: '11.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    '.mocharc.json': JSON.stringify({ loader: 'ts-node/esm', spec: 'test/*.test.ts' }),
    'test/basic.test.ts': 'it("works", () => {});\n',
  });
  const validMochaRcRes = await validMochaRc.init();
  assert.equal(validMochaRcRes.exit, EXIT.refused);
  assert.match(
    String(validMochaRcRes.answer.message),
    /--test-command "npx --no-install mocha --reporter xunit --reporter-options output=\{reports\}\/mocha\.xml" --test-reports "\{reports\}\/mocha\.xml"/u,
  );

  // 5. Valid counterpart B: build-gated refusal WITH a clean standalone `test:unit` script
  //    (vscode-peacock shape) still prints the extracted `test:unit` example.
  const peacock = project(t, {
    'package.json': JSON.stringify({
      name: 'peacock-shape',
      scripts: {
        test: 'npm run test-compile && npm run just-test && npm run test:unit',
        'test-compile': 'tsc -p ./ && npm run webpack',
        'just-test': 'node ./out/test/runTest.js',
        'test:unit': 'vitest run',
      },
      devDependencies: { vitest: '3.0.0', typescript: '5.8.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  const peacockRes = await peacock.init();
  assert.equal(peacockRes.exit, EXIT.refused);
  assert.match(
    String(peacockRes.answer.message),
    /--test-command "npm run test:unit -- --reporter=junit --outputFile=\{reports\}\/vitest-test-unit\.xml" --test-reports "\{reports\}\/vitest-test-unit\.xml"/u,
  );
});

test('devEngines.packageManager classifies the package manager and disables pnpm >= 10 self-management', async (t) => {
  // sql-formatter shape: devEngines.packageManager declares pnpm 11.9.0+sha512 without top-level packageManager.
  const sqlFormatter = decideProject(t, {
    'package.json': JSON.stringify({
      name: 'sql-formatter',
      devEngines: {
        packageManager: {
          name: 'pnpm',
          version: '11.9.0+sha512.0123456789abcdef',
          onFail: 'download',
        },
      },
      scripts: { test: 'jest' },
      devDependencies: { jest: '30.5.2' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  const sqlRes = await sqlFormatter.init();
  assert.equal(sqlRes.exit, EXIT.passed, JSON.stringify(sqlRes.answer));
  assert.equal(sqlRes.answer.stack, 'command');
  const [sqlCmd] = sqlFormatter.stack().commands!;
  assert.equal(sqlCmd!.tool, 'pnpm');
  assert.deepEqual(sqlCmd!.args?.slice(0, 4), [
    '--config.manage-package-manager-versions=false',
    '--config.verify-deps-before-run=false',
    'run',
    'test',
  ]);

  // pnpm 10 disables version self-management only; pnpm 11 also disables verify-deps-before-run.
  const pnpm10DevEngine = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'pnpm', version: '10.12.0' } },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.notEqual(typeof pnpm10DevEngine, 'string');
  assert.deepEqual(
    (
      pnpm10DevEngine as { readonly commands: readonly { readonly args?: readonly string[] }[] }
    ).commands[0]!.args?.slice(0, 3),
    ['--config.manage-package-manager-versions=false', 'run', 'test'],
  );

  const pnpm11TopLevel = planPure({
    'package.json': JSON.stringify({
      packageManager: 'pnpm@11.9.0+sha512.0123456789abcdef',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.notEqual(typeof pnpm11TopLevel, 'string');
  assert.deepEqual(
    (
      pnpm11TopLevel as { readonly commands: readonly { readonly args?: readonly string[] }[] }
    ).commands[0]!.args?.slice(0, 4),
    [
      '--config.manage-package-manager-versions=false',
      '--config.verify-deps-before-run=false',
      'run',
      'test',
    ],
  );

  // Whole-major exclusions (`>10`, `>10.x`), combined lower bounds (`>=10 >=11`), and `~>` tilde
  // require pnpm 11, while `>10.0` and `>10.0.0` still allow pnpm 10.
  for (const [label, version, expectPnpm11] of [
    ['>10', '>10', true],
    ['>10.x', '>10.x', true],
    ['11.x || >10', '11.x || >10', true],
    ['>=10 >=11', '>=10 >=11', true],
    ['~>11.2.0', '~>11.2.0', true],
    ['~> 11.2.0', '~> 11.2.0', true],
    ['>10.0 allows pnpm 10', '>10.0', false],
    ['>10.0.0 allows pnpm 10', '>10.0.0', false],
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({
        devEngines: { packageManager: { name: 'pnpm', version } },
        scripts: { test: 'jest' },
        devDependencies: { jest: '^29.0.0' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    assert.notEqual(typeof res, 'string', `${label}: ${String(res)}`);
    const args = (res as { readonly commands: readonly { readonly args?: readonly string[] }[] })
      .commands[0]!.args!;
    assert.equal(args[0], '--config.manage-package-manager-versions=false', label);
    assert.equal(
      args.includes('--config.verify-deps-before-run=false'),
      expectPnpm11,
      `${label}: ${JSON.stringify(args)}`,
    );
  }

  // Yarn >1 excludes Yarn 1 (refuses default PnP), while >1.0.0 still allows Yarn 1.
  const yarnGt1 = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'yarn', version: '>1' } },
      scripts: { test: 'jest' },
      devDependencies: { jest: '^29.0.0' },
    }),
  });
  assert.equal(typeof yarnGt1, 'string');
  assert.match(String(yarnGt1), /Plug'n'Play/u);

  const yarnGt100 = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'yarn', version: '>1.0.0' } },
      scripts: { test: 'jest' },
      devDependencies: { jest: '^29.0.0' },
    }),
  });
  assert.notEqual(typeof yarnGt100, 'string');
  assert.equal(
    (yarnGt100 as { readonly commands: readonly { readonly tool: string }[] }).commands[0]!.tool,
    'yarn',
  );

  // Range and array forms of devEngines.packageManager that require pnpm >= 10 enable the flag;
  // versions allowing pnpm < 10 or malformed values leave it off.
  for (const [label, packageManager, expectFlag] of [
    ['pinned 10.0.0', { name: 'pnpm', version: '10.0.0' }, true],
    ['caret ^10.12.0', { name: 'pnpm', version: '^10.12.0' }, true],
    ['tilde ~10.2.0', { name: 'pnpm', version: '~10.2.0' }, true],
    ['strict whole major >9', { name: 'pnpm', version: '>9' }, true],
    ['strict whole major >9.x', { name: 'pnpm', version: '>9.x' }, true],
    ['combined lower bounds >=9 >=10', { name: 'pnpm', version: '>=9 >=10' }, true],
    ['strict minor >9.0.0 still allows 9', { name: 'pnpm', version: '>9.0.0' }, false],
    ['bounded >= 10.0.0 < 12.0.0', { name: 'pnpm', version: '>= 10.0.0 < 12.0.0' }, true],
    ['wildcard 10.x', { name: 'pnpm', version: '10.x' }, true],
    ['bare major 10', { name: 'pnpm', version: '10' }, true],
    ['prerelease 10.0.0-rc.1', { name: 'pnpm', version: '10.0.0-rc.1' }, true],
    ['disjunction >=10.0.0 || >=11.0.0', { name: 'pnpm', version: '>=10.0.0 || >=11.0.0' }, true],
    ['hyphen range 10.0.0 - 11.9.0', { name: 'pnpm', version: '10.0.0 - 11.9.0' }, true],
    ['single-element array', [{ name: 'pnpm', version: '11.9.0' }], true],
    [
      'multi-entry pnpm >= 10 array',
      [
        { name: 'pnpm', version: '10.x' },
        { name: 'pnpm', version: '11.x' },
      ],
      true,
    ],
    [
      'multi-manager array falls back to pnpm-lock.yaml and keeps flag',
      [
        { name: 'pnpm', version: '>=10.0.0' },
        { name: 'npm', version: '>=10.0.0' },
      ],
      true,
    ],
    ['pnpm 9.15.0', { name: 'pnpm', version: '9.15.0' }, false],
    ['caret ^9.15.0', { name: 'pnpm', version: '^9.15.0' }, false],
    ['bounded >=9.0.0 <11.0.0', { name: 'pnpm', version: '>=9.0.0 <11.0.0' }, false],
    ['disjunction 9.x || 10.x', { name: 'pnpm', version: '9.x || 10.x' }, false],
    ['hyphen range 9.0.0 - 11.0.0', { name: 'pnpm', version: '9.0.0 - 11.0.0' }, false],
    ['upper bound only <10.0.0', { name: 'pnpm', version: '<10.0.0' }, false],
    ['upper bound only <=10.0.0', { name: 'pnpm', version: '<=10.0.0' }, false],
    ['wildcard *', { name: 'pnpm', version: '*' }, false],
    ['latest tag', { name: 'pnpm', version: 'latest' }, false],
    ['missing version', { name: 'pnpm' }, false],
    [
      'mixed 9 and 10 pnpm array',
      [
        { name: 'pnpm', version: '9.15.0' },
        { name: 'pnpm', version: '10.0.0' },
      ],
      false,
    ],
  ] as const) {
    const res = planPure({
      'package.json': JSON.stringify({
        devEngines: { packageManager },
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '3.0.0' },
      }),
      'pnpm-lock.yaml': PNPM_LOCK_V9,
    });
    assert.notEqual(typeof res, 'string', `${label}: ${String(res)}`);
    const [cmd] = (
      res as {
        readonly commands: readonly { readonly tool: string; readonly args?: readonly string[] }[];
      }
    ).commands;
    assert.equal(cmd!.tool, 'pnpm', label);
    assert.equal(
      cmd!.args?.[0] === '--config.manage-package-manager-versions=false',
      expectFlag,
      `${label}: ${JSON.stringify(cmd!.args)}`,
    );
  }

  // Top-level packageManager takes precedence over devEngines.packageManager.
  const topLevelWins = planPure({
    'package.json': JSON.stringify({
      packageManager: 'pnpm@9.15.0',
      devEngines: { packageManager: { name: 'pnpm', version: '11.9.0' } },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
  });
  assert.notEqual(typeof topLevelWins, 'string');
  assert.equal(
    (topLevelWins as { readonly commands: readonly { readonly args?: readonly string[] }[] })
      .commands[0]!.args?.[0],
    'run',
  );

  // Unique devEngines.packageManager selects pnpm even over a competing lockfile, and flags Yarn Berry PnP.
  const pnpmOverNpmLock = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'pnpm', version: '11.9.0' } },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.notEqual(typeof pnpmOverNpmLock, 'string');
  assert.equal(
    (pnpmOverNpmLock as { readonly commands: readonly { readonly tool: string }[] }).commands[0]!
      .tool,
    'pnpm',
  );

  const yarnBerryDevEngine = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'yarn', version: '^4.5.0' } },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
  });
  assert.equal(typeof yarnBerryDevEngine, 'string');
  assert.match(String(yarnBerryDevEngine), /Plug'n'Play/u);

  const yarnBerryNodeModules = planPure({
    'package.json': JSON.stringify({
      devEngines: { packageManager: { name: 'yarn', version: '4.5.0' } },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    '.yarnrc.yml': 'nodeLinker: node-modules\n',
  });
  assert.notEqual(typeof yarnBerryNodeModules, 'string');
  assert.equal(
    (yarnBerryNodeModules as { readonly commands: readonly { readonly tool: string }[] })
      .commands[0]!.tool,
    'yarn',
  );

  // Unknown or malformed devEngines.packageManager falls back cleanly to lockfile detection.
  const malformedDevEngine = planPure({
    'package.json': JSON.stringify({
      devEngines: {
        packageManager: [
          { name: 'pnpm', version: '11.9.0' },
          { name: 'custom-pm', version: '1.0.0' },
        ],
      },
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
  });
  assert.notEqual(typeof malformedDevEngine, 'string');
  assert.equal(
    (malformedDevEngine as { readonly commands: readonly { readonly tool: string }[] }).commands[0]!
      .tool,
    'npm',
  );
});

test('V1.192 services: JS preset forwards DOCKER_HOST when testcontainers or @testcontainers/* is declared', () => {
  const vitestTc = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0', testcontainers: '10.18.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/db.test.js': '',
  });
  assert.notEqual(typeof vitestTc, 'string');
  assert.ok(
    (vitestTc as { readonly environment: readonly string[] }).environment.includes('DOCKER_HOST'),
  );

  const scopedTc = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0', '@testcontainers/postgresql': '10.18.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/db.test.js': '',
  });
  assert.notEqual(typeof scopedTc, 'string');
  assert.ok(
    (scopedTc as { readonly environment: readonly string[] }).environment.includes('DOCKER_HOST'),
  );

  // Built-in `node --test` with testcontainers switches off keepAdapter so DOCKER_HOST is forwarded.
  const nodeTc = planPure({
    'package.json': JSON.stringify({
      scripts: { test: 'node --test' },
      devDependencies: { testcontainers: '10.18.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'test/db.test.js': '',
  });
  assert.notEqual(typeof nodeTc, 'string');
  assert.equal((nodeTc as { readonly keepAdapter?: boolean }).keepAdapter, false);
  assert.ok(
    (nodeTc as { readonly environment: readonly string[] }).environment.includes('DOCKER_HOST'),
  );

  // Refusal twins: plain project, description-only mention, or fake package name must NOT forward DOCKER_HOST.
  for (const pkg of [
    {
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
      description: 'uses testcontainers in prose only',
    },
    {
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0', 'testcontainers-fake': '1.0.0' },
    },
  ]) {
    const plain = planPure({
      'package.json': JSON.stringify(pkg),
      'package-lock.json': NPM_LOCK_V3,
      'test/db.test.js': '',
    });
    assert.notEqual(typeof plain, 'string');
    assert.ok(
      !(plain as { readonly environment: readonly string[] }).environment.includes('DOCKER_HOST'),
    );
  }

  // Workspace member declaring @testcontainers/* covered by root Vitest forwards DOCKER_HOST.
  const wsCovered = planPure({
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/api/package.json': JSON.stringify({
      name: '@demo/api',
      devDependencies: { '@testcontainers/postgresql': '10.18.0' },
    }),
    'packages/api/test/db.test.js': '',
  });
  assert.notEqual(typeof wsCovered, 'string');
  assert.ok(
    (wsCovered as { readonly environment: readonly string[] }).environment.includes('DOCKER_HOST'),
  );

  // Excluded workspace member declaring testcontainers must NOT leak DOCKER_HOST to unrelated tested member.
  const wsExcluded = planPure({
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'npm --workspace=packages/core run test' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({
      name: '@demo/core',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0' },
    }),
    'packages/core/test/unit.test.js': '',
    'packages/infra/package.json': JSON.stringify({
      name: '@demo/infra',
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.0.0', testcontainers: '10.18.0' },
    }),
    'packages/infra/test/db.test.js': '',
  });
  assert.notEqual(typeof wsExcluded, 'string');
  assert.ok(
    !(wsExcluded as { readonly environment: readonly string[] }).environment.includes(
      'DOCKER_HOST',
    ),
  );

  // A skipped Playwright E2E suite in a workspace member must NOT drop DOCKER_HOST when the root
  // Node or Vitest command still runs that member's unit/integration tests.
  for (const [label, rootPkg] of [
    [
      'root-node',
      {
        workspaces: ['packages/*'],
        scripts: { test: 'node --test' },
      },
    ],
    [
      'root-vitest',
      {
        workspaces: ['packages/*'],
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '3.0.0' },
      },
    ],
    [
      'root-node-positional-api',
      {
        workspaces: ['packages/*'],
        scripts: { test: 'node --test packages/core/test packages/api/test' },
      },
    ],
  ] as const) {
    const wsSkippedPw = planPure({
      'package.json': JSON.stringify(rootPkg),
      'package-lock.json': NPM_LOCK_V3,
      'packages/core/package.json': JSON.stringify({ name: '@demo/core' }),
      'packages/core/test/unit.test.js': '',
      'packages/api/package.json': JSON.stringify({
        name: '@demo/api',
        scripts: { 'test:e2e': 'playwright test' },
        devDependencies: {
          testcontainers: '10.18.0',
          '@playwright/test': '1.52.0',
        },
      }),
      'packages/api/playwright.config.ts': 'export default {};\n',
      'packages/api/e2e/smoke.spec.ts': '',
      'packages/api/test/db.test.js': '',
    });
    assert.notEqual(typeof wsSkippedPw, 'string', label);
    assert.ok(
      (wsSkippedPw as { readonly environment: readonly string[] }).environment.includes(
        'DOCKER_HOST',
      ),
      label,
    );
    if (label === 'root-node') {
      assert.equal((wsSkippedPw as { readonly keepAdapter?: boolean }).keepAdapter, false, label);
    }
  }

  // Refusal twin: root positional Node command that only runs packages/core must NOT leak
  // DOCKER_HOST from a member whose only suite is a skipped Playwright E2E suite.
  const wsUnreachedPwOnly = planPure({
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      scripts: { test: 'node --test packages/core/test' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'packages/core/package.json': JSON.stringify({ name: '@demo/core' }),
    'packages/core/test/unit.test.js': '',
    'packages/e2e/package.json': JSON.stringify({
      name: '@demo/e2e',
      scripts: { 'test:e2e': 'playwright test' },
      devDependencies: {
        testcontainers: '10.18.0',
        '@playwright/test': '1.52.0',
      },
    }),
    'packages/e2e/playwright.config.ts': 'export default {};\n',
    'packages/e2e/e2e/smoke.spec.ts': '',
  });
  assert.notEqual(typeof wsUnreachedPwOnly, 'string');
  assert.ok(
    !(wsUnreachedPwOnly as { readonly environment: readonly string[] }).environment.includes(
      'DOCKER_HOST',
    ),
  );
});

test('JavaScript preset ignores --passWithNoTests, skips missing extra configs, and gates env-bound root test:e2e', () => {
  // 1. quickadd shape: Vitest keeps test:coverage even without visible thresholds,
  //    and root test:e2e config reading a custom process.env variable goes to notRun.
  const quickadd = planPure({
    'package.json': JSON.stringify({
      name: 'quickadd',
      scripts: {
        test: 'vitest run --config vitest.config.mts --passWithNoTests',
        'test:coverage': 'vitest run --config vitest.config.mts --coverage',
        'test:e2e': 'vitest run --config vitest.e2e.config.mts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.mts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
    'vitest.e2e.config.mts':
      'const parallel = Boolean(process.env.OBSIDIAN_E2E_VAULT_PATH);\n' +
      'export default { test: { include: ["tests/e2e/**/*.test.ts"], fileParallelism: parallel } };\n',
    'src/core.test.ts': '',
    'tests/e2e/vault.test.ts': '',
  });
  assert.ok(typeof quickadd !== 'string', String(quickadd));
  assert.deepEqual(quickadd.commands.map(scriptKeyOfCommand), ['test', 'test:coverage']);
  assert.ok(
    quickadd.notRun?.some(
      (entry) =>
        entry.folder === '.' &&
        entry.reason.includes('"test:e2e"') &&
        entry.reason.includes('end-to-end'),
    ),
  );

  // The coverage run also stays with visible thresholds, and clean root test:e2e runs.
  const quickaddWithThresholdsAndCleanE2e = planPure({
    'package.json': JSON.stringify({
      name: 'quickadd-thresholds',
      scripts: {
        test: 'vitest run --config vitest.config.mts --pass-with-no-tests',
        'test:coverage': 'vitest run --config vitest.config.mts --coverage',
        'test:e2e': 'vitest run --config vitest.e2e.config.mts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK_V9,
    'vitest.config.mts':
      'export default { test: { include: ["src/**/*.test.ts"], coverage: { thresholds: { lines: 80 } } } };\n',
    'vitest.e2e.config.mts':
      'const retries = process.env.CI ? 2 : 0;\n' +
      'export default { test: { include: ["tests/e2e/**/*.test.ts"], retry: retries } };\n',
    'src/core.test.ts': '',
    'tests/e2e/smoke.test.ts': '',
  });
  assert.ok(
    typeof quickaddWithThresholdsAndCleanE2e !== 'string',
    String(quickaddWithThresholdsAndCleanE2e),
  );
  assert.deepEqual(quickaddWithThresholdsAndCleanE2e.commands.map(scriptKeyOfCommand).sort(), [
    'test',
    'test:coverage',
    'test:e2e',
  ]);

  // 2. thunderhub shape: Jest --passWithNoTests matches test:cov without thresholds,
  //    and test:e2e referencing a missing --config file goes to notRun instead of failing at runtime.
  const thunderhub = planPure({
    'package.json': JSON.stringify({
      name: 'thunderhub',
      scripts: {
        test: 'jest --passWithNoTests',
        'test:cov': 'jest --coverage',
        'test:e2e': 'jest --config ./test/jest-e2e.json',
      },
      jest: { rootDir: 'src', testRegex: '.*\\.spec\\.ts$' },
      devDependencies: { jest: '30.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/server/app.spec.ts': '',
  });
  assert.ok(typeof thunderhub !== 'string', String(thunderhub));
  assert.deepEqual(thunderhub.commands.map(scriptKeyOfCommand), ['test']);
  assert.ok(
    thunderhub.notRun?.some(
      (entry) =>
        entry.folder === '.' &&
        entry.reason.includes('"test:e2e"') &&
        entry.reason.includes('test/jest-e2e.json'),
    ),
  );

  // Valid twin B: when ./test/jest-e2e.json actually exists in Git, test:e2e still runs.
  const thunderhubWithE2eConfig = planPure({
    'package.json': JSON.stringify({
      name: 'thunderhub-with-e2e',
      scripts: {
        test: 'jest --pass-with-no-tests',
        'test:cov': 'jest --coverage',
        'test:e2e': 'jest --config ./test/jest-e2e.json',
        'test:inline': 'jest --config \'{"testRegex":"extra.spec.js"}\'',
      },
      jest: { rootDir: 'src', testRegex: '.*\\.spec\\.ts$' },
      devDependencies: { jest: '30.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'src/server/app.spec.ts': '',
    'test/jest-e2e.json': JSON.stringify({ rootDir: '.', testRegex: '.e2e-spec.ts$' }),
    'test/app.e2e-spec.ts': '',
    'extra.spec.js': '',
  });
  assert.ok(typeof thunderhubWithE2eConfig !== 'string', String(thunderhubWithE2eConfig));
  assert.deepEqual(thunderhubWithE2eConfig.commands.map(scriptKeyOfCommand).sort(), [
    'test',
    'test:e2e',
    'test:inline',
  ]);

  // Valid twin C: root test:e2e reading an optional env var with fallback (`??` / `||`) still runs.
  const optionalEnvE2e = planPure({
    'package.json': JSON.stringify({
      name: 'optional-env-e2e',
      scripts: {
        test: 'vitest run',
        'test:e2e': 'vitest run --config vitest.e2e.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts': 'export default { test: { include: ["src/**/*.test.ts"] } };\n',
    'vitest.e2e.config.ts':
      'export default { test: { include: ["e2e/**/*.test.ts"], testTimeout: Number(process.env.TEST_MS ?? 5000) } };\n',
    'src/a.test.ts': '',
    'e2e/b.test.ts': '',
  });
  assert.ok(typeof optionalEnvE2e !== 'string', String(optionalEnvE2e));
  assert.deepEqual(optionalEnvE2e.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:e2e']);
});

test('Vitest keeps scripts that name a configuration explicitly beside an implicit run', () => {
  const base = "export default { test: { include: ['test/*.test.ts'] } };";
  const scripts = (second: string, selection = '', file = 'vitest.extra.config.ts') => {
    const plan = planPure({
      'package.json': JSON.stringify({
        scripts: {
          test: 'vitest run' + selection,
          'test:second': 'vitest run --config ' + file + selection,
        },
        devDependencies: { vitest: '4.1.10' },
      }),
      'package-lock.json': NPM_LOCK_V3,
      'vitest.config.ts': base,
      'vitest.extra.config.ts': second,
      'setup.ts': 'globalThis.extra = true;',
      'test/a.test.ts': '',
    });
    assert.ok(typeof plan !== 'string', String(plan));
    return plan.commands.map(scriptKeyOfCommand);
  };
  assert.deepEqual(scripts(base.replace('include:', "setupFiles: ['./setup.ts'], include:")), [
    'test',
    'test:second',
  ]);
  assert.deepEqual(scripts(base.replace('test:', "define: { FLAG: 'true' }, test:")), [
    'test',
    'test:second',
  ]);
  assert.deepEqual(scripts(base), ['test', 'test:second']);
  for (const selection of ['', ' --project unit']) {
    assert.deepEqual(scripts(base, selection, 'vitest.config.ts'), ['test', 'test:second']);
  }
});

test('Vitest subsets and merged configurations each keep their own script', () => {
  // The unit, core and coverage scripts use three different configurations.
  const subboost = planPure({
    'package.json': JSON.stringify({
      name: 'subboost',
      private: true,
      workspaces: ['packages/*', 'local'],
      scripts: {
        'test:unit': 'vitest run',
        'test:core': 'vitest run --config vitest.core.config.ts',
        'test:coverage': 'vitest run --config vitest.coverage.ts --coverage',
      },
      devDependencies: { vitest: '5.0.5', '@vitest/coverage-v8': '5.0.5' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({\n' +
      '  test: {\n' +
      '    environment: "node",\n' +
      '    include: [\n' +
      '      "packages/core/src/**/*.test.ts",\n' +
      '      "packages/ui/src/**/*.test.ts",\n' +
      '      "local/**/*.test.ts",\n' +
      '    ],\n' +
      '  },\n' +
      '});\n',
    'vitest.core.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({\n' +
      '  test: {\n' +
      '    include: ["packages/core/src/**/*.test.ts"],\n' +
      '  },\n' +
      '});\n',
    'vitest.coverage.ts':
      'import { defineConfig, mergeConfig } from "vitest/config";\n' +
      'import baseConfig from "./vitest.config";\n' +
      'export default mergeConfig(\n' +
      '  baseConfig,\n' +
      '  defineConfig({\n' +
      '    test: {\n' +
      '      include: ["test/**/*.test.ts"],\n' +
      '      coverage: {\n' +
      '        include: ["packages/**/*.ts"],\n' +
      '        exclude: ["**/*.test.ts"],\n' +
      '        thresholds: { lines: 97 },\n' +
      '      },\n' +
      '    },\n' +
      '  }),\n' +
      ');\n',
    'packages/core/package.json': JSON.stringify({ name: '@subboost/core' }),
    'packages/core/src/a.test.ts': '',
    'packages/ui/package.json': JSON.stringify({ name: '@subboost/ui' }),
    'packages/ui/src/b.test.ts': '',
    'local/package.json': JSON.stringify({ name: '@subboost/local' }),
    'local/c.test.ts': '',
    'test/extra.test.ts': '',
  });
  assert.ok(typeof subboost !== 'string', String(subboost));
  const [unit, ...extra] = subboost.commands;
  assert.equal(unit?.tool, 'npx');
  assert.deepEqual(unit?.args?.slice(0, 3), ['--no-install', 'vitest', 'run']);
  assert.deepEqual(extra.map(scriptKeyOfCommand).sort(), [
    'test:core',
    'test:coverage',
    'test:unit',
  ]);
  assert.equal(subboost.notRun, undefined, JSON.stringify(subboost.notRun));

  // 2. Negative twin A: disjoint Vitest include globs both run.
  const disjoint = planPure({
    'package.json': JSON.stringify({
      name: 'disjoint-vitest',
      scripts: {
        test: 'vitest run',
        'test:extra': 'vitest run --config vitest.extra.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/unit/**/*.test.ts"] } });\n',
    'vitest.extra.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/integration/**/*.test.ts"] } });\n',
    'src/unit/a.test.ts': '',
    'src/integration/b.test.ts': '',
  });
  assert.ok(typeof disjoint !== 'string', String(disjoint));
  assert.deepEqual(disjoint.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:extra']);

  // 3. Negative twin B: same include under a different test environment both run.
  const diffEnv = planPure({
    'package.json': JSON.stringify({
      name: 'diff-env-vitest',
      scripts: {
        test: 'vitest run',
        'test:dom': 'vitest run --config vitest.dom.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { environment: "node", include: ["src/**/*.test.ts"] } });\n',
    'vitest.dom.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { environment: "jsdom", include: ["src/**/*.test.ts"] } });\n',
    'src/a.test.ts': '',
  });
  assert.ok(typeof diffEnv !== 'string', String(diffEnv));
  assert.deepEqual(diffEnv.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:dom']);

  // 4. Negative twin C: a test:e2e script using mergeConfig does not replace the unit test script.
  const e2eMerge = planPure({
    'package.json': JSON.stringify({
      name: 'e2e-merge-vitest',
      scripts: {
        test: 'vitest run',
        'test:e2e': 'vitest run --config vitest.e2e.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/**/*.test.ts"] } });\n',
    'vitest.e2e.config.ts':
      'import { defineConfig, mergeConfig } from "vitest/config";\n' +
      'import baseConfig from "./vitest.config";\n' +
      'export default mergeConfig(baseConfig, defineConfig({ test: { include: ["e2e/**/*.test.ts"] } }));\n',
    'src/a.test.ts': '',
    'e2e/b.test.ts': '',
  });
  assert.ok(typeof e2eMerge !== 'string', String(e2eMerge));
  assert.deepEqual(e2eMerge.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:e2e']);

  // 5. Negative twins D–F: identical include with different root or testNamePattern, or an opaque
  //    mergeConfig(base, variable) override, must keep both suites running.
  const diffRoot = planPure({
    'package.json': JSON.stringify({
      name: 'diff-root-vitest',
      scripts: {
        test: 'vitest run',
        'test:extra': 'vitest run --config vitest.beta.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ root: "alpha", test: { include: ["src/**/*.test.ts"] } });\n',
    'vitest.beta.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ root: "beta", test: { include: ["src/**/*.test.ts"] } });\n',
    'alpha/src/a.test.ts': '',
    'beta/src/b.test.ts': '',
  });
  assert.ok(typeof diffRoot !== 'string', String(diffRoot));
  assert.deepEqual(diffRoot.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:extra']);

  const diffNamePattern = planPure({
    'package.json': JSON.stringify({
      name: 'diff-pattern-vitest',
      scripts: {
        test: 'vitest run',
        'test:extra': 'vitest run --config vitest.second.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/**/*.test.ts"], testNamePattern: "first" } });\n',
    'vitest.second.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/**/*.test.ts"], testNamePattern: "second" } });\n',
    'src/a.test.ts': '',
  });
  assert.ok(typeof diffNamePattern !== 'string', String(diffNamePattern));
  assert.deepEqual(diffNamePattern.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:extra']);

  const opaqueMerge = planPure({
    'package.json': JSON.stringify({
      name: 'opaque-merge-vitest',
      scripts: {
        test: 'vitest run',
        'test:extra': 'vitest run --config vitest.second.config.ts',
      },
      devDependencies: { vitest: '4.0.0' },
    }),
    'package-lock.json': NPM_LOCK_V3,
    'vitest.config.ts':
      'import { defineConfig } from "vitest/config";\n' +
      'export default defineConfig({ test: { include: ["src/**/*.test.ts"] } });\n',
    'vitest.second.config.ts':
      'import { mergeConfig } from "vitest/config";\n' +
      'import base from "./vitest.config";\n' +
      'const narrow = { test: { exclude: ["src/**"], include: ["beta/**/*.test.ts"] } };\n' +
      'export default mergeConfig(base, narrow);\n',
    'src/a.test.ts': '',
    'beta/b.test.ts': '',
  });
  assert.ok(typeof opaqueMerge !== 'string', String(opaqueMerge));
  assert.deepEqual(opaqueMerge.commands.map(scriptKeyOfCommand).sort(), ['test', 'test:extra']);
});
