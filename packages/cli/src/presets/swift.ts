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
const appleDevicePlatforms = new Set(['iOS', 'tvOS', 'watchOS', 'visionOS', 'macCatalyst']);

/** Strips Swift line and block comments so commented targets never count. */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/u, '').replace(/(?<!:)\/\/.*$/u, ''))
    .join('\n');
}

/**
 * Extracts top-level platform names from a `platforms: [...]` argument in `Package.swift`.
 * Returns `null` when no `platforms` array is declared or when parsing is uncertain.
 */
function declaredPlatforms(manifestText: string): readonly string[] | null {
  const cleaned = stripComments(manifestText);
  const match = /\bplatforms\s*:\s*\[/u.exec(cleaned);
  if (!match) return null;
  let index = match.index + match[0].length;
  let bracketDepth = 1;
  let parenDepth = 0;
  let inString = false;
  let escaped = false;
  const start = index;
  while (index < cleaned.length && bracketDepth > 0) {
    const ch = cleaned[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']') {
      bracketDepth -= 1;
    }
    index += 1;
  }
  if (bracketDepth !== 0) return null;
  const body = cleaned.slice(start, index - 1);
  const platforms: string[] = [];
  inString = false;
  escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth === 0 && ch === '.') {
      const token = /^\.\s*([A-Za-z_]\w*)\s*\(/u.exec(body.slice(i));
      if (token) {
        platforms.push(token[1]!);
        i += token[0].length - 1;
        parenDepth += 1;
      }
    }
  }
  return platforms.length > 0 ? platforms : null;
}

function appleDeviceOnlyPlatforms(manifestText: string): readonly string[] | null {
  const platforms = declaredPlatforms(manifestText);
  if (platforms === null || !platforms.every((platform) => appleDevicePlatforms.has(platform))) {
    return null;
  }
  return [...new Set(platforms)];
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

export function commands(project: PresetProject): PresetAnswer {
  const { paths } = project;
  const hasPackage = paths.includes('Package.swift');
  const xcodeTests = xcodeTestProjects(project);

  const notRun: NotRun[] = xcodeTests.map(({ folder, file }) => ({
    folder,
    file,
    reason:
      'has Xcode test targets that swift test does not run (Xcode projects need xcodebuild on macOS)',
  }));
  const left = notRun.length > 0 ? { notRun } : {};

  if (!hasPackage) return { commands: [], environment: [], ...left };

  if (!hasSwiftTestTarget(project) && !paths.some((path) => swiftTestFile.test(path)))
    return { commands: [], environment: [], ...left };

  const deviceOnly = appleDeviceOnlyPlatforms(project.read('Package.swift') ?? '');
  if (deviceOnly !== null) {
    return {
      commands: [],
      environment: [],
      notRun: [
        ...notRun,
        {
          folder: '.',
          file: 'Package.swift',
          reason: `targets only Apple device platforms (${deviceOnly.join(', ')}) that swift test cannot run on a host OS (requires xcodebuild with a simulator on macOS)`,
        },
      ],
    };
  }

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
