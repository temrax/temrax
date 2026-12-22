import { posix } from 'node:path';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Rust';
export const markers = ['Cargo.toml'];

const profile = '.config/nextest.toml';
const report = 'target/nextest/ci/junit.xml';
const usage = `To select packages explicitly, repeat --test-command "cargo nextest run --profile ci --package example" --test-reports "${report}" for each package.`;
const environment = ['CARGO_HOME', 'RUSTUP_HOME', 'APPDATA', 'INCLUDE', 'LIB', 'LIBPATH'];

// Read only simple, literal tables. Text inside a multiline string could
// otherwise look like a package declaration or a report destination.
function table(text: string, header: string): string[] | null {
  if (/"""|'''/u.test(text)) return null;
  const lines = text.split(/\r?\n/u).map((line) => line.trim());
  const start = lines.findIndex((line) => line.split('#', 1)[0]!.trim() === header);
  if (start < 0) return null;
  const end = lines.findIndex((line, index) => index > start && line.startsWith('['));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

function literal(lines: readonly string[], key: string): string | null {
  for (const line of lines) {
    const match = /^([\w-]+)\s*=\s*(["'])([a-zA-Z0-9_.-]+)\2\s*(?:#.*)?$/u.exec(line);
    if (match?.[1] === key) return match[3]!;
  }
  return null;
}

function packageCommand(name: string, index: number): PresetCommand {
  return {
    name: 'rust-' + index,
    tool: 'cargo',
    args: [
      'nextest',
      'run',
      '--frozen',
      '--profile',
      'ci',
      '--no-fail-fast',
      '--no-tests',
      'fail',
      '--ignore-default-filter',
      '--package',
      name,
    ],
    format: 'junit-xml',
    reports: [{ files: report }],
  };
}

const outside = /(?:^|\/)(?:target|vendor|node_modules|\.[^/]*)\//u;

// A nested package owns its own sources. Treat unreadable sources as
// potentially tested rather than silently losing their checks.
function packagesWithTests(project: PresetProject, tracked: ReadonlySet<string>) {
  const folders = new Set<string>();
  for (const path of project.paths) {
    if (!path.endsWith('.rs') || outside.test(path) || posix.basename(path).startsWith('.'))
      continue;
    let folder = posix.dirname(path);
    while (folder !== '.' && !tracked.has(folder + '/Cargo.toml')) folder = posix.dirname(folder);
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

export function commands(project: PresetProject): PresetAnswer {
  const tracked = new Set(project.paths);
  const root = project.read('Cargo.toml');
  if (!root) return `Cannot read Cargo.toml. ${usage}`;
  const workspace = table(root, '[workspace]');
  if (
    workspace &&
    workspace.some((line) => /(?:^exclude\s*=|["'](?:\.\.|\/|[A-Za-z]:))/u.test(line))
  )
    return `Name the workspace members to cover in Cargo.toml. ${usage}`;

  const commands: PresetCommand[] = [];
  const names = new Set<string>();
  const withoutTests: string[] = [];
  const tested = packagesWithTests(project, tracked);
  for (const file of project.paths) {
    if (posix.basename(file) !== 'Cargo.toml' || outside.test(file)) continue;
    const text = file === 'Cargo.toml' ? root : project.read(file);
    if (!text) return `Cannot read "${file}". ${usage}`;
    const pkg = table(text, '[package]');
    // A virtual workspace has no package at the root. Cargo's default-members
    // can omit packages, even when invoked with the root manifest.
    if (
      !pkg &&
      file === 'Cargo.toml' &&
      workspace &&
      !/^\s*\[\s*["']?package["']?\s*\]/mu.test(text)
    )
      continue;
    const name = pkg && literal(pkg, 'name');
    if (
      !name ||
      !/^[a-zA-Z0-9_-]+$/u.test(name) ||
      names.has(name) ||
      (file !== 'Cargo.toml' && (!workspace || table(text, '[workspace]')))
    )
      return `Cannot select the package in "${file}" from Cargo.toml. ${usage}`;
    names.add(name);
    const folder = posix.dirname(file);
    if (!tested.has(folder)) {
      withoutTests.push(folder);
      continue;
    }
    commands.push(packageCommand(name, commands.length + 1));
  }
  if (commands.length) {
    const config = tracked.has(profile) ? project.read(profile) : null;
    const junit = config && table(config, '[profile.ci.junit]');
    if (!junit || literal(junit, 'path') !== 'junit.xml')
      return `Install cargo-nextest and commit ${profile} with [profile.ci.junit] and path = "junit.xml". ${usage}`;
    if (!tracked.has('Cargo.lock'))
      return `Commit Cargo.lock for cargo nextest run --frozen. ${usage}`;
  }
  return { commands, environment: commands.length ? environment : [], withoutTests };
}
