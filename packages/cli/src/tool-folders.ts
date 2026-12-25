// Folders that a tool fills anew and hides with a `.gitignore` of its own, such as `.husky/_/` after `npm install`.
// `git status` does not show them, but a verification does, since only a rule of the project counts there.
// So `temrax init` adds the missing lines to the `.gitignore` of the project.
import {
  accessSync,
  appendFileSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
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
  return [...folders].filter((folder) => !isAbsolute(folder) && !/^\.{1,2}(?:\/|$)/u.test(folder));
}

/** A path as a line of the `.gitignore` in the root. */
const lineOf = (folder: string) =>
  folder.replace(/[\\*?[\]]/gu, '\\$&').replace(/^[#!]/u, '\\$&') + '/';

const GITIGNORE = '.gitignore';
/** As a verification lists what lies beside the commit. */
const BESIDE = [
  'ls-files',
  '-z',
  '--others',
  '--directory',
  `--exclude-per-directory=${GITIGNORE}`,
];

/** Each folder that a tool of the project fills, there already or still to come, with its line. */
function foldersOf(host: Host, root: string, paths: readonly string[], read: Read) {
  const own = paths.filter((path) => !FOREIGN.test(path));
  const lines = new Map<string, string>();
  for (const hooks of huskyFolders(own, read)) lines.set(`${hooks}/_`, lineOf(`${hooks}/_`));
  // A cache can lie in any folder of the project, so its line names no place.
  for (const path of own) {
    const words = NAMES_TOOLS.test(path) ? read(path) : null;
    for (const { folder, file, word } of TOOLS)
      if (file?.test(posix.basename(path)) || (words !== null && word?.test(words)))
        lines.set(posix.join(posix.dirname(path), folder), lineOf(folder));
  }
  for (const entry of (runGit(host, root, BESIDE) ?? '').split('\0')) {
    const folder = entry.endsWith('/') ? entry.slice(0, -1) : '';
    const name = posix.basename(folder);
    if (TOOLS.some((tool) => tool.folder === name)) lines.set(folder, lineOf(name));
    else if (name === '_' && isFile(join(root, folder, 'husky.sh')))
      lines.set(folder, lineOf(folder));
  }
  return lines;
}

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Lays what each tool will leave into `trial`, with the ignore files of the project on the way there. */
function lay(root: string, trial: string, folders: Iterable<string>): void {
  for (const folder of folders) {
    mkdirSync(join(trial, folder), { recursive: true });
    writeFileSync(join(trial, folder, GITIGNORE), '*\n');
    for (let at = folder; at !== '.';) {
      at = posix.dirname(at);
      const [from, to] = [join(root, at, GITIGNORE), join(trial, at, GITIGNORE)];
      // Written anew, since a copy would take the rights of the file along.
      if (isFile(from) && !isFile(to)) writeFileSync(to, readFileSync(from));
    }
  }
}

export interface ToolFolders {
  /** The lines that the `.gitignore` in the root lacks. */
  readonly lines: readonly string[];
  /** Where a verification stops also with these lines, and why. */
  readonly open: readonly { readonly folder: string; readonly reason: string }[];
}

/**
 * The lines for the folders of the project's tools. Git judges them itself, in a folder of our own with the index of the
 * project: its rules are too many to reckon here, and a tool may not have run yet.
 */
export function toolFolders(
  host: Host,
  root: string,
  paths: readonly string[],
  read: Read,
): ToolFolders {
  const gitDir = runGit(host, root, ['rev-parse', '--absolute-git-dir'])?.trim();
  const lineAt = gitDir === undefined ? new Map() : foldersOf(host, root, paths, read);
  if (lineAt.size === 0) return { lines: [], open: [] };
  const trial = mkdtempSync(join(tmpdir(), 'temrax-init-'));
  try {
    lay(root, trial, lineAt.keys());
    const git = (...args: string[]) =>
      runGit(host, trial, [
        ...['-c', 'core.longpaths=true', '-c', 'core.quotePath=false'],
        ...[`--git-dir=${gitDir}`, `--work-tree=${trial}`],
        ...args,
      ]) ?? '';
    /** The rule of the project for the folder itself. */
    const ruleOf = (folder: string) => {
      const said = /^(.+?):\d+:(.*)\t/u.exec(
        git('check-ignore', '--verbose', '--non-matching', '--', folder),
      );
      const [, source, pattern] = said ?? [];
      return source === undefined || isAbsolute(source) || posix.basename(source) !== GITIGNORE
        ? null
        : { source, again: pattern!.startsWith('!') };
    };
    /** At which entry a verification stops because of each folder. */
    const stops = () => {
      const entries = git(...BESIDE)
        .split('\0')
        .filter((entry) => entry.endsWith('/'));
      return new Map(
        [...lineAt.keys()].flatMap((folder) => {
          const entry = entries.find((one) => `${folder}/`.startsWith(one));
          return entry === undefined ? [] : [[folder, entry] as const];
        }),
      );
    };
    /** Git may list a folder above, which holds nothing tracked. The line then helps as soon as it does. */
    const lacking = (at: ReadonlyMap<string, string>) =>
      [...at].flatMap(([folder, entry]) => {
        const rule = entry === `${folder}/` ? null : ruleOf(folder);
        return rule !== null && !rule.again ? [] : [folder];
      });
    const before = lacking(stops());
    // A line that would cover a tracked file is the project's own decision.
    const wanted = [...new Set(before.map((folder) => lineAt.get(folder)!))].filter(
      (line) =>
        runGit(host, root, ['ls-files', '--cached', '--ignored', `--exclude=${line}`]) === '',
    );
    const rules = join(trial, GITIGNORE);
    if (wanted.length > 0) appendFileSync(rules, `\n${wanted.join('\n')}\n`);
    const after = stops();
    const left = new Set(lacking(after));
    const helped = before
      .filter((folder) => !left.has(folder))
      .map((folder) => lineAt.get(folder)!);
    return {
      lines: wanted.filter((line) => helped.includes(line)).sort(),
      open: [...after].map(([folder, entry]) => {
        if (entry !== `${folder}/`)
          return {
            folder: entry,
            reason: 'nothing in it is committed yet, so Git lists it as a whole',
          };
        const rule = ruleOf(folder);
        return {
          folder: entry,
          reason: rule?.again
            ? `a rule in ${rule.source} takes it back in`
            : 'the project tracks a file that the line would cover',
        };
      }),
    };
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}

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

/** What setup says about them. `reason` is there when it has not written the lines. */
export function toolNotes({ lines, open }: ToolFolders, reason: string | null): readonly string[] {
  const named = lines.join(', ');
  const why =
    'A tool fills such a folder anew and hides it from git status, but a verification counts only what a .gitignore of the project ignores.';
  return [
    ...(lines.length === 0
      ? []
      : reason === null
        ? [`Temrax added to ${GITIGNORE}: ${named}. ${why}`]
        : [
            `Temrax left ${GITIGNORE} as it is, because ${reason}. Add there and commit: ${named}. ${why}`,
          ]),
    ...open.map(
      ({ folder, reason: because }) =>
        `A verification stops at ${folder} once its tool has run: ${because}. Settle that before the first one.`,
    ),
  ];
}
