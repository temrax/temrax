import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { shellWord } from '../shell-word.ts';
import { holdsTest, nightlyFeatureFile, packageTests, type PackageTests } from './rust-tests.ts';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Rust';
export const markers = ['Cargo.toml'];

export const profile = '.config/nextest.toml';
/** The profile that writes the report of a run, and the place of that report. */
interface ReportProfile {
  readonly name: 'ci' | 'default';
  readonly report: string;
}
const ownProfile: ReportProfile = { name: 'ci', report: 'target/nextest/ci/junit.xml' };
const junitTable = '[profile.ci.junit]';
const junitPath = "path = 'junit.xml'";

const usage =
  `To name the command yourself, commit ${profile} with the line ${junitTable} and below it ${junitPath}, then run ` +
  `\`temrax init --test-command "cargo nextest run --profile ci --workspace" --test-reports "${ownProfile.report}"\`. ` +
  'Add --test-folder for a workspace below the repository root.';
const environment = ['CARGO_HOME', 'RUSTUP_HOME', 'APPDATA', 'INCLUDE', 'LIB', 'LIBPATH'];

// Keep multiline values opaque. A description may contain convincing table
// headers or assignments. Neither comments nor quoted examples open a block.
export function declarations(text: string): string[] | null {
  const lines: string[] = [];
  let delimiter = '';
  for (const line of text.split(/\r?\n/u)) {
    let visible = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (delimiter) {
        if (delimiter[0] === '"' && ch === '\\') {
          if (delimiter.length === 1) visible += line.slice(i, i + 2);
          i++;
        } else if (line.startsWith(delimiter, i)) {
          if (delimiter.length === 1) visible += ch;
          else {
            i += 2;
            // A closing triple may be preceded by one or two literal quotes.
            while (line[i + 1] === ch) i++;
          }
          delimiter = '';
        } else if (delimiter.length === 1) visible += ch;
      } else if (ch === '#') break;
      else if ((ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), i)) {
        delimiter = ch.repeat(3);
        visible += '?';
        i += 2;
      } else {
        if (ch === '"' || ch === "'") delimiter = ch;
        visible += ch;
      }
    }
    if (delimiter.length === 1) return null;
    lines.push(visible.trim());
  }
  return delimiter ? null : lines;
}

