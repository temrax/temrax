// The tests a ready pull request runs: the changed ones and what reads the changed files directly.
//
// This selection gives pull request feedback. The merge group checks the full Linux suite
// and independently selects the required Windows tests for the content that lands.
//
// A file reads another when it names it: a relative path (`../src/a.ts`, `../docs/glossary.md`), a
// package import (`@temrax/core/config`, through the `exports` of that package), a path from the
// repository root or quoted parts in a row (`join(root, '.claude', 'settings.json')`). A word that
// names a folder (`docs/architecture/`) reads the documents and data below it, not the code. From
// the changed files the search goes two steps: their readers, and the readers of those. Test
// support takes no step of its own, and nothing is read through a test file.
//
// The tests of WHOLE_TREE_TESTS read every tracked file and run for every change.
//
// Windows on a pull request. The package tests run on Linux. A change to code for Windows also runs
// its selected package tests and the supervision proof there, since those cases skip on Linux.
//
// Windows in the merge group (affectsWindows). The full Windows suite and the proof run where the
// change can alter their result: a broad input, a change in a package other than its shipped prose,
// a path of no known area, code outside the packages that a package or a Windows script reads, and
// data that a Windows script reads, through any number of files. Data that only package tests read
// is left to Linux, which reads the same bytes and runs its full suite in every group.
//
// The type check is left out only when every changed path is Markdown, which the compiler does not
// read.
//
// Threat model: the change set and the tree come from Git in the plan job, at the commit under
// test. They are read as data. The plan refuses a change set it cannot read.
import { posix } from 'node:path';

import { PACKAGE_TEST, isRunnableTest } from './test-parts.ts';

/** The repository at the commit of the run. */
export interface RepositoryTree {
  /** Every tracked file, repository-relative with `/`. */
  readonly files: readonly string[];
  /** The text of a tracked file. */
  read(path: string): string;
}

export interface Selection {
  /** The selected test files, sorted. */
  readonly tests: readonly string[];
  /** Whether the change holds code for Windows. */
  readonly windows: boolean;
  /** Whether `static` runs the type check as well as the format check. */
  readonly typecheck: boolean;
}

/** Tests that read every tracked file rather than named ones. */
export const WHOLE_TREE_TESTS: readonly string[] = [
  'packages/router/test/own-view.test.ts',
  'test/support-modules.test.mjs',
  'test/workspace-inputs.test.mjs',
];

const STEPS = 2;
const CODE = /\.(?:[cm]?[jt]s|py|cs|c|h|sh|ps1|cmd|bat)$/;
const WINDOWS_CODE =
  /^packages\/.*(?:windows|win32)|^scripts\/(?:ci\/)?(?:windows-|keeper-runtime)/;

const BROAD_FILES = new Set([
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.gitattributes',
  '.github/workflows/ci.yml',
  'scripts/build-package.ts',
  'scripts/built-package-hooks.ts',
]);
const BROAD_FOLDERS = ['scripts/ci/', '.githooks/'];

/** Known areas outside the packages whose readers are found by search. */
const SEARCHED_FOLDERS = [
  'docs/',
  'scripts/',
  'test/',
  '.github/',
  '.claude/',
  '.codex/',
  '.agents/',
];
const SEARCHED_ROOT_FILES = new Set([
  'AGENTS.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'NOTICE',
  'README.md',
  'SECURITY.md',
  'temrax.config.json',
  'temrax.pin.json',
  '.editorconfig',
  '.gitignore',
  '.prettierignore',
  '.prettierrc.json',
]);

function isBroad(path: string): boolean {
  const name = posix.basename(path);
  return (
    name === 'package.json' ||
    /^tsconfig.*\.json$/.test(name) ||
    BROAD_FILES.has(path) ||
    BROAD_FOLDERS.some((folder) => path.startsWith(folder))
  );
}

function isShippedProse(path: string): boolean {
  return /^packages\/[^/]+\/[^/]+\.md$/.test(path);
}

function isSearchedArea(path: string): boolean {
  return (
    SEARCHED_ROOT_FILES.has(path) || SEARCHED_FOLDERS.some((folder) => path.startsWith(folder))
  );
}

/** A path a file names; a folder reads the data below it. */
interface Reference {
  readonly path: string;
  readonly folder: boolean;
}

