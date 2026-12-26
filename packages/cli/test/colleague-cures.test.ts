// V1.192 colleague cures:
// 1. Forward-compat version mismatch (`unsupported_version`): verify, observe/ui, and init tell
//    the user to upgrade Temrax instead of editing or deleting `temrax.config.json`.
// 2. Existing valid single-user required `node`/`python` config at newer supported schema versions
//    (such as `schemaVersion: 9` from 1.0.0) stays intact on plain `temrax init`.
// 3. Cross-OS wrapper mode note: `temrax init` warns when a tracked POSIX wrapper script (`./mvnw`,
//    `./gradlew`, or custom `./script`) is stored in Git as mode `100644` (non-executable).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

type Files = Readonly<Record<string, string>>;

function repoWithFiles(t: test.TestContext, name: string, files: Files) {
  const created = makeHost(t);
  const shown: string[] = [];
  const host = {
    ...created.host,
    terminal: () => ({
      show: (text: string) => shown.push(text),
      ask: async () => '',
    }),
  };
  const folder = join(created.root, name);
  mkdirSync(folder, { recursive: true });
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, files);
  const answer = () => JSON.parse(created.lines.at(-1)!);
  return { root: created.root, folder, host, lines: created.lines, shown, answer };
}

function writeFiles(folder: string, files: Files): void {
  for (const [relative, content] of Object.entries(files)) {
    const full = join(folder, relative);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function uiData(htmlPath: string): {
  readonly journal: {
    readonly state: string;
    readonly code: string | null;
    readonly message: string | null;
  };
} {
  const html = readFileSync(htmlPath, 'utf8');
  const match = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/u.exec(html);
  assert.ok(match, 'expected embedded UI JSON data');
  return JSON.parse(match[1]!);
}

test('verify run tells colleagues to upgrade Temrax when base temrax.config.json has a newer schemaVersion', async (t) => {
  const world = repoWithFiles(t, 'v11-verify', {
    'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }) + '\n',
    'temrax.config.json': JSON.stringify({ schemaVersion: 11 }) + '\n',
  });
  const base = git(world.folder, ['rev-parse', 'HEAD']);
  commitAll(world.folder, { 'src/a.js': 'export const a = 1;\n' });

  assert.equal(
    await run(['verify', 'run', '--repository', world.folder, '--base', base], world.host),
    EXIT.refused,
  );
  const line = world.answer();
  assert.equal(line.refusal, 'configuration_refused');
  assert.match(line.message, /unsupported_version/u);
  assert.match(line.message, /Upgrade Temrax/u);
  assert.doesNotMatch(line.message, /Correct it on the default branch first/u);
});

test('observe and ui explain unsupported_version for both project and --config-dir configs without misleading invalid_document', async (t) => {
  // 1. Project config on main with schemaVersion 11 -> both observe and ui tell user to upgrade.
  const projectV11 = repoWithFiles(t, 'v11-observe', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json': JSON.stringify({ schemaVersion: 11 }) + '\n',
  });
  const emptyClaude = join(projectV11.root, 'claude-empty');
  const emptyCodex = join(projectV11.root, 'codex-empty');
  mkdirSync(emptyClaude, { recursive: true });
  mkdirSync(emptyCodex, { recursive: true });
  const isolated = [
    '--main',
    'refs/heads/main',
    '--claude-projects',
    emptyClaude,
    '--codex-home',
    emptyCodex,
  ];
  assert.equal(
    await run(['observe', '--repository', projectV11.folder, ...isolated], projectV11.host),
    EXIT.refused,
  );
  const obsLine = projectV11.answer();
  assert.equal(obsLine.refusal, 'config_refused');
  assert.match(obsLine.message, /unsupported_version \(project\)/u);
  assert.match(obsLine.message, /Upgrade Temrax/u);
  assert.match(obsLine.message, /temrax\.config\.json/u);

  assert.equal(
    await run(['ui', '--repository', projectV11.folder, ...isolated, '--no-open'], projectV11.host),
    EXIT.passed,
  );
  const uiLine = projectV11.answer();
  assert.deepEqual([uiLine.journal, uiLine.code], ['unreadable', 'config_refused']);
  const pageData = uiData(uiLine.page);
  assert.equal(pageData.journal.state, 'unreadable');
  assert.equal(pageData.journal.code, 'config_refused');
  assert.match(pageData.journal.message ?? '', /unsupported_version \(project\)/u);
  assert.match(pageData.journal.message ?? '', /Upgrade Temrax/u);

  // 2. Installation config (--config-dir) with schemaVersion 11 -> names --config-dir, not default branch.
  const installDir = join(projectV11.root, 'install-cfg');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    join(installDir, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 11 }) + '\n',
  );
  assert.equal(
    await run(
      ['observe', '--repository', projectV11.folder, ...isolated, '--config-dir', installDir],
      projectV11.host,
    ),
    EXIT.refused,
  );
  const instLine = projectV11.answer();
  assert.equal(instLine.refusal, 'config_refused');
  assert.match(instLine.message, /unsupported_version/u);
  assert.match(instLine.message, /Upgrade Temrax/u);
  assert.match(instLine.message, /--config-dir/u);
  assert.doesNotMatch(instLine.message, /default branch/u);

  // 3. Negative counterpart: supported schemaVersion with invalid_document does NOT suggest upgrading Temrax.
  const badDoc = repoWithFiles(t, 'v10-invalid', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json':
      JSON.stringify({ schemaVersion: 10, observation: { bogus: true } }) + '\n',
  });
  assert.equal(
    await run(['observe', '--repository', badDoc.folder, ...isolated], badDoc.host),
    EXIT.refused,
  );
  const badLine = badDoc.answer();
  assert.equal(badLine.refusal, 'config_refused');
  assert.match(badLine.message, /invalid_document/u);
  assert.doesNotMatch(badLine.message, /Upgrade Temrax/u);
});

