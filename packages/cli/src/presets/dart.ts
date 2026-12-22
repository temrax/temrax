// The preset for Dart and Flutter projects (`docs/technologies/dart.md`).
// `dart test` and `flutter test` write JSON lines (`--file-reporter json:` / `--machine`), not
// JUnit XML, without `junitreport`. Until a built-in JSON-lines reader lands, projects with tests
// receive an honest refusal naming all tested members and giving a ready `junitreport` setup line.
import type { PresetAnswer, PresetProject } from './types.ts';

export const title = 'Dart or Flutter';
export const markers: readonly string[] = ['pubspec.yaml'];

const ignored = /(?:^|\/)(?:examples?|fixtures?|testdata|docs?)\//u;
const pubspecFile = /^(?:(.*)\/)?pubspec\.yaml$/u;
const dartUnitTest = /(?:^|\/)test\/.*_test\.dart$/u;
const dartIntegrationTest = /(?:^|\/)integration_test\/.*_test\.dart$/u;

const stripYamlComments = (text: string) =>
  text
    .split('\n')
    .map((line) => line.replace(/#.*$/u, ''))
    .join('\n');

const isFlutterPubspec = (text: string) => {
  const clean = stripYamlComments(text);
  return /^\s*sdk:\s*flutter\b/mu.test(clean) || /^flutter\s*:/mu.test(clean);
};

interface MemberInfo {
  readonly folder: string;
  readonly kind: 'Dart' | 'Flutter';
  readonly hasUnitTests: boolean;
  readonly hasIntegrationTests: boolean;
}

/** Finds every non-example package folder below the project root and classifies its tests. */
function membersOf({ paths, read }: PresetProject): readonly MemberInfo[] {
  const folders: string[] = [];
  for (const path of paths) {
    if (ignored.test(path)) continue;
    const match = pubspecFile.exec(path);
    if (match) folders.push(match[1] ?? '.');
  }
  folders.sort();
  if (folders.length === 0) return [];

  // Assign each test file to the deepest owning package folder.
  const ownerOf = (file: string): string | null => {
    let best: string | null = null;
    for (const folder of folders) {
      if (folder === '.') {
        if (best === null) best = '.';
      } else if (file.startsWith(`${folder}/`)) {
        if (best === null || folder.length > best.length) best = folder;
      }
    }
    return best;
  };

  const unitSet = new Set<string>();
  const integrationSet = new Set<string>();
  for (const path of paths) {
    if (ignored.test(path)) continue;
    const owner = ownerOf(path);
    if (owner === null) continue;
    const local = owner === '.' ? path : path.slice(owner.length + 1);
    if (dartUnitTest.test(local)) unitSet.add(owner);
    else if (dartIntegrationTest.test(local)) integrationSet.add(owner);
  }

  return folders
    .filter((folder) => unitSet.has(folder) || integrationSet.has(folder))
    .map((folder) => {
      const manifest = folder === '.' ? 'pubspec.yaml' : `${folder}/pubspec.yaml`;
      return {
        folder,
        kind: isFlutterPubspec(read(manifest) ?? '') ? 'Flutter' : 'Dart',
        hasUnitTests: unitSet.has(folder),
        hasIntegrationTests: integrationSet.has(folder),
      };
    });
}

export function commands(project: PresetProject): PresetAnswer {
  const tested = membersOf(project);
  if (tested.length === 0) return { commands: [], environment: [] };

  const hasFlutter = tested.some((member) => member.kind === 'Flutter');
  const hasDart = tested.some((member) => member.kind === 'Dart');
  const runners =
    hasDart && hasFlutter
      ? '`dart test` and `flutter test` write'
      : hasFlutter
        ? '`flutter test` writes'
        : '`dart test` writes';
  const envFlags = hasFlutter
    ? ' --test-environment PUB_CACHE --test-environment FLUTTER_ROOT --test-environment DART_SDK'
    : ' --test-environment PUB_CACHE --test-environment DART_SDK';

  const named = tested
    .map((member) =>
      member.folder === '.' ? `root (${member.kind})` : `${member.folder} (${member.kind})`,
    )
    .join(', ');
  const integrationFolders = tested
    .filter((member) => member.hasIntegrationTests)
    .map((member) =>
      member.folder === '.' ? 'integration_test/' : `${member.folder}/integration_test/`,
    );
  const integrationNote =
    integrationFolders.length > 0
      ? ` Device integration tests (${integrationFolders.join(', ')}) need a device or emulator and do not run with unit tests.`
      : '';

  const single = tested.length === 1 && tested[0]!.folder === '.';
  const folderHint = single
    ? ' For a folder below the repository root add --test-folder with its name.'
    : ` Add --test-folder for each member (${tested.map((member) => member.folder).join(', ')}).`;

  return (
    `${runners} JSON lines (--file-reporter json:), not JUnit XML, without \`junitreport\`. ` +
    `Found tested packages: ${named}.${integrationNote} ` +
    'Activate `junitreport` (`dart pub global activate junitreport`), convert the JSON-lines output to `{reports}/junit.xml` via `junitreport:tojunit` (see docs/technologies/dart.md), and run ' +
    `\`temrax init --test-command 'dart run tool/test_junit.dart {reports}/junit.xml' --test-reports '{reports}/junit.xml'${envFlags}\`.` +
    folderHint
  );
}
