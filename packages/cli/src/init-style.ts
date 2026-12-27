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
  readonly jsonPrintWidth: number | null;
}

const DEFAULT_INDENT = '  ';
const PRETTIER_JSON_FILES = ['.prettierrc', '.prettierrc.json', '.prettierrc.json5'] as const;
const PRETTIER_YAML_FILES = ['.prettierrc.yml', '.prettierrc.yaml'] as const;
const PRETTIER_JS_FILES = [
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
  'prettier.config.mts',
  'prettier.config.cts',
] as const;
const BIOME_FILES = ['biome.json', 'biome.jsonc'] as const;

interface IndentPreference {
  readonly useTabs?: boolean;
  readonly tabWidth?: number;
  readonly printWidth?: number;
}

function validWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 8
    ? value
    : undefined;
}

function validPrintWidth(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 40 && value <= 400
    ? value
    : undefined;
}

function stripJsonc(text: string): string {
  const skipTrivia = (from: number): number => {
    let pos = from;
    while (pos < text.length) {
      const ch = text[pos]!;
      const next = text[pos + 1];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        pos += 1;
      } else if (ch === '/' && next === '/') {
        pos += 2;
        while (pos < text.length && text[pos] !== '\n') pos += 1;
      } else if (ch === '/' && next === '*') {
        pos += 2;
        while (pos + 1 < text.length && !(text[pos] === '*' && text[pos + 1] === '/')) pos += 1;
        pos += 2;
      } else {
        break;
      }
    }
    return pos;
  };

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
    if (ch === ',') {
      const look = skipTrivia(i + 1);
      if (text[look] === '}' || text[look] === ']') continue;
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
  const printWidth = validPrintWidth(record['printWidth']);
  return { useTabs, tabWidth, printWidth };
}

function parseTopLevelYamlPrettier(text: string): IndentPreference | null {
  let useTabs: boolean | undefined;
  let tabWidth: number | undefined;
  let printWidth: number | undefined;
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
    else if (key === 'printWidth' && /^\d{2,3}$/u.test(val))
      printWidth = validPrintWidth(Number(val));
  }
  return sawKey ? { useTabs, tabWidth, printWidth } : null;
}

