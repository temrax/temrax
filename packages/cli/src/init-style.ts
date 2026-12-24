// Project conventions read by `temrax init` so newly created setup files fit the checkout:
// - Root Markdown licence headers copied verbatim from tracked root Markdown files.
// - Checkout line endings (CRLF only when tracked root text files agree; existing files keep theirs).
// - A one-line note when Maven or Gradle configures a licence or format plugin with no header to copy.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import type { Host } from './host.ts';
import { runGit } from './init-advice.ts';

export type LineEnding = '\n' | '\r\n';

const MAXIMUM_INSPECT_BYTES = 1024 * 1024;
const MAXIMUM_BUILD_FILES = 50;
const HEADER_SOURCES = ['AGENTS.md', 'README.md', 'CONTRIBUTING.md', 'SECURITY.md'] as const;
const LEADING_HTML_COMMENT = /^(?:\uFEFF)?[ \t\r\n]*(<!--([\s\S]*?)-->)/u;
const LICENCE_OR_COPYRIGHT =
  /(?:\blicen[cs](?:e|ed|ing)\b|\bcopyright\b|\bspdx-license-identifier\b|©)/iu;

const MAVEN_GATE_PLUGIN =
  /<(?:artifactId|groupId)>\s*(?:apache-rat-plugin|license-maven-plugin|spotless-maven-plugin|com\.diffplug\.spotless|org\.apache\.rat)\s*<\/(?:artifactId|groupId)>/iu;
const GRADLE_GATE_PLUGIN =
  /(?:com\.diffplug\.spotless|org\.nosphere\.apache\.rat|com\.github\.hierynomus\.license|org\.cadixdev\.licenser|dev\.yumi\.gradle\.licenser|spotless-plugin-gradle|\bspotless\s*\{)/iu;

export interface ProjectStyle {
  readonly eol: LineEnding;
  readonly licenceHeader: string | null;
  readonly hasLicenceOrFormatPlugin: boolean;
}

export const normalizeLines = (text: string): string =>
  text.replace(/^\uFEFF/u, '').replaceAll('\r\n', '\n');

export const applyLineEnding = (text: string, eol: LineEnding): string => {
  const normalized = text.replaceAll('\r\n', '\n');
  return eol === '\r\n' ? normalized.replaceAll('\n', '\r\n') : normalized;
};

/** Keeps an existing file's own line endings, falling back only when it has no newline yet. */
export function existingLineEnding(previous: string, fallback: LineEnding): LineEnding {
  if (previous.includes('\r\n')) return '\r\n';
  if (previous.includes('\n')) return '\n';
  return fallback;
}

/**
 * Extracts a leading HTML comment carrying a licence or copyright notice verbatim (normalized to
 * LF so the caller applies the target file's line ending). Returns `null` for non-licence comments
 * or comments that do not appear at the start of the file.
 */
export function extractLeadingLicenceHeader(text: string): string | null {
  const match = LEADING_HTML_COMMENT.exec(text);
  if (!match) return null;
  const [, comment, body] = match;
  if (!comment || !body || !LICENCE_OR_COPYRIGHT.test(body)) return null;
  return comment.replaceAll('\r\n', '\n');
}

/**
 * Strips a leading HTML licence/copyright comment (and following blank lines) when comparing a
 * Markdown file against Temrax's canonical content so a second `init` stays quiet.
 */
export function stripLeadingLicenceHeader(normalizedText: string): string {
  const match = LEADING_HTML_COMMENT.exec(normalizedText);
  if (!match || !match[2] || !LICENCE_OR_COPYRIGHT.test(match[2])) return normalizedText;
  return normalizedText.slice(match[0].length).replace(/^\n+/u, '');
}

function readSafeBytes(root: string, realRoot: string, relativePath: string): Buffer | null {
  const full = join(root, relativePath);
  try {
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > MAXIMUM_INSPECT_BYTES) return null;
    const real = realpathSync.native(full);
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
    return readFileSync(full);
  } catch {
    return null;
  }
}

function decodeUtf8Text(bytes: Buffer): string | null {
  if (bytes.includes(0)) return null;
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : null;
}

