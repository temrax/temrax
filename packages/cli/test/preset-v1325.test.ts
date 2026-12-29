// V1.325 static setup accuracy tests: real repository shapes and quiet/valid twins for remaining
// silent gaps (Q) and statically curable wrong commands (W).
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { test } from 'node:test';
import { accountForRepositoryTests, type ObservedPreset } from '../src/presets/account.ts';
import { commands as dotnetCommands } from '../src/presets/dotnet.ts';
import { findProjects, notingNotRun, type TestsNotRun } from '../src/presets/index.ts';
import { packageTests } from '../src/presets/rust-tests.ts';
import type { PresetCommand } from '../src/presets/types.ts';

type Files = Readonly<Record<string, string>>;

function scan(files: Files) {
  const paths = Object.keys(files).sort();
  const read = (file: string) => files[file] ?? null;
  const notRun: TestsNotRun[] = [];
  const projects = notingNotRun(findProjects(paths), notRun);
  const commands: PresetCommand[] = [];
  const observed: ObservedPreset[] = [];
  let refused: string | null = null;
  for (const project of projects) {
    const prefix = project.folder === '.' ? '' : `${project.folder}/`;
    const subPaths =
      project.folder === '.'
        ? paths
        : paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
    const subRead = (p: string) => read(project.folder === '.' ? p : posix.join(project.folder, p));
    const answer = project.preset.commands({ paths: subPaths, read: subRead });
    if (typeof answer === 'string') {
      refused = answer;
    } else {
      const prefixed = answer.commands.map((cmd) => ({
        ...cmd,
        cwd:
          project.folder === '.'
            ? cmd.cwd
            : cmd.cwd
              ? posix.join(project.folder, cmd.cwd)
              : project.folder,
      }));
      commands.push(...prefixed);
      observed.push({
        folder: project.folder,
        technology: project.preset.title,
        commands: prefixed,
        withoutTests: (answer.withoutTests ?? []).map((empty) =>
          project.folder === '.'
            ? empty
            : empty === '.'
              ? project.folder
              : posix.join(project.folder, empty),
        ),
      });
      for (const entry of answer.notRun ?? []) {
        notRun.push({
          technology: project.preset.title,
          folder:
            project.folder === '.'
              ? entry.folder
              : entry.folder === '.'
                ? project.folder
                : posix.join(project.folder, entry.folder),
          file: project.folder === '.' ? entry.file : posix.join(project.folder, entry.file),
          reason: entry.reason,
        });
      }
    }
  }
  const extra = accountForRepositoryTests({ paths, read, observed, notRun });
  return { commands, notRun: [...notRun, ...extra], refused };
}

const GO_MOD = 'module example.com/app\n\ngo 1.24\n';
const GO_TEST = 'package app\n\nimport "testing"\n\nfunc TestOk(t *testing.T) {}\n';

test('V1.325 Commit 1: account names Shell test scripts (*-test.sh, scripts/*_test.sh, covered tests/integration*.sh) with quiet twins', () => {
  // CarterCommunity/Carter shape: root hyphenated *-test.sh with shell assertions beside Go/dotNET tests.
  const carter = scan({
    'go.mod': GO_MOD,
    'app_test.go': GO_TEST,
    'single-file-smoke-test.sh':
      '#!/usr/bin/env bash\nset -euo pipefail\ncurl -fsS http://127.0.0.1:5000/ | grep -q ok\n',
    'push.sh': '#!/usr/bin/env bash\necho push\n',
    'scripts/test-helpers.sh': '#!/usr/bin/env bash\nhelper() { :; }\n',
    'scripts/test_all.sh': '#!/usr/bin/env bash\ngo test ./...\n',
    '.ci/release-test.sh': '#!/usr/bin/env bash\nexit 1\n',
  });
  assert.equal(carter.refused, null);
  assert.deepEqual(
    carter.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Shell', '.', 'single-file-smoke-test.sh']],
  );

  // agent-sh/computer-use-linux shape: scripts/*_test.sh with assertions outside tests/ beside Cargo/Vitest.
  const computerUse = scan({
    'go.mod': GO_MOD,
    'app_test.go': GO_TEST,
    'scripts/install_sh_test.sh':
      '#!/usr/bin/env bash\nset -euo pipefail\nassert_eq() { [ "$1" = "$2" ] || exit 1; }\nassert_eq 1 1\n',
    'scripts/bump_version.sh': '#!/usr/bin/env bash\necho bump\n',
  });
  assert.equal(computerUse.refused, null);
  assert.deepEqual(
    computerUse.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Shell', 'scripts', 'scripts/install_sh_test.sh']],
  );

  // rebing/graphql-laravel shape: tests/integration-laravel.sh and tests/integration-otel/run.sh
  // inside a PHPUnit-covered tests/ directory, while plain helper scripts stay quiet.
  const laravel = scan({
    'composer.json': JSON.stringify({
      'require-dev': { 'phpunit/phpunit': '^11.0' },
    }),
    'composer.lock': '{}',
    'phpunit.xml.dist':
      '<phpunit><testsuites><testsuite name="Unit"><directory>tests</directory></testsuite></testsuites></phpunit>',
    'tests/Unit/QueryTest.php':
      '<?php class QueryTest extends TestCase { public function testOk() {} }',
    'tests/integration-laravel.sh': '#!/usr/bin/env bash\nset -e\n',
    'tests/integration-otel/run.sh': '#!/usr/bin/env bash\nset -e\n',
    'tests/setup-env.sh': '#!/usr/bin/env bash\nexport FOO=1\n',
  });
  assert.equal(laravel.refused, null);
  assert.deepEqual(
    laravel.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Shell', 'tests', 'tests/integration-laravel.sh']],
  );

  // Separate subfolder integration-*/run.sh pattern also caught on its own.
  const otelOnly = scan({
    'composer.json': JSON.stringify({
      'require-dev': { 'phpunit/phpunit': '^11.0' },
    }),
    'composer.lock': '{}',
    'phpunit.xml.dist':
      '<phpunit><testsuites><testsuite name="Unit"><directory>tests</directory></testsuite></testsuites></phpunit>',
    'tests/Unit/QueryTest.php':
      '<?php class QueryTest extends TestCase { public function testOk() {} }',
    'tests/integration-otel/run.sh': '#!/usr/bin/env bash\nset -e\n',
    'tests/setup-env.sh': '#!/usr/bin/env bash\nexport FOO=1\n',
  });
  assert.equal(otelOnly.refused, null);
  assert.deepEqual(
    otelOnly.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['Shell', 'tests/integration-otel', 'tests/integration-otel/run.sh']],
  );
});

