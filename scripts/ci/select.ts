// The selector of `plan`: which obligations a change set owes, and which Linux test files run.
//
// It starts from proven exceptions and clear job boundaries, not from a per-package graph. Each
// changed path is classified, first match wins:
//
//   1. Broad inputs (any package.json, the lock file, the workspace file, any tsconfig, the build
//      scripts, ci.yml, scripts/ci/**, the hooks, .gitattributes): the full set.
//   2. Shipped prose of a package (a Markdown file in a package's own folder): like 5, plus the
//      packaging check.
//   3. Any other path in a package (product code, its tests, fixtures and test support): the whole
//      Linux suite, Windows, windows-proof and the Python integration (every package is a
//      prerequisite of the CLI that runs the synthetic suite); the Docker integration only for the
//      Docker provider, its prerequisites and its callers.
//   4. A path outside the packages in a known area (docs, scripts, root tests, .github, agent
//      settings, the root files named below): the tests that read it, found by search; see below.
//   5. Anything else: unknown, so the full set. An unknown, unreadable or empty change set too.
//
// The search. The candidates are the test-side files (root tests, every test folder) and the
// repository scripts outside the broad ones. A candidate reads a path when a path-like word of its
// text names it: relative to the candidate's folder (`../docs/glossary.md`), relative to the
// repository root (`docs/architecture/README.md`, `CHANGELOG.md`), or inside the candidate's
// package; quoted parts in a row (`join(root, '.claude', 'settings.json')`) are joined to one path;
// a word naming a folder (`docs/architecture/`) reads everything below it. Tests that read the
// repository as a whole (every tracked file, every source module) are rows of their own and run for
// every change of the kind they read. Product code of the packages is not searched: it reads the
// files of the project it is given, not of this repository, and any change to it is case 3 anyway.
// Broad files are not searched either: what they read has a row of its own (LICENSE and NOTICE:
// the packaging check; the job inputs below).
//
// From a changed data file (not code by its extension), the search follows the test-side files
// that read it, and the test-side files that read those, and selects the runnable tests among them
// for Linux only: unchanged code reading new data on Linux reads the same bytes on Windows. A
// script that reads it counts as changed code. From changed code (a script, a root or script test),
// the search follows every candidate that reads it; if that reaches a package, the full set runs,
// otherwise the runnable tests found and the jobs whose inputs were reached.
//
// The executable contracts of documents and the packaging check are rows of their own, whatever
// the search finds. Missing pieces close the path: an explicit test that does not exist selects the
// whole Linux suite.
//
// The type check. `static` checks the format of every change. It leaves out the full type check
// only when every changed path is Markdown outside the broad inputs: the TypeScript compiler reads
// no Markdown, so prose cannot change a type. Every other change, settings and JSON files included,
// keeps it.
//
// Threat model: the change set and the tree come from Git in the plan job, at the commit under
// test; they are read as data, and anything unknown runs broad. The rules themselves come from
// that commit, as every workflow of a pull request does, and changing them is a broad input.
import { stripTypeScriptTypes } from 'node:module';
import { posix } from 'node:path';

import { OBLIGATIONS, isContractTestPath, type Obligation } from './gate.ts';
import { isRunnableTest } from './test-parts.ts';

export { isRunnableTest };

/** The repository at the commit of the run. */
export interface RepositoryTree {
  /** Every tracked file, repository-relative with `/`. */
  readonly files: readonly string[];
  /** The text of a tracked file. */
  read(path: string): string;
}

export interface Selection {
  readonly jobs: Readonly<Record<Obligation, boolean>>;
  /** The Linux test files `test-part` runs; null for the whole suite. */
  readonly linuxTests: readonly string[] | null;
  /** Whether `static` runs the full type check. */
  readonly typecheck: boolean;
  readonly reasons: readonly string[];
}

const PREFLIGHT: readonly Obligation[] = ['static', 'secrets'];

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

/** The test files that hold an executable contract of a document. */
export const DOCUMENT_CONTRACTS: readonly { readonly paths: string; readonly tests: string[] }[] = [
  {
    paths: 'docs/architecture/',
    tests: ['test/architecture-register.test.mjs', 'test/requirements-register.test.mjs'],
  },
  { paths: 'docs/glossary.md', tests: ['test/glossary.test.mjs'] },
  { paths: 'docs/requirements/', tests: ['test/requirements-register.test.mjs'] },
  { paths: 'packages/router/README.md', tests: ['packages/router/test/readme-example.test.ts'] },
];