test('init refuses unsupported schemaVersion with upgrade advice across recognized, unknown, and --test-command repos', async (t) => {
  const v11Text =
    JSON.stringify({ schemaVersion: 11, operation: { mode: 'single-user' } }, null, 2) + '\n';

  // 1. Recognized Node repo with schemaVersion 11.
  const nodeV11 = repoWithFiles(t, 'init-node-v11', {
    'package.json': JSON.stringify({ name: 'app', scripts: { test: 'node --test' } }) + '\n',
    'temrax.config.json': v11Text,
  });
  assert.equal(await run(['init', '--repository', nodeV11.folder], nodeV11.host), EXIT.refused);
  assert.equal(nodeV11.answer().refusal, 'init_conflict');
  assert.match(nodeV11.answer().message, /schemaVersion/u);
  assert.match(nodeV11.answer().message, /upgrade Temrax/iu);
  assert.doesNotMatch(nodeV11.answer().message, /delete the file and run temrax init/u);
  assert.equal(readFileSync(join(nodeV11.folder, 'temrax.config.json'), 'utf8'), v11Text);

  // 2. Unknown future stack (e.g., Zig) with schemaVersion 11 -> init_conflict (NOT false stack_unknown).
  const zigV11 = repoWithFiles(t, 'init-zig-v11', {
    'build.zig': 'pub fn build() void {}\n',
    'temrax.config.json': v11Text,
  });
  assert.equal(await run(['init', '--repository', zigV11.folder], zigV11.host), EXIT.refused);
  assert.equal(zigV11.answer().refusal, 'init_conflict');
  assert.match(zigV11.answer().message, /upgrade Temrax/iu);
  assert.equal(readFileSync(join(zigV11.folder, 'temrax.config.json'), 'utf8'), v11Text);

  // 3. Explicit --test-command on schemaVersion 11 -> still warns to upgrade instead of deleting.
  assert.equal(
    await run(
      [
        'init',
        '--repository',
        zigV11.folder,
        '--test-command',
        'zig build test',
        '--test-reports',
        '{reports}/zig.xml',
      ],
      zigV11.host,
    ),
    EXIT.refused,
  );
  assert.equal(zigV11.answer().refusal, 'init_conflict');
  assert.match(zigV11.answer().message, /upgrade Temrax/iu);

  // 4. Negative counterpart: supported schemaVersion 5 missing required fields stays generic init_conflict.
  const v5Bad = repoWithFiles(t, 'init-v5-bad', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json': '{"schemaVersion":5}\n',
  });
  assert.equal(await run(['init', '--repository', v5Bad.folder], v5Bad.host), EXIT.refused);
  assert.equal(v5Bad.answer().refusal, 'init_conflict');
  assert.doesNotMatch(v5Bad.answer().message, /upgrade Temrax/iu);
});