function table(lines: string[] | null, header: string): string[] | null {
  if (!lines) return null;
  const start = lines.indexOf(header);
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('['));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function literal(lines: readonly string[], key: string): string | null {
  for (const line of lines) {
    const match = /^([\w-]+)\s*=\s*(["'])([a-zA-Z0-9_./-]+)\2\s*(?:#.*)?$/u.exec(line);
    if (match?.[1] === key) return match[3]!;
  }
  return null;
}

function booleanValue(lines: readonly string[], key: string): boolean | null {
  for (const line of lines) {
    const match = /^([\w-]+)\s*=\s*(true|false)\s*(?:#.*)?$/u.exec(line);
    if (match?.[1] === key) return match[2] === 'true';
  }
  return null;
}

// Only automatically selected commands may ask init to create a profile.
export function nextestProfiles(commands: readonly TestCommandConfig[], paths: readonly string[]) {
  const names = new Set<string>();
  for (const command of commands) {
    if (command.tool !== 'cargo' || command.args?.[0] !== 'nextest') continue;
    const name = posix.join(command.cwd ?? '.', profile);
    if (!paths.includes(name)) names.add(name);
  }
  return [...names].map((name) => ({ name, text: '[profile.ci.junit]\npath = "junit.xml"\n' }));
}

export function nextestNote(commands: readonly TestCommandConfig[]): string | null {
  if (!commands.some((command) => command.tool === 'cargo' && command.args?.[0] === 'nextest'))
    return null;
  return (
    'Rust tests run with cargo nextest (one process per test); if a project is green with cargo test and red here, ' +
    'run the tests of that package one after another: add --test-threads 1 to the args of its command in ' +
    'temrax.config.json, as "--test-threads", "1".'
  );
}

/** The profile of a tracked nextest configuration that writes a report, or `null`. */
function reportProfile(text: string | null): ReportProfile | null {
  const lines = text === null ? null : declarations(text);
  const valueIn = (header: string, key: string) => literal(table(lines, header) ?? [], key);
  const own = valueIn(junitTable, 'path');
  const parent = valueIn('[profile.ci]', 'inherits') ?? 'default';
  // Every profile inherits the report of the default one, unless it names another parent.
  const file = own ?? (parent === 'default' ? valueIn('[profile.default.junit]', 'path') : null);
  if (file === null || /^\/|(?:^|\/)\.\.(?:\/|$)/u.test(file)) return null;
  const isDefined = lines?.some((line) => /^\[\[?profile\.ci[.\]]/u.test(line)) ?? false;
  const name = isDefined ? 'ci' : 'default';
  const store = valueIn('[store]', 'dir') ?? 'target/nextest';
  return { name, report: `${store}/${name}/${file}` };
}

function prepareNextest(locked: boolean): string {
  const fetch = locked ? 'cargo fetch --locked' : 'cargo fetch';
  return `For the Rust preset, install cargo-nextest if missing and run \`${fetch}\` in the Rust workspace to cache dependencies for the offline run.`;
}

function nextestInitLine(locked: boolean, extra = '', folder?: string): string | null {
  const frozen = locked ? '--frozen ' : '';
  let folderArg = '';
  if (folder !== undefined) {
    const word = shellWord(folder);
    if (word === null) return null;
    folderArg = ` --test-folder ${word}`;
  }
  return `temrax init --test-command "cargo ${extra}nextest run ${frozen}--profile ci --workspace" --test-reports "${ownProfile.report}"${folderArg}`;
}

function missingReport(text: string | null, locked: boolean): string {
  const isThere = table(text === null ? null : declarations(text), junitTable) !== null;
  const change = isThere
    ? `Write ${junitPath} below its line ${junitTable}`
    : `Add two lines at its end: ${junitTable} and below it ${junitPath}`;
  return `${profile} writes no JUnit report that Temrax can read, and Temrax does not change a file you committed. ${change}. Commit the file and run temrax init again, or run \`${nextestInitLine(locked)}\`.`;
}

const MAX_WORKSPACE_EXCLUDES = 26;

const isRootLiteral = (raw: string) => {
  const trimmed = raw.trim();
  return trimmed.length > 0 && /^(?:\.\/)*\.?$/u.test(trimmed);
};

const isRootOnlyDefault = (defaults: readonly string[]) =>
  defaults.length === 0 || (defaults.length === 1 && isRootLiteral(defaults[0]!));

function workspaceMemberSelection(
  folder: string,
  name: string,
  defaults: readonly string[],
  nightlyExcludes: readonly string[],
): readonly string[] | null {
  if (folder !== '.') return ['--manifest-path', `${folder}/Cargo.toml`];
  if (isRootOnlyDefault(defaults)) return ['--manifest-path', 'Cargo.toml'];
  // When `[workspace].default-members` selects other folders, `--manifest-path Cargo.toml`
  // would target those defaults instead of the root package; `--workspace -E package(=<name>)`
  // avoids `-p <name>` ambiguity against crates.io namesakes while excluding nightly crates.
  if (nightlyExcludes.length <= MAX_WORKSPACE_EXCLUDES)
    return [
      '--workspace',
      ...nightlyExcludes.flatMap((member) => ['--exclude', member]),
      '-E',
      `package(=${name})`,
    ];
  return null;
}

function packageCommand(
  selection: readonly string[],
  index: number,
  locked: boolean,
  { name: profileName, report }: ReportProfile,
): PresetCommand {
  return {
    name: 'rust-' + index,
    tool: 'cargo',
    args: [
      'nextest',
      'run',
      locked ? '--frozen' : '--offline',
      '--profile',
      profileName,
      '--no-fail-fast',
      '--no-tests',
      'fail',
      '--ignore-default-filter',
      ...selection,
    ],
    format: 'junit-xml',
    reports: [{ files: report }],
  };
}

// nextest asks each binary to list its tests. Custom harnesses need not implement that protocol.
function excludeCustomTests(selection: readonly string[], targets: readonly string[]) {
  if (targets.length === 0) return selection;
  const filter = selection.indexOf('-E');
  const names = targets.map((name) => `binary(=${name})`).join(' or ');
  const exclude = `not (kind(test) and ${targets.length === 1 ? names : '(' + names + ')'})`;
  // Multiple nextest filtersets are alternatives. Keep the root package restriction in the same expression.
  return filter < 0
    ? [...selection, '-E', exclude]
    : [...selection.slice(0, filter), '-E', `${selection[filter + 1]} and ${exclude}`];
}

function customTestCommand(
  index: number,
  locked: boolean,
  selection: readonly string[],
  targets: readonly string[],
): PresetCommand {
  return {
    name: 'rust-custom-' + index,
    tool: 'cargo',
    args: [
      'test',
      locked ? '--frozen' : '--offline',
      ...selection,
      ...targets.flatMap((name) => ['--test', name]),
    ],
    format: 'exit-code',
    reports: 'stdout',
  };
}

const outside = /(?:^|\/)(?:target|vendor|node_modules|\.[^/]*)\//u;
const docTestToken =
  /^(?:rust|no_run|should_panic|compile_fail|allow_fail|standalone_crate|edition\d{4})$/iu;

function hasMarkdownDocTests(lines: readonly string[]): boolean {
  let fenceChar = '';
  let fenceLen = 0;
  for (const raw of lines) {
    const body = raw.trim();
    const fence = /^(`{3,}|~{3,})(.*)$/u.exec(body);
    if (!fence) continue;
    const marker = fence[1]!;
    if (fenceChar) {
      if (marker[0] === fenceChar && marker.length >= fenceLen && fence[2]!.trim() === '') {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    fenceChar = marker[0]!;
    fenceLen = marker.length;
    const attrs = fence[2]!
      .trim()
      .split(/[,\s]+/u)
      .filter(Boolean);
    if (attrs.every((token) => docTestToken.test(token))) return true;
  }
  return false;
}

function hasDocTests(source: string): boolean {
  let docLines: string[] = [];
  const flush = () => {
    if (docLines.length === 0) return false;
    const found = hasMarkdownDocTests(docLines);
    docLines = [];
    return found;
  };
  let inBlockDoc = false;
  for (const line of source.split(/\r?\n/u)) {
    if (inBlockDoc) {
      const endIndex = line.indexOf('*/');
      const chunk = endIndex >= 0 ? line.slice(0, endIndex) : line;
      docLines.push(chunk.replace(/^[ \t]*\*?[ \t]?/u, ''));
      if (endIndex >= 0) {
        inBlockDoc = false;
        if (flush()) return true;
      }
      continue;
    }
    const lineDoc = /^[ \t]*\/\/[!/](.*)$/u.exec(line);
    if (lineDoc) {
      docLines.push(lineDoc[1]!);
      continue;
    }
    if (flush()) return true;
    const blockStart = /^[ \t]*\/\*(\*(?!\*)|!)(.*)$/u.exec(line);
    if (blockStart) {
      const rest = blockStart[2]!;
      const endIndex = rest.indexOf('*/');
      if (endIndex >= 0) {
        docLines.push(rest.slice(0, endIndex));
        if (flush()) return true;
      } else {
        docLines.push(rest);
        inBlockDoc = true;
      }
    }
  }
  return flush();
}

const includeDocPattern = /#!?\[\s*doc\s*=\s*include_str!\s*\(\s*"([^"]+)"\s*\)\s*\]/gu;

function ownerFolder(path: string, tracked: ReadonlySet<string>): string {
  let folder = posix.dirname(path);
  while (folder !== '.' && !tracked.has(folder + '/Cargo.toml')) folder = posix.dirname(folder);
  return folder;
}

/** The Rust files of each package by its folder. A nested package owns its own sources. */
function sourcesByPackage({ paths }: PresetProject, tracked: ReadonlySet<string>) {
  const sources = new Map<string, string[]>();
  for (const path of paths) {
    if (!path.endsWith('.rs') || outside.test(path) || posix.basename(path).startsWith('.'))
      continue;
    const folder = ownerFolder(path, tracked);
    sources.set(folder, [...(sources.get(folder) ?? []), path]);
  }
  return sources;
}

// Treat unreadable sources as potentially tested rather than silently losing their checks.
function mayHoldTest(project: PresetProject, path: string): boolean {
  const source = project.read(path);
  return source === null || holdsTest(source);
}

const isWithin = (folder: string, parent: string) =>
  folder === parent || folder.startsWith(`${parent}/`);

function libraryHasDocTests(
  project: PresetProject,
  tracked: ReadonlySet<string>,
  folder: string,
  libPath: string,
): boolean {
  const prefix = folder === '.' ? '' : `${folder}/`;
  const libDir = posix.dirname(libPath);
  const libDirPrefix = libDir === '.' ? '' : `${libDir}/`;
  for (const path of project.paths) {
    if (!path.endsWith('.rs') || outside.test(path) || posix.basename(path).startsWith('.'))
      continue;
    if (path !== libPath && (!path.startsWith(libDirPrefix) || !path.startsWith(prefix))) continue;
    if (ownerFolder(path, tracked) !== folder) continue;
    const relative = path.slice(prefix.length);
    if (path !== libPath && /^(?:tests|benches|examples)\//u.test(relative)) continue;
    const source = project.read(path);
    if (source === null) continue;
    if (hasDocTests(source)) return true;
    for (const match of source.matchAll(includeDocPattern)) {
      const included = posix.normalize(posix.join(posix.dirname(path), match[1]!));
      if (included.startsWith('../')) continue;
      const doc = project.read(included);
      if (doc !== null && hasMarkdownDocTests(doc.split(/\r?\n/u))) return true;
    }
  }
  return false;
}

/** The texts of a list in a table, or `null` when it holds more than plain texts. */
function textList(lines: readonly string[], key: string): readonly string[] | null {
  let collecting = false;
  let buffer = '';
  for (const line of lines) {
    if (!collecting) {
      const start = /^["']?([\w+.-]+)["']?\s*=\s*(.*)$/u.exec(line);
      if (start?.[1] !== key) continue;
      collecting = true;
      buffer = start[2]!;
    } else {
      buffer += ' ' + line;
    }
    const close = buffer.indexOf(']');
    if (close >= 0) {
      const trimmed = buffer.trim();
      if (!trimmed.startsWith('[')) return null;
      const last = trimmed.lastIndexOf(']');
      if (trimmed.slice(last + 1).trim() !== '') return null;
      const inner = trimmed.slice(1, last).trim();
      if (!inner) return [];
      const items: string[] = [];
      for (const raw of inner.split(',')) {
        const token = raw.trim();
        if (!token) continue;
        const quoted = /^(["'])([^"']+)\1$/u.exec(token);
        if (!quoted) return null;
        items.push(quoted[2]!);
      }
      return items;
    }
  }
  return collecting ? null : [];
}

const plainFolder = (text: string) => text.replace(/^\.\/|\/+$/gu, '');

function matchesFolder(folder: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = plainFolder(raw);
    if (clean === '.' || clean === '') {
      if (folder === '.') return true;
      continue;
    }
    const regex = new RegExp(
      `^${clean
        .replace(/[\\^$+()[\]{}|.]/gu, '\\$&')
        .replace(/\*\*/gu, '\0')
        .replace(/\*/gu, '[^/]*')
        .replace(/\?/gu, '[^/]')
        .replaceAll('\0', '.*')}$`,
      'u',
    );
    if (regex.test(folder)) return true;
  }
  return false;
}

/** `cargo-features` stops every Cargo that is no nightly one. */
const needsNightly = (manifest: readonly string[] | null) =>
  manifest?.some((line) => /^cargo-features\s*=/u.test(line)) ?? false;
const toolchainFiles = ['rust-toolchain.toml', 'rust-toolchain'];
const nameToolchain = (locked: boolean) =>
  'Cargo.toml asks for cargo-features, which only a nightly Cargo reads, and no rust-toolchain.toml beside it names one. ' +
  "For a nightly build, put `[toolchain]` and then `channel = 'nightly'` on separate lines in that file, using your pinned nightly if required. " +
  `Commit the file and run temrax init again, or name the command that your own build uses with --test-command and its reports with --test-reports, for example \`${nextestInitLine(locked, '+nightly ')}\`.`;
const nightlyFeatureRefusal = (file: string, locked: boolean) =>
  `"${file}" uses unstable Rust features that require a nightly toolchain, and no rust-toolchain.toml names one. ` +
  `Commit that file and run temrax init again, or name the command that your own build uses with --test-command and its reports with --test-reports, for example \`${nextestInitLine(locked, '+nightly ')}\`.`;

/** Selected channel from a tracked `rust-toolchain.toml` or legacy `rust-toolchain`, ignoring comments. */
function toolchainChannel(text: string): string | null {
  const lines = declarations(text);
  const section = table(lines, '[toolchain]');
  if (section !== null) return literal(section, 'channel');
  const first = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/#.*$/u, '').trim())
    .find(Boolean);
  return first && /^[a-zA-Z0-9_.-]+$/u.test(first) ? first : null;
}

function hasNightlyToolchain(project: PresetProject, tracked: ReadonlySet<string>): boolean {
  for (const name of toolchainFiles) {
    if (!tracked.has(name)) continue;
    const text = project.read(name);
    if (text === null) return true;
    const channel = toolchainChannel(text);
    return channel !== null && /^nightly(?:$|-)/iu.test(channel);
  }
  return false;
}

function targetEntries(lines: string[] | null, header: '[[bin]]' | '[[test]]') {
  const entries: {
    readonly name: string | null;
    readonly path: string | null;
    readonly required: readonly string[];
    readonly custom: boolean;
  }[] = [];
  for (const [at, line] of (lines ?? []).entries()) {
    if (line !== header) continue;
    const target = table(lines!.slice(at), header)!;
    entries.push({
      name: literal(target, 'name'),
      path: literal(target, 'path'),
      required: textList(target, 'required-features') ?? [],
      custom: booleanValue(target, 'harness') === false,
    });
  }
  return entries;
}

/** Crate roots compiled by `cargo nextest run` (lib, build script, enabled bins & integration tests). */
function packageCrateRoots(
  lines: string[] | null,
  pkg: readonly string[],
  workspaceEdition: string | null,
  folder: string,
  pkgName: string,
  texts: ReadonlyMap<string, string | null>,
  isOn: (feature: string) => boolean,
): readonly string[] {
  const roots = new Set<string>();
  const addIfTracked = (relPath: string) => {
    const full = posix.normalize(posix.join(folder, relPath));
    if (texts.has(full)) roots.add(full);
  };

  const lib = table(lines, '[lib]');
  addIfTracked((lib && literal(lib, 'path')) ?? 'src/lib.rs');
  if (booleanValue(pkg, 'build') !== false) addIfTracked(literal(pkg, 'build') ?? 'build.rs');

  const ownEdition = literal(pkg, 'edition');
  const inheritsEdition = pkg.some((line) => /^edition\.workspace\s*=\s*true\b/u.test(line));
  const edition = ownEdition ?? (inheritsEdition ? (workspaceEdition ?? '2021') : null);
  const edition2015 = edition === null || edition === '2015';
  const prefix = folder === '.' ? '' : `${folder}/`;

  const explicitBins = targetEntries(lines, '[[bin]]');
  const declaredBinPaths = new Set<string>();
  for (const entry of explicitBins) {
    const candidates = entry.path
      ? [entry.path]
      : entry.name
        ? [
            ...(entry.name === pkgName ? ['src/main.rs'] : []),
            `src/bin/${entry.name}.rs`,
            `src/bin/${entry.name}/main.rs`,
          ]
        : [];
    const resolved = candidates
      .map((rel) => posix.normalize(posix.join(folder, rel)))
      .find((full) => texts.has(full));
    if (resolved === undefined) continue;
    declaredBinPaths.add(resolved);
    if (entry.required.every(isOn)) roots.add(resolved);
  }
  const autobins = booleanValue(pkg, 'autobins') ?? !(edition2015 && explicitBins.length > 0);
  if (autobins) {
    for (const path of texts.keys()) {
      if (declaredBinPaths.has(path)) continue;
      const rel = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (
        rel === 'src/main.rs' ||
        /^src\/bin\/[^/]+\.rs$/u.test(rel) ||
        /^src\/bin\/[^/]+\/main\.rs$/u.test(rel)
      )
        roots.add(path);
    }
  }

  const explicitTests = targetEntries(lines, '[[test]]');
  const declaredTestPaths = new Set<string>();
  for (const entry of explicitTests) {
    const candidates = entry.path
      ? [entry.path]
      : entry.name
        ? [`tests/${entry.name}.rs`, `tests/${entry.name}/main.rs`]
        : [];
    const resolved = candidates
      .map((rel) => posix.normalize(posix.join(folder, rel)))
      .find((full) => texts.has(full));
    if (resolved === undefined) continue;
    declaredTestPaths.add(resolved);
    if (entry.required.every(isOn)) roots.add(resolved);
  }
  const autotests = booleanValue(pkg, 'autotests') ?? !(edition2015 && explicitTests.length > 0);
  if (autotests) {
    for (const path of texts.keys()) {
      if (declaredTestPaths.has(path)) continue;
      const rel = prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
      if (/^tests\/[^/]+\.rs$/u.test(rel) || /^tests\/[^/]+\/main\.rs$/u.test(rel)) roots.add(path);
    }
  }

  return [...roots].sort();
}

/** Unconditional dependency tables whose `path = ...` entries unify workspace features. */
const depTable = /^\[(?:dev-|build-)?dependencies\]$/u;

interface MemberManifest {
  readonly file: string;
  readonly folder: string;
  readonly lines: string[] | null;
  readonly pkg: string[];
  readonly name: string;
  readonly texts: ReadonlyMap<string, string | null>;
  readonly defaultsOn: ReadonlySet<string>;
  readonly declaredFeatures: ReadonlySet<string>;
}

/** Feature names declared directly in a package's `[features]` table. */
function declaredFeatureNames(lines: string[] | null): ReadonlySet<string> {
  const names = new Set<string>();
  for (const line of table(lines, '[features]') ?? []) {
    const match = /^["']?([a-zA-Z0-9_-]+)["']?\s*=/u.exec(line);
    if (match) names.add(match[1]!);
  }
  return names;
}

/**
 * Features unconditionally requested on workspace members via `path = ...` dependencies
 * from other non-nightly members of the same workspace, keyed by target member folder.
 */
function featuresAskedFor(
  members: readonly MemberManifest[],
  excluded: ReadonlySet<string>,
): ReadonlyMap<string, readonly string[]> {
  const asked = new Map<string, string[]>();
  for (const { folder: fromFolder, lines } of members) {
    if (!lines || excluded.has(fromFolder)) continue;
    let inDeps = false;
    for (const line of lines) {
      if (line.startsWith('[')) {
        inDeps = depTable.test(line);
        continue;
      }
      if (!inDeps) continue;
      const [, key, value] = /^["']?([\w-]+)["']?\s*=\s*\{(.*)\}$/u.exec(line) ?? [];
      if (key === undefined || value === undefined) continue;
      if (/\boptional\s*=\s*true\b/u.test(value)) continue;
      const rawPath = /\bpath\s*=\s*["']([^"']+)["']/u.exec(value)?.[1];
      if (!rawPath) continue;
      const list = /\bfeatures\s*=\s*\[([^\]]*)\]/u.exec(value)?.[1];
      if (list === undefined) continue;
      const target =
        posix
          .normalize(posix.join(fromFolder, rawPath.replaceAll('\\', '/')))
          .replace(/\/+$/u, '') || '.';
      if (target === '..' || target.startsWith('../')) continue;
      const names = [...list.matchAll(/["']([^"']+)["']/gu)].map(([, feature]) => feature!);
      if (names.length === 0) continue;
      const prev = asked.get(target) ?? [];
      prev.push(...names);
      asked.set(target, prev);
    }
  }
  return asked;
}

function unifiedFeaturesFor(
  member: MemberManifest,
  asked: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  return [...new Set(asked.get(member.folder) ?? [])]
    .filter(
      (feature) =>
        /^[a-zA-Z0-9_-]+$/u.test(feature) &&
        member.declaredFeatures.has(feature) &&
        !member.defaultsOn.has(feature),
    )
    .sort();
}

/** `default` and the `asked` features with all that they name in `[features]`. */
function featuresOn(lines: string[] | null, asked: readonly string[]): ReadonlySet<string> {
  const declared = table(lines, '[features]') ?? [];
  const on = new Set(['default', ...asked]);
  // A set also visits what is added on the way.
  for (const feature of on) for (const name of textList(declared, feature) ?? []) on.add(name);
  return on;
}

/** The features that `[[test]]` tables ask for, by the test file. */
function requiredFeatures(
  lines: string[] | null,
  folder: string,
): ReadonlyMap<string, readonly string[]> {
  const targets = new Map<string, readonly string[]>();
  for (const [at, line] of (lines ?? []).entries()) {
    if (line !== '[[test]]') continue;
    const target = table(lines!.slice(at), '[[test]]')!;
    const path = literal(target, 'path') ?? `tests/${literal(target, 'name')}.rs`;
    targets.set(posix.join(folder, path), textList(target, 'required-features') ?? []);
  }
  return targets;
}

/** What an ordinary run of the package leaves out. `prefix` stands before a feature in a workspace. */
function leftOutOf(
  { ignoredFiles, features }: PackageTests,
  { folder, manifest, prefix }: Readonly<Record<'folder' | 'manifest' | 'prefix', string>>,
): readonly NotRun[] {
  const names = features.map((feature) => prefix + feature);
  const options = names.every((name) => /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_.+/-]*$/u.test(name))
    ? shellWord(names.join(','))
    : null;
  const [first, ...others] = ignoredFiles;
  const more = others.length === 0 ? '' : `, as in ${others.length} more of its files`;
  return [
    ...(features.length === 0
      ? []
      : [
          {
            folder,
            file: manifest,
            reason:
              `has tests that wait for features which are off by default: ${features.join(', ')}` +
              (options ? ` (--features ${options} turns them on)` : ''),
          },
        ]),
    ...(first === undefined
      ? []
      : [
          {
            folder,
            file: first,
            reason: `has only tests marked #[ignore]${more} (--run-ignored all runs them)`,
          },
        ]),
  ];
}

interface Workspace {
  readonly members: readonly string[];
  readonly exclude: readonly string[];
}

/** The folder itself and every folder above it. */
const foldersAbove = (folder: string) =>
  folder.split('/').map((_, index, parts) => parts.slice(0, index + 1).join('/'));

/** Whether Cargo leaves the folder out: `exclude` counts for all below it, a member by name stays. */
const isExcluded = (folder: string, { members, exclude }: Workspace) =>
  foldersAbove(folder).some((parent) => matchesFolder(parent, exclude)) &&
  !members.some((member) => plainFolder(member) === folder);

const isMember = (folder: string, workspace: Workspace) =>
  matchesFolder(folder, workspace.members) && !isExcluded(folder, workspace);

/** Why Cargo does not hold the folder in the workspace, as the rest of a sentence about the file. */
function outsideReason(folder: string, workspace: Workspace | null): string {
  if (workspace === null) return 'declares no workspace that holds this project';
  return isExcluded(folder, workspace)
    ? 'lists the folder under exclude in its workspace'
    : 'does not name the folder among the members of its workspace';
}

/** Members that Git does not hold here, such as submodules. */
const untrackedMembers = ({ members }: Workspace, tracked: ReadonlySet<string>) =>
  members
    .map(plainFolder)
    .filter((member) => !/[*?[]/u.test(member) && !tracked.has(posix.join(member, 'Cargo.toml')));

const SHOWN_FOLDERS = 5;
function mostlyLeft(
  left: readonly string[],
  workspace: Workspace | null,
  read: PresetProject['read'],
): string {
  const more = left.length - SHOWN_FOLDERS;
  const folders = left.slice(0, SHOWN_FOLDERS).join(', ') + (more > 0 ? ` and ${more} more` : '');
  const isIndependent = (folder: string) =>
    workspace === null ||
    isExcluded(folder, workspace) ||
    table(declarations(read(posix.join(folder, 'Cargo.toml')) ?? ''), '[workspace]') !== null;
  const hasOmitted = left.some((folder) => !isIndependent(folder));
  const firstFolder = left[0];
  const exampleLine = firstFolder !== undefined ? nextestInitLine(false, '', firstFolder) : null;
  const example = exampleLine !== null ? ` For example: \`${exampleLine}\`.` : '';
  const guidance = hasOmitted
    ? 'Otherwise check workspace membership in Cargo.toml first: either add those crates to [workspace].members and run temrax init again, ' +
      `or make each independent (list it in [workspace].exclude or add [workspace] to its Cargo.toml), commit ${profile} with ${junitTable} and ${junitPath} in each one, ` +
      `and configure \`cargo nextest run --profile ci --workspace\` with --test-command, --test-reports "${ownProfile.report}" and --test-folder for each project.${example}`
    : `Otherwise check which of those independent projects should be verified, commit ${profile} with ${junitTable} and ${junitPath} in each one, ` +
      `and configure \`cargo nextest run --profile ci --workspace\` with --test-command, --test-reports "${ownProfile.report}" and --test-folder for each project.${example}`;
  return (
    `Most Rust tests are in projects that the workspace of Cargo.toml does not hold: ${folders}. ` +
    'If a script of your own runs them, name it with --test-command and its reports with --test-reports. ' +
    guidance
  );
}

export function commands(project: PresetProject): PresetAnswer {
  const tracked = new Set(project.paths);
  const root = project.read('Cargo.toml');
  if (!root) return `Cannot read Cargo.toml. ${usage}`;
  const manifest = declarations(root);
  const declared = table(manifest, '[workspace]');
  const members = textList(declared ?? [], 'members');
  const exclude = textList(declared ?? [], 'exclude');
  const defaults = textList(declared ?? [], 'default-members');
  if (members === null || exclude === null || defaults === null)
    return `Cannot read which folders the workspace in Cargo.toml holds. ${usage}`;
  if (members.some((member) => /^(?:\.\.|\/|[A-Za-z]:)/u.test(member)))
    return `The workspace in Cargo.toml has members outside its folder. ${usage}`;
  const workspace: Workspace | null = declared && { members, exclude };
  const workspacePkg = table(manifest, '[workspace.package]');
  const workspaceEdition = workspacePkg ? literal(workspacePkg, 'edition') : null;

  const selected = new Map<string, string>();
  const memberFeatures = new Map<string, readonly string[]>();
  const customTests = new Map<string, string[]>();
  const customOnly = new Set<string>();
  const memberFolders = new Set<string>();
  const memberInfos: MemberManifest[] = [];
  const nightlyMembers: { readonly folder: string; readonly file: string }[] = [];
  const nightlyExcludes: string[] = [];
  const names = new Set<string>();
  const withoutTests: string[] = [];
  const outsiders: string[] = [];
  const notRun: NotRun[] = [];
  const nightlyToolchain = hasNightlyToolchain(project, tracked);
  const sources = sourcesByPackage(project, tracked);
  const tested = new Set(
    [...sources]
      .filter(([, paths]) => paths.some((path) => mayHoldTest(project, path)))
      .map(([folder]) => folder),
  );
  const testFiles = (folders: Iterable<string>) =>
    [...folders]
      .flatMap((folder) => sources.get(folder) ?? [])
      .filter((path) => mayHoldTest(project, path)).length;
  for (const file of project.paths) {
    if (posix.basename(file) !== 'Cargo.toml' || outside.test(file)) continue;
    const folder = posix.dirname(file);
    if (file !== 'Cargo.toml' && !(workspace && isMember(folder, workspace))) {
      if (!outsiders.some((parent) => isWithin(folder, parent))) outsiders.push(folder);
      continue;
    }
    memberFolders.add(folder);
    const text = file === 'Cargo.toml' ? root : project.read(file);
    if (!text) return `Cannot read "${file}". ${usage}`;
    const lines = file === 'Cargo.toml' ? manifest : declarations(text);
    const pkg = table(lines, '[package]');
    // A virtual workspace has no package at the root. Cargo's default-members
    // can omit packages, even when invoked with the root manifest.
    if (
      !pkg &&
      file === 'Cargo.toml' &&
      workspace &&
      !lines?.some((line) => /^\[\s*["']?package["']?\s*\]/u.test(line))
    )
      continue;
    const nested = file !== 'Cargo.toml' && table(lines, '[workspace]');
    const name = pkg && literal(pkg, 'name');
    if (
      !name ||
      !/^[a-zA-Z0-9_-]+$/u.test(name) ||
      names.has(name) ||
      (file !== 'Cargo.toml' && nested)
    )
      return `Cannot select the package in "${file}". ${usage}`;
    names.add(name);
    const lib = table(lines, '[lib]');
    const libPath = posix.join(folder, (lib && literal(lib, 'path')) ?? 'src/lib.rs');
    if (
      (!lib || booleanValue(lib, 'doctest') !== false) &&
      tracked.has(libPath) &&
      libraryHasDocTests(project, tracked, folder, libPath)
    ) {
      notRun.push({
        folder,
        file,
        reason: 'has doc tests, which cargo nextest does not run because they write no report',
      });
    }
    const texts = new Map((sources.get(folder) ?? []).map((path) => [path, project.read(path)]));
    memberInfos.push({
      file,
      folder,
      lines,
      pkg,
      name,
      texts,
      defaultsOn: featuresOn(lines, []),
      declaredFeatures: declaredFeatureNames(lines),
    });
  }
  const nightlyFolders = new Set<string>();
  const nightlyFileByFolder = new Map<string, string>();
  if (!nightlyToolchain) {
    for (let changed = true; changed;) {
      changed = false;
      const asked =
        workspace === null
          ? new Map<string, readonly string[]>()
          : featuresAskedFor(memberInfos, nightlyFolders);
      for (const member of memberInfos) {
        if (nightlyFolders.has(member.folder)) continue;
        const on = featuresOn(member.lines, unifiedFeaturesFor(member, asked));
        const isOn = (it: string) => on.has(it);
        const nightlyFile =
          (member.file !== 'Cargo.toml' && needsNightly(member.lines) ? member.file : null) ??
          nightlyFeatureFile(
            member.texts,
            isOn,
            packageCrateRoots(
              member.lines,
              member.pkg,
              workspaceEdition,
              member.folder,
              member.name,
              member.texts,
              isOn,
            ),
          );
        if (nightlyFile !== null) {
          nightlyFolders.add(member.folder);
          nightlyFileByFolder.set(member.folder, nightlyFile);
          changed = true;
        }
      }
    }
  }
  const asked =
    workspace === null
      ? new Map<string, readonly string[]>()
      : featuresAskedFor(memberInfos, nightlyFolders);
  for (const member of memberInfos) {
    const { file, folder, lines, name, texts } = member;
    const unifiedFeatures = unifiedFeaturesFor(member, asked);
    memberFeatures.set(folder, unifiedFeatures);
    const on = featuresOn(lines, unifiedFeatures);
    const isOn = (it: string) => on.has(it);
    const nightlyFile = nightlyFileByFolder.get(folder) ?? null;
    const custom: string[] = [];
    for (const entry of targetEntries(lines, '[[test]]')) {
      if (!entry.custom || !entry.required.every(isOn)) continue;
      if (!entry.name || !/^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/u.test(entry.name))
        return `Cannot select a test with harness = false in "${file}". Name its command with --test-command and --test-reports.`;
      custom.push(entry.name);
    }
    if (!tested.has(folder) && custom.length === 0) {
      withoutTests.push(folder);
      if (file !== 'Cargo.toml' && nightlyFile !== null) nightlyExcludes.push(name);
      continue;
    }
    const tests = packageTests(texts, isOn, requiredFeatures(lines, folder));
    const prefix = workspace === null ? '' : `${name}/`;
    if ((tests.runs || custom.length > 0) && nightlyFile !== null) {
      nightlyMembers.push({ folder, file: nightlyFile });
      if (file !== 'Cargo.toml') nightlyExcludes.push(name);
      continue;
    }
    if (!tests.runs && file !== 'Cargo.toml' && nightlyFile !== null) nightlyExcludes.push(name);
    notRun.push(...leftOutOf(tests, { folder, manifest: file, prefix }));
    if (custom.length > 0) {
      customTests.set(folder, custom);
      if (!tests.runs) customOnly.add(folder);
    }
    if (tests.runs || custom.length > 0) selected.set(folder, name);
  }
  // A default set with most of the tests leaves the others out on purpose. A small one only says
  // what `cargo run` starts, and CI tests the whole workspace.
  const isDefault = (folder: string) => matchesFolder(folder, defaults);
  const besideDefault = [...selected.keys()].filter((folder) => !isDefault(folder));
  const byDefault = [...selected.keys()].filter(isDefault);
  if (besideDefault.length > 0 && testFiles(byDefault) > testFiles(besideDefault))
    for (const folder of besideDefault) {
      selected.delete(folder);
      notRun.push({
        folder,
        file: 'Cargo.toml',
        reason: 'leaves the folder out of default-members in its workspace',
      });
    }
  const vendoredCrateDir = /(?:^|\/)(?:dep-crates|vendor|_vendored|third_party)(?:\/|$)/u;
  const vendoredSelected = [...selected.keys()].filter((folder) => vendoredCrateDir.test(folder));
  if (vendoredSelected.length > 0 && vendoredSelected.length < selected.size) {
    for (const folder of vendoredSelected) {
      selected.delete(folder);
      notRun.push({
        folder,
        file: posix.join(folder, 'Cargo.toml'),
        reason: 'is a vendored dependency crate that is not tested by default',
      });
    }
  }
  const testedOutside = [...tested].filter((folder) => !memberFolders.has(folder));
  const left = outsiders.filter((parent) =>
    testedOutside.some((folder) => isWithin(folder, parent)),
  );
  if (left.length > 0 && testFiles(testedOutside) > testFiles(selected.keys()))
    return mostlyLeft(left, workspace, project.read);
  if (names.size === 0)
    return `The workspace in Cargo.toml names no member with a package here. ${usage}`;
  const locked = tracked.has('Cargo.lock');
  if (selected.size === 0 && nightlyMembers.length > 0)
    return nightlyFeatureRefusal(nightlyMembers[0]!.file, locked);
  withoutTests.push(...outsiders.filter((folder) => !left.includes(folder)));
  withoutTests.sort();
  const leaves = (folder: string, reason: string) => ({ folder, file: 'Cargo.toml', reason });
  notRun.push(
    ...nightlyMembers.map(({ folder, file }) => ({
      folder,
      file,
      reason:
        'uses unstable Rust features that require a nightly toolchain, and no rust-toolchain.toml names one',
    })),
    ...left.map((folder) => leaves(folder, outsideReason(folder, workspace))),
    ...(workspace ? untrackedMembers(workspace, tracked) : []).map((folder) =>
      leaves(folder, 'names it as a member, but Git tracks no Cargo.toml there (a submodule?)'),
    ),
  );
  if (selected.size > 0 && needsNightly(manifest) && !nightlyToolchain)
    return `${nameToolchain(locked)} ${prepareNextest(locked)}`;
  const configuration = tracked.has(profile) ? project.read(profile) : null;
  const reporting = tracked.has(profile) ? reportProfile(configuration) : ownProfile;
  if (reporting === null && [...selected.keys()].some((folder) => !customOnly.has(folder)))
    return `${missingReport(configuration, locked)} ${prepareNextest(locked)}`;
  const commands: PresetCommand[] = [];
  const notes: string[] = [];
  let index = 0;
  for (const [folder, name] of selected.entries()) {
    const selection =
      workspace === null ? [] : workspaceMemberSelection(folder, name, defaults, nightlyExcludes);
    if (selection === null)
      return `Cannot select the root package "${name}" in Cargo.toml without exceeding the command argument limit while default-members excludes too many nightly siblings. ${usage}`;
    const extra = selection[0] === '--manifest-path' ? (memberFeatures.get(folder) ?? []) : [];
    const joined = extra.join(',');
    if (joined.length > 512)
      return `Cannot forward workspace features for "${name}" in "${posix.join(folder, 'Cargo.toml')}" within the command argument limit. ${usage}`;
    const fullSelection = extra.length > 0 ? [...selection, '--features', joined] : selection;
    index += 1;
    const targets = customTests.get(folder) ?? [];
    if (!customOnly.has(folder) && reporting) {
      const filtered = excludeCustomTests(fullSelection, targets);
      commands.push(packageCommand(filtered, index, locked, reporting));
    }
    if (targets.length > 0) {
      const cargo = selection.includes('-E') ? ['--package', name] : fullSelection;
      commands.push(customTestCommand(index, locked, cargo, targets));
      notes.push(
        `Cargo runs the custom tests in ${name} (${targets.join(', ')}) separately as one exit-code check because harness = false.`,
      );
    }
  }
  return {
    commands,
    ...(notes.length > 0 ? { notes } : {}),
    environment: commands.length ? environment : [],
    withoutTests,
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}