/** The packaging check: what packs, installs and lists the shipped files of the packages. */
export const PACKAGING_TESTS = [
  'packages/core/test/packed.test.ts',
  'scripts/test/release.test.ts',
  'test/config-packed-install.test.mjs',
  'test/packed-install.test.mjs',
];
const SHIPPED_ROOT_FILES = new Set(['LICENSE', 'NOTICE']);

const KEEPER = 'scripts/keeper-runtime.ts';

/** Files outside the packages that a job of ci.yml runs directly. */
export const JOB_INPUTS: readonly { readonly paths: string; readonly jobs: Obligation[] }[] = [
  { paths: 'scripts/release.ts', jobs: ['static'] },
  { paths: '.github/python/requirements.txt', jobs: ['synthetic-suite'] },
  { paths: KEEPER, jobs: ['windows-test-part', 'windows-proof'] },
  { paths: 'scripts/windows-proof/', jobs: ['windows-proof'] },
];

/**
 * Tests that read the repository as a whole rather than named paths: each runs for every change of
 * the kind it reads. The selector test finds every test-side file that reaches the root and lists
 * folders or tracked files, and holds it to this list or to a named exception.
 */
export const REPOSITORY_READERS: readonly {
  readonly test: string;
  readonly reads: 'every file' | 'code';
}[] = [
  // Every tracked file through the router's fixed secret recognizers.
  { test: 'packages/router/test/own-view.test.ts', reads: 'every file' },
  // A new tracked path can change the instructions read at session start.
  { test: 'test/workspace-inputs.test.mjs', reads: 'every file' },
  // Every source module below a test folder: no support module registers tests.
  { test: 'test/support-modules.test.mjs', reads: 'code' },
  // The selector's guards over the real tree: a new reader changes what a path selects.
  { test: 'scripts/test/ci-select.test.ts', reads: 'code' },
];

/**
 * The packages the Docker integration depends on: the provider (resources), its prerequisites,
 * the packages its tests import, and its callers.
 */
export const DOCKER_PACKAGES = [
  'bench',
  'cli',
  'core',
  'keeper-win32-x64',
  'resources',
  'schema',
  'supervisor',
];

const CODE_EXTENSIONS = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.cs',
  '.c',
  '.h',
  '.sh',
  '.ps1',
  '.cmd',
  '.bat',
]);

const REASON_LINES = 40;

/** Whether a path is in a folder (`a/`) or is the path itself. */
function isUnder(path: string, paths: string): boolean {
  return paths.endsWith('/') ? path.startsWith(paths) : path === paths;
}

export function isBroad(path: string): boolean {
  const name = posix.basename(path);
  return (
    name === 'package.json' ||
    /^tsconfig.*\.json$/.test(name) ||
    BROAD_FILES.has(path) ||
    BROAD_FOLDERS.some((folder) => path.startsWith(folder))
  );
}

function isTestSide(path: string): boolean {
  return path.startsWith('test/') || path.includes('/test/');
}

function isCode(path: string): boolean {
  return CODE_EXTENSIONS.has(posix.extname(path));
}

/** The package folder name of a path in `packages/`, or undefined. */
function packageOf(path: string): string | undefined {
  return /^packages\/([^/]+)\//.exec(path)?.[1];
}

function isShippedProse(path: string): boolean {
  return /^packages\/[^/]+\/[^/]+\.md$/.test(path);
}

function isSearchedArea(path: string): boolean {
  return (
    SEARCHED_ROOT_FILES.has(path) || SEARCHED_FOLDERS.some((folder) => path.startsWith(folder))
  );
}

// ---- The search ------------------------------------------------------------------------------

/** A path a candidate names; a folder reads everything below it. */
interface Reference {
  readonly path: string;
  readonly folder: boolean;
}