test('V1.325 Commit 1: account names *.test-d.ts, test_*.cjs, covered *_check.mjs, and Zig inline tests with quiet twins', () => {
  // AlexandrErohin/home-assistant-flightradar24 shape: test_*.cjs inside Python-covered tests/.
  const flightradar = scan({
    'pytest.ini': '[pytest]\ntestpaths = tests\n',
    'requirements_test.txt': 'pytest==8.3.0\n',
    'tests/test_sensor.py': 'def test_ok():\n    assert True\n',
    'tests/test_card_navigation.cjs': 'const assert = require("node:assert");\n',
    'tests/test_utils.cjs': 'module.exports = {};\n',
    'tests/card_vm.cjs': 'module.exports = {};\n',
  });
  assert.equal(flightradar.refused, null);
  assert.deepEqual(
    flightradar.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'tests', 'tests/test_card_navigation.cjs']],
  );

  // cloydlau/json-editor-vue shape: uncovered *.test-d.ts type tests beside Go or unit runner.
  const dts = scan({
    'go.mod': GO_MOD,
    'app_test.go': GO_TEST,
    'test/exposed.test-d.ts': 'import { expectTypeOf } from "vitest";\n',
  });
  assert.equal(dts.refused, null);
  assert.deepEqual(
    dts.notRun.map(({ technology, folder, file }) => [technology, folder, file]),
    [['JavaScript', 'test', 'test/exposed.test-d.ts']],
  );

  // crafter-station/petdex shape: Zig inline tests under build.zig and *_check.mjs inside covered tests/.
  const petdex = scan({
    'go.mod': GO_MOD,
    'app_test.go': GO_TEST,
    'native/build.zig': 'const std = @import("std");\n',
    'native/src/catalog.zig': 'test "catalog loads" {\n    try std.testing.expect(true);\n}\n',
    'native/tests/hidden_hook_test.py': 'def test_hook():\n    pass\n',
    'native/tests/journal_process_check.mjs': 'import assert from "node:assert";\n',
  });
  assert.equal(petdex.refused, null);
  const petdexEntries = petdex.notRun.map(({ technology, folder }) => `${technology}|${folder}`);
  assert.ok(petdexEntries.includes('Zig|native'), JSON.stringify(petdexEntries));
  assert.ok(petdexEntries.includes('JavaScript|native/tests'), JSON.stringify(petdexEntries));

  // Quiet twin: build.zig with no Zig test blocks stays silent.
  const quietZig = scan({
    'go.mod': GO_MOD,
    'app_test.go': GO_TEST,
    'native/build.zig': 'const std = @import("std");\n',
    'native/src/main.zig': 'pub fn main() void {}\n',
  });
  assert.equal(quietZig.refused, null);
  assert.deepEqual(quietZig.notRun, []);
});

