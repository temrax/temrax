// Folders that a tool fills anew and hides with a `.gitignore` of its own, such as `.husky/_/` after `npm install`.
// `git status` does not show them, but a verification does, since only a rule of the project counts there.
// So `temrax init` adds the missing lines to the `.gitignore` of the project.
import { accessSync, constants, lstatSync, readFileSync, type Stats } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import type { Host } from './host.ts';
import { runGit } from './init-advice.ts';
import { existingLineEnding, type LineEnding } from './init-style.ts';

type Read = (path: string) => string | null;

/** The folder of a tool, with the file or the word by which a project plainly uses it. */
const TOOLS: readonly { folder: string; file?: RegExp; word?: RegExp }[] = [
  {
    folder: '.pytest_cache',
    file: /^(?:\.?pytest\.(?:ini|toml)|conftest\.py)$/u,
    word: /\bpytest\b/u,
  },
  { folder: '.hypothesis', word: /\bhypothesis\b/u },
  { folder: '.ruff_cache', file: /^\.?ruff\.toml$/u, word: /\bruff\b/u },
  { folder: '.mypy_cache', file: /^\.?mypy\.ini$/u, word: /\bmypy\b/u },
  { folder: '.venv', file: /^uv\.lock$/u },
];

/** Where a Python project names its tools. */
const NAMES_TOOLS =
  /(?:^|\/)(?:pyproject\.toml|setup\.(?:cfg|py)|tox\.ini|Pipfile|\.pre-commit-config\.yaml|[\w.-]*requirements[\w.-]*(?:\/[\w.-]+)?\.(?:txt|in))$/u;

/** Copies, samples and test data say nothing about the project itself. */
const FOREIGN =
  /(?:^|\/)(?:node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|templates?)\//u;

