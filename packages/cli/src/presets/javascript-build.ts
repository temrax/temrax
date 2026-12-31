import { posix } from 'node:path';
import {
  IGNORED_DIR,
  isRecord,
  JS_TEST_FILE,
  manifestPath,
  readTsConfigInfo,
  scriptsOf,
  stripJsComments,
  type Manifest,
  type PackageManager,
  type PlannedTarget,
  type WorkspaceMember,
} from './javascript-project.ts';
import { isNodeTestFile } from './account-coverage.ts';
import type { PresetCommand, PresetProject } from './types.ts';

export const WORKSPACE_BUILD_NOTE = 'Workspace package ';

interface Suite {
  readonly project: PresetProject;
  readonly root: Manifest | null;
  readonly memberMap: ReadonlyMap<string, WorkspaceMember>;
  readonly selected: ReadonlySet<string>;
  readonly pm: PackageManager;
  readonly target: PlannedTarget;
  readonly command: PresetCommand;
  readonly cwdPrefix: string;
}

// Follow only literal imports reachable from tests in the selected packages. A declaration
// alone might belong to an unrelated script, and a hoisted import can have no declaration.
function testImports({ project, selected, memberMap, target }: Suite) {
  const tracked = new Set(project.paths);
  const pending = new Set<string>();
  const imports = new Set<string>();
  for (const path of tracked) {
    if (!JS_TEST_FILE.test(path) && !(target.runner === 'node' && isNodeTestFile(path))) continue;
    let scope = posix.dirname(path);
    while (scope !== '.' && !memberMap.has(scope)) scope = posix.dirname(scope);
    if (selected.has(scope)) pending.add(path);
  }
  for (const path of pending) {
    if (IGNORED_DIR.test(path) || /(?:^|\/)\.local\//u.test(path)) continue;
    const text = stripJsComments(project.read(path) ?? '');
    for (const match of text.matchAll(
      /\b(?:from|import|require)\s*(?:\(\s*)?['"]([^'"\r\n]+)['"]/gu,
    )) {
      const name = match[1]!;
      if (!name.startsWith('.')) {
        imports.add(name);
        continue;
      }
      const file = posix.join(posix.dirname(path), name);
      const base = file.replace(/\.[mc]?jsx?$/u, '');
      const next = [
        file,
        base + '.ts',
        base + '.tsx',
        base + '.js',
        base + '/index.ts',
        base + '/index.js',
      ].find((candidate) => /\.[cm]?[jt]sx?$/u.test(candidate) && tracked.has(candidate));
      if (next) pending.add(next);
    }
  }
  return imports;
}

function entries(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(entries);
  if (!isRecord(value)) return [];
  if (Object.hasOwn(value, '.')) return entries(value['.']);
  return Object.entries(value).flatMap(([condition, path]) =>
    condition.startsWith('.') ? [] : entries(path),
  );
}

function entryFiles({ paths }: PresetProject, member: WorkspaceMember) {
  const { manifest, folder } = member;
  const targets = entries(manifest['exports'] ?? [manifest['main'], manifest['types']]);
  // Mixed source and generated entry points depend on the runner's resolution conditions.
  if (
    !targets.length ||
    targets.some(
      (path) =>
        !/^(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*$/u.test(path) ||
        path.split('/').includes('..') ||
        paths.includes(posix.join(folder, path)),
    )
  )
    return null;
  return targets.map((path) => posix.join(folder, path));
}

function sourceMapping(project: PresetProject, scope: string, name: string) {
  return project.paths.some((path) => {
    if (posix.dirname(path) !== scope) return false;
    const file = posix.basename(path);
    if (/^tsconfig(?:\.[\w-]+)?\.json$/u.test(file)) {
      const text = stripJsComments(project.read(path) ?? '');
      const paths = /"paths"\s*:\s*\{([^}]*)\}/u.exec(text)?.[1] ?? '';
      return [...paths.matchAll(/"([^"]+)"\s*:/gu)].some(([, pattern]) => {
        const [start, end] = pattern!.split('*');
        return end === undefined ? name === start : name.startsWith(start!) && name.endsWith(end);
      });
    }
    if (!/^(?:vite|vitest)\.config\.[mc]?[jt]s$/u.test(file)) return false;
    const text = stripJsComments(project.read(path) ?? '');
    return /\balias\b/u.test(text) && text.includes(name);
  });
}