test('V1.325 Commit 1: Gradle jcstress source set is reported in notRun while plain non-test src/ stays quiet', () => {
  // micrometer-metrics/micrometer shape: concurrency-tests/src/jcstress/java/... with @JCStressTest.
  const micrometer = scan({
    'settings.gradle': 'include("core", "concurrency-tests")\n',
    'build.gradle': 'plugins { id "java" }\n',
    gradlew: '#!/bin/sh\n',
    'gradle/wrapper/gradle-wrapper.jar': 'jar',
    'core/build.gradle': 'plugins { id "java" }\n',
    'core/src/test/java/CoreTest.java':
      'import org.junit.jupiter.api.Test;\nclass CoreTest { @Test void ok() {} }\n',
    'concurrency-tests/build.gradle': 'plugins { id "java" }\n',
    'concurrency-tests/src/jcstress/java/MeterConcurrencyTest.java':
      'import org.openjdk.jcstress.annotations.JCStressTest;\n@JCStressTest\npublic class MeterConcurrencyTest {}\n',
  });
  assert.equal(micrometer.refused, null);
  assert.ok(
    micrometer.notRun.some(
      (entry) => entry.folder === 'concurrency-tests' && entry.reason.includes('src/jcstress'),
    ),
    JSON.stringify(micrometer.notRun),
  );

  // Quiet twin: src/jcstress/java without any test annotation stays quiet.
  const quietJcstress = scan({
    'settings.gradle': 'include("core", "concurrency-tests")\n',
    'build.gradle': 'plugins { id "java" }\n',
    gradlew: '#!/bin/sh\n',
    'gradle/wrapper/gradle-wrapper.jar': 'jar',
    'core/build.gradle': 'plugins { id "java" }\n',
    'core/src/test/java/CoreTest.java':
      'import org.junit.jupiter.api.Test;\nclass CoreTest { @Test void ok() {} }\n',
    'concurrency-tests/build.gradle': 'plugins { id "java" }\n',
    'concurrency-tests/src/jcstress/java/Helper.java': 'public class Helper {}\n',
  });
  assert.equal(quietJcstress.refused, null);
  assert.deepEqual(quietJcstress.notRun, []);
});

test('V1.325 Commit 1: Rust file-level #![cfg(feature = ...)] propagates to unattributed child mod declarations', () => {
  // nomo-md/nomo shape: src/quick_look.rs has #![cfg(all(target_os = "macos", feature = "quick-look"))]
  // and declares unattributed `mod quick_look_model;` whose file is sibling `src/quick_look_model.rs`.
  const sources = new Map<string, string | null>([
    ['src/lib.rs', '#[test]\nfn default_ok() {}\n'],
    [
      'src/quick_look.rs',
      '//! Quick Look C ABI\n#![cfg(all(target_os = "macos", feature = "quick-look"))]\n\nmod quick_look_model;\n',
    ],
    [
      'src/quick_look_model.rs',
      '#[cfg(test)]\nmod tests {\n  #[test]\n  fn parses_preview() {}\n}\n',
    ],
  ]);
  const off = packageTests(sources, () => false, new Map());
  assert.equal(off.runs, true);
  assert.deepEqual(off.features, ['quick-look']);

  // Valid twin: when the feature is enabled, quick-look is no longer reported as off.
  const on = packageTests(sources, (f) => f === 'quick-look', new Map());
  assert.equal(on.runs, true);
  assert.deepEqual(on.features, []);
});

test('V1.325 Commit 1: Rust workspace skips vendored dep-crates/ forks into notRun while keeping real crates', () => {
  // H3rmt/hyprshell shape: workspace lists crates/* and vendored dep-crates/* forks.
  const hyprshell = scan({
    'Cargo.toml': '[workspace]\nmembers = ["crates/core-lib", "dep-crates/relm4"]\n',
    'Cargo.lock': '# lock\n',
    'crates/core-lib/Cargo.toml':
      '[package]\nname = "core-lib"\nversion = "0.1.0"\nedition = "2021"\n',
    'crates/core-lib/src/lib.rs': '#[test]\nfn core_ok() {}\n',
    'dep-crates/relm4/Cargo.toml':
      '[package]\nname = "hyprshell-relm4"\nversion = "0.1.0"\nedition = "2021"\n',
    'dep-crates/relm4/src/lib.rs': '#[test]\nfn fork_ok() {}\n',
  });
  assert.equal(hyprshell.refused, null);
  assert.equal(hyprshell.commands.length, 1);
  assert.ok(
    hyprshell.commands[0]!.args?.includes('crates/core-lib/Cargo.toml'),
    JSON.stringify(hyprshell.commands),
  );
  assert.ok(
    hyprshell.notRun.some((entry) => entry.folder === 'dep-crates/relm4'),
    JSON.stringify(hyprshell.notRun),
  );
});

const NPM_LOCK = JSON.stringify({ lockfileVersion: 3, packages: {} });
const PNPM_LOCK = 'lockfileVersion: 9.0\n';

test('V1.325 Commit 2: index skips template/ scaffold directories while keeping real template-named code', () => {
  // lynx-community/vue-lynx shape: uninstalled template/android scaffold must not emit Gradle.
  const vueLynx = scan({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '3.2.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'packages/sparkling-template/template/android/settings.gradle.kts': 'include(":app")\n',
    'packages/sparkling-template/template/android/app/build.gradle.kts':
      'plugins { id("com.android.application") }\n',
    'packages/sparkling-template/template/android/app/src/test/java/AppTest.java':
      'import org.junit.Test;\nclass AppTest { @Test void ok() {} }\n',
  });
  assert.equal(vueLynx.refused, null);
  assert.equal(vueLynx.commands.length, 1);
  assert.equal(vueLynx.commands[0]!.tool, 'npm');

  // Valid twin: a folder named `template-engine/` is not a `template/` scaffold and stays configured.
  const validEngine = scan({
    'template-engine/go.mod': GO_MOD,
    'template-engine/render_test.go': GO_TEST,
  });
  assert.equal(validEngine.refused, null);
  assert.equal(validEngine.commands.length, 1);
  assert.equal(validEngine.commands[0]!.tool, 'go');
});

