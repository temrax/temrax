// Tests for the Dart and Flutter preset (`docs/technologies/dart.md`).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { commands } from '../src/presets/dart.ts';
import { git } from './support/gate-world.ts';
import { commitAll } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

test('single Dart package names itself under notRun with the junitreport line', () => {
  const answer = commands(
    project({
      'pubspec.yaml': 'name: billing\nenvironment:\n  sdk: ^3.6.0\n',
      'test/invoice_test.dart': 'void main() {}',
    }),
  );
  assert.equal(typeof answer, 'object');
  if (typeof answer === 'string') return;
  assert.deepEqual(answer.commands, []);
  assert.equal(answer.notRun?.length, 1);
  assert.equal(answer.notRun![0]!.folder, '.');
  assert.equal(answer.notRun![0]!.file, 'pubspec.yaml');
  assert.match(
    answer.notRun![0]!.reason,
    /`dart test`.*junitreport.*commit and push the runner `tool\/test_junit\.dart`.*temrax init --test-command "dart run tool\/test_junit\.dart \{reports\}\/junit\.xml" --test-reports "\{reports\}\/junit\.xml" --test-environment PUB_CACHE --test-environment DART_SDK/u,
  );
  assert.doesNotMatch(answer.notRun![0]!.reason, /FLUTTER_ROOT/u);
});

test('Pub workspace with Dart and Flutter members emits one notRun entry per tested member', () => {
  const answer = commands(
    project({
      'pubspec.yaml':
        'name: mono\nworkspace:\n  - packages/core\n  - packages/app\n  - packages/no_tests\n',
      'packages/core/pubspec.yaml': 'name: core\nresolution: workspace\n',
      'packages/core/test/core_test.dart': 'void main() {}',
      'packages/app/pubspec.yaml':
        'name: app\nresolution: workspace\ndependencies:\n  flutter:\n    sdk: flutter\n',
      'packages/app/test/widget_test.dart': 'void main() {}',
      'packages/app/integration_test/app_test.dart': 'void main() {}',
      'packages/no_tests/pubspec.yaml': 'name: no_tests\n',
      'packages/no_tests/lib/empty.dart': 'const x = 1;',
      'packages/app/example/pubspec.yaml': 'name: ex\n',
      'packages/app/example/test/ex_test.dart': 'void main() {}',
    }),
  );
  assert.equal(typeof answer, 'object');
  if (typeof answer === 'string') return;
  assert.deepEqual(answer.commands, []);
  assert.deepEqual(
    answer.notRun?.map((item) => item.folder),
    ['packages/app', 'packages/core'],
  );
  const [app, core] = answer.notRun!;
  assert.equal(app!.file, 'packages/app/pubspec.yaml');
  assert.match(
    app!.reason,
    /`flutter test`.*integration_test\/.*--test-folder packages\/app.*FLUTTER_ROOT/u,
  );
  assert.equal(core!.file, 'packages/core/pubspec.yaml');
  assert.match(core!.reason, /`dart test`.*--test-folder packages\/core/u);
  assert.doesNotMatch(core!.reason, /FLUTTER_ROOT/u);
});

test('Dart package without *_test.dart returns no commands and no notRun', () => {
  assert.deepEqual(
    commands(
      project({
        'pubspec.yaml': 'name: schemas\n',
        'lib/schemas.dart': 'class Schema {}',
      }),
    ),
    { commands: [], environment: [] },
  );
});

test('init still asks for a test when the Dart package has none', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, { 'pubspec.yaml': 'name: schemas\n', 'lib/schema.dart': 'class Schema {}' });
  assert.equal(await run(['init', '--repository', folder], host), EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /but no test\. Add a test/u);
});

test('standalone Flutter repository stops in init with notRun reason', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'pubspec.yaml': 'name: mobile\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'test/mobile_test.dart': 'void main() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unknown');
  assert.match(answer.message, /pubspec\.yaml.*junitreport.*FLUTTER_ROOT/u);
  assert.match(
    answer.message,
    /tool\/test_junit\.dart.*https:\/\/github\.com\/temrax\/temrax\/blob\/main\/docs\/technologies\/dart\.md/u,
  );
  assert.doesNotMatch(answer.message, /from docs\/technologies\/dart\.md/u);
  assert.doesNotMatch(answer.message, /\.\.$/u);
  assert.doesNotMatch(answer.message, /but no test|Add a test/u);
  assert.equal(answer.message.match(/--test-command\b/gu)?.length, 1);
});

