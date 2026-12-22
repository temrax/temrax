// Tests for the Dart and Flutter preset (`docs/technologies/dart.md`).
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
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

test('single Dart package refuses honestly with junitreport line', () => {
  const answer = commands(
    project({
      'pubspec.yaml': 'name: billing\nenvironment:\n  sdk: ^3.6.0\n',
      'test/invoice_test.dart': 'void main() {}',
    }),
  );
  assert.equal(typeof answer, 'string');
  assert.match(answer as string, /`dart test`.*junitreport.*root \(Dart\)/u);
  assert.match(
    answer as string,
    /temrax init --test-command 'dart run tool\/test_junit\.dart \{reports\}\/junit\.xml' --test-reports '\{reports\}\/junit\.xml' --test-environment PUB_CACHE --test-environment DART_SDK/u,
  );
  assert.doesNotMatch(answer as string, /FLUTTER_ROOT/u);
});

test('Pub workspace with Dart and Flutter members names every tested member and integration_test', () => {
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
  assert.equal(typeof answer, 'string');
  const text = answer as string;
  assert.match(text, /`dart test` and `flutter test`/u);
  assert.match(text, /packages\/app \(Flutter\)/u);
  assert.match(text, /packages\/core \(Dart\)/u);
  assert.doesNotMatch(text, /no_tests/u);
  assert.doesNotMatch(text, /example/u);
  assert.match(text, /packages\/app\/integration_test\//u);
  assert.match(text, /FLUTTER_ROOT/u);
  assert.match(text, /--test-folder for each member \(packages\/app, packages\/core\)/u);
});

test('Dart package without *_test.dart returns no commands so mixed repos stay unblocked', () => {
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

test('mixed repository: green Node root plus Flutter subfolder refuses instead of silent skip', async (t) => {
  const { root, host, lines } = makeHost(t);
  const folder = join(root, 'repo');
  mkdirSync(folder);
  git(folder, ['init', '--quiet', '--initial-branch', 'main']);
  commitAll(folder, {
    'package.json': JSON.stringify({
      name: 'web',
      scripts: { test: 'node --test "test/**/*.test.js"' },
    }),
    'test/index.test.js': 'import test from "node:test"; test("ok", () => {});',
    'mobile/pubspec.yaml': 'name: mobile\ndependencies:\n  flutter:\n    sdk: flutter\n',
    'mobile/test/mobile_test.dart': 'void main() {}',
  });
  const exit = await run(['init', '--repository', folder], host);
  assert.equal(exit, EXIT.refused);
  const answer = JSON.parse(lines.at(-1)!) as { refusal: string; message: string };
  assert.equal(answer.refusal, 'stack_unsupported');
  assert.match(answer.message, /Dart or Flutter.*mobile.*junitreport/u);
});