function buildCommand({ pm, root, target, project }: Suite, member: WorkspaceMember) {
  const own = scriptsOf(member.manifest)['build'];
  const build = own || scriptsOf(root)['build'];
  if (!build || /--noEmit\b|\b(?:test|jest|vitest)\b|^echo\b/u.test(build) || pm === 'bun')
    return null;
  if (own === 'tsc' && readTsConfigInfo(project.paths, project.read, member.folder)?.noEmit)
    return null;
  if (own) {
    if (pm === 'npm') return 'npm run build --workspace=' + member.name;
    if (pm === 'pnpm') return 'pnpm --filter ' + member.name + ' run build';
    return 'yarn workspace ' + member.name + ' run build';
  }
  const manager = pm.startsWith('yarn') ? 'yarn' : pm;
  if (target.scope === '.') return manager + ' run build';
  const rootDir = posix.relative(target.scope, '.');
  if (pm === 'pnpm') return 'pnpm -w run build';
  return manager + (pm === 'npm' ? ' --prefix ' : ' --cwd ') + rootDir + ' run build';
}

// Separate verification steps have no dependency order. Keep the reporter arguments on the
// original runner and propose the prerequisite inside the script that receives those arguments.
export function workspaceBuildNotes(suite: Suite): string[] {
  const { project, root, memberMap, selected, target, command, cwdPrefix } = suite;
  const { scope, scriptKey } = target;
  const consumer = scope === '.' ? root : (memberMap.get(scope)?.manifest ?? null);
  const scripts = scriptsOf(consumer);
  const script =
    scriptKey && command.args?.some((arg, i, args) => arg === 'run' && args[i + 1] === scriptKey)
      ? scripts[scriptKey]
      : undefined;
  const manifest = posix.join(cwdPrefix, manifestPath(scope));
  const configFolders = [...new Set(['.', ...selected])];
  const needs = testImports(suite);
  const builds = new Set<string>();
  const notes: string[] = [];
  const missing: string[] = [];
  const packages: { member: WorkspaceMember; name: string; files: string[] }[] = [];
  for (const member of memberMap.values()) {
    const { name } = member;
    if (!name || !needs.has(name) || !/^(?:@[\w.-]+\/)?[\w][\w.-]*$/u.test(name)) continue;
    const files = entryFiles(project, member);
    if (files) packages.push({ member, name, files });
  }
  const candidates = () => packages.flatMap(({ files }) => files);
  for (const { member, name, files } of packages) {
    if (!files.every((path) => project.ignored?.(path, candidates))) continue;
    if (configFolders.some((folder) => sourceMapping(project, folder, name))) continue;
    const file = files[0]!;
    const build = buildCommand(suite, member);
    const cause = `"${name}" points to "${posix.join(cwdPrefix, file)}"`;
    if (!build || !script) {
      const action = script
        ? `add the package build before the tests in "${scriptKey}" in "${manifest}"`
        : `run ${build ? `"${build}"` : 'the package build'} before the tests in one script and use it for "${command.name}" in temrax.config.json`;
      notes.push(`${WORKSPACE_BUILD_NOTE}${cause}, which Git ignores, so ${action}.`);
      continue;
    }
    if (
      scripts['pre' + scriptKey]?.includes(build) ||
      script
        .split(/\s*&&\s*/u)
        .slice(0, -1)
        .includes(build)
    )
      continue;
    builds.add(build);
    missing.push(cause);
  }
  if (builds.size) {
    const proposal = JSON.stringify([...builds, script].join(' && '));
    notes.push(
      `${WORKSPACE_BUILD_NOTE}${missing.join(' and ')} (ignored by Git). To build before testing, set "${manifest}" script "${scriptKey}" to ${proposal}.`,
    );
  }
  return notes;
}