function trackedProjectPaths(
  host: Host,
  root: string,
  files: { readonly committed: boolean; readonly paths: readonly string[] },
): readonly string[] {
  if (files.committed) return files.paths;
  if (!lstatSync(join(root, '.git'), { throwIfNoEntry: false })) return files.paths;
  const output = runGit(host, root, ['ls-files', '-z']);
  if (output === null) return [];
  return output.split('\0').filter((entry) => entry.length > 0);
}

/**
 * Reads line endings from the tracked root text files. Returns CRLF only when at least one tracked
 * root text file contains CRLF and none contains a bare LF.
 */
export function detectCheckoutLineEnding(
  root: string,
  trackedRootPaths: readonly string[],
): LineEnding {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return '\n';
  }
  let sawCrlf = false;
  for (const name of trackedRootPaths) {
    const bytes = readSafeBytes(root, realRoot, name);
    if (!bytes || bytes.length === 0) continue;
    if (decodeUtf8Text(bytes) === null) continue;
    let hasCrLf = false;
    for (let index = 0; index < bytes.length; index += 1) {
      if (bytes[index] !== 0x0a) continue;
      if (index > 0 && bytes[index - 1] === 0x0d) hasCrLf = true;
      else return '\n';
    }
    if (hasCrLf) sawCrlf = true;
  }
  return sawCrlf ? '\r\n' : '\n';
}

function findRootLicenceHeader(root: string, trackedRootPaths: readonly string[]): string | null {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return null;
  }
  const exact = new Set(trackedRootPaths);
  const byLower = new Map<string, string>();
  for (const name of trackedRootPaths) {
    const lower = name.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, name);
  }
  for (const candidate of HEADER_SOURCES) {
    const match = exact.has(candidate) ? candidate : byLower.get(candidate.toLowerCase());
    if (!match) continue;
    const bytes = readSafeBytes(root, realRoot, match);
    if (!bytes) continue;
    const text = decodeUtf8Text(bytes);
    if (text === null) continue;
    const header = extractLeadingLicenceHeader(text);
    if (header !== null) return header;
  }
  return null;
}

function isBuildFile(path: string): 'maven' | 'gradle' | null {
  const base = posix.basename(path);
  if (base === 'pom.xml') return 'maven';
  if (
    base === 'build.gradle' ||
    base === 'build.gradle.kts' ||
    base === 'settings.gradle' ||
    base === 'settings.gradle.kts' ||
    path === 'gradle/libs.versions.toml'
  )
    return 'gradle';
  return null;
}

function detectsBuildLicenceOrFormatPlugin(root: string, trackedPaths: readonly string[]): boolean {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return false;
  }
  const buildFiles = trackedPaths
    .map((path) => ({ path, kind: isBuildFile(path) }))
    .filter((entry): entry is { readonly path: string; readonly kind: 'maven' | 'gradle' } =>
      Boolean(entry.kind),
    )
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length)
    .slice(0, MAXIMUM_BUILD_FILES);
  for (const { path, kind } of buildFiles) {
    const bytes = readSafeBytes(root, realRoot, path);
    if (!bytes) continue;
    const text = decodeUtf8Text(bytes);
    if (text === null) continue;
    if (kind === 'maven' ? MAVEN_GATE_PLUGIN.test(text) : GRADLE_GATE_PLUGIN.test(text))
      return true;
  }
  return false;
}

export function detectProjectStyle(
  host: Host,
  root: string,
  files: { readonly committed: boolean; readonly paths: readonly string[] },
): ProjectStyle {
  const tracked = trackedProjectPaths(host, root, files);
  const trackedRoot = tracked.filter((path) => !path.includes('/'));
  const eol = detectCheckoutLineEnding(root, trackedRoot);
  const licenceHeader = findRootLicenceHeader(root, trackedRoot);
  const hasLicenceOrFormatPlugin =
    licenceHeader === null && detectsBuildLicenceOrFormatPlugin(root, tracked);
  return { eol, licenceHeader, hasLicenceOrFormatPlugin };
}
