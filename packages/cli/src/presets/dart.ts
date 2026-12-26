// The preset for Dart and Flutter projects (`docs/technologies/dart.md`).
// `dart test` and `flutter test` write JSON lines (`--file-reporter json:` / `--machine`), not
// JUnit XML, without `junitreport`. Tested packages are named in `notRun` with the `junitreport`
// setup line so mixed repositories stay configurable while standalone repositories stop with it.
import { tokenizeGradle } from './java-gradle-settings.ts';
import { folderWord, type NotRun, type PresetAnswer, type PresetProject } from './types.ts';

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
function needsAndroidHost({ paths, read }: PresetProject, folder: string): boolean {
  const prefix = folder === '.' ? '' : folder + '/';
  const android = prefix + 'android/';
  const build = android + 'build.gradle.kts';
  if (!paths.includes(build) || !paths.includes(prefix + 'example/android/settings.gradle.kts'))
    return false;
  if (!paths.some((file) => file.startsWith(android + 'src/test/') && /\.(kt|java)$/u.test(file)))
    return false;
  const pubspec = (read(prefix + 'pubspec.yaml') ?? '').replace(/#.*$/gmu, '');
  if (!isFlutter(pubspec) || !/^\s+plugin:\s+platforms:\s/mu.test(pubspec)) return false;
  const tokens = tokenizeGradle(read(build) ?? '');
  const unversioned = tokens.some(
    (token, i) =>
      token.kind === 'ident' &&
      token.value === 'id' &&
      tokens[i + 1]?.value === '(' &&
      tokens[i + 2]?.kind === 'string' &&
      tokens[i + 2]?.value === 'com.android.library' &&
      tokens[i + 3]?.value === ')' &&
      tokens[i + 4]?.value !== 'version' &&
      !(tokens[i + 4]?.value === '.' && tokens[i + 5]?.value === 'version'),
  );
  if (!unversioned) return false;
  for (const file of ['settings.gradle.kts', 'settings.gradle']) {
    if (!paths.includes(android + file)) continue;
    const settings = tokenizeGradle(read(android + file) ?? '');
    if (
      settings.some(
        (token, i) =>
          token.kind === 'ident' &&
          token.value === 'pluginManagement' &&
          settings[i + 1]?.value === '{',
      )
    )
      return false;
  }
  return true;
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
      const folderFlag = folder === '.' ? '' : ` --test-folder ${folderWord(folder, "'")}`;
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
          'Run `dart pub global activate junitreport`, commit the runner `tool/test_junit.dart` from docs/technologies/dart.md, then run ' +
          `\`temrax init${folderFlag} --test-command 'dart run tool/test_junit.dart {reports}/junit.xml' --test-reports '{reports}/junit.xml'${env}\`.${subfolderHint}`,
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