const PATH_WORDS = /[\w.@+-]*\/[\w.@+/-]*|[\w.@+-]*\.[\w.@+-]*[\w@+-]/g;
/** Quoted strings in a row, separated by commas: the parts of a path given to `join`. */
const QUOTED_RUN = /(?:(['"`])[^'"`\n]*\1\s*,\s*)+(['"`])[^'"`\n]*\2/g;
const QUOTED = /(['"`])([^'"`\n]*)\1/g;
const PATH_PART = /^[\w.@+/-]+$/;
const QUOTED_PATH = /^[\w.@+ /-]+$/;

function isTestSide(path: string): boolean {
  return path.startsWith('test/') || path.includes('/test/');
}

function packageOf(path: string): string | undefined {
  return /^packages\/([^/]+)\//.exec(path)?.[1];
}

/** The path-like words of a text, and the paths its quoted parts in a row join to. */
function pathWordsOf(text: string, includePages: boolean): string[] {
  const words = [...text.matchAll(PATH_WORDS)].map(([word]) => word);
  // A quoted path or a component passed to join can contain spaces.
  if (includePages) {
    for (const [, , part = ''] of text.matchAll(QUOTED))
      if (part.includes(' ') && QUOTED_PATH.test(part) && /[./]/.test(part)) words.push(part);
  }
  const pathPart = includePages ? QUOTED_PATH : PATH_PART;
  for (const [run] of text.matchAll(QUOTED_RUN)) {
    const parts = [...run.matchAll(QUOTED)].map((match) => match[2] ?? '');
    if (parts.every((part) => pathPart.test(part))) words.push(parts.join('/'));
  }
  return words;
}

/**
 * The repository paths a file names. Relative words count everywhere. Bare words name paths from
 * the root in a file outside the packages and in a package test that reaches the root, and paths
 * of its own package in every package test. Product code reads the files of the project it is
 * given, so its bare words name nothing here.
 */
export function referencesOf(file: string, text: string, includePages = false): Reference[] {
  const here = posix.dirname(file);
  const ownPackage = packageOf(file);
  const words = pathWordsOf(text, includePages).map((word) => {
    const trimmed = word.replace(/(?<=[^./])\.+$/, '');
    const path = trimmed.replace(/\/+$/, '');
    return {
      path: /^\.\.?(?:\/|$)/.test(word) ? posix.join(here, path) : undefined,
      bare: path.replace(/^(?:\.\.?\/)+/, '').replace(/^\/+/, ''),
      folder: trimmed.endsWith('/') || path.includes('/'),
    };
  });
  const bareWords = ownPackage === undefined || isTestSide(file);
  const fromRoot =
    ownPackage === undefined ||
    text.includes('process.cwd()') ||
    words.some((word) => word.path === '.');
  const references: Reference[] = [];
  const add = (path: string | undefined, folder: boolean) => {
    if (path !== undefined && path !== '' && path !== '.' && !path.startsWith('..'))
      references.push({ path, folder });
  };
  for (const { path, bare, folder } of words) {
    add(path, folder);
    if (!bareWords || bare === '') continue;
    if (fromRoot || (includePages && (isPage(bare) || bare === 'docs'))) add(bare, folder);
    if (ownPackage !== undefined) add(`packages/${ownPackage}/${bare}`, folder);
  }
  return references;
}

/** The files behind the import names of the packages, from the `exports` of their manifests. */
function packageImports(tree: RepositoryTree): Map<string, string> {
  const imports = new Map<string, string>();
  for (const file of tree.files) {
    if (!/^packages\/[^/]+\/package\.json$/.test(file)) continue;
    const { name, exports } = JSON.parse(tree.read(file)) as {
      name: string;
      exports?: Record<string, string | { default?: string }>;
    };
    for (const [key, value] of Object.entries(exports ?? {})) {
      const target = typeof value === 'string' ? value : value.default;
      if (target !== undefined)
        imports.set(posix.join(name, key), posix.join(posix.dirname(file), target));
    }
  }
  return imports;
}

/** Who names what: the readers of a file by its path, and of data by a folder above it. */
class Readers {
  private readonly exact = new Map<string, Set<string>>();
  private readonly below = new Map<string, Set<string>>();

  constructor(tree: RepositoryTree, prepare = (text: string) => text, includePages = false) {
    const imports = packageImports(tree);
    for (const file of tree.files) {
      if (!CODE.test(file)) continue;
      const text = prepare(tree.read(file));
      for (const { path, folder } of referencesOf(file, text, includePages)) {
        add(this.exact, path, file);
        if (folder) add(this.below, path, file);
      }
      for (const [, name = ''] of text.matchAll(/['"](@[\w-]+\/[\w./-]+)['"]/g)) {
        const target = imports.get(name);
        if (target !== undefined) add(this.exact, target, file);
      }
    }
  }

  of(path: string, throughFolders = !CODE.test(path)): Set<string> {
    const readers = new Set(this.exact.get(path));
    if (throughFolders)
      for (let at = posix.dirname(path); at !== '.'; at = posix.dirname(at))
        for (const file of this.below.get(at) ?? []) readers.add(file);
    readers.delete(path);
    return readers;
  }
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key) ?? new Set();
  map.set(key, values.add(value));
}

export function select(changes: readonly string[], tree: RepositoryTree): Selection {
  const readers = new Readers(tree);
  const reached = new Set(changes);
  let edge = [...reached];
  for (let step = 0; step < STEPS; step++) {
    const next: string[] = [];
    // The edge grows while it is walked: test support passes its readers on within the step.
    for (const file of edge) {
      if (isRunnableTest(file)) continue;
      for (const reader of readers.of(file)) {
        if (reached.has(reader)) continue;
        reached.add(reader);
        (isTestSide(reader) && !isRunnableTest(reader) ? edge : next).push(reader);
      }
    }
    edge = next;
  }
  const tracked = new Set(tree.files);
  const tests = [...new Set([...reached, ...WHOLE_TREE_TESTS])]
    .filter((file) => isRunnableTest(file) && tracked.has(file))
    .sort();
  return {
    tests,
    windows: changes.some((path) => CODE.test(path) && WINDOWS_CODE.test(path)),
    typecheck: !changes.every((path) => posix.extname(path) === '.md'),
  };
}

/**
 * Why a change can alter a result of the Windows jobs, or undefined when it cannot. A path it cannot
 * place counts as able to. Unlike the tests of a pull request nothing runs after this decision, so
 * the search has no step limit and follows folder words to code too.
 */
export function affectsWindows(
  changes: readonly string[],
  tree: RepositoryTree,
): string | undefined {
  if (changes.length === 0) return 'the change set is empty';
  // A comment that names a file does not read it. A line that starts with `*name` is code.
  const readers = new Readers(tree, (text) => text.replace(/^\s*(?:\/\/|\/\*|\*[\s/]).*$/gm, ''));
  for (const change of changes) {
    if (WINDOWS_CODE.test(change) || isBroad(change)) return change;
    if (packageOf(change) === undefined ? !isSearchedArea(change) : !isShippedProse(change))
      return change;
    const reached = new Set([change]);
    for (const file of reached) {
      // Nothing imports a test.
      if (isRunnableTest(file)) continue;
      for (const reader of readers.of(file, true)) {
        // The folders a broad file names are its rules, not what it reads.
        if (isBroad(reader) && !readers.of(file, false).has(reader)) continue;
        // Data counts where a Windows script reads it, code also where a package does.
        if (packageOf(reader) === undefined ? WINDOWS_CODE.test(reader) : CODE.test(change))
          return `${change}, read by ${reader}`;
        reached.add(reader);
      }
    }
  }
  return undefined;
}

/** The selected tests that also run on Windows: package tests. */
export function windowsTests(selection: Selection): string[] {
  return selection.windows ? selection.tests.filter((file) => PACKAGE_TEST.test(file)) : [];
}

function isPage(file: string): boolean {
  return file.endsWith('.md') || (file.startsWith('docs/') && !CODE.test(file));
}

// A group previously left to Linux can still have a package test naming a page.
// With a deleted page, let the group read the old tree before narrowing.
export function windowsPage(changes: readonly string[], tree: RepositoryTree): string | undefined {
  const pages = changes.filter(isPage);
  if (!pages.length) return undefined;
  const tests = windowsReaders(pages, tree);
  return !tests || [...tests].some((file) => !WHOLE_TREE_TESTS.includes(file))
    ? pages[0]
    : undefined;
}

function canMap(file: string): boolean {
  if (
    !QUOTED_PATH.test(file) ||
    isBroad(file) ||
    /^(?:scripts|\.github)\//.test(file) ||
    file.endsWith('.schema.json')
  )
    return false;
  if (isPage(file)) return true;
  return (
    /^packages\/[^/]+\/(?:src\/.+\.[jt]s|test\/.+\.(?:ts|txt))$/.test(file) &&
    !WINDOWS_CODE.test(file) &&
    !/^packages\/(?:keeper-|supervisor\/)/.test(file)
  );
}

// Follow test helpers and package exports to a fixed point, independently of
// the shorter search used for pull requests. A page may have no test reader.
export function windowsReaders(
  changes: readonly string[],
  tree: RepositoryTree,
): Set<string> | undefined {
  const tracked = new Set(tree.files);
  if (!changes.length || changes.some((file) => !tracked.has(file) || !canMap(file)))
    return undefined;
  const result = new Set(
    WHOLE_TREE_TESTS.filter((file) => PACKAGE_TEST.test(file) && tracked.has(file)),
  );
  const readers = new Readers(tree, undefined, true);
  for (const change of changes) {
    let mapped = false;
    const reached = new Set([change]);
    for (const file of reached) {
      if (PACKAGE_TEST.test(file)) {
        mapped = true;
        result.add(file);
      } else if (!isRunnableTest(file)) {
        for (const reader of readers.of(file)) reached.add(reader);
      }
    }
    if (!mapped && !isPage(change)) return undefined;
  }
  return result;
}
