import { Buffer } from 'node:buffer';
import type { PathIndex } from './imports.ts';

const byUtf8Bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

const ROOT_CONFIG_NAMES: ReadonlySet<string> = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'temrax.config.json',
  'package.json',
  'pnpm-workspace.yaml',
  'go.mod',
  'go.work',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'pyproject.toml',
  'Directory.Build.props',
  'Directory.Build.targets',
  'Makefile',
  'README.md',
]);

const MODULE_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  'package.json',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'pyproject.toml',
  'BUILD',
  'BUILD.bazel',
  'CMakeLists.txt',
]);

const DOCUMENT_REFERENCE =
  /(?:^|[\s(`'"[])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(?:md|txt|json|ya?ml|toml|xml|proto|sql|graphql))(?=$|[\s)`'",:;\]])/gu;

function dirOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(slash + 1);
}

export function isRootConfig(path: string): boolean {
  if (path.includes('/')) return false;
  return (
    ROOT_CONFIG_NAMES.has(path) ||
    /^tsconfig[^/]*\.json$/u.test(path) ||
    /^[^/]+\.slnx?$/u.test(path)
  );
}

export function isModuleManifest(path: string): boolean {
  const name = baseNameOf(path);
  return MODULE_MANIFEST_NAMES.has(name) || name.endsWith('.csproj');
}

/**
 * Finds root configuration files, nearest enclosing module manifests above each changed path, and
 * each changed path's enclosing module roots (nearest non-root manifest directory, or the changed
 * file's directory and immediate non-root parent when only a root manifest exists).
 */
export function discoverModulesAndConfigs(
  changedPaths: readonly string[],
  index: PathIndex,
): {
  readonly configs: readonly string[];
  readonly moduleDirs: readonly string[];
} {
  const configs = new Set<string>();
  const moduleDirs = new Set<string>();

  for (const path of index.byDir.get('') ?? []) if (isRootConfig(path)) configs.add(path);
  if (index.paths.has('.temrax/test-concept.md')) configs.add('.temrax/test-concept.md');

  const visitedDirs = new Map<string, boolean>();
  const dirHasManifest = (dir: string): boolean => {
    const cached = visitedDirs.get(dir);
    if (cached !== undefined) return cached;
    let hasManifest = false;
    for (const file of index.byDir.get(dir) ?? []) {
      if (isModuleManifest(file)) {
        configs.add(file);
        hasManifest = true;
      }
    }
    visitedDirs.set(dir, hasManifest);
    return hasManifest;
  };

  for (const ownDir of new Set(changedPaths.map(dirOf))) {
    let foundNonRootManifest = false;
    for (let dir = ownDir; ; dir = dirOf(dir)) {
      const hasManifest = dirHasManifest(dir);
      if (hasManifest && dir !== '' && !foundNonRootManifest) {
        moduleDirs.add(dir);
        foundNonRootManifest = true;
      }
      if (!dir) break;
    }
    if (!foundNonRootManifest && ownDir !== '') {
      moduleDirs.add(ownDir);
      const parent = dirOf(ownDir);
      if (parent !== '') moduleDirs.add(parent);
    }
  }

  return {
    configs: [...configs].sort(byUtf8Bytes),
    moduleDirs: [...moduleDirs].sort(byUtf8Bytes),
  };
}

/** Extracts literal repo-relative document paths mentioned in released text that exist in `available`. */
export function findNamedDocuments(
  texts: Iterable<string>,
  available: ReadonlySet<string>,
): readonly string[] {
  const found = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(DOCUMENT_REFERENCE)) {
      const candidate = match[1]!;
      if (available.has(candidate)) found.add(candidate);
    }
  }
  return [...found].sort(byUtf8Bytes);
}

/**
 * Ranks remaining paths by directory nearness to the changed paths: deepest shared directory
 * prefix first, then shallowest extra depth, then UTF-8 byte order. When `changedPaths` is empty
 * (base-only QA), shallowest paths come first in UTF-8 byte order.
 */
export function rankByNearness(
  paths: readonly string[],
  changedPaths: readonly string[],
): string[] {
  const changedPrefixes = new Set<string>();
  for (const dir of new Set(changedPaths.map(dirOf))) {
    for (let current = dir; current !== ''; current = dirOf(current)) {
      if (changedPrefixes.has(current)) break;
      changedPrefixes.add(current);
    }
  }

  const score = (path: string): { readonly common: number; readonly extra: number } => {
    const dir = dirOf(path);
    if (dir === '') return { common: 0, extra: 0 };
    const segments = dir.split('/');
    let common = 0;
    let prefix = '';
    for (let index = 0; index < segments.length; index += 1) {
      prefix = index === 0 ? segments[0]! : `${prefix}/${segments[index]!}`;
      if (!changedPrefixes.has(prefix)) break;
      common = index + 1;
    }
    return { common, extra: segments.length - common };
  };

  return paths
    .map((path) => ({ path, ...score(path) }))
    .sort((a, b) => b.common - a.common || a.extra - b.extra || byUtf8Bytes(a.path, b.path))
    .map((entry) => entry.path);
}

/**
 * Builds the deterministic filling order for repositories that exceed the view limits:
 * 1. Changed paths on both sides
 * 2. Direct 1-hop imports of changed paths
 * 3. Configuration files and documents named in changed files / AGENTS.md
 * 4. Other files of the same modules
 * 5. Remaining releasable paths ordered by directory nearness
 */
export function buildFillOrder(input: {
  readonly allPaths: readonly string[];
  readonly changed: readonly string[];
  readonly directImports: readonly string[];
  readonly configs: readonly string[];
  readonly namedDocs: readonly string[];
  readonly moduleDirs: readonly string[];
}): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (path: string) => {
    if (!seen.has(path)) {
      seen.add(path);
      ordered.push(path);
    }
  };
  const available = new Set(input.allPaths);

  for (const path of [...input.changed].sort(byUtf8Bytes)) if (available.has(path)) add(path);
  for (const path of [...input.directImports].sort(byUtf8Bytes)) if (available.has(path)) add(path);
  for (const path of [...input.configs].sort(byUtf8Bytes)) if (available.has(path)) add(path);
  for (const path of [...input.namedDocs].sort(byUtf8Bytes)) if (available.has(path)) add(path);

  const moduleDirSet = new Set(input.moduleDirs);
  const inModuleDir = (path: string): boolean => {
    if (moduleDirSet.size === 0) return false;
    for (let dir = dirOf(path); dir !== ''; dir = dirOf(dir)) {
      if (moduleDirSet.has(dir)) return true;
    }
    return false;
  };
  const inModule: string[] = [];
  const rest: string[] = [];
  for (const path of input.allPaths) {
    if (seen.has(path)) continue;
    if (inModuleDir(path)) inModule.push(path);
    else rest.push(path);
  }
  for (const path of rankByNearness(inModule, input.changed)) add(path);
  for (const path of rankByNearness(rest, input.changed)) add(path);

  return ordered;
}
