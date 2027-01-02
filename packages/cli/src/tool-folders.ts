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
import { commandWords } from './commands/command-line.ts';
import type { Host } from './host.ts';
import { runGit } from './init-advice.ts';
import { existingLineEnding, type LineEnding } from './init-style.ts';
import { buildFolders, JVM_FOLDERS } from './jvm-tools.ts';
import { declaredFolders, TOOL_FOLDERS } from './python-tools.ts';

type Read = (path: string) => string | null;

/** Copies, samples and test data say nothing about the project itself. */
const FOREIGN =
  /(?:^|\/)(?:node_modules|vendor|_vendored|third_party|testdata|fixtures|examples?|samples?|templates?)\//u;

/** What may stand before the program in a script. */
const LAUNCHER = /^(?:npx|pnpx|bunx|npm|pnpm|yarn|bun|exec|dlx|x|cross-env|--?[\w-]*|\w+=.*)$/u;

/** The folders for which a script of the package in `from` starts Husky. */
function huskyCalls(script: string, from: string): readonly string[] {
  const folders: string[] = [];
  let at = from;
  // The single commands. Where a message goes does not matter.
  const parts = script
    .replace(/\s\d?>{1,2}\s*(?:&\d|[^\s;&|]+)/gu, '')
    .match(/(?:"[^"]*"|'[^']*'|[^"';&|\r\n])+/gu);
  for (const part of parts ?? []) {
    const words = commandWords(part.trim().replace(/^\(\s*|\s*\)$/gu, ''));
    // Only a shell knows what a variable holds.
    if (words === null) continue;
    if (words[0] === 'cd') at = posix.join(at, words[1] ?? '');
    const program = words.findIndex((word) => !LAUNCHER.test(word));
    // Husky does nothing where `.git` is not.
    if (at !== '.' || posix.basename(words[program] ?? '') !== 'husky') continue;
    const given = words.slice(program + 1).filter((word) => !word.startsWith('-'));
    if (given[0] === 'install') given.shift();
    else if (/^(?:uninstall|init|add|set)$/u.test(given[0] ?? '')) continue;
    folders.push(posix.join(given[0] ?? '.husky', '.').replace(/\/$/u, ''));
  }
  return folders;
}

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
    for (const script of Object.values(manifest.scripts ?? {}))
      if (typeof script === 'string')
        for (const folder of huskyCalls(script, posix.dirname(path))) folders.add(folder);
  }
  // Something else may start Husky, but its hooks are committed.
  if (installed && folders.size === 0)
    for (const path of paths) {
      const folder = posix.dirname(path);
      if (posix.basename(folder) === '.husky') folders.add(folder);
    }
  return [...folders].filter((folder) => !isAbsolute(folder) && !/^\.{1,2}(?:\/|$)/u.test(folder));
}

/** A trailing slash alone does not anchor a rule to the project root. */
export function localLine(path: string): string {
  const prefix = path.replace(/\/$/u, '').includes('/') ? '' : '/';
  return literal(prefix + path);
}

