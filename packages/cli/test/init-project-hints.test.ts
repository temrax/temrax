import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { detectFormatterIndentation } from '../src/init-style.ts';
import { commands as dart } from '../src/presets/dart.ts';
import { commands as java } from '../src/presets/java.ts';
import { pythonInProjectVenvNote } from '../src/python-init-note.ts';
import { nonExecutableWrapperNotes, wrapperModeNotes } from '../src/wrapper-mode-note.ts';
import { git } from './support/gate-world.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

function temporaryFolder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'temrax-init-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const project = (files: Readonly<Record<string, string>>) => ({
  paths: Object.keys(files).sort(),
  read: (path: string) => files[path] ?? null,
});

const example = { 'example/android/settings.gradle.kts': 'include(":app")' };
const plugin = {
  'pubspec.yaml':
    'flutter:\n  plugin:\n    platforms:\n      android:\n        pluginClass: Demo\n',
  'android/build.gradle.kts': 'plugins { id("com.android.library") }',
  'android/src/main/AndroidManifest.xml': '<manifest/>',
};

test('Flutter accepts a library version from the Gradle root that includes the module', () => {
  const version = 'plugins { id("com.android.library") version "9.0.0" apply false }';
  const native = { ...plugin, 'android/src/test/kotlin/App.kt': 'class App {}' };
  const roots: Record<string, string>[] = [
    { 'settings.gradle.kts': 'include(":android")', 'build.gradle.kts': version },
    {
      'settings.gradle': "include ':lib'\nproject(':lib').projectDir = file('android')",
      'build.gradle': version,
    },
    {
      'settings.gradle.kts':
        'pluginManagement { plugins { id("com.android.library") version "9.0.0" } }\ninclude(":android")',
    },
  ];
  for (const root of roots) {
    const files = { ...native, ...root };
    const withExample = project({ ...files, ...example });
    assert.equal(typeof dart(withExample), 'object');
    const expected = java(project(files));
    assert.ok(
      typeof expected !== 'string' && expected.commands[0]?.args?.includes('testDebugUnitTest'),
    );
    assert.deepEqual(java(withExample), expected);
  }
  const nested = Object.fromEntries(
    Object.entries({ ...native, ...example }).map(([path, text]) => [
      'packages/demo/' + path,
      text,
    ]),
  );
  const check = (settings: string) =>
    dart(
      project({
        ...nested,
        'packages/settings.gradle': settings,
        'packages/build.gradle': version,
      }),
    );
  assert.equal(typeof check("include ':demo:android'"), 'object');
  assert.match(String(check("include ':other'")), /example\/android/u);
  assert.match(String(check("if (enabled) { include ':demo:android' }")), /example\/android/u);
});

test('Flutter checks the Android debug unit sources and skips device tests', () => {
  for (const source of [
    'testDebug/java/App.java',
    'testDebug/kotlin/App.kt',
    'test/groovy/App.groovy',
  ]) {
    const files = project({ ...plugin, ...example, ['android/src/' + source]: 'class App {}' });
    assert.match(String(dart(files)), /example\/android/u, source);
  }
  const device = project({
    ...plugin,
    ...example,
    'android/src/androidTest/java/App.java': 'class App {}',
  });
  assert.equal(typeof dart(device), 'object');
});

test('Wrapper advice leaves a partly staged gradlew alone', (t) => {
  const { root, host } = makeHost(t);
  const folder = makeRepository(root, { gradlew: 'original\n' });
  const note = () =>
    nonExecutableWrapperNotes(
      host,
      folder,
      [{ name: 'gradle', tool: './gradlew', format: 'junit-xml', reports: 'stdout' }],
      true,
    ).join('\n');
  assert.match(note(), /git update-index --chmod=\+x gradlew \(index only\)/u);
  writeFileSync(join(folder, 'gradlew'), 'selected change\n');
  git(folder, ['add', 'gradlew']);
  assert.doesNotMatch(note(), /update-index/u);
  writeFileSync(join(folder, 'gradlew'), 'later edit\n');
  const advice = note();
  assert.match(advice, /gradlew.*100644/u);
  assert.doesNotMatch(advice, /update-index/u);
  assert.equal(git(folder, ['show', ':gradlew']).trim(), 'selected change');
});

test('Wrapper advice covers the working file even after the index is executable', (t) => {
  const root = temporaryFolder(t);
  const file = 'my wrapper';
  writeFileSync(join(root, file), '#!/bin/sh\n', { mode: 0o644 });
  const notes = (platform: NodeJS.Platform, mode: string, path = file) =>
    wrapperModeNotes(platform, root, [path], mode + ' abc123 0\t' + path + '\0').join('\n');
  assert.match(
    notes('linux', '100644'),
    /git update-index --chmod=\+x "my wrapper".*chmod \+x "my wrapper"/u,
  );
  assert.match(notes('darwin', '100755'), /chmod \+x "my wrapper"/u);
  assert.doesNotMatch(notes('linux', '100755'), /update-index/u);
  assert.equal(notes('win32', '100755'), '');
  if (process.platform !== 'win32') {
    chmodSync(join(root, file), 0o755);
    assert.equal(notes('linux', '100755'), '');
  }
  assert.match(notes('linux', '100644', 'a$b'), /working tree/u);
  assert.doesNotMatch(notes('linux', '100644', 'a$b'), /chmod \+x .*a\$b/u);
});

test('EditorConfig matches the generated .yaml extension exactly', (t) => {
  const root = temporaryFolder(t);
  for (const [glob, width] of [
    ['*.yml', 2],
    ['*.{json,yml}', 2],
    ['*.{other.yaml,yml}', 2],
    ['*.yaml', 4],
    ['*.{json,yaml}', 4],
  ] as const) {
    writeFileSync(
      join(root, '.editorconfig'),
      `[*]\nindent_size = 2\n[${glob}]\nindent_size = 4\n`,
    );
    assert.equal(
      detectFormatterIndentation(root, ['.editorconfig']).yamlIndent.length,
      width,
      glob,
    );
  }
});

test('Python setup suggests an ordinary venv and follows the interpreter override first', (t) => {
  const external = temporaryFolder(t);
  const root = temporaryFolder(t);
  const local = join(root, 'custom-env');
  writeFileSync(join(external, 'python'), '', { mode: 0o755 });
  for (const platform of ['linux', 'win32'] as const) {
    const note = (VIRTUAL_ENV: string, TEMRAX_PYTHON?: string) =>
      pythonInProjectVenvNote(
        { platform, environment: { VIRTUAL_ENV, TEMRAX_PYTHON } },
        root,
        'python',
        [],
      );
    assert.match(note(local) ?? '', /python3? -m venv \.\.[/\\]venv/u);
    assert.equal(note(local, join(external, 'python')), null);
    const override = note(external, join(local, 'python'));
    assert.match(override ?? '', /TEMRAX_PYTHON.*regular.*outside/u);
    assert.ok(!override?.includes(root));
  }
});
