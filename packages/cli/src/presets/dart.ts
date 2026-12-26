// The preset for Dart and Flutter projects (`docs/technologies/dart.md`).
// `dart test` and `flutter test` write JSON lines (`--file-reporter json:` / `--machine`), not
// JUnit XML, without `junitreport`. Tested packages are named in `notRun` with the `junitreport`
// setup line so mixed repositories stay configurable while standalone repositories stop with it.
import { shellWord } from '../shell-word.ts';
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
          'Activate `junitreport` (`dart pub global activate junitreport`), see docs/technologies/dart.md, and run ' +
          (word === null
            ? `the test command for ${folder} with --test-folder and --test-reports.`
            : `\`temrax init${folderFlag} --test-command "dart run tool/test_junit.dart {reports}/junit.xml" --test-reports "{reports}/junit.xml"${env}\`.${subfolderHint}`),
      };
    });

  return notRun.length > 0
    ? { commands: [], environment: [], notRun }
    : { commands: [], environment: [] };
}
