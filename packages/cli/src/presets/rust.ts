import { posix } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import type { NotRun, PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Rust';
export const markers = ['Cargo.toml'];

const profile = '.config/nextest.toml';
const report = 'target/nextest/ci/junit.xml';
const usage = `To select packages explicitly, repeat --test-command "cargo nextest run --profile ci --package example" --test-reports "${report}" for each package.`;
const environment = ['CARGO_HOME', 'RUSTUP_HOME', 'APPDATA', 'INCLUDE', 'LIB', 'LIBPATH'];

// Keep multiline values opaque. A description may contain convincing table
// headers or assignments. Neither comments nor quoted examples open a block.
function declarations(text: string): string[] | null {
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
    'pass --test-threads 1, for example --test-command "cargo nextest run --profile ci --test-threads 1 --package example" --test-reports "' +
    report +
    '".'
  );
}

function workspaceSelectionArgs(
  selected: readonly string[],
  excluded: readonly string[],
): readonly string[] {
  // Keep total command args within schema maxItems (64): 9 base + 2 (-E) + 1 (--workspace) = 12,
  // leaving room for up to 26 `--exclude <member>` pairs before falling back to explicit `--package`.
  if (excluded.length <= 26)
    return ['--workspace', ...excluded.flatMap((member) => ['--exclude', member])];
  return selected.flatMap((member) => ['--package', member]);
}

function packageCommand(
  name: string,
  index: number,
  locked: boolean,
  workspaceArgs: readonly string[] | null,
): PresetCommand {
  return {
    name: 'rust-' + index,
    tool: 'cargo',
    args: [
      'nextest',
      'run',
      locked ? '--frozen' : '--offline',
      '--profile',
      'ci',
      '--no-fail-fast',
      '--no-tests',
      'fail',
      '--ignore-default-filter',
      ...(workspaceArgs ? [...workspaceArgs, '-E', `package(=${name})`] : []),
    ],
    format: 'junit-xml',
    reports: [{ files: report }],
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

// A nested package owns its own sources. Treat unreadable sources as
// potentially tested rather than silently losing their checks.
function packagesWithTests(project: PresetProject, tracked: ReadonlySet<string>) {
  const folders = new Set<string>();
  for (const path of project.paths) {
    if (!path.endsWith('.rs') || outside.test(path) || posix.basename(path).startsWith('.'))
      continue;
    const folder = ownerFolder(path, tracked);
    if (folders.has(folder)) continue;
    const source = project.read(path);
    if (
      source === null ||
      /(?:^|[;{}\]])[ \t]*#\s*\[\s*(?:\w+::)*(?:test|rstest|test_case|[a-z_]+_test)\s*[\](]/mu.test(
        source,
      )
    )
      folders.add(folder);
  }
  return folders;
}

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

function workspaceMembers(lines: readonly string[]): readonly string[] | null {
  let collecting = false;
  let buffer = '';
  for (const line of lines) {
    if (!collecting) {
      const start = /^members\s*=\s*(.*)$/u.exec(line);
      if (!start) continue;
      collecting = true;
      buffer = start[1]!;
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

function matchesWorkspaceMember(folder: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const clean = raw.replace(/^\.\/|\/+$/gu, '');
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

export function commands(project: PresetProject): PresetAnswer {
  const tracked = new Set(project.paths);
  const root = project.read('Cargo.toml');
  if (!root) return `Cannot read Cargo.toml. ${usage}`;
  const manifest = declarations(root);
  const workspace = table(manifest, '[workspace]');
  if (
    workspace &&
    workspace.some((line) => /(?:^exclude\s*=|["'](?:\.\.|\/|[A-Za-z]:))/u.test(line))
  )
    return `Name the workspace members to cover in Cargo.toml. ${usage}`;
  const members = workspace ? workspaceMembers(workspace) : [];
  if (members === null) return `Name the workspace members to cover in Cargo.toml. ${usage}`;

  const selectedNames: string[] = [];
  const excludedNames: string[] = [];
  const names = new Set<string>();
  const withoutTests: string[] = [];
  const nonMembers: string[] = [];
  const notRun: NotRun[] = [];
  const tested = packagesWithTests(project, tracked);
  for (const file of project.paths) {
    if (posix.basename(file) !== 'Cargo.toml' || outside.test(file)) continue;
    const folder = posix.dirname(file);
    if (file !== 'Cargo.toml') {
      if (nonMembers.some((parent) => folder.startsWith(parent + '/'))) continue;
      if (!workspace || !matchesWorkspaceMember(folder, members)) {
        nonMembers.push(folder);
        withoutTests.push(folder);
        continue;
      }
    }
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
      return `Cannot select the package in "${file}" from Cargo.toml. ${usage}`;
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
    if (!tested.has(folder)) {
      withoutTests.push(folder);
      excludedNames.push(name);
      continue;
    }
    selectedNames.push(name);
  }
  const locked = tracked.has('Cargo.lock');
  const workspaceArgs =
    workspace !== null ? workspaceSelectionArgs(selectedNames, excludedNames) : null;
  const commands = selectedNames.map((name, index) =>
    packageCommand(name, index + 1, locked, workspaceArgs),
  );
  if (names.size === 0)
    return `Cannot select the package in "Cargo.toml" from Cargo.toml. ${usage}`;
  if (commands.length && tracked.has(profile)) {
    const config = project.read(profile);
    const junit = config && table(declarations(config), '[profile.ci.junit]');
    if (!junit || literal(junit, 'path') !== 'junit.xml')
      return `Install cargo-nextest and commit ${profile} with [profile.ci.junit] and path = "junit.xml". ${usage}`;
  }
  return {
    commands,
    environment: commands.length ? environment : [],
    withoutTests,
    ...(notRun.length > 0 ? { notRun } : {}),
  };
}