test('init preserves valid single-user required node and python configs at schemaVersion 9 while refusing mismatched or team configs', async (t) => {
  const v9Node =
    JSON.stringify(
      {
        schemaVersion: 9,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      null,
      2,
    ) + '\n';

  // 1. Node+Vitest repo with valid v9 single-user node config -> keeps v9 untouched and refreshes AGENTS/skills.
  const nodeV9 = repoWithFiles(t, 'init-node-v9', {
    'package.json':
      JSON.stringify({
        name: 'app',
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '3.2.4' },
      }) + '\n',
    'test/a.test.js': 'import { it, expect } from "vitest"; it("ok", () => expect(1).toBe(1));\n',
    'temrax.config.json': v9Node,
  });
  assert.equal(await run(['init', '--repository', nodeV9.folder], nodeV9.host), EXIT.passed);
  assert.equal(nodeV9.answer().stack, 'node');
  assert.ok(!nodeV9.answer().changed.includes('temrax.config.json'));
  assert.equal(readFileSync(join(nodeV9.folder, 'temrax.config.json'), 'utf8'), v9Node);

  // Repeat init reports Already set up.
  assert.equal(await run(['init', '--repository', nodeV9.folder], nodeV9.host), EXIT.passed);
  assert.deepEqual(nodeV9.answer().changed, []);
  assert.equal(nodeV9.answer().message, 'Already set up.');

  // 2. Python repo with valid v9 single-user python config -> keeps v9 untouched.
  const v9Python =
    JSON.stringify(
      {
        schemaVersion: 9,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' }, stack: { adapter: 'python' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      },
      null,
      2,
    ) + '\n';
  const pyV9 = repoWithFiles(t, 'init-py-v9', {
    'pyproject.toml': '[project]\nname = "app"\nversion = "0.1.0"\n',
    'tests/test_app.py': 'def test_ok():\n    assert True\n',
    'temrax.config.json': v9Python,
  });
  assert.equal(await run(['init', '--repository', pyV9.folder], pyV9.host), EXIT.passed);
  assert.equal(pyV9.answer().stack, 'python');
  assert.ok(!pyV9.answer().changed.includes('temrax.config.json'));
  assert.equal(readFileSync(join(pyV9.folder, 'temrax.config.json'), 'utf8'), v9Python);

  // 3. Negative counterparts: team mode, observing verify, wrong adapter, or explicit --test-command MUST still refuse.
  const teamV9 = repoWithFiles(t, 'init-team-v9', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json':
      JSON.stringify({
        schemaVersion: 9,
        operation: { mode: 'team' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }) + '\n',
  });
  assert.equal(await run(['init', '--repository', teamV9.folder], teamV9.host), EXIT.refused);
  assert.equal(teamV9.answer().refusal, 'init_conflict');

  const observingV9 = repoWithFiles(t, 'init-observing-v9', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json':
      JSON.stringify({
        schemaVersion: 9,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'observing' } },
        mergeGovernance: { gate: { effectLevel: 'required' } },
      }) + '\n',
  });
  assert.equal(
    await run(['init', '--repository', observingV9.folder], observingV9.host),
    EXIT.refused,
  );
  assert.equal(observingV9.answer().refusal, 'init_conflict');

  const wrongAdapter = repoWithFiles(t, 'init-wrong-adapter-v9', {
    'package.json': '{"name":"app"}\n',
    'temrax.config.json': v9Python,
  });
  assert.equal(
    await run(['init', '--repository', wrongAdapter.folder], wrongAdapter.host),
    EXIT.refused,
  );
  assert.equal(wrongAdapter.answer().refusal, 'init_conflict');

  // Explicit --test-command on existing v9 node config must still refuse init_conflict.
  assert.equal(
    await run(
      [
        'init',
        '--repository',
        nodeV9.folder,
        '--test-command',
        'npm test -- --outputFile={reports}/out.xml',
        '--test-reports',
        '{reports}/out.xml',
      ],
      nodeV9.host,
    ),
    EXIT.refused,
  );
  assert.equal(nodeV9.answer().refusal, 'init_conflict');
});

