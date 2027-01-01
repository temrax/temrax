import { posix } from 'node:path';
import {
  configArgFrom,
  IGNORED_DIR,
  isRecord,
  JEST_CONFIG,
  JS_TEST_FILE,
  scriptsOf,
  stripJsComments,
  type Manifest,
  type PlannedTarget,
  type WorkspaceMember,
} from './javascript-project.ts';
import { isNodeTestFile } from './account-coverage.ts';
import type { PresetProject } from './types.ts';

export const WORKSPACE_BUILD_NOTE = 'Workspace package ';

interface Suite {
  readonly project: PresetProject;
  readonly root: Manifest | null;
  readonly memberMap: ReadonlyMap<string, WorkspaceMember>;
  readonly selected: ReadonlySet<string>;
  readonly target: PlannedTarget;
  readonly cwdPrefix: string;
}

function withoutTypeImports(text: string) {
  return stripJsComments(text).replace(
    /\b(?:import|export)\s*(type\b[^;'"]*?|\{[^{}]*\}\s*)(?:\bfrom|=\s*require\s*\()\s*['"][^'"\r\n]+['"]/gu,
    (statement, clause: string) => {
      if (clause.startsWith('type')) return '';
      const names = clause
        .trimEnd()
        .slice(1, -1)
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      return names.length && names.every((name) => /^type\s+/u.test(name)) ? '' : statement;
    },
  );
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
    const text = withoutTypeImports(project.read(path) ?? '');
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

// Compare literal package names and scope prefixes without running project regexes.
// A dynamic mapper or an unfamiliar pattern could redirect the import too.
function jestMayMap(text: string, name: string) {
  if (!/\bmoduleNameMapper\b/u.test(text)) return false;
  const body = /moduleNameMapper['"]?\s*:\s*\{([^{}]*)\}/u.exec(text)?.[1];
  if (body === undefined || /\.\.\.|\[|`/u.test(body)) return true;
  for (const [, pattern] of body.matchAll(/['"]([^'"]*)['"]\s*:/gu)) {
    const exact = /^\^([@\w/-]+)\$$/u.exec(pattern!)?.[1];
    if (exact) {
      if (name === exact) return true;
      continue;
    }
    const scope = /^\^(@[\w-]+\/)\(\.\*\)\$$/u.exec(pattern!)?.[1];
    if (!scope || name.startsWith(scope)) return true;
  }
  return false;
}

function sourceMapping({ project, target }: Suite, scope: string, name: string) {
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
    if (target.runner === 'jest' && (JEST_CONFIG.test(file) || file === 'package.json')) {
      return jestMayMap(stripJsComments(project.read(path) ?? ''), name);
    }
    if (!/^(?:vite|vitest)\.config\.[mc]?[jt]s$/u.test(file)) return false;
    const text = stripJsComments(project.read(path) ?? '');
    return /\balias\b/u.test(text) && text.includes(name);
  });
}

function mayBuild(manifest: Manifest | null, key = 'test') {
  const scripts = scriptsOf(manifest);
  return Boolean(
    scripts['pre' + key] || /&&|\b(?:tsc|turbo|nx|lerna|build)\b/u.test(scripts[key] ?? ''),
  );
}

export function workspaceBuildNotes(suite: Suite): string[] {
  const { project, root, memberMap, selected, target, cwdPrefix } = suite;
  const { scope, scriptKey } = target;
  const consumer = scope === '.' ? root : (memberMap.get(scope)?.manifest ?? null);
  // Preparation can live in a wrapper or in the root task that expanded to this member.
  if (target.wrapped || mayBuild(root) || mayBuild(consumer, scriptKey)) return [];
  if (
    target.runner === 'jest' &&
    (configArgFrom(target.args ?? []) ||
      target.args?.some((arg) => arg.startsWith('--moduleNameMapper')))
  )
    return [];
  const folder = posix.join(cwdPrefix, scope);
  const configFolders = [...new Set(['.', ...selected])];
  const needs = testImports(suite);
  const notes: string[] = [];
  const packages: { name: string; files: string[] }[] = [];
  for (const member of memberMap.values()) {
    const { name } = member;
    if (!name || !needs.has(name) || !/^(?:@[\w.-]+\/)?[\w][\w.-]*$/u.test(name)) continue;
    const files = entryFiles(project, member);
    if (files) packages.push({ name, files });
  }
  const candidates = () => packages.flatMap(({ files }) => files);
  for (const { name, files } of packages) {
    if (!files.every((path) => project.ignored?.(path, candidates))) continue;
    if (configFolders.some((scope) => sourceMapping(suite, scope, name))) continue;
    notes.push(
      `${WORKSPACE_BUILD_NOTE}"${name}" is imported by the tests in "${folder}". ` +
        `Its entry point is "${posix.join(cwdPrefix, files[0]!)}", which Git ignores. ` +
        'No build step found. ' +
        'Build dependencies, then this package, before testing. Keep a plain node --test script intact. ' +
        'For evidence.stack.commands see https://github.com/temrax/temrax/blob/main/docs/technologies/javascript.md#building-workspace-packages',
    );
  }
  return notes;
}