/** Strips JS/TS comments while preserving single-, double-, and backtick-quoted strings. */
function stripJsComments(text: string): string {
  let out = '';
  let quote: string | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (quote !== null) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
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
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function findExportedObjectStart(clean: string): number {
  const direct =
    /(?:export\s+default|module\.exports\s*=)\s*(?:[A-Za-z_$][\w$]*\s*)?\(?\s*\{/u.exec(clean);
  if (direct) return direct.index + direct[0].length - 1;
  const named = /(?:export\s+default|module\.exports\s*=)\s*([A-Za-z_$][\w$]*)\b/u.exec(clean);
  if (!named) return -1;
  const escapedName = named[1]!.replaceAll('$', '\\$');
  const decl = new RegExp(
    `\\b(?:const|let|var)\\s+${escapedName}\\b(?:\\s*:\\s*[^=;]+)?\\s*=\\s*(?:[A-Za-z_$][\\w$]*\\s*)?\\(?\\s*\\{`,
    'u',
  ).exec(clean);
  return decl ? decl.index + decl[0].length - 1 : -1;
}

/**
 * Reads top-level `useTabs`, `tabWidth`, and `printWidth` literals from the exported object of a
 * JS/TS Prettier config file without executing it. Nested blocks such as `overrides` are skipped.
 */
function parseJsPrettierConfig(text: string): IndentPreference {
  const clean = stripJsComments(text);
  const start = findExportedObjectStart(clean);
  if (start === -1) return {};
  let useTabs: boolean | undefined;
  let tabWidth: number | undefined;
  let printWidth: number | undefined;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  let expectKey = false;

  for (let i = start; i < clean.length; i += 1) {
    const ch = clean[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') continue;
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const startStr = i + 1;
      let escaped = false;
      i += 1;
      while (i < clean.length) {
        const cur = clean[i]!;
        if (escaped) escaped = false;
        else if (cur === '\\') escaped = true;
        else if (cur === quote) break;
        i += 1;
      }
      if (
        expectKey &&
        braceDepth === 1 &&
        bracketDepth === 0 &&
        parenDepth === 0 &&
        quote !== '`'
      ) {
        const key = clean.slice(startStr, i);
        const afterKey = clean.slice(i + 1);
        const valMatch = /^\s*:\s*(true|false|\d{1,3})\b/u.exec(afterKey);
        if (valMatch) {
          if (key === 'useTabs' && (valMatch[1] === 'true' || valMatch[1] === 'false'))
            useTabs = valMatch[1] === 'true';
          else if (key === 'tabWidth') tabWidth = validWidth(Number(valMatch[1]));
          else if (key === 'printWidth') printWidth = validPrintWidth(Number(valMatch[1]));
        }
        expectKey = false;
      }
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      if (braceDepth === 1 && bracketDepth === 0 && parenDepth === 0) expectKey = true;
      continue;
    }
    if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) break;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth -= 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth -= 1;
      continue;
    }
    if (ch === ',' && braceDepth === 1 && bracketDepth === 0 && parenDepth === 0) {
      expectKey = true;
      continue;
    }
    if (expectKey && braceDepth === 1 && bracketDepth === 0 && parenDepth === 0) {
      const propMatch = /^([A-Za-z_$][\w$]*)\s*:\s*(true|false|\d{1,3})\b/u.exec(clean.slice(i));
      if (propMatch) {
        const [, key, rawVal] = propMatch;
        if (key === 'useTabs' && (rawVal === 'true' || rawVal === 'false'))
          useTabs = rawVal === 'true';
        else if (key === 'tabWidth') tabWidth = validWidth(Number(rawVal));
        else if (key === 'printWidth') printWidth = validPrintWidth(Number(rawVal));
        i += propMatch[0].length - 1;
      }
      expectKey = false;
    }
  }
  return { useTabs, tabWidth, printWidth };
}

function parseBiomeConfig(text: string): IndentPreference | null {
  try {
    const parsed: unknown = JSON.parse(stripJsonc(text));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const formatter = (parsed as Record<string, unknown>)['formatter'];
    if (!formatter || typeof formatter !== 'object' || Array.isArray(formatter)) return null;
    const fmt = formatter as Record<string, unknown>;
    const useTabs =
      fmt['indentStyle'] === 'tab' ? true : fmt['indentStyle'] === 'space' ? false : undefined;
    const tabWidth = validWidth(fmt['indentWidth']);
    const printWidth = validPrintWidth(fmt['lineWidth']);
    return { useTabs, tabWidth, printWidth };
  } catch {
    return null;
  }
}

function parseEditorConfig(text: string): {
  readonly json: IndentPreference;
  readonly yaml: IndentPreference;
} {
  let matchAll = false;
  let matchJson = false;
  let matchYaml = false;
  let all: IndentPreference = {};
  let json: IndentPreference = {};
  let yaml: IndentPreference = {};
  const apply = (target: IndentPreference, key: string, val: string): IndentPreference => {
    if (key === 'indent_style') {
      if (val === 'tab') return { ...target, useTabs: true };
      if (val === 'space') return { ...target, useTabs: false };
    } else if (key === 'indent_size' && /^[1-8]$/u.test(val)) {
      return { ...target, tabWidth: Number(val) };
    } else if (key === 'max_line_length' && /^\d{2,3}$/u.test(val)) {
      return { ...target, printWidth: validPrintWidth(Number(val)) };
    }
    return target;
  };
  for (const rawLine of normalizeLines(text).split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      const header = line.slice(1, -1).trim();
      matchAll = header === '*';
      matchJson = header === '*.json' || /^\*\.\{[^}]*\bjson\b[^}]*\}$/u.test(header);
      const extensions = /^\*\.\{([^}]+)\}$/u.exec(header)?.[1]?.split(',') ?? [];
      matchYaml = header === '*.yaml' || extensions.includes('yaml');
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1 || (!matchAll && !matchJson && !matchYaml)) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (matchAll) all = apply(all, key, val);
    if (matchJson) json = apply(json, key, val);
    if (matchYaml) yaml = apply(yaml, key, val);
  }
  return {
    json: {
      useTabs: json.useTabs ?? all.useTabs,
      tabWidth: json.tabWidth ?? all.tabWidth,
      printWidth: json.printWidth ?? all.printWidth,
    },
    yaml: {
      useTabs: yaml.useTabs ?? all.useTabs,
      tabWidth: yaml.tabWidth ?? all.tabWidth,
      printWidth: yaml.printWidth ?? all.printWidth,
    },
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
): {
  readonly jsonIndent: string;
  readonly yamlIndent: string;
  readonly jsonPrintWidth: number | null;
} {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    return { jsonIndent: DEFAULT_INDENT, yamlIndent: DEFAULT_INDENT, jsonPrintWidth: null };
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
      prettier = parsePrettierObject(JSON.parse(stripJsonc(text)));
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
    for (const name of PRETTIER_JS_FILES) {
      const text = readText(name);
      if (text === null) continue;
      prettier = parseJsPrettierConfig(text);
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
  const hasFormatter = prettier !== null || biome !== null || editor !== null;
  const jsonPrintWidth = hasFormatter
    ? (prettier?.printWidth ?? biome?.printWidth ?? editor?.json.printWidth ?? 80)
    : null;

  return {
    jsonIndent: jsonUseTabs ? '\t' : ' '.repeat(jsonWidth),
    yamlIndent: ' '.repeat(yamlWidth),
    jsonPrintWidth,
  };
}

/**
 * Formats JSON matching Prettier and Biome when a project configures one (objects expanded one
 * property per line; short primitive arrays kept inline when they fit within `printWidth`), and
 * falls back to standard `JSON.stringify` when no formatter is configured.
 */
export function formatProjectJson(
  value: unknown,
  indent: string,
  printWidth: number | null,
  tabWidth = indent === '\t' ? 2 : indent.length,
): string {
  if (printWidth === null) return JSON.stringify(value, null, indent) + '\n';
  const widthOf = (str: string) => {
    let w = 0;
    for (const ch of str) w += ch === '\t' ? tabWidth : 1;
    return w;
  };
  const render = (
    val: unknown,
    depth: number,
    prefixWidth: number,
    trailingComma: number,
  ): string => {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) {
      if (val.length === 0) return '[]';
      if (val.every((item) => item === null || typeof item !== 'object')) {
        const inline = `[${val.map((item) => JSON.stringify(item)).join(', ')}]`;
        if (prefixWidth + inline.length + trailingComma <= printWidth) return inline;
      }
      const pad = indent.repeat(depth + 1);
      const close = indent.repeat(depth);
      const padWidth = widthOf(pad);
      return `[\n${val
        .map((item, idx) => pad + render(item, depth + 1, padWidth, idx < val.length - 1 ? 1 : 0))
        .join(',\n')}\n${close}]`;
    }
    const entries = Object.entries(val as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) return '{}';
    const pad = indent.repeat(depth + 1);
    const close = indent.repeat(depth);
    const padWidth = widthOf(pad);
    return `{\n${entries
      .map(([k, v], idx) => {
        const keyText = JSON.stringify(k);
        return `${pad}${keyText}: ${render(v, depth + 1, padWidth + keyText.length + 2, idx < entries.length - 1 ? 1 : 0)}`;
      })
      .join(',\n')}\n${close}}`;
  };
  return render(value, 0, 0, 0) + '\n';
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
  const { jsonIndent, yamlIndent, jsonPrintWidth } = detectFormatterIndentation(root, trackedRoot);
  return {
    eol,
    licenceHeader,
    hasLicenceOrFormatPlugin,
    jsonIndent,
    yamlIndent,
    jsonPrintWidth,
  };
}
