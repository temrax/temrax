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

/**
 * Replaces Swift comments (line `//` and nested block comments) and string literals
 * (`"..."`, `"""..."""`, and raw `#*"..."#*`) with spaces while preserving newlines, so text
 * inside comments or strings can never be mistaken for `Package(...)` arguments or targets.
 */
function stripSwiftNoise(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    // Line comment.
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') {
        out.push(' ');
        i += 1;
      }
      continue;
    }
    // Nested Swift block comment.
    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < text.length && depth > 0) {
        if (text[i] === '/' && text[i + 1] === '*') {
          depth += 1;
          out.push(' ', ' ');
          i += 2;
        } else if (text[i] === '*' && text[i + 1] === '/') {
          depth -= 1;
          out.push(' ', ' ');
          i += 2;
        } else {
          out.push(text[i] === '\n' ? '\n' : ' ');
          i += 1;
        }
      }
      continue;
    }
    // String literal (regular, multiline `"""`, or raw `#*"..."#*`).
    let hashes = 0;
    if (ch === '#') {
      let k = i;
      while (text[k] === '#') k += 1;
      if (text[k] === '"') hashes = k - i;
    }
    if (ch === '"' || hashes > 0) {
      for (let h = 0; h < hashes; h += 1) out.push(' ');
      i += hashes;
      const multiline = text.slice(i, i + 3) === '"""';
      const delimLen = multiline ? 3 : 1;
      for (let d = 0; d < delimLen; d += 1) out.push(' ');
      i += delimLen;
      const closing = '"'.repeat(delimLen) + '#'.repeat(hashes);
      const escapePrefix = '\\' + '#'.repeat(hashes);
      while (i < text.length) {
        if (text.startsWith(escapePrefix, i) && i + escapePrefix.length < text.length) {
          for (let e = 0; e <= escapePrefix.length; e += 1) {
            out.push(text[i + e] === '\n' ? '\n' : ' ');
          }
          i += escapePrefix.length + 1;
          continue;
        }
        if (text.startsWith(closing, i)) {
          for (let c = 0; c < closing.length; c += 1) out.push(' ');
          i += closing.length;
          break;
        }
        out.push(text[i] === '\n' ? '\n' : ' ');
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join('');
}

/** Finds the matching closing delimiter index for an opening `(`, `[`, or `{` at `openIndex`. */
function matchingClose(text: string, openIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < text.length; i += 1) {
    if (text[i] === open) depth += 1;
    else if (text[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits a cleaned Swift argument or array body by top-level commas. */
function splitTopLevelCommas(body: string): string[] | null {
  const parts: string[] = [];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '(') paren += 1;
    else if (ch === ')') {
      if (paren === 0) return null;
      paren -= 1;
    } else if (ch === '[') bracket += 1;
    else if (ch === ']') {
      if (bracket === 0) return null;
      bracket -= 1;
    } else if (ch === '{') brace += 1;
    else if (ch === '}') {
      if (brace === 0) return null;
      brace -= 1;
    } else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (paren !== 0 || bracket !== 0 || brace !== 0) return null;
  parts.push(body.slice(start));
  return parts;
}

/**
 * Extracts a complete, certain package-level `platforms: [...]` literal list from `Package(...)`.
 * Returns `null` whenever no package-level list exists, any element is non-literal (e.g. a
 * variable/constant reference or `+` expression), conditional compilation appears, or parsing is
 * uncertain — so valid desktop/cross-OS packages are never falsely moved to `notRun`.
 */
function declaredPlatforms(manifestText: string): readonly string[] | null {
  const cleaned = stripSwiftNoise(manifestText);
  // Post-construction mutation such as `package.platforms = ...` or `package.platforms?.append(...)`.
  if (/\.\s*platforms\b/u.test(cleaned)) return null;

  const packageCalls = [...cleaned.matchAll(/\bPackage\s*\(/gu)];
  if (packageCalls.length !== 1) return null;
  const call = packageCalls[0]!;
  const openParen = call.index! + call[0].length - 1;
  const closeParen = matchingClose(cleaned, openParen, '(', ')');
  if (closeParen < 0) return null;

  const packageBody = cleaned.slice(openParen + 1, closeParen);
  if (/^\s*#if\b/mu.test(packageBody)) return null;

  const args = splitTopLevelCommas(packageBody);
  if (args === null) return null;
  const platformArgs = args
    .map((arg) => arg.trim())
    .map((arg) => /^platforms\s*:\s*([\s\S]*)$/u.exec(arg))
    .filter((m): m is RegExpExecArray => m !== null);
  if (platformArgs.length !== 1) return null;

  const value = platformArgs[0]![1]!.trim();
  if (!value.startsWith('[') || matchingClose(value, 0, '[', ']') !== value.length - 1) {
    return null;
  }
  const arrayBody = value.slice(1, -1).trim();
  if (arrayBody.length === 0) return null;

  const rawElements = splitTopLevelCommas(arrayBody);
  if (rawElements === null) return null;
  // Allow one optional trailing comma (e.g. `[.iOS(.v15),]`).
  if (rawElements.length > 1 && rawElements.at(-1)!.trim() === '') rawElements.pop();

  const platforms: string[] = [];
  for (const raw of rawElements) {
    const elem = raw.trim();
    const match =
      /^(?:(?:PackageDescription\s*\.\s*)?SupportedPlatform\s*)?\.\s*([A-Za-z_]\w*)\s*\(/u.exec(
        elem,
      );
    if (!match) return null;
    const elemOpen = match[0].length - 1;
    if (matchingClose(elem, elemOpen, '(', ')') !== elem.length - 1) return null;
    platforms.push(match[1]!);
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
      swiftManifest.test(path) && /\.\s*testTarget\s*\(/u.test(stripSwiftNoise(read(path) ?? '')),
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