test('V1.325 Commit 2: Playwright static guards handle scriptless config beside unit tests, unbuilt relative webServer binary, and localhost specs', () => {
  // flipt-io/flipt shape: package.json has "test": "jest" and NO Playwright script, plus playwright.config.ts.
  // flipt-io/flipt shape: playwright.config.ts webServer runs `npm run dev` behind a Vite proxy
  // targeting an unstarted local backend (`http://localhost:8080`).
  const flipt = scan({
    'package.json': JSON.stringify({
      scripts: { dev: 'vite', test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'src/ui.test.ts': 'test("ok", () => {});\n',
    'vite.config.ts':
      'const fliptAddress = process.env.FLIPT_ADDRESS || "http://localhost:8080";\nexport default { server: { proxy: { "/api": fliptAddress } } };\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", url: "http://localhost:5173" } };\n',
    'tests/e2e.spec.ts': 'import { test } from "@playwright/test";\n',
  });
  assert.equal(flipt.refused, null);
  assert.equal(flipt.commands.length, 1, JSON.stringify(flipt.commands));
  assert.equal(flipt.commands[0]!.format, 'jest-json');
  assert.ok(
    flipt.notRun.some(
      (entry) =>
        entry.file === 'playwright.config.ts' && entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(flipt.notRun),
  );

  // Solo Playwright still triggers the Vite proxy guard, while self-contained solo Playwright runs.
  const fliptSolo = scan({
    'package.json': JSON.stringify({
      scripts: { dev: 'vite' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'vite.config.ts':
      'const fliptAddress = process.env.FLIPT_ADDRESS || "http://localhost:8080";\nexport default { server: { proxy: { "/api": fliptAddress } } };\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", url: "http://localhost:5173" } };\n',
    'tests/e2e.spec.ts': 'import { test } from "@playwright/test";\n',
  });
  assert.equal(fliptSolo.commands.length, 0, JSON.stringify(fliptSolo.commands));
  assert.ok(
    fliptSolo.notRun.some(
      (entry) => entry.file === 'playwright.config.ts' && /proxy/u.test(entry.reason),
    ),
    JSON.stringify(fliptSolo.notRun),
  );
  const fliptSoloValid = scan({
    'package.json': JSON.stringify({
      scripts: { dev: 'vite' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'vite.config.ts': 'export default { server: { port: 5173 } };\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", url: "http://localhost:5173" } };\n',
    'tests/e2e.spec.ts': 'import { test } from "@playwright/test";\n',
  });
  assert.equal(fliptSoloValid.refused, null);
  assert.equal(fliptSoloValid.commands.length, 1, JSON.stringify(fliptSoloValid.commands));

  // Mixed Jest + self-contained Playwright configures only Jest and lists Playwright in notRun.
  const fliptValid = scan({
    'package.json': JSON.stringify({
      scripts: { dev: 'vite', test: 'jest' },
      devDependencies: { jest: '29.7.0', '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'src/ui.test.ts': 'test("ok", () => {});\n',
    'vite.config.ts': 'export default { server: { port: 5173 } };\n',
    'playwright.config.ts':
      'export default { webServer: { command: "npm run dev", url: "http://localhost:5173" } };\n',
    'tests/e2e.spec.ts': 'import { test } from "@playwright/test";\n',
  });
  assert.equal(fliptValid.refused, null);
  assert.equal(fliptValid.commands.length, 1, JSON.stringify(fliptValid.commands));
  assert.ok(
    fliptValid.notRun.some(
      (entry) =>
        entry.file === 'playwright.config.ts' && entry.reason.includes('evidence.stack.commands'),
    ),
    JSON.stringify(fliptValid.notRun),
  );

  // manasseh-fikadu/bield shape: webServer.command runs untracked parent binary `../bield` (with both `test:e2e` and `e2e` script names).
  for (const e2eKey of ['test:e2e', 'e2e'] as const) {
    const bield = scan({
      'go.mod': GO_MOD,
      'main_test.go': GO_TEST,
      'web/package.json': JSON.stringify({
        scripts: { test: 'vitest run', [e2eKey]: 'playwright test' },
        devDependencies: { vitest: '3.2.0', '@playwright/test': '1.52.0' },
      }),
      'web/package-lock.json': NPM_LOCK,
      'web/src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
      'web/playwright.config.ts':
        'export default { testDir: "e2e", webServer: { command: `../bield serve --demo`, url: "http://127.0.0.1:4799" } };\n',
      'web/e2e/smoke.spec.ts': 'import { test } from "@playwright/test";\n',
    });
    assert.equal(bield.refused, null);
    assert.ok(
      !bield.commands.some((cmd) => cmd.name.includes('playwright')),
      JSON.stringify(bield.commands),
    );
    assert.ok(
      bield.notRun.some(
        (entry) => entry.folder === 'web' && entry.reason.includes('evidence.stack.commands'),
      ),
      JSON.stringify(bield.notRun),
    );

    // Solo Playwright still fires the unbuilt-server guard directly.
    const bieldSolo = scan({
      'web/package.json': JSON.stringify({
        scripts: { [e2eKey]: 'playwright test' },
        devDependencies: { '@playwright/test': '1.52.0' },
      }),
      'web/package-lock.json': NPM_LOCK,
      'web/playwright.config.ts':
        'export default { testDir: "e2e", webServer: { command: `../bield serve --demo`, url: "http://127.0.0.1:4799" } };\n',
      'web/e2e/smoke.spec.ts': 'import { test } from "@playwright/test";\n',
    });
    assert.ok(
      bieldSolo.notRun.some(
        (entry) => entry.folder === 'web' && /unbuilt|bield/iu.test(entry.reason),
      ),
      JSON.stringify(bieldSolo.notRun),
    );
  }

  // zhangyuang/ssr shape: standalone Playwright without webServer/baseURL whose specs hardcode localhost:3000.
  const ssr = scan({
    'package.json': JSON.stringify({
      scripts: { e2e: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'playwright.config.ts':
      'export default { testDir: "./tests", use: { /* baseURL: "http://127.0.0.1:3000" */ } };\n',
    'tests/home.spec.ts':
      'import { test } from "@playwright/test";\ntest("home", async ({ page }) => { await page.goto("http://localhost:3000/"); });\n',
  });
  assert.equal(ssr.commands.length, 0, JSON.stringify(ssr.commands));
  assert.ok(
    ssr.notRun.some((entry) => entry.file === 'playwright.config.ts') || ssr.refused !== null,
    JSON.stringify(ssr),
  );

  // Valid twin for ssr: standalone Playwright without webServer whose specs (including >20) use data: URL stays configured.
  const selfContainedMany: Record<string, string> = {
    'package.json': JSON.stringify({
      scripts: { test: 'playwright test' },
      devDependencies: { '@playwright/test': '1.52.0' },
    }),
    'package-lock.json': NPM_LOCK,
    'playwright.config.ts': 'export default { testDir: "./tests" };\n',
  };
  for (let i = 1; i <= 21; i += 1) {
    selfContainedMany[`tests/case-${String(i).padStart(2, '0')}.spec.ts`] =
      'import { test } from "@playwright/test";\ntest("data", async ({ page }) => { await page.setContent("<h1>hi</h1>"); });\n';
  }
  const ssrValid = scan(selfContainedMany);
  assert.equal(ssrValid.refused, null);
  assert.equal(ssrValid.commands.length, 1, JSON.stringify(ssrValid.commands));

  // Regression (>20 specs): a localhost URL in the 21st spec is still caught rather than truncated.
  const ssrManyWithLocalhost = scan({
    ...selfContainedMany,
    'tests/z.spec.ts':
      'import { test } from "@playwright/test";\ntest("home", async ({ page }) => { await page.goto("http://localhost:3000/"); });\n',
  });
  assert.equal(
    ssrManyWithLocalhost.commands.length,
    0,
    JSON.stringify(ssrManyWithLocalhost.commands),
  );
  assert.ok(
    ssrManyWithLocalhost.notRun.some((entry) => entry.file === 'playwright.config.ts') ||
      ssrManyWithLocalhost.refused !== null,
    JSON.stringify(ssrManyWithLocalhost),
  );
});

test('V1.325 Commit 2: fast-crud empty/missing-dep Jest member skipped, angular-builders memberOnlyJest deduplicated, json-editor-vue test:types named, nestjs-zod workspace examples included', () => {
  // fast-crud/fast-crud shape: workspace member has stale "test": "jest", no jest dep anywhere, 0 test files.
  const fastCrud = scan({
    'package.json': JSON.stringify({
      workspaces: ['packages/*'],
      devDependencies: { vitest: '3.2.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'packages/demo/package.json': JSON.stringify({
      name: '@app/demo',
      scripts: { test: 'vitest run' },
    }),
    'packages/demo/src/demo.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'packages/ui-element/package.json': JSON.stringify({
      name: '@app/ui-element',
      scripts: { test: 'jest' },
    }),
    'packages/ui-element/src/index.ts': 'export const x = 1;\n',
  });
  assert.equal(fastCrud.refused, null);
  assert.equal(fastCrud.commands.length, 1, JSON.stringify(fastCrud.commands));
  assert.ok(
    !fastCrud.commands.some((cmd) => cmd.args?.includes('./packages/ui-element')),
    JSON.stringify(fastCrud.commands),
  );
  assert.ok(
    fastCrud.notRun.some((entry) => entry.folder === 'packages/ui-element'),
    JSON.stringify(fastCrud.notRun),
  );

  // Root-dispatched workspace (`pnpm -r test`) also skips empty missing-dep Jest member into notRun,
  // while its valid twin declaring jest + a test stays selected.
  const dispatchedEmptyJest = scan({
    'package.json': JSON.stringify({
      scripts: { test: 'pnpm -r test' },
      devDependencies: { vitest: '3.2.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'packages/app/package.json': JSON.stringify({
      name: '@app/app',
      scripts: { test: 'vitest run' },
    }),
    'packages/app/src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'packages/legacy/package.json': JSON.stringify({
      name: '@app/legacy',
      scripts: { test: 'jest' },
    }),
    'packages/legacy/src/index.ts': 'export const x = 1;\n',
  });
  assert.equal(dispatchedEmptyJest.refused, null);
  assert.equal(
    dispatchedEmptyJest.commands.length,
    1,
    JSON.stringify(dispatchedEmptyJest.commands),
  );
  assert.ok(
    !dispatchedEmptyJest.commands.some((cmd) => cmd.args?.includes('./packages/legacy')),
    JSON.stringify(dispatchedEmptyJest.commands),
  );
  assert.ok(
    dispatchedEmptyJest.notRun.some((entry) => entry.folder === 'packages/legacy'),
    JSON.stringify(dispatchedEmptyJest.notRun),
  );

  const dispatchedRealJest = scan({
    'package.json': JSON.stringify({
      scripts: { test: 'pnpm -r test' },
      devDependencies: { vitest: '3.2.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n',
    'packages/app/package.json': JSON.stringify({
      name: '@app/app',
      scripts: { test: 'vitest run' },
    }),
    'packages/app/src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'packages/legacy/package.json': JSON.stringify({
      name: '@app/legacy',
      scripts: { test: 'jest' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/legacy/src/legacy.test.ts': 'test("ok", () => {});\n',
  });
  assert.equal(dispatchedRealJest.refused, null);
  assert.equal(dispatchedRealJest.commands.length, 2, JSON.stringify(dispatchedRealJest.commands));

  // V1.325 + V1.326 alignment: lerna run test and vp run -r test also skip empty missing-dep Jest
  // members into notRun while keeping valid declared Jest + test twins selected.
  for (const [label, rootScript, extraFiles] of [
    ['lerna', 'lerna run test', { 'lerna.json': JSON.stringify({ packages: ['packages/*'] }) }],
    ['vp', 'vp run -r test', {}],
  ] as const) {
    const emptyDispatched = scan({
      ...extraFiles,
      'package.json': JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { test: rootScript },
        devDependencies: { vitest: '3.2.0' },
      }),
      'package-lock.json': NPM_LOCK,
      'packages/app/package.json': JSON.stringify({
        name: '@app/app',
        scripts: { test: 'vitest run' },
      }),
      'packages/app/src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
      'packages/legacy/package.json': JSON.stringify({
        name: '@app/legacy',
        scripts: { test: 'jest' },
      }),
      'packages/legacy/src/index.ts': 'export const x = 1;\n',
    });
    assert.equal(emptyDispatched.refused, null, `${label}: ${emptyDispatched.refused}`);
    assert.equal(
      emptyDispatched.commands.length,
      1,
      `${label}: ${JSON.stringify(emptyDispatched.commands)}`,
    );
    assert.ok(
      emptyDispatched.notRun.some((entry) => entry.folder === 'packages/legacy'),
      `${label}: ${JSON.stringify(emptyDispatched.notRun)}`,
    );

    const validDispatched = scan({
      ...extraFiles,
      'package.json': JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { test: rootScript },
        devDependencies: { vitest: '3.2.0' },
      }),
      'package-lock.json': NPM_LOCK,
      'packages/app/package.json': JSON.stringify({
        name: '@app/app',
        scripts: { test: 'vitest run' },
      }),
      'packages/app/src/app.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
      'packages/legacy/package.json': JSON.stringify({
        name: '@app/legacy',
        scripts: { test: 'jest' },
        devDependencies: { jest: '29.7.0' },
      }),
      'packages/legacy/src/legacy.test.ts': 'test("ok", () => {});\n',
    });
    assert.equal(validDispatched.refused, null, `${label}: ${validDispatched.refused}`);
    assert.equal(
      validDispatched.commands.length,
      2,
      `${label}: ${JSON.stringify(validDispatched.commands)}`,
    );
  }

  // just-jeb/angular-builders shape: members run `jest --config ../../jest-ut.config.js` with no root jest config.
  const angularBuilders = scan({
    'package.json': JSON.stringify({
      private: true,
      workspaces: { packages: ['packages/*', 'examples/*'] },
      devDependencies: { 'ts-jest': '29.4.0' },
    }),
    'yarn.lock': '# yarn lockfile v1\n',
    'jest-ut.config.js': 'module.exports = { preset: "ts-jest" };\n',
    'packages/common/package.json': JSON.stringify({
      name: '@ab/common',
      scripts: { test: 'jest --config ../../jest-ut.config.js' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/common/src/common.spec.ts': 'test("ok", () => {});\n',
    'packages/jest/package.json': JSON.stringify({
      name: '@ab/jest',
      scripts: { test: 'jest --config ../../jest-ut.config.js' },
      devDependencies: { jest: '29.7.0' },
    }),
    'packages/jest/src/builder.spec.ts': 'test("ok", () => {});\n',
    // Unrunnable examples/* workspace apps must not refuse packages/* even with more test files.
    'examples/app-a/package.json': JSON.stringify({
      name: 'example-a',
      scripts: { test: 'ng test' },
    }),
    'examples/app-a/src/a.spec.ts': 'test("a", () => {});\n',
    'examples/app-a/src/b.spec.ts': 'test("b", () => {});\n',
    'examples/app-a/src/c.spec.ts': 'test("c", () => {});\n',
  });
  assert.equal(angularBuilders.refused, null, String(angularBuilders.refused));
  assert.equal(angularBuilders.commands.length, 2, JSON.stringify(angularBuilders.commands));
  assert.ok(
    !angularBuilders.commands.some((cmd) => cmd.args?.includes('--projects')),
    JSON.stringify(angularBuilders.commands),
  );
  assert.ok(
    angularBuilders.notRun.some((entry) => entry.folder === 'examples/app-a'),
    JSON.stringify(angularBuilders.notRun),
  );

  // cloydlau/json-editor-vue shape: "test:types": "vitest run --typecheck.only" named in notRun.
  const jsonEditor = scan({
    'package.json': JSON.stringify({
      scripts: { test: 'vitest run', 'test:types': 'vitest run --typecheck.only' },
      devDependencies: { vitest: '3.2.0' },
    }),
    'pnpm-lock.yaml': PNPM_LOCK,
    'test/editor.test.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'test/exposed.test-d.ts': 'import { expectTypeOf } from "vitest";\n',
  });
  assert.equal(jsonEditor.refused, null);
  assert.equal(jsonEditor.commands.length, 1, JSON.stringify(jsonEditor.commands));
  assert.ok(
    jsonEditor.notRun.some((entry) => entry.reason.includes('test:types')),
    JSON.stringify(jsonEditor.notRun),
  );

  // BenLorantfy/nestjs-zod shape: examples/* explicitly listed in pnpm-workspace.yaml with a real
  // test script and test files is named under notRun instead of vanishing silently, while a demo
  // example without tests stays quiet.
  const nestjsZod = scan({
    'package.json': JSON.stringify({ private: true, devDependencies: { vitest: '3.2.0' } }),
    'pnpm-lock.yaml': PNPM_LOCK,
    'pnpm-workspace.yaml': 'packages:\n  - "packages/*"\n  - "examples/*"\n',
    'packages/lib/package.json': JSON.stringify({
      name: 'nestjs-zod',
      scripts: { test: 'vitest run' },
    }),
    'packages/lib/src/zod.spec.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'examples/example/package.json': JSON.stringify({
      name: 'example',
      scripts: { test: 'vitest run' },
    }),
    'examples/example/src/posts.spec.ts': 'import { test } from "vitest"; test("ok", () => {});\n',
    'examples/demo-app/package.json': JSON.stringify({ name: 'demo-app' }),
  });
  assert.equal(nestjsZod.refused, null);
  assert.equal(nestjsZod.commands.length, 1, JSON.stringify(nestjsZod.commands));
  assert.ok(
    nestjsZod.notRun.some((entry) => entry.folder === 'examples/example'),
    JSON.stringify(nestjsZod.notRun),
  );
  assert.ok(
    !nestjsZod.notRun.some((entry) => entry.folder === 'examples/demo-app'),
    JSON.stringify(nestjsZod.notRun),
  );
});

test('V1.325 Commit 3: Python parses $run wrapper and preserves --confcutdir (EyeTrackVR shape)', () => {
  // Single-suite workflow with $run wrapper and --confcutdir preserves --confcutdir in emitted args.
  const singleConfcut = scan({
    'pyproject.toml':
      '[tool.poetry]\nname = "app"\nversion = "0.1.0"\n[tool.poetry.group.dev.dependencies]\npytest = "^8.0"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\nversion = "8.3.0"\n',
    '.github/workflows/tests.yml':
      'jobs:\n  test:\n    steps:\n      - run: |\n          $run poetry run python -m pytest --confcutdir=tests/unit tests/unit\n',
    'tests/unit/test_core.py': 'def test_ok():\n    assert True\n',
    'tests/extra/test_extra.py': 'def test_extra():\n    assert True\n',
  });
  assert.equal(singleConfcut.refused, null, String(singleConfcut.refused));
  assert.equal(singleConfcut.commands.length, 1);
  assert.ok(
    singleConfcut.commands[0]!.args?.includes('--confcutdir=tests/unit'),
    JSON.stringify(singleConfcut.commands[0]!.args),
  );

  // EyeTrackVR shape: tests.yml runs BOTH `tests --ignore=tests/contributions` and
  // `--confcutdir=tests/contributions tests/contributions` via `$run poetry run`, while build.yml
  // only runs `tests/contributions`. Setup must NOT ignore tests.yml and misreport `tests/` as left out.
  const eyeTrack = scan({
    'pyproject.toml':
      '[tool.poetry]\nname = "eyetrack"\nversion = "0.1.0"\n[tool.poetry.group.dev.dependencies]\npytest = "^8.0"\n',
    'poetry.lock': '[[package]]\nname = "pytest"\nversion = "8.3.0"\n',
    '.github/workflows/tests.yml': [
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: |',
      '          $run poetry run python -m pytest tests --ignore=tests/contributions',
      '          $run poetry run python -m pytest --confcutdir=tests/contributions tests/contributions',
    ].join('\n'),
    '.github/workflows/build.yml': [
      'jobs:',
      '  build:',
      '    steps:',
      '      - run: poetry run python -m pytest --confcutdir=tests/contributions tests/contributions -q',
    ].join('\n'),
    'tests/test_main.py': 'def test_main():\n    assert True\n',
    'tests/contributions/test_contrib.py': 'def test_contrib():\n    assert True\n',
  });
  // Must refuse cleanly naming both suites instead of emitting broken build.yml command without --confcutdir.
  assert.ok(eyeTrack.refused !== null, JSON.stringify(eyeTrack));
  assert.match(eyeTrack.refused!, /--confcutdir=tests\/contributions|tests\/contributions/u);
});

test('V1.325 Commit 3: Python refuses duplicate test module basenames without __init__.py or importlib (TorchUMM shape)', () => {
  const torchUmm = scan({
    'pyproject.toml': '[project]\nname = "umm"\nversion = "0.1.0"\ndependencies = ["pytest"]\n',
    'src/backbones/a/eval/test_gedit_score.py': 'def test_a():\n    assert True\n',
    'src/backbones/b/eval/test_gedit_score.py': 'def test_b():\n    assert True\n',
  });
  assert.ok(torchUmm.refused !== null, JSON.stringify(torchUmm));
  assert.match(torchUmm.refused!, /test_gedit_score\.py/u);
  assert.match(torchUmm.refused!, /--import-mode=importlib/u);

  // Valid twin 1: distinct packages via __init__.py do not collide.
  const distinctPkgs = scan({
    'pyproject.toml': '[project]\nname = "umm"\nversion = "0.1.0"\ndependencies = ["pytest"]\n',
    'src/backbones/a/__init__.py': '',
    'src/backbones/a/test_gedit_score.py': 'def test_a():\n    assert True\n',
    'src/backbones/b/__init__.py': '',
    'src/backbones/b/test_gedit_score.py': 'def test_b():\n    assert True\n',
  });
  assert.equal(distinctPkgs.refused, null, String(distinctPkgs.refused));

  // Valid twin 2: --import-mode=importlib in pytest addopts avoids ImportPathMismatchError.
  const importlibMode = scan({
    'pyproject.toml':
      '[project]\nname = "umm"\nversion = "0.1.0"\ndependencies = ["pytest"]\n[tool.pytest.ini_options]\naddopts = "--import-mode=importlib"\n',
    'src/backbones/a/eval/test_gedit_score.py': 'def test_a():\n    assert True\n',
    'src/backbones/b/eval/test_gedit_score.py': 'def test_b():\n    assert True\n',
  });
  assert.equal(importlibMode.refused, null, String(importlibMode.refused));
});

test('V1.325 Commit 3: Mixed-OS .NET solution moves Windows-only project to notRun on Linux while preserving pure-Windows repos and Windows hosts', () => {
  const mixedFiles: Files = {
    'Core.Tests/Core.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>',
    'Core.Tests/CoreTests.cs': 'public class CoreTests {}',
    'Win.Tests/Win.Tests.csproj':
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0-windows</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.12.0" /><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>',
    'Win.Tests/WinTests.cs': 'public class WinTests {}',
  };
  const project = {
    paths: Object.keys(mixedFiles).sort(),
    read: (file: string) => mixedFiles[file] ?? null,
  };
  const onLinux = dotnetCommands(project, { platform: 'linux' });
  assert.ok(typeof onLinux !== 'string', String(onLinux));
  assert.equal(onLinux.commands.length, 1, JSON.stringify(onLinux.commands));
  assert.ok(onLinux.commands[0]!.args?.includes('./Core.Tests/Core.Tests.csproj'));
  assert.ok(
    onLinux.notRun?.some(
      (entry) =>
        entry.file === 'Win.Tests/Win.Tests.csproj' && /requires Windows/u.test(entry.reason),
    ),
    JSON.stringify(onLinux.notRun),
  );

  // Valid twin 1: on Windows, both projects run.
  const onWindows = dotnetCommands(project, { platform: 'win32' });
  assert.ok(typeof onWindows !== 'string', String(onWindows));
  assert.equal(onWindows.commands.length, 2, JSON.stringify(onWindows.commands));

  // Valid twin 2: pure-Windows .NET repo with no cross-platform project keeps its command on Linux.
  const pureWinFiles: Files = {
    'Win.Tests/Win.Tests.csproj': mixedFiles['Win.Tests/Win.Tests.csproj']!,
    'Win.Tests/WinTests.cs': 'public class WinTests {}',
  };
  const pureWinOnLinux = dotnetCommands(
    { paths: Object.keys(pureWinFiles).sort(), read: (file) => pureWinFiles[file] ?? null },
    { platform: 'linux' },
  );
  assert.ok(typeof pureWinOnLinux !== 'string', String(pureWinOnLinux));
  assert.equal(pureWinOnLinux.commands.length, 1);
});