const lineOf = (folder: string) => literal(folder) + '/';
const literal = (folder: string) => folder.replace(/[\\*?[\]]/gu, '\\$&').replace(/^[#!]/u, '\\$&');

export const GITIGNORE = '.gitignore';
const NAMED_FOLDERS: ReadonlySet<string> = new Set([...TOOL_FOLDERS, ...JVM_FOLDERS]);
const OTHERS = ['ls-files', '-z', '--others', `--exclude-per-directory=${GITIGNORE}`];
/** As a verification lists what lies beside the commit. */
const BESIDE = [...OTHERS, '--directory'];
/** Why a folder stays open whose tool setup does not know. */
const HIDDEN = 'it hides itself with a .gitignore of its own';

/** What Claude Code saves when somebody allows a command for good. It ignores the file for this one person only. */
export const CLAUDE_FILE = '.claude/settings.local.json';
/** Files and folders in the root that belong to one person or one computer. They get a line where they lie. */
const OWN_FILES = ['.claude/scheduled_tasks.lock', 'CLAUDE.local.md'];
const OWN_FOLDERS = ['.claude/agent-memory-local', '.bundle', 'vendor/bundle'];
const FILES: ReadonlySet<string> = new Set([CLAUDE_FILE, ...OWN_FILES]);
const EGG_INFO = /\.egg-info$/u;

/** Each folder or file that a tool leaves in the project, there already or still to come, with its line. */
function leftovers(
  host: Host,
  root: string,
  paths: readonly string[],
  read: Read,
  beside: readonly string[],
) {
  const own = paths.filter((path) => !FOREIGN.test(path));
  const all = new Set(own);
  // Setup installs its part for Claude Code in every project. A session can start in a folder below.
  const lines = new Map([[CLAUDE_FILE, `**/${CLAUDE_FILE}`]]);
  for (const hooks of huskyFolders(own, read)) lines.set(`${hooks}/_`, lineOf(`${hooks}/_`));
  // A cache can lie in any folder of the project, so its line names no place.
  for (const path of own)
    for (const folder of [
      ...declaredFolders(path, read).map((name) => posix.join(posix.dirname(path), name)),
      ...buildFolders(path, all, read),
    ])
      lines.set(folder, lineOf(posix.basename(folder)));
  // Git may list only the folder above, so they are looked for by name.
  for (const file of OWN_FILES) if (isFile(join(root, file))) lines.set(file, localLine(file));
  for (const folder of OWN_FOLDERS)
    if (lstatSync(join(root, folder), { throwIfNoEntry: false })?.isDirectory())
      lines.set(folder, localLine(folder + '/'));
  for (const entry of beside) {
    const folder = entry.endsWith('/') ? entry.slice(0, -1) : '';
    const name = posix.basename(folder);
    if (NAMED_FOLDERS.has(name)) lines.set(folder, lineOf(name));
    else if (EGG_INFO.test(name)) lines.set(folder, '*.egg-info/');
    // Husky and Meson fill a folder that the project names.
    else if (
      (name === '_' && isFile(join(root, folder, 'husky.sh'))) ||
      (folder !== '' && isFile(join(root, folder, 'meson-private', 'coredata.dat')))
    )
      lines.set(folder, localLine(folder + '/'));
  }
  return lines;
}

/** The folders that hide themselves and whose tool setup does not know. */
function hiddenFolders(
  host: Host,
  root: string,
  known: readonly string[],
  beside: readonly string[],
): readonly string[] {
  return beside.flatMap((entry) => {
    if (!entry.endsWith('/') || !isFile(join(root, entry, GITIGNORE))) return [];
    if (known.some((path) => `${path}/`.startsWith(entry))) return [];
    // A linked worktree stands in this list by itself.
    const files = runGit(host, root, [...OTHERS, '--', `:(literal)${entry}`]);
    return files === '' ? [entry.slice(0, -1)] : [];
  });
}

const isFile = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Lays what each tool will leave into `trial`, with the ignore files of the project on the way there. `rules` stand
 * for the one in the root.
 */
function lay(root: string, trial: string, places: Iterable<string>, rules?: string): void {
  if (rules !== undefined) writeFileSync(join(trial, GITIGNORE), rules);
  for (const place of places) {
    const file = FILES.has(place);
    mkdirSync(join(trial, file ? posix.dirname(place) : place), { recursive: true });
    writeFileSync(join(trial, file ? place : `${place}/${GITIGNORE}`), '*\n');
    for (let at = place; at !== '.';) {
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
 * project: its rules are too many to reckon here, and a tool may not have run yet. With `rules` they are the lines that
 * a `.gitignore` of this text in the root lacks, whatever stands there now.
 */
export function toolFolders(
  host: Host,
  root: string,
  paths: readonly string[],
  read: Read,
  /** The files that setup writes. A folder of theirs is committed with them. */
  setup: readonly string[] = [],
  rules?: string,
): ToolFolders {
  const gitDir = runGit(host, root, ['rev-parse', '--absolute-git-dir'])?.trim();
  if (gitDir === undefined) return { lines: [], open: [] };
  // What stands there now may hide a folder already.
  const listing =
    rules === undefined ? BESIDE : BESIDE.filter((option) => !option.startsWith('--exclude'));
  const beside = (runGit(host, root, listing) ?? '').split('\0');
  const lineAt = leftovers(host, root, paths, read, beside);
  const hidden = rules === undefined ? hiddenFolders(host, root, [...lineAt.keys()], beside) : [];
  const trial = mkdtempSync(join(tmpdir(), 'temrax-init-'));
  try {
    lay(root, trial, [...lineAt.keys(), ...hidden], rules);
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
    const stops = (also: readonly string[] = []) => {
      const entries = git(...BESIDE).split('\0');
      return new Map(
        [...lineAt.keys(), ...also].flatMap((folder) => {
          const entry = entries.find(
            (one) => one === folder || (one.endsWith('/') && `${folder}/`.startsWith(one)),
          );
          return entry === undefined ? [] : [[folder, entry] as const];
        }),
      );
    };
    const isItself = (entry: string, folder: string) => entry === folder || entry === `${folder}/`;
    /** Git may list a folder above, which holds nothing tracked. The line then helps as soon as it does. */
    const lacking = (at: ReadonlyMap<string, string>) =>
      [...at].flatMap(([folder, entry]) => {
        const rule = isItself(entry, folder) ? null : ruleOf(folder);
        return rule !== null && !rule.again ? [] : [folder];
      });
    /** Whether a folder above holds an ignore file. Nothing in it is tracked, so no commit has that file. */
    const hasOwnRules = (entry: string, folder: string) => {
      for (let at = posix.dirname(folder); `${at}/`.startsWith(entry); at = posix.dirname(at))
        if (isFile(join(trial, at, GITIGNORE))) return true;
      return false;
    };
    const before = lacking(stops());
    // A line that would cover a tracked file is the project's own decision.
    const wanted = [...new Set(before.map((folder) => lineAt.get(folder)!))].filter(
      (line) =>
        !/\p{Cc}/u.test(line) &&
        runGit(host, root, ['ls-files', '--cached', '--ignored', `--exclude=${line}`]) === '',
    );
    const inTrial = join(trial, GITIGNORE);
    if (wanted.length > 0) appendFileSync(inTrial, `\n${wanted.join('\n')}\n`);
    const after = stops(hidden);
    const left = new Set(lacking(after));
    const helped = before
      .filter((folder) => !left.has(folder))
      .map((folder) => lineAt.get(folder)!);
    return {
      lines: wanted.filter((line) => helped.includes(line)).sort(),
      open: [...after].flatMap(([folder, entry]) => {
        if (!lineAt.has(folder)) return [{ folder: entry, reason: HIDDEN }];
        if (!isItself(entry, folder)) {
          if (setup.some((file) => file.startsWith(entry))) return [];
          // The project ignores this one as a whole, so the folder above it is no stop.
          if (!left.has(folder))
            return hasOwnRules(entry, folder) ? [{ folder: entry, reason: HIDDEN }] : [];
        }
        const rule = ruleOf(folder);
        const reason = rule?.again
          ? `a rule in ${rule.source} takes it back in`
          : 'the project tracks a file that the line would cover';
        return [{ folder: entry, reason }];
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

/** The lines of the `.gitignore` in the root that the committed one lacks and that setup adds to that one here. */
export function newToolLines(
  host: Host,
  root: string,
  paths: readonly string[],
  read: Read,
): readonly string[] {
  const file = join(root, GITIGNORE);
  if (!isFile(file)) return [];
  const linesOf = (text: string) => text.split(/\r?\n/u);
  const committedName =
    paths.find((path) => path === GITIGNORE) ??
    (host.platform === 'win32'
      ? paths.find((path) => path.toLowerCase() === GITIGNORE)
      : undefined) ??
    GITIGNORE;
  const rules = runGit(host, root, ['show', `HEAD:./${committedName}`]) ?? '';
  const committed = linesOf(rules);
  const added = linesOf(readFileSync(file, 'utf8')).filter((line) => !committed.includes(line));
  if (added.length === 0) return [];
  const { lines } = toolFolders(host, root, paths, read, [], rules);
  return lines.filter((line) => added.includes(line));
}

/** What setup says about them. `reason` is there when it has not written the lines. */
export function toolNotes({ lines, open }: ToolFolders, reason: string | null): readonly string[] {
  const named = lines.join(', ');
  const hidden = open.filter((item) => item.reason === HIDDEN).map((item) => item.folder);
  const why =
    'Tools leave these beside your work, often without a word from git status, and a verification counts only what a .gitignore of the project ignores.';
  return [
    ...(lines.length === 0
      ? []
      : reason === null
        ? [`Temrax added to ${GITIGNORE}: ${named}. ${why}`]
        : [
            `Temrax left ${GITIGNORE} as it is, because ${reason}. Add there and commit: ${named}. ${why}`,
          ]),
    ...open
      .filter((item) => item.reason !== HIDDEN)
      .map(
        ({ folder, reason: because }) =>
          `A verification stops at ${folder} once its tool has run: ${because}. Settle that before the first one.`,
      ),
    ...(hidden.length === 0
      ? []
      : [
          `A verification stops at ${hidden.join(', ')}. Such a folder hides itself with a ${GITIGNORE} of its own, so git status does not show it. Check what it holds first, including any worktrees listed by git worktree list.`,
        ]),
  ];
}
