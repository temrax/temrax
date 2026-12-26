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
  readonly jsonIndent: string;
  readonly yamlIndent: string;
}

const DEFAULT_INDENT = '  ';
const PRETTIER_JSON_FILES = ['.prettierrc', '.prettierrc.json'] as const;
const PRETTIER_YAML_FILES = ['.prettierrc.yml', '.prettierrc.yaml'] as const;
const BIOME_FILES = ['biome.json', 'biome.jsonc'] as const;

interface IndentPreference {
  readonly useTabs?: boolean;
  readonly tabWidth?: number;
}

function validWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8
    ? value
    : undefined;
}

function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      if (i < text.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function parsePrettierObject(value: unknown): IndentPreference | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const useTabs = typeof record['useTabs'] === 'boolean' ? record['useTabs'] : undefined;
  const tabWidth = validWidth(record['tabWidth']);
  return useTabs !== undefined || tabWidth !== undefined ? { useTabs, tabWidth } : {};
}

function parseTopLevelYamlPrettier(text: string): IndentPreference | null {
  let useTabs: boolean | undefined;
  let tabWidth: number | undefined;
  let sawKey = false;
  for (const rawLine of normalizeLines(text).split('\n')) {
    if (/^\s*(?:#|$)/u.test(rawLine)) continue;
    if (/^[ \t]/u.test(rawLine)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^#\r\n]*)/u.exec(rawLine);
    if (!match) continue;
    sawKey = true;
    const [, key, rawVal] = match;
    const val = rawVal!.trim().replace(/^['"]|['"]$/gu, '');
    if (key === 'useTabs' && (val === 'true' || val === 'false')) useTabs = val === 'true';
    else if (key === 'tabWidth' && /^[1-8]$/u.test(val)) tabWidth = Number(val);
  }
  return sawKey ? { useTabs, tabWidth } : null;
}

function parseBiomeConfig(text: string): IndentPreference | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(text).replace(/,\s*([}\]])/gu, '$1'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const formatter = (parsed as Record<string, unknown>)['formatter'];
    if (!formatter || typeof formatter !== 'object' || Array.isArray(formatter)) return null;
    const fmt = formatter as Record<string, unknown>;
    const useTabs =
      fmt['indentStyle'] === 'tab' ? true : fmt['indentStyle'] === 'space' ? false : undefined;
    const tabWidth = validWidth(fmt['indentWidth']);
    return useTabs !== undefined || tabWidth !== undefined ? { useTabs, tabWidth } : null;
  } catch {
    return null;
  }
}

function parseEditorConfig(text: string): {
  readonly json: IndentPreference;
  readonly yaml: IndentPreference;
} {
  let section: 'none' | 'all' | 'json' | 'yaml' = 'none';
  let all: IndentPreference = {};
  let json: IndentPreference = {};
  let yaml: IndentPreference = {};
  const apply = (target: IndentPreference, key: string, val: string): IndentPreference => {
    if (key === 'indent_style') {
      if (val === 'tab') return { ...target, useTabs: true };
      if (val === 'space') return { ...target, useTabs: false };
    } else if (key === 'indent_size' && /^[1-8]$/u.test(val)) {
      return { ...target, tabWidth: Number(val) };
    }
    return target;
  };
  for (const rawLine of normalizeLines(text).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      if (header === '*') section = 'all';
      else if (header === '*.json' || /^\*\.\{[^}]*\bjson\b[^}]*\}$/u.test(header))
        section = 'json';
      else if (
        header === '*.yaml' ||
        header === '*.yml' ||
        /^\*\.\{[^}]*\bya?ml\b[^}]*\}$/u.test(header)
      )
        section = 'yaml';
      else section = 'none';
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1 || section === 'none') continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (section === 'all') all = apply(all, key, val);
    else if (section === 'json') json = apply(json, key, val);
    else if (section === 'yaml') yaml = apply(yaml, key, val);
  }
  return {
    json: { useTabs: json.useTabs ?? all.useTabs, tabWidth: json.tabWidth ?? all.tabWidth },
    yaml: { useTabs: yaml.useTabs ?? all.useTabs, tabWidth: yaml.tabWidth ?? all.tabWidth },
  };
}

/**
 * Reads static JSON and YAML indentation preferences from tracked root formatter files
 * (`.prettierrc*`, `package.json#prettier`, `biome.json*`, `.editorconfig`) without executing code.
 * YAML always uses spaces (never tabs), matching Prettier's YAML formatter and the YAML spec.
 */
export function detectFormatterIndentation(
  root: string,
  trackedRootPaths: readonly string[],
): { readonly jsonIndent: string; readonly yamlIndent: string } {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return { jsonIndent: DEFAULT_INDENT, yamlIndent: DEFAULT_INDENT };
  }
  const exact = new Set(trackedRootPaths);
  const readText = (name: string): string | null => {
    if (!exact.has(name)) return null;
    const bytes = readSafeBytes(root, realRoot, name);
    return bytes ? decodeUtf8Text(bytes) : null;
  };

  let prettier: IndentPreference | null = null;
  for (const name of PRETTIER_JSON_FILES) {
    const text = readText(name);
    if (text === null) continue;
    try {
      prettier = parsePrettierObject(JSON.parse(text));
    } catch {
      prettier = name === '.prettierrc' ? parseTopLevelYamlPrettier(text) : null;
    }
    if (prettier !== null) break;
  }
  if (prettier === null) {
    for (const name of PRETTIER_YAML_FILES) {
      const text = readText(name);
      if (text === null) continue;
      prettier = parseTopLevelYamlPrettier(text);
      if (prettier !== null) break;
    }
  }
  if (prettier === null) {
    const pkgText = readText('package.json');
    if (pkgText !== null) {
      try {
        const pkg: unknown = JSON.parse(pkgText);
        if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
          prettier = parsePrettierObject((pkg as Record<string, unknown>)['prettier']);
        }
      } catch {
        /* ignore malformed package.json */
      }
    }
  }

  let biome: IndentPreference | null = null;
  if (prettier === null) {
    for (const name of BIOME_FILES) {
      const text = readText(name);
      if (text === null) continue;
      biome = parseBiomeConfig(text);
      if (biome !== null) break;
    }
  }

  const editorText = readText('.editorconfig');
  const editor = editorText !== null ? parseEditorConfig(editorText) : null;

  const jsonUseTabs = prettier?.useTabs ?? biome?.useTabs ?? editor?.json.useTabs ?? false;
  const jsonWidth = prettier?.tabWidth ?? biome?.tabWidth ?? editor?.json.tabWidth ?? 2;
  const yamlWidth = prettier?.tabWidth ?? biome?.tabWidth ?? editor?.yaml.tabWidth ?? 2;

  return {
    jsonIndent: jsonUseTabs ? '\t' : ' '.repeat(jsonWidth),
    yamlIndent: ' '.repeat(yamlWidth),
  };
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
  const { jsonIndent, yamlIndent } = detectFormatterIndentation(root, trackedRoot);
  return { eol, licenceHeader, hasLicenceOrFormatPlugin, jsonIndent, yamlIndent };
}
