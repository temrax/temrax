// The tests a ready pull request runs: the changed ones and what reads the changed files directly.
//
// This selection is feedback, not the decision. The merge group runs the full suite on the content
// that lands, so a test left out here still stops the change there. It therefore stays small and
// needs no list of exceptions.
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
// Windows in the merge group (windowsChoice). The full Windows suite and the proof run where the
// change can alter their result: a broad input, a change in a package other than its shipped prose,
// a path of no known area, code outside the packages that a package or a Windows script reads, and
// data that a Windows script reads, through any number of files. Data that only package tests read
// is left to Linux, which reads the same bytes and runs its full suite in every group.
//
// Two changes cannot alter the result of a test that does not read them, so they run less:
//   - The measured times (TIMES_FILE) only deal the tests into parts. They start no Windows job,
//     as long as no package and no Windows script names them.
//   - The test side of a package (`packages/<name>/test/`) is read by tests alone. Windows runs the
//     changed tests and every package test that reads a changed file, through any number of files,
//     and the package tests that read the whole tree, and no proof. A test-side file that no
//     package test names, or that a product file or a Windows script reads, keeps the full suite:
//     there the search cannot say who is affected. That holds for a removed file as well, and a
//     manifest, a compiler configuration or a dot file there always keeps the full suite. Beside
//     such a change, a path that starts no Windows job on its own adds the tests that read it.
// Every other change keeps the full suite; the plan names the tests it reaches, which is a
// measurement and leaves nothing out.
//
// The type check is left out only when every changed path is Markdown, which the compiler does not
// read.
//
// Threat model: the change set and the tree come from Git in the plan job, at the commit under
// test. They are read as data. The plan refuses a change set it cannot read.
import { posix } from 'node:path';

import { PACKAGE_TEST, TIMES_FILE, isRunnableTest } from './test-parts.ts';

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

function isTestSide(path: string): boolean {
  return path.startsWith('test/') || path.includes('/test/');
}

function packageOf(path: string): string | undefined {
  return /^packages\/([^/]+)\//.exec(path)?.[1];
}

/** The path-like words of a text, and the paths its quoted parts in a row join to. */
function pathWordsOf(text: string): string[] {
  const words = [...text.matchAll(PATH_WORDS)].map(([word]) => word);
  for (const [run] of text.matchAll(QUOTED_RUN)) {
    const parts = [...run.matchAll(QUOTED)].map((match) => match[2] ?? '');
    if (parts.every((part) => PATH_PART.test(part))) words.push(parts.join('/'));
  }
  return words;
}

/**
 * The repository paths a file names. Relative words count everywhere. Bare words name paths from
 * the root in a file outside the packages and in a package test that reaches the root, and paths
 * of its own package in every package test. Product code reads the files of the project it is
 * given, so its bare words name nothing here.
 */