/** `husky`, `husky install` and either with a folder. Husky starts only where `.git` is, so the folder counts from there. */
const HUSKY_CALL =
  /(?:^|[\s;&|"'/])husky(?:\s+install)?(?:\s+(?!(?:install|uninstall|init|add|set)\b)([\w@./-]+))?\s*(?=$|[;&|"'])/u;

/** The hook folders of Husky in this repository, also before anything is installed. */
function huskyFolders(paths: readonly string[], read: Read): readonly string[] {
  const folders = new Set<string>();
  let installed = false;
  for (const path of paths) {
    if (posix.basename(path) !== 'package.json') continue;
    let manifest: { scripts?: unknown; dependencies?: unknown; devDependencies?: unknown } | null;
    try {
      manifest = JSON.parse(read(path) ?? 'null');
    } catch {
      continue;
    }
    if (typeof manifest !== 'object' || manifest === null) continue;
    installed ||= [manifest.dependencies, manifest.devDependencies].some(
      (list) => typeof list === 'object' && list !== null && 'husky' in list,
    );
    for (const script of Object.values(manifest.scripts ?? {})) {
      const call = typeof script === 'string' ? HUSKY_CALL.exec(script) : null;
      // A package below the root has to go up first.
      if (!call || (path !== 'package.json' && !/\bcd\s+\.\./u.test(script as string))) continue;
      const folder = posix.normalize(call[1] ?? '.husky').replace(/\/$/u, '');
      folders.add(folder);
    }
  }
  // Another script may start Husky, but its hooks are committed.
  if (installed)
    for (const path of paths) {
      const folder = posix.dirname(path);
      if (posix.basename(folder) === '.husky') folders.add(folder);
    }
  // Without a committed hook Git names the whole folder, and a line for that would hide every hook to come.
  return [...folders].filter((folder) => paths.some((path) => path.startsWith(`${folder}/`)));
}

/** A path as a line of the `.gitignore` in the root. */
const lineOf = (folder: string) =>
  folder.replace(/[\\*?[\]]/gu, '\\$&').replace(/^[#!]/u, '\\$&') + '/';

/**
 * Whether a rule that matches a file in the folder hides the folder itself. `.husky/_/*` hides only what lies in it,
 * and a verification still finds the folder.
 */
function hidesFolder(pattern: string, folder: string): boolean {
  const parts = pattern.replace(/^\/|\/$/gu, '').split('/');
  // `**` stands for any number of folders, at the end for at least one entry.
  const depth = parts.filter((part, at) => part !== '**' || at === parts.length - 1).length;
  return depth <= folder.split('/').length;
}

/** So many folders fit on one command line, also on Windows. */
const AT_ONCE = 100;

/** Those of the folders that no `.gitignore` of the project covers, whether they are there or not. */
function uncovered(host: Host, root: string, folders: readonly string[]): ReadonlySet<string> {
  if (folders.length > AT_ONCE)
    return new Set([
      ...uncovered(host, root, folders.slice(0, AT_ONCE)),
      ...uncovered(host, root, folders.slice(AT_ONCE)),
    ]);
  if (folders.length === 0) return new Set();
  // Git judges a missing folder by a file in it. The folder's own rule then answers for that file.
  const said = runGit(host, root, [
    '-c',
    'core.quotePath=false',
    'check-ignore',
    '--verbose',
    '--non-matching',
    '--',
    ...folders.map((folder) => `${folder}/x`),
  ]);
  const covered = (said ?? '').split('\n').flatMap((line) => {
    const match = /^(.+?):\d+:(.*)\t(.+)\/x$/u.exec(line);
    if (!match) return [];
    const [, source, pattern, folder] = match as unknown as readonly string[];
    const ofProject =
      !isAbsolute(source!) &&
      posix.basename(source!) === '.gitignore' &&
      !source!.startsWith(`${folder!}/`);
    const below = posix.relative(posix.dirname(source!), folder!);
    return ofProject && !pattern!.startsWith('!') && hidesFolder(pattern!, below) ? [folder!] : [];
  });
  return new Set(folders.filter((folder) => !covered.includes(folder)));
}

/** The lines that the project's `.gitignore` lacks for such folders: those that lie there and those to come. */
export function missingLines(
  host: Host,
  root: string,
  paths: readonly string[],
  read: Read,
): readonly string[] {
  // As a verification lists them. Without an answer this is no repository.
  const listed = runGit(host, root, [
    'ls-files',
    '-z',
    '--others',
    '--directory',
    '--exclude-per-directory=.gitignore',
  ]);
  if (listed === null) return [];
  const own = paths.filter((path) => !FOREIGN.test(path));
  /** Each folder with its line. A cache can lie in any folder of the project, the one of Husky in one place. */
  const lines = new Map(
    huskyFolders(own, read).map((folder) => [`${folder}/_`, lineOf(`${folder}/_`)]),
  );
  for (const path of own) {
    const words = NAMES_TOOLS.test(path) ? read(path) : null;
    for (const { folder, file, word } of TOOLS)
      if (file?.test(posix.basename(path)) || (words !== null && word?.test(words)))
        lines.set(posix.join(posix.dirname(path), folder), lineOf(folder));
  }
  for (const entry of listed.split('\0')) {
    const folder = entry.endsWith('/') ? entry.slice(0, -1) : '';
    const name = posix.basename(folder);
    if (TOOLS.some((tool) => tool.folder === name)) lines.set(folder, lineOf(name));
    else if (name === '_' && lstatSync(join(root, folder, 'husky.sh'), { throwIfNoEntry: false }))
      lines.set(folder, lineOf(folder));
  }
  const missing = [...uncovered(host, root, [...lines.keys()])].map((folder) => lines.get(folder)!);
  // A line that would cover a tracked file is the project's own decision.
  return [...new Set(missing)]
    .filter(
      (line) =>
        runGit(host, root, ['ls-files', '--cached', '--ignored', `--exclude=${line}`]) === '',
    )
    .sort();
}

const GITIGNORE = '.gitignore';

export interface IgnoreChange {
  readonly name: string;
  readonly file: string;
  readonly previous: string | undefined;
  readonly stat: Stats | undefined;
  readonly write: string;
  readonly whole: false;
}

/** The change that appends the lines, or the reason why somebody has to add them by hand. */
export function ignoreChange(
  root: string,
  lines: readonly string[],
  eol: LineEnding,
  uncommitted: boolean,
): IgnoreChange | string {
  const file = join(root, GITIGNORE);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return 'it is a link, and Git reads no rules through one';
  if (stat && (!stat.isFile() || stat.nlink !== 1)) return 'it is no ordinary file';
  if (uncommitted) return 'it has uncommitted changes';
  let previous: string | undefined;
  if (stat) {
    try {
      accessSync(file, constants.R_OK | constants.W_OK);
      previous = readFileSync(file, 'utf8');
    } catch {
      return 'it cannot be written';
    }
    // An older PowerShell writes UTF-16, which Git does not read.
    if (previous.includes('\0')) return 'Git cannot read its encoding';
  }
  const end = existingLineEnding(previous ?? '', eol);
  const gap = previous === undefined || previous === '' || previous.endsWith('\n') ? '' : end;
  const write = gap + lines.map((line) => line + end).join('');
  return { name: GITIGNORE, file, previous, stat, write, whole: false };
}

/** What setup says about the lines. `reason` is there when it has not written them. */
export function ignoreNote(lines: readonly string[], reason: string | null): string {
  const named = lines.join(', ');
  const why =
    'A tool fills such a folder anew and hides it from git status, but a verification counts only what a .gitignore of the project ignores.';
  return reason === null
    ? `Temrax added to ${GITIGNORE}: ${named}. ${why}`
    : `Temrax left ${GITIGNORE} as it is, because ${reason}. Add there and commit: ${named}. ${why}`;
}