test('init warns when tracked POSIX wrappers are mode 100644 and stays silent once mode 100755 or for Windows-only scripts', async (t) => {
  // 1. Maven wrapper committed as 100644 (standard Windows commit) warns on init and repeat init.
  const maven = repoWithFiles(t, 'maven-100644', {
    'pom.xml': '<project/>\n',
    mvnw: '#!/bin/sh\nexec mvn "$@"\n',
    'mvnw.cmd': '@mvn %*\r\n',
    'src/test/java/AppTest.java': 'class AppTest {}\n',
  });
  git(maven.folder, ['update-index', '--chmod=-x', 'mvnw']);
  git(maven.folder, ['commit', '--quiet', '--allow-empty', '-m', 'Ensure 100644 mode']);

  assert.equal(await run(['init', '--repository', maven.folder], maven.host), EXIT.passed);
  assert.match(
    maven.shown.at(-1) ?? '',
    /Tracked wrapper "mvnw" is committed without execute permission \(mode 100644\); verification on Linux and macOS stops with tool_not_executable\. Run this and commit it on the default branch: git update-index --chmod=\+x mvnw/u,
  );

  // Repeat init on an already-configured repo still warns until chmod +x is applied.
  assert.equal(await run(['init', '--repository', maven.folder], maven.host), EXIT.passed);
  assert.match(maven.shown.at(-1) ?? '', /git update-index --chmod=\+x mvnw/u);

  // Once marked executable in Git index (100755), warning disappears immediately.
  git(maven.folder, ['update-index', '--chmod=+x', 'mvnw']);
  assert.equal(await run(['init', '--repository', maven.folder], maven.host), EXIT.passed);
  assert.doesNotMatch(maven.shown.at(-1) ?? '', /tool_not_executable/u);

  // 2. Subfolder Gradle wrapper + path with space (shellWord quoting, no nested quotes) + shell-unsafe `$` + literal `[unit]`.
  const special = repoWithFiles(t, 'wrappers-special', {
    'services/api/build.gradle': 'plugins { id "java" }\n',
    'services/api/settings.gradle': 'rootProject.name = "api"\n',
    'services/api/gradlew': '#!/bin/sh\n',
    'services/api/gradlew.bat': '@echo off\r\n',
    'services/api/src/test/java/ApiTest.java': 'class ApiTest {}\n',
    'apps/my app/run.sh': '#!/bin/sh\n',
    'apps/a$b/run.sh': '#!/bin/sh\n',
    'apps/[unit]/run.sh': '#!/bin/sh\n',
    'win-only/run.cmd': '@echo off\r\n',
  });
  for (const script of [
    'services/api/gradlew',
    'apps/my app/run.sh',
    'apps/a$b/run.sh',
    'apps/[unit]/run.sh',
    'win-only/run.cmd',
  ]) {
    git(special.folder, ['update-index', '--chmod=-x', '--', script]);
  }
  git(special.folder, ['commit', '--quiet', '--allow-empty', '-m', 'Force 100644 on wrappers']);

  // Subfolder Gradle preset detection.
  assert.equal(await run(['init', '--repository', special.folder], special.host), EXIT.passed);
  assert.match(
    special.shown.at(-1) ?? '',
    /Tracked wrapper "services\/api\/gradlew".*git update-index --chmod=\+x services\/api\/gradlew/u,
  );

  // Custom wrapper paths covering space, `$`, `[unit]`, and `.cmd` (skipped).
  const custom = repoWithFiles(t, 'wrappers-custom', {
    'apps/my app/run.sh': '#!/bin/sh\n',
    'apps/a$b/run.sh': '#!/bin/sh\n',
    'apps/[unit]/run.sh': '#!/bin/sh\n',
    'win-only/run.cmd': '@echo off\r\n',
  });
  for (const script of [
    'apps/my app/run.sh',
    'apps/a$b/run.sh',
    'apps/[unit]/run.sh',
    'win-only/run.cmd',
  ]) {
    git(custom.folder, ['update-index', '--chmod=-x', '--', script]);
  }
  git(custom.folder, [
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'Force 100644 on custom wrappers',
  ]);

  assert.equal(
    await run(
      [
        'init',
        '--repository',
        custom.folder,
        '--test-folder',
        'apps/my app',
        '--test-command',
        './run.sh {reports}/space.xml',
        '--test-reports',
        '{reports}/space.xml',
        '--test-folder',
        'apps/a$b',
        '--test-command',
        './run.sh {reports}/dollar.xml',
        '--test-reports',
        '{reports}/dollar.xml',
        '--test-folder',
        'apps/[unit]',
        '--test-command',
        './run.sh {reports}/bracket.xml',
        '--test-reports',
        '{reports}/bracket.xml',
        '--test-folder',
        'win-only',
        '--test-command',
        './run.cmd {reports}/win.xml',
        '--test-reports',
        '{reports}/win.xml',
      ],
      custom.host,
    ),
    EXIT.passed,
  );
  const noteText = custom.shown.at(-1) ?? '';
  // Space path: quoted safely once by shellWord (no double-double quotes).
  assert.match(noteText, /git update-index --chmod=\+x "apps\/my app\/run\.sh"/u);
  assert.doesNotMatch(noteText, /"git update-index --chmod=\+x "apps\/my app\/run\.sh""/u);
  // `$` path: shellWord returns null -> prose instruction without printing an unsafe command.
  assert.match(
    noteText,
    /Tracked wrapper "apps\/a\$b\/run\.sh" is committed without execute permission \(mode 100644\); verification on Linux and macOS stops with tool_not_executable\. Mark that path executable in Git with git update-index --chmod=\+x and commit it on the default branch\./u,
  );
  assert.doesNotMatch(noteText, /chmod=\+x .*a\$b/u);
  // `[unit]` path: matched literally via --literal-pathspecs (and shellWord returns null for `[` -> prose).
  assert.match(noteText, /Tracked wrapper "apps\/\[unit\]\/run\.sh"/u);
  // Windows-only `.cmd` script: never warned for POSIX execute permission.
  assert.doesNotMatch(noteText, /Tracked wrapper "win-only\/run\.cmd"/u);

  // Non-git folder does not crash or emit wrapper mode notes.
  const nonGit = join(custom.root, 'non-git-dir');
  writeFiles(nonGit, { 'package.json': '{"name":"plain"}\n' });
  assert.equal(await run(['init', '--repository', nonGit], custom.host), EXIT.passed);
  assert.doesNotMatch(custom.shown.at(-1) ?? '', /tool_not_executable/u);
});
