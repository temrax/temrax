// The preset for Dart and Flutter projects (`docs/technologies/dart.md`).
// `dart test` and `flutter test` write JSON lines (`--file-reporter json:` / `--machine`), not
// JUnit XML, without `junitreport`. Tested packages are named in `notRun` with the `junitreport`
// setup line so mixed repositories stay configurable while standalone repositories stop with it.
import { shellWord } from '../shell-word.ts';
import { isAndroidDebugUnitSource } from './java-android.ts';
import { inspectGradleSettings, tokenizeGradle } from './java-gradle-settings.ts';
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

export const title = 'Dart or Flutter';
export const markers: readonly string[] = ['pubspec.yaml'];

const ignored = /(?:^|\/)(?:examples?|fixtures?|testdata|docs?)\//u;
const pubspecFile = /^(?:(.*)\/)?pubspec\.yaml$/u;
const unitTest = /(?:^|\/)test\/.*_test\.dart$/u;
const integrationTest = /(?:^|\/)integration_test\/.*_test\.dart$/u;

const isFlutter = (text: string) => {
  const clean = text.replace(/#.*$/gmu, '');
  return /^\s*sdk:\s*flutter\b/mu.test(clean) || /^flutter\s*:/mu.test(clean);
};

/** A generated Flutter plugin can rely on the example app for Android plugin resolution. */
export function needsAndroidHost({ paths, read }: PresetProject, folder: string): boolean {
  const prefix = folder === '.' ? '' : folder + '/';
  const android = prefix + 'android/';
  const build = android + 'build.gradle.kts';
  if (!paths.includes(build) || !paths.includes(prefix + 'example/android/settings.gradle.kts'))
    return false;
  if (
    !paths.some(
      (file) => file.startsWith(android) && isAndroidDebugUnitSource(file.slice(android.length)),
    )
  )
    return false;
  const pubspec = (read(prefix + 'pubspec.yaml') ?? '').replace(/#.*$/gmu, '');
  if (!isFlutter(pubspec) || !/^\s+plugin:\s+platforms:\s/mu.test(pubspec)) return false;
  if (androidLibrary(read(build) ?? '') !== 'unversioned') return false;
  // The Gradle command runs at the outermost build. A parent can supply the version
  // only when its settings actually include this directory, possibly via projectDir.
  const scripts = ['settings.gradle', 'settings.gradle.kts', 'build.gradle', 'build.gradle.kts'];
  let root = '';
  for (const part of android.split('/')) {
    const files = scripts.filter((file) => paths.includes(root + file));
    if (files.length === 0) {
      root += part + '/';
      continue;
    }
    const settings = inspectGradleSettings({ paths: files, read: (file) => read(root + file) });
    if (!settings) return true;
    if (root !== android && !settings.unconditionalDirs.has(android.slice(root.length, -1)))
      return true;
    if (androidLibrary(read(root + settings.file) ?? '') === 'versioned') return false;
    const rootBuild = files.find((file) => file.startsWith('build.'));
    return !rootBuild || androidLibrary(read(root + rootBuild) ?? '') !== 'versioned';
  }
  return true;
}

/** Look for a version on this plugin, not a repository list or a different plugin. */
function androidLibrary(source: string): 'versioned' | 'unversioned' | null {
  const tokens = tokenizeGradle(source);
  const blocks: string[] = [];
  for (const [i, token] of tokens.entries()) {
    if (token.kind === 'punct' && token.value === '{') blocks.push(tokens[i - 1]?.value ?? '');
    if (token.kind === 'punct' && token.value === '}') blocks.pop();
    if (token.kind !== 'ident' || token.value !== 'id') continue;
    if (
      blocks.at(-1) !== 'plugins' ||
      !(blocks.length === 1 || (blocks.length === 2 && blocks[0] === 'pluginManagement'))
    )
      continue;
    // Kotlin uses id("..."). Groovy settings also allow id '...'.
    const call = tokens[i + 1]?.value === '(';
    const name = tokens[i + (call ? 2 : 1)];
    if (name?.kind !== 'string' || name.value !== 'com.android.library') continue;
    let index = i + (call ? 4 : 2);
    if (tokens[index]?.value === '.') index++;
    const method = tokens[index++];
    if (method?.kind !== 'ident' || method.value !== 'version') return 'unversioned';
    if (tokens[index]?.value === '(') index++;
    const version = tokens[index];
    return version?.kind === 'ident' || (version?.kind === 'string' && version.value.trim() !== '')
      ? 'versioned'
      : 'unversioned';
  }
  return null;
}

export function refusedTestFiles({ paths, read }: PresetProject): number {
  const folders = paths
    .filter((path) => !ignored.test(path))
    .map((path) => pubspecFile.exec(path))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => match[1] ?? '.')
    .sort();
  let count = 0;
  for (const folder of folders) {
    if (!needsAndroidHost({ paths, read }, folder)) continue;
    const prefix = folder === '.' ? '' : `${folder}/`;
    const android = `${prefix}android/`;
    for (const path of paths) {
      if (ignored.test(path)) continue;
      if (path.startsWith(android) && isAndroidDebugUnitSource(path.slice(android.length))) {
        count += 1;
        continue;
      }
      if (prefix !== '' && !path.startsWith(prefix)) continue;
      const local = path.slice(prefix.length);
      if (unitTest.test(local) || integrationTest.test(local)) count += 1;
    }
  }
  return count;
}

export function commands({ paths, read }: PresetProject): PresetAnswer {
  const folders = paths
    .filter((path) => !ignored.test(path))
    .map((path) => pubspecFile.exec(path))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => match[1] ?? '.')
    .sort();
  if (folders.length === 0) return { commands: [], environment: [] };

  const unit = new Set<string>();
  const device = new Set<string>();
  for (const path of paths) {
    if (ignored.test(path)) continue;
    const owner = folders
      .filter((folder) => folder === '.' || path.startsWith(`${folder}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!owner) continue;
    const local = owner === '.' ? path : path.slice(owner.length + 1);
    if (unitTest.test(local)) unit.add(owner);
    else if (integrationTest.test(local)) device.add(owner);
  }

  const notRun: NotRun[] = folders
    .filter((folder) => unit.has(folder) || device.has(folder))
    .map((folder) => {
      const file = folder === '.' ? 'pubspec.yaml' : `${folder}/pubspec.yaml`;
      const flutter = isFlutter(read(file) ?? '');
      const runner = flutter ? 'flutter test' : 'dart test';
      const env = flutter
        ? ' --test-environment PUB_CACHE --test-environment FLUTTER_ROOT --test-environment DART_SDK'
        : ' --test-environment PUB_CACHE --test-environment DART_SDK';
      const word = shellWord(folder);
      const folderFlag = folder === '.' ? '' : ` --test-folder ${word}`;
      const subfolderHint =
        folder === '.' ? ' For a subfolder add --test-folder with its name.' : '';
      const deviceNote = device.has(folder)
        ? ' Device tests under integration_test/ need a device or emulator.'
        : '';
      return {
        folder,
        file,
        reason:
          `\`${runner}\` writes JSON lines (--file-reporter json:), not JUnit XML, without \`junitreport\`.${deviceNote} ` +
          'Run `dart pub global activate junitreport`, commit and push the runner `tool/test_junit.dart` from https://github.com/temrax/temrax/blob/main/docs/technologies/dart.md, then run ' +
          (word === null
            ? `the test command for ${folder} with --test-folder and --test-reports.`
            : `\`temrax init${folderFlag} --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml"${env}\`.${subfolderHint}`),
      };
    });

  for (const folder of folders) {
    if (!needsAndroidHost({ paths, read }, folder)) continue;
    const item = notRun.find((entry) => entry.folder === folder);
    return (
      `The Flutter plugin in "${folder}" has native tests. Gradle in android/ alone may fail to resolve com.android.library. ` +
      'Run native tests through the host app in example/android and name all required commands together.' +
      (item
        ? ` For Flutter tests only, excluding native tests, use this setup. ${item.reason}`
        : '')
    );
  }
  return notRun.length > 0
    ? { commands: [], environment: [], notRun }
    : { commands: [], environment: [] };
}