const PATH_WORDS = /[\w.@+-]*\/[\w.@+/-]*|[\w.@+-]*\.[\w.@+-]*[\w@+-]/g;
/** Quoted strings in a row, separated by commas: the parts of a path given to `join`. */
const QUOTED_RUN = /(?:(['"`])[^'"`\n]*\1\s*,\s*)+(['"`])[^'"`\n]*\2/g;
const QUOTED = /(['"`])([^'"`\n]*)\1/g;
const PATH_PART = /^[\w.@+/-]+$/;

/** The path-like words of a text, and the paths its quoted parts in a row join to. */
function pathWordsOf(text: string): string[] {
  const words = [...text.matchAll(PATH_WORDS)].map(([word]) => word);
  for (const [run] of text.matchAll(QUOTED_RUN)) {
    const parts = [...run.matchAll(QUOTED)].map((match) => match[2] ?? '');
    if (parts.every((part) => PATH_PART.test(part))) words.push(parts.join('/'));
  }
  return words;
}

/** A path-like word: whether it is relative to its file, the path it names, and a folder mark. */
function wordsOf(text: string): { relative: boolean; path: string; folder: boolean }[] {
  const words = [];
  for (const word of pathWordsOf(text)) {
    const trimmed = word.replace(/\.+$/, '');
    const path = trimmed.replace(/\/+$/, '');
    if (path !== '' && path !== '.' && path !== '..')
      words.push({ relative: /^\.\.?\//.test(path), path, folder: trimmed.endsWith('/') });
    else if (path === '..' || path === '.') words.push({ relative: true, path, folder: true });
  }
  return words;
}

/**
 * The repository paths the path-like words of a file's text may name. A file outside the packages
 * works on the repository, so its bare words name paths from the root. A file in a package works on
 * projects of its own (`docs/` in a test is usually a folder of an invented project); its bare words
 * name paths of its package, and paths from the root only when the file reaches the root: a relative
 * word to it, or the working folder, which is the root when the suite runs.
 */
export function referencesOf(file: string, text: string): Reference[] {
  const references: Reference[] = [];
  const ownPackage = packageOf(file);
  const words = wordsOf(text);
  const resolve = (path: string) => posix.normalize(posix.join(posix.dirname(file), path));
  const fromRoot = reachesRoot(file, text);
  const add = (path: string, folder: boolean) => {
    if (path !== '' && path !== '.' && !path.startsWith('..'))
      references.push({ path, folder: folder || path.includes('/') });
  };
  for (const word of words) {
    if (word.relative) add(resolve(word.path), word.folder);
    const bare = word.path.replace(/^(?:\.\.?\/)+/, '').replace(/^\/+/, '');
    if (fromRoot) add(bare, word.folder);
    if (ownPackage !== undefined) add(`packages/${ownPackage}/${bare}`, word.folder);
  }
  return references;
}

/**
 * Whether a file reaches the repository root: every file outside the packages; a package file
 * through a relative word to the root, or through the working folder (the root when the suite runs).
 */
export function reachesRoot(file: string, text: string): boolean {
  if (packageOf(file) === undefined || text.includes('process.cwd()')) return true;
  return wordsOf(text).some(
    (word) => word.relative && posix.normalize(posix.join(posix.dirname(file), word.path)) === '.',
  );
}

function names(reference: Reference, path: string): boolean {
  return reference.path === path || (reference.folder && path.startsWith(`${reference.path}/`));
}

/** Excluded readers: what they read has a row of its own. */
const UNSEARCHED_READERS = [
  'scripts/ci/',
  'scripts/build-package.ts',
  'scripts/built-package-hooks.ts',
];

/** Whether the search reads a file: test-side files, and the scripts and hooks outside the rows. */
function isCandidate(file: string): boolean {
  if (isTestSide(file)) return true;
  if (!file.startsWith('scripts/') && !file.startsWith('.githooks/')) return false;
  return !UNSEARCHED_READERS.some((paths) => isUnder(file, paths));
}

/** A pattern such as /\bsecrets\./ ends in an escaped dot and delimiter, not a folder word. */
const WORD_DOT_PATTERN = /\/\\b\w+\\\.\//g;

// Consume quoted strings whole. At a template or a possible regular expression keep the
// rest verbatim: mistaking literal text for a comment could hide a real input.
const STRING_OR_COMMENT =
  /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\/\/[^\r\n\u2028\u2029]*|\/\*.*?\*\/|[`/]/gsu;

function withoutKnownComments(code: string): string {
  let start = 0;
  let result = '';
  for (const { 0: token, index } of code.matchAll(STRING_OR_COMMENT)) {
    if (token.length === 1) break;
    if (!token.startsWith('/')) continue;
    result += code.slice(start, index) + ' ';
    start = index + token.length;
  }
  return result + code.slice(start);
}

function runtimeReferences(file: string, text: string): Reference[] | undefined {
  if (!/\.[cm]?[jt]s$/.test(file)) return undefined;
  let code: string;
  try {
    // Both supported Node lines can strip types. Node 26 no longer offers transform mode.
    code = stripTypeScriptTypes(text);
  } catch {
    return undefined;
  }
  return referencesOf(file, withoutKnownComments(code).replace(WORD_DOT_PATTERN, ' '));
}

/** Who reads what: the candidates of the search with the paths they name. */
class ReaderIndex {
  private readonly candidates: {
    readonly file: string;
    readonly text: string;
    readonly references: Reference[];
  }[];

  constructor(tree: RepositoryTree) {
    this.candidates = tree.files.filter(isCandidate).map((file) => {
      const text = tree.read(file);
      return { file, text, references: referencesOf(file, text) };
    });
  }

  /** Walk from the installer to its inputs. Only the Windows package matrix uses this check. */
  keeperMayRead(changes: readonly string[]): boolean {
    const inputs = new Set([KEEPER]);
    for (const file of inputs) {
      if (changes.includes(file)) return true;
      const source = this.candidates.find((candidate) => candidate.file === file);
      if (source === undefined) return true;
      const references = runtimeReferences(file, source.text);
      if (references === undefined) return true;
      const reads = (path: string) => references.some((reference) => names(reference, path));
      if (changes.some(reads)) return true;
      for (const candidate of this.candidates)
        if (reads(candidate.file)) inputs.add(candidate.file);
    }
    return false;
  }

  /** The candidates that name a path; through a folder word too, unless only exactly. */
  readersOf(path: string, exactly = false): string[] {
    return this.candidates
      .filter(
        ({ file, references }) =>
          file !== path &&
          references.some((reference) =>
            exactly ? reference.path === path : names(reference, path),
          ),
      )
      .map(({ file }) => file);
  }
}

/**
 * Every file reached from the start by following readers, optionally test-side ones only. A test
 * file is read on only by name: a folder word such as `test/` names test patterns, not imports.
 */
function reach(start: string, index: ReaderIndex, testSideOnly: boolean): Set<string> {
  const reached = new Set([start]);
  const queue = [start];
  for (let next = queue.shift(); next !== undefined; next = queue.shift())
    for (const reader of index.readersOf(next, next !== start && isRunnableTest(next))) {
      if (reached.has(reader) || (testSideOnly && !isTestSide(reader))) continue;
      reached.add(reader);
      queue.push(reader);
    }
  return reached;
}

// ---- What one path owes ------------------------------------------------------------------------

interface Need {
  readonly jobs: Set<Obligation>;
  wholeLinuxSuite: boolean;
  readonly linuxTests: Set<string>;
  readonly reasons: string[];
}

function emptyNeed(): Need {
  return { jobs: new Set(PREFLIGHT), wholeLinuxSuite: false, linuxTests: new Set(), reasons: [] };
}

function addFullSet(need: Need, reason: string): void {
  for (const name of OBLIGATIONS) need.jobs.add(name);
  need.wholeLinuxSuite = true;
  need.reasons.push(reason);
}

function addTests(need: Need, tests: Iterable<string>): void {
  for (const test of tests) if (isRunnableTest(test)) need.linuxTests.add(test);
}

function addJobInputs(need: Need, paths: Iterable<string>): void {
  for (const path of paths)
    for (const row of JOB_INPUTS)
      if (isUnder(path, row.paths)) for (const job of row.jobs) need.jobs.add(job);
}

function addExplicitTests(need: Need, path: string): void {
  for (const row of DOCUMENT_CONTRACTS) if (isUnder(path, row.paths)) addTests(need, row.tests);
  if (isShippedProse(path) || SHIPPED_ROOT_FILES.has(path)) addTests(need, PACKAGING_TESTS);
  for (const row of REPOSITORY_READERS)
    if (row.reads === 'every file' || isCode(path)) addTests(need, [row.test]);
}

function addProductChange(need: Need, path: string, name: string): void {
  for (const job of OBLIGATIONS) if (job !== 'resources-docker') need.jobs.add(job);
  need.wholeLinuxSuite = true;
  const docker =
    DOCKER_PACKAGES.includes(name) || path === 'packages/bench/test/resources-docker.test.ts';
  if (docker) need.jobs.add('resources-docker');
  need.reasons.push(`${path}: package ${name}: Linux, Windows, Python${docker ? ', Docker' : ''}`);
}

/** Follows changed code: readers anywhere; reaching a package means the full set. */
function addCodeChange(need: Need, path: string, index: ReaderIndex): void {
  const reached = reach(path, index, false);
  const inPackage = [...reached].find((file) => packageOf(file) !== undefined);
  if (inPackage !== undefined) {
    addFullSet(need, `${path}: code read by ${inPackage} in a package: the full set`);
    return;
  }
  addTests(need, reached);
  addJobInputs(need, reached);
  need.reasons.push(`${path}: code: ${describe(reached, need)}`);
}

/** Follows a changed data file: test-side readers for Linux; script readers as changed code. */
function addDataChange(need: Need, path: string, index: ReaderIndex): void {
  const readers = reach(path, index, true);
  addTests(need, readers);
  addJobInputs(need, [path]);
  for (const reader of index.readersOf(path))
    if (!isTestSide(reader)) addCodeChange(need, reader, index);
  need.reasons.push(`${path}: data: ${describe(readers, need)}`);
}

function describe(reached: Set<string>, need: Need): string {
  const tests = [...reached].filter(isRunnableTest);
  return tests.length === 0 && need.jobs.size === PREFLIGHT.length
    ? 'no test reads it'
    : `${tests.length} test file(s) read it`;
}

function needOf(path: string, index: ReaderIndex): Need {
  const need = emptyNeed();
  const name = packageOf(path);
  if (isBroad(path)) addFullSet(need, `${path}: broad input: the full set`);
  else if (isShippedProse(path) || (name === undefined && isSearchedArea(path))) {
    addExplicitTests(need, path);
    if (isCode(path)) addCodeChange(need, path, index);
    else addDataChange(need, path, index);
  } else if (name !== undefined) addProductChange(need, path, name);
  else addFullSet(need, `${path}: unknown path: the full set`);
  return need;
}

// ---- The selection ---------------------------------------------------------------------------

function fullSelection(reason: string): Selection {
  return {
    jobs: Object.fromEntries(OBLIGATIONS.map((name) => [name, true])) as Record<
      Obligation,
      boolean
    >,
    linuxTests: null,
    typecheck: true,
    reasons: [reason],
  };
}

/** Whether a changed path is prose the type check never reads: Markdown, not a broad input. */
export function isProse(path: string): boolean {
  return posix.extname(path) === '.md' && !isBroad(path);
}

/** The selection for a change set; `undefined` means it could not be read. */
export function select(changes: readonly string[] | undefined, tree: RepositoryTree): Selection {
  if (changes === undefined) return fullSelection('the change set is unreadable: the full set');
  if (changes.length === 0) return fullSelection('the change set is empty: the full set');
  let index: ReaderIndex;
  try {
    index = new ReaderIndex(tree);
  } catch (error) {
    return fullSelection(
      `the tree is unreadable (${error instanceof Error ? error.message : String(error)}): the full set`,
    );
  }
  const total = emptyNeed();
  for (const path of [...new Set(changes)].sort()) {
    const need = needOf(path, index);
    for (const job of need.jobs) total.jobs.add(job);
    total.wholeLinuxSuite ||= need.wholeLinuxSuite;
    for (const test of need.linuxTests) total.linuxTests.add(test);
    total.reasons.push(...need.reasons);
  }
  // Only a job input can request the matrix without also requesting the whole Linux suite.
  if (
    !total.wholeLinuxSuite &&
    total.jobs.has('windows-test-part') &&
    !index.keeperMayRead(changes)
  )
    total.jobs.delete('windows-test-part');
  const tracked = new Set(tree.files);
  const missing = [...total.linuxTests].find((test) => !tracked.has(test));
  const unnamed = [...total.linuxTests].find((test) => !isContractTestPath(test));
  if (missing !== undefined && !total.wholeLinuxSuite) {
    total.wholeLinuxSuite = true;
    total.reasons.push(`the selected test ${missing} does not exist: the whole Linux suite`);
  }
  if (unnamed !== undefined && !total.wholeLinuxSuite) {
    total.wholeLinuxSuite = true;
    total.reasons.push(`the selected test ${unnamed} has no plain name: the whole Linux suite`);
  }
  if (total.wholeLinuxSuite || total.linuxTests.size > 0) total.jobs.add('test-part');
  const typecheck = !changes.every(isProse);
  if (!typecheck)
    total.reasons.push('only Markdown changed: static checks the format, not the types');
  const reasons =
    total.reasons.length > REASON_LINES
      ? [
          ...total.reasons.slice(0, REASON_LINES),
          `… and ${total.reasons.length - REASON_LINES} more`,
        ]
      : total.reasons;
  return {
    jobs: Object.fromEntries(OBLIGATIONS.map((name) => [name, total.jobs.has(name)])) as Record<
      Obligation,
      boolean
    >,
    // Null when test-part does not run, or runs the whole suite.
    linuxTests:
      total.wholeLinuxSuite || total.linuxTests.size === 0 ? null : [...total.linuxTests].sort(),
    typecheck,
    reasons,
  };
}