export function referencesOf(file: string, text: string): Reference[] {
  const here = posix.dirname(file);
  const ownPackage = packageOf(file);
  const words = pathWordsOf(text).map((word) => {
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
    if (fromRoot) add(bare, folder);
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

  constructor(tree: RepositoryTree, prepare = (text: string) => text) {
    const imports = packageImports(tree);
    for (const file of tree.files) {
      if (!CODE.test(file)) continue;
      const text = prepare(tree.read(file));
      for (const { path, folder } of referencesOf(file, text)) {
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

/** The folders a broad file names are its rules, not what it reads. */
function namedByRuleOnly(readers: Readers, file: string, reader: string): boolean {
  return isBroad(reader) && !readers.of(file, false).has(reader);
}

/** The readers of the merge group decisions: a comment that names a file does not read it. */
function groupReaders(tree: RepositoryTree): Readers {
  // A line that starts with `*name` is code.
  return new Readers(tree, (text) => text.replace(/^\s*(?:\/\/|\/\*|\*[\s/]).*$/gm, ''));
}

/**
 * Why a change can alter a result of the Windows jobs, or undefined when it cannot. A path it cannot
 * place counts as able to. Unlike the tests of a pull request nothing runs after this decision, so
 * the search has no step limit and follows folder words to code too.
 */
export function affectsWindows(
  changes: readonly string[],
  tree: RepositoryTree,
  readers: Readers = groupReaders(tree),
): string | undefined {
  if (changes.length === 0) return 'the change set is empty';
  for (const change of changes) {
    if (WINDOWS_CODE.test(change) || isBroad(change)) return change;
    if (packageOf(change) === undefined ? !isSearchedArea(change) : !isShippedProse(change))
      return change;
    const reached = new Set([change]);
    for (const file of reached) {
      // Nothing imports a test.
      if (isRunnableTest(file)) continue;
      for (const reader of readers.of(file, true)) {
        if (namedByRuleOnly(readers, file, reader)) continue;
        // Data counts where a Windows script reads it, code also where a package does.
        if (packageOf(reader) === undefined ? WINDOWS_CODE.test(reader) : CODE.test(change))
          return `${change}, read by ${reader}`;
        reached.add(reader);
      }
    }
  }
  return undefined;
}

const TIMES_FILES: ReadonlySet<string> = new Set(Object.values(TIMES_FILE));
const TEST_SIDE = /^packages\/[^/]+\/test\//;

/** What a merge group runs on Windows. */
export type WindowsChoice =
  | { readonly kind: 'none'; readonly why: string }
  /** The whole suite and the proof. `reach` is what the search finds, for the record only. */
  | { readonly kind: 'full'; readonly why: string; readonly reach: readonly string[] | null }
  /** These package tests alone, without the proof: nothing else reads what changed. */
  | { readonly kind: 'tests'; readonly why: string; readonly tests: readonly string[] };

/** The package tests that read the given files, through any number of files that are not tests. */
function reachedTests(files: readonly string[], tree: RepositoryTree, readers: Readers): string[] {
  const reached = new Set(files);
  for (const file of reached) {
    // Nothing imports a test.
    if (isRunnableTest(file)) continue;
    for (const reader of readers.of(file, true))
      if (!namedByRuleOnly(readers, file, reader)) reached.add(reader);
  }
  const tracked = new Set(tree.files);
  return [...reached].filter((file) => PACKAGE_TEST.test(file) && tracked.has(file)).sort();
}

/**
 * Why the tests that read the changed test-side files are not all a Windows run owes, or undefined
 * when they are. Any doubt is a reason, and a reason gives the full suite.
 */
function testSideDoubt(
  changes: readonly string[],
  tree: RepositoryTree,
  readers: Readers,
): string | undefined {
  const tracked = new Set(tree.files);
  for (const change of changes) {
    // A manifest, a compiler configuration and a dot file act on the files around them by where
    // they lie, not by who names them.
    if (isBroad(change) || /(?:^|\/)\.[^/]*(?:\/|$)/.test(change)) return change;
    // A changed test that still exists runs itself. A removed path is judged like any other: who
    // still names it is affected, and where no package test does, the search cannot say what the
    // removal took along.
    if (tracked.has(change) && isRunnableTest(change)) continue;
    const reached = new Set([change]);
    let named = false;
    for (const file of reached) {
      if (isRunnableTest(file)) continue;
      for (const reader of readers.of(file, true)) {
        if (namedByRuleOnly(readers, file, reader)) continue;
        if (packageOf(reader) === undefined) {
          if (WINDOWS_CODE.test(reader)) return `${change}, read by ${reader}`;
        } else if (!TEST_SIDE.test(reader)) return `${change}, read by ${reader}`;
        if (PACKAGE_TEST.test(reader)) named = true;
        reached.add(reader);
      }
    }
    if (!named)
      return `${change}, ${tracked.has(change) ? 'which' : 'removed, which'} no package test names`;
  }
  return undefined;
}

/**
 * What a merge group runs on Windows for its change set. The full suite is the answer wherever
 * affectsWindows gives a reason; the two narrower answers are in the head of this file.
 */
export function windowsChoice(changes: readonly string[], tree: RepositoryTree): WindowsChoice {
  if (changes.length === 0) return { kind: 'full', why: 'the change set is empty', reach: null };
  const weighed = changes.filter((change) => !TIMES_FILES.has(change));
  const readers = groupReaders(tree);
  const full = (why: string): WindowsChoice => ({
    kind: 'full',
    why,
    reach: reachedTests(weighed, tree, readers),
  });
  // The times count as dealing only while the planner alone names them: a package or a Windows
  // script that names one reads it for something else.
  for (const times of changes.filter((change) => TIMES_FILES.has(change)))
    for (const reader of readers.of(times, false))
      if (packageOf(reader) !== undefined || WINDOWS_CODE.test(reader))
        return full(`${times}, read by ${reader}`);
  if (weighed.length === 0)
    return { kind: 'none', why: 'only the measured test times changed, which run no test' };
  const testSide = weighed.filter((change) => TEST_SIDE.test(change));
  const others = weighed.filter((change) => !TEST_SIDE.test(change));
  const reason = others.length === 0 ? undefined : affectsWindows(others, tree, readers);
  if (reason !== undefined) return full(reason);
  if (testSide.length === 0)
    return { kind: 'none', why: 'no changed path can alter a Windows result' };
  const doubt = testSideDoubt(testSide, tree, readers);
  if (doubt !== undefined) return full(doubt);
  // The other changed paths start no Windows job on their own, but a selection runs their
  // readers too: every package test that reads a changed file.
  const reached = reachedTests(weighed, tree, readers);
  // A test that reads every tracked file reads the changed ones too.
  const tracked = new Set(tree.files);
  const wholeTree = WHOLE_TREE_TESTS.filter((file) => PACKAGE_TEST.test(file) && tracked.has(file));
  const tests = reached.length === 0 ? [] : [...new Set([...reached, ...wholeTree])].sort();
  return tests.length === 0
    ? full('the change of the test side reaches no test')
    : { kind: 'tests', why: 'only the test side of the packages changed', tests };
}

/** The selected tests that also run on Windows: package tests. */
export function windowsTests(selection: Selection): string[] {
  return selection.windows ? selection.tests.filter((file) => PACKAGE_TEST.test(file)) : [];
}