test('native Flutter tests still need a host across Gradle layouts and without a Dart suite', () => {
  const library = 'id("com.android.library")';
  const native = {
    'pubspec.yaml':
      'flutter:\n  plugin:\n    platforms:\n      android:\n        pluginClass: Sample\n',
    'example/android/settings.gradle.kts': 'include(":app")',
    'android/src/test/kotlin/SampleTest.kt': 'class SampleTest {}',
  };
  const check = (build: string, settings: string, dart: boolean) =>
    commands(
      project({
        ...native,
        'android/build.gradle.kts': build,
        'android/settings.gradle.kts': settings,
        ...(dart ? { 'test/sample_test.dart': 'void main() {}' } : {}),
      }),
    );
  const original = 'plugins {\n  ' + library + '\n}';
  for (const [build, settings] of [
    ['plugins {\n  ' + library + ' // local\n}', ''],
    [original, '// pluginManagement is in the example app'],
    [original, 'pluginManagement {}'],
    [original, 'pluginManagement { repositories { google(); gradlePluginPortal() } }'],
    [original, 'pluginManagement { plugins { id("org.jetbrains.kotlin.jvm") version "2.0.0" } }'],
    [original, 'pluginManagement { plugins { ' + library + ' } }'],
    [original, 'pluginManagement { plugins { ' + library + ' version "" } }'],
    [original, 'if (false) { plugins { ' + library + ' version "9.0.0" } }'],
    ['plugins { ' + library + ' }', ''],
    [original, '/* pluginManagement { } */ rootProject.name = "pluginManagement"'],
  ] as const)
    assert.match(String(check(build, settings, true)), /example\/android.*junitreport/u);
  const only = String(check(original, '', false));
  assert.match(only, /example\/android/u);
  assert.doesNotMatch(only, /junitreport/u);
  assert.equal(
    typeof check(
      original,
      'pluginManagement { plugins { ' + library + ' version "9.0.0" } }',
      true,
    ),
    'object',
  );
  assert.equal(typeof check('plugins { ' + library + ' version("9.0.0") }', '', true), 'object');
  assert.equal(
    typeof check(
      original,
      "pluginManagement { plugins { id 'com.android.library' version '9.0.0' } }",
      true,
    ),
    'object',
  );
});

test('a Flutter plugin needs its host app, while a self-contained Android build keeps Gradle', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'plugin');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  const library = 'id("com.android.library")';
  commitAll(folder, {
    'pubspec.yaml':
      'name: sample\ndependencies:\n  flutter:\n    sdk: flutter\nflutter:\n  plugin:\n    platforms:\n      android:\n        pluginClass: Sample\n',
    'test/sample_test.dart': 'void main() {}',
    'example/android/settings.gradle.kts': 'include(":app")',
    'android/build.gradle.kts': 'plugins {\n  ' + library + '\n}\n',
    'android/src/main/AndroidManifest.xml': '<manifest/>',
    'android/src/test/kotlin/SampleTest.kt': 'class SampleTest {}',
  });
  const setup = () => run(['init', '--repository', folder], host);
  assert.equal(await setup(), EXIT.refused, lines.at(-1));
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /example\/android.*Flutter tests only.*junitreport.*FLUTTER_ROOT/u);
  assert.equal(existsSync(join(folder, 'temrax.config.json')), false);

  commitAll(folder, {
    'android/build.gradle.kts': 'plugins {\n  ' + library + ' version "9.0.0"\n}\n',
  });
  assert.equal(await setup(), EXIT.passed, lines.at(-1));
  const ready = JSON.parse(lines.at(-1)!) as {
    commands: { cwd: string; tool: string }[];
    notRun: { file: string }[];
  };
  assert.ok(ready.commands.some(({ cwd, tool }) => cwd === 'android' && tool === 'gradle'));
  assert.ok(ready.notRun.some(({ file }) => file === 'pubspec.yaml'));
});

test('mixed repository: Java Maven back end beside a Flutter app configures Maven and names Flutter in notRun', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'backend/pom.xml':
      '<project><modelVersion>4.0.0</modelVersion><groupId>example</groupId><artifactId>api</artifactId><version>1.0</version></project>',
    'backend/src/test/java/AppTest.java': 'class AppTest {}',
    'mobile/pubspec.yaml': 'name: mobile\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'mobile/test/mobile_test.dart': 'void main() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.passed);
  const answer = JSON.parse(lines.at(-1)!) as {
    commands?: { name: string }[];
    notRun?: { technology: string; folder: string; file: string; reason: string }[];
  };
  assert.ok((answer.commands?.length ?? 0) >= 1);
  assert.deepEqual(
    answer.notRun?.map(({ technology, folder: dir, file }) => ({ technology, folder: dir, file })),
    [{ technology: 'Dart or Flutter', folder: 'mobile', file: 'mobile/pubspec.yaml' }],
  );
  // A command for Flutter alone would end the Maven tests.
  assert.match(
    answer.notRun![0]!.reason,
    /junitreport.*one command that runs all suites together.*everything that Temrax runs today/u,
  );
  assert.doesNotMatch(answer.notRun![0]!.reason, /--test-command/u);
});
