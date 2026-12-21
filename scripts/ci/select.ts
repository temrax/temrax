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
// Windows. The package tests run on Linux. A change to code for Windows also runs its selected
// package tests and the supervision proof there, since those cases skip on Linux.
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
const SCRIPT = /\.[cm]?[jt]s$/;
const WINDOWS_CODE =
  /^packages\/.*(?:windows|win32)|^scripts\/(?:ci\/)?(?:windows-|keeper-runtime)/;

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

  constructor(tree: RepositoryTree) {
    const imports = packageImports(tree);
    for (const file of tree.files) {
      if (!SCRIPT.test(file)) continue;
      const text = tree.read(file);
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

  of(path: string): Set<string> {
    const readers = new Set(this.exact.get(path));
    if (!CODE.test(path))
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

/** The selected tests that also run on Windows: package tests. */
export function windowsTests(selection: Selection): string[] {
  return selection.windows ? selection.tests.filter((file) => PACKAGE_TEST.test(file)) : [];
}
