// The preset for Swift packages built with Swift Package Manager (`docs/technologies/swift.md`).
// `swift test --parallel --xunit-output` writes JUnit/XUnit XML natively for both XCTest and
// Swift Testing, so no new format reader is needed. Xcode projects are named or refused honestly.
import type { NotRun, PresetAnswer, PresetProject } from './types.ts';

export const title = 'Swift';
export const markers: readonly string[] = [
  'Package.swift',
  'project.pbxproj',
  'contents.xcworkspacedata',
];

const swiftEnvironment = [
  'SWIFTPM_CACHE_PATH',
  'SWIFT_TOOLCHAIN',
  'DEVELOPER_DIR',
  'SDKROOT',
] as const;

const swiftManifest = /^Package(?:@swift-[^/]+)?\.swift$/u;
const xcodeProject = /^(?:(.*)\/)?([^/]+\.xcodeproj)\/project\.pbxproj$/u;
const xcodeTestTarget = /com\.apple\.product-type\.bundle\.(?:unit-test|ui-testing)/u;
const swiftTestFile = /(?:^|\/)Tests\/.*\.swift$/u;

/** Strips Swift line and block comments so commented targets never count. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

const hasSwiftTestTarget = ({ paths, read }: PresetProject) =>
  paths.some(
    (path) =>
      swiftManifest.test(path) && /\.\s*testTarget\s*\(/u.test(stripComments(read(path) ?? '')),
  );

/** Xcode projects below the folder whose `project.pbxproj` declares unit or UI test targets. */
function xcodeTestProjects({
  paths,
  read,
}: PresetProject): readonly { folder: string; file: string }[] {
  const found: { folder: string; file: string }[] = [];
  for (const path of paths) {
    if (path === 'project.pbxproj') {
      if (xcodeTestTarget.test(read(path) ?? '')) found.push({ folder: '.', file: path });
      continue;
    }
    const match = xcodeProject.exec(path);
    if (match && xcodeTestTarget.test(read(path) ?? ''))
      found.push({ folder: match[1] ?? '.', file: path });
  }
  return found;
}

const XCODE_REFUSAL =
  'This is an Xcode project with test targets. Temrax configures Swift packages (Package.swift) automatically, not Xcode projects. ' +
  'Run `xcodebuild test` with a JUnit XML converter and pass --test-command and --test-reports.';

export function commands(project: PresetProject): PresetAnswer {
  const { paths } = project;
  const hasPackage = paths.includes('Package.swift');
  const xcodeTests = xcodeTestProjects(project);

  if (!hasPackage) {
    if (xcodeTests.length > 0) return XCODE_REFUSAL;
    return { commands: [], environment: [] };
  }

  const notRun: NotRun[] = xcodeTests.map(({ folder, file }) => ({
    folder,
    file,
    reason:
      'has Xcode test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
  }));
  const left = notRun.length > 0 ? { notRun } : {};

  if (!hasSwiftTestTarget(project) && !paths.some((path) => swiftTestFile.test(path)))
    return { commands: [], environment: [], ...left };

  return {
    commands: [
      {
        name: 'swift',
        tool: 'swift',
        // `--parallel` is required so XCTest flushes `{reports}/swift.xml`; Swift Testing writes
        // `{reports}/swift-swift-testing.xml`, so `swift*.xml` covers both frameworks.
        args: ['test', '--parallel', '--xunit-output', '{reports}/swift.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/swift*.xml' }],
      },
    ],
    environment: swiftEnvironment,
    ...left,
  };
}
