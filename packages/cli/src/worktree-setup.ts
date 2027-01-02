import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readProjectManifest } from '@temrax/core/project-files';
import { readWorkspaces } from '@temrax/core/workspaces';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import type { FailedReason } from './commands/failure-text.ts';
import { mainCheckoutFolder } from './observe-root.ts';

// Only a missing-file diagnostic names a candidate. A source line or a module name
// alone says nothing about the file or where the runner looked for it.
function missingNames(message: string) {
  const errors =
    /(?:ENOENT: no such file or directory, open |FileNotFoundError: \[Errno 2\] No such file or directory: )([^\r\n]*)|java\.nio\.file\.NoSuchFileException: ([^\r\n]+)/gu;
  return Array.from(message.matchAll(errors), (match) => {
    if (match[1] === undefined) return match[2];
    // Node wraps the first copy in [Error [ERR_TEST_FAILURE]: ...] { before repeating the cause.
    const path = match[0].startsWith('ENOENT:') ? match[1].replace(/\] \{$/u, '') : match[1];
    return /^'([^']+)'$/u.exec(path)?.[1];
  });
}

// Stop before following a link, including a directory junction.
export function fileState(root: string, path: string) {
  let current = root;
  const file = join(root, path);
  for (const part of path.split(sep)) {
    current = join(current, part);
    const entry = lstatSync(current, { throwIfNoEntry: false });
    if (!entry) return 'absent';
    if (current === file) return entry.isFile() ? 'file' : 'other';
    if (!entry.isDirectory()) return 'other';
  }
  return 'other';
}

// check-ignore rejects literal pathspec magic, and a pattern needs Git to read it as one.
function pathspecEnvironment() {
  const env = gitEnvironment();
  delete env['GIT_LITERAL_PATHSPECS'];
  return env;
}

/** Returns when Git ignores `path` in the checkout at `cwd`, and throws otherwise. */
function checkIgnored(cwd: string, path: string, git: string): void {
  // The paths given here cannot start with ':'.
  execFileSync(git, [...gitSettings, 'check-ignore', '--quiet', '--', path], {
    cwd,
    env: pathspecEnvironment(),
    stdio: 'ignore',
    timeout: 5000,
    windowsHide: true,
  });
}

function ignoredFile(main: string, checkout: string, path: string, git: string): boolean {
  if (fileState(main, path) !== 'file' || fileState(checkout, path) !== 'absent') return false;
  for (const cwd of [main, checkout]) checkIgnored(cwd, path, git);
  return true;
}

// Two kinds of message show that a package was reached and say what is missing: Node names the
// missing file with its whole path, and Vite names a package whose entry it cannot resolve. A bare
// name that was not found says only that the package was not reached, which a build does not change.
const FILE = /Cannot find (?:module|package) ['"]([^'"\n]+)['"]/gu;
const ENTRY = /Failed to resolve entry for package "([^"\n]+)"/gu;

/**
 * The files a manifest names for loading: of its root (`exports` of ".", or without `exports`
 * `main` and `module`), or with `every` of all that it exports.
 */
function entryFiles(manifest: Readonly<Record<string, unknown>>, every: boolean): string[] {
  const named: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string') named.push(value.replace(/^\.\//u, ''));
    else if (typeof value === 'object' && value !== null)
      for (const [condition, own] of Object.entries(value)) if (condition !== 'types') add(own);
  };
  const exported = manifest['exports'];
  if (exported === undefined) {
    add(manifest['main']);
    add(manifest['module']);
  } else {
    const paths = typeof exported === 'object' && exported !== null && !Array.isArray(exported);
    const subpaths = paths && Object.keys(exported).some((key) => key.startsWith('.'));
    add(subpaths && !every ? (exported as Record<string, unknown>)['.'] : exported);
  }
  // Without an ending the runtime tries several files, so a missing one says nothing.
  return named.filter(
    (file) => /^(?![/.])[^*:]+\.[A-Za-z]+$/u.test(file) && !file.split('/').includes('..'),
  );
}

interface Member {
  readonly folder: string;
  readonly name: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

function membersOf(repository: string): Member[] {
  const workspaces = readWorkspaces(repository);
  if (workspaces.outcome !== 'found') return [];
  return workspaces.members.flatMap((folder) => {
    const manifest = readProjectManifest(join(repository, ...folder.split('/')));
    const name = manifest?.['name'];
    return typeof name === 'string' ? [{ folder, name, manifest: manifest! }] : [];
  });
}

/**
 * Whether every installation of the member's name in the packages of this checkout is a link to the
 * member. Another version can be installed under the same name, and a build does not change that one.
 */
function isOnlyInstallation(repository: string, git: string, { folder, name }: Member): boolean {
  const own = realpathSync.native(join(repository, ...folder.split('/')));
  let found = false;
  const allOwn = (modules: string): boolean => {
    if (!lstatSync(modules, { throwIfNoEntry: false })) return true;
    const installed = join(modules, ...name.split('/'));
    if (lstatSync(installed, { throwIfNoEntry: false })) {
      if (realpathSync.native(installed) !== own) return false;
      found = true;
    }
    // What a link leads to is no installation of this folder. Scopes and the pnpm store hold packages.
    const foldersIn = (path: string) =>
      readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory() ? [join(path, entry.name)] : [],
      );
    return foldersIn(modules)
      .flatMap((path) => (/^(?:@.*|\.pnpm)$/u.test(basename(path)) ? foldersIn(path) : [path]))
      .every((path) => allOwn(join(path, 'node_modules')));
  };
  const manifests = execFileSync(
    git,
    [...gitSettings, 'ls-files', '-z', '--', 'package.json', '**/package.json'],
    {
      cwd: repository,
      env: pathspecEnvironment(),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    },
  );
  const packages = manifests.split('\0').filter(Boolean);
  return packages.every((path) => allOwn(join(repository, dirname(path), 'node_modules'))) && found;
}

/** The member and its declared entry file that a missing file with this whole path stands for. */
function namedFile(repository: string, members: readonly Member[], file: string) {
  if (!isAbsolute(file)) return;
  const path = relative(repository, resolve(file));
  if (isAbsolute(path) || path.split(sep)[0] === '..') return;
  const parts = path.split(sep);
  const at = parts.lastIndexOf('node_modules');
  let member: Member | undefined;
  let rest: string[];
  if (at < 0) {
    member = members.find(({ folder }) => parts.join('/').startsWith(`${folder}/`));
    rest = member ? parts.slice(member.folder.split('/').length) : [];
  } else {
    const end = at + (parts[at + 1]?.startsWith('@') ? 3 : 2);
    member = members.find(({ name }) => name === parts.slice(at + 1, end).join('/'));
    rest = parts.slice(end);
    // Only the link to the member: a copy of the package is not what its build writes.
    const installed = join(repository, ...parts.slice(0, end));
    if (
      !member ||
      realpathSync.native(installed) !==
        realpathSync.native(join(repository, ...member.folder.split('/')))
    )
      return;
  }
  const entry = rest.join('/');
  return member && entryFiles(member.manifest, true).includes(entry)
    ? { member, entry }
    : undefined;
}

/**
 * A hint only: a test could not load a package of this workspace, and the entry file that this
 * needs is missing here and ignored by Git, so the package is not built in this folder.
 */
export function unbuiltPackage(
  { repository, git }: GitRepository,
  reasons: readonly FailedReason[] | undefined,
): string | undefined {
  try {
    const messages = reasons?.map(({ reason }) => reason).join('\n') ?? '';
    const files = Array.from(messages.matchAll(FILE), (match) => match[1]!);
    const packages = Array.from(messages.matchAll(ENTRY), (match) => match[1]!);
    if (files.length === 0 && packages.length === 0) return;
    const members = membersOf(repository);
    const absent = ({ folder }: Member, entry: string) =>
      fileState(repository, join(...folder.split('/'), ...entry.split('/'))) === 'absent';
    const found = [
      ...files.flatMap((file) => {
        const named = namedFile(repository, members, file);
        return named && absent(named.member, named.entry) ? [named] : [];
      }),
      // A name alone counts only when no entry of the root is there, whichever one was tried, and
      // when no other installation has this name.
      ...members.flatMap((member) => {
        if (!packages.includes(member.name)) return [];
        const entries = entryFiles(member.manifest, false);
        return entries.length > 0 &&
          entries.every((entry) => absent(member, entry)) &&
          isOnlyInstallation(repository, git, member)
          ? [{ member, entry: entries[0]! }]
          : [];
      }),
    ][0];
    if (!found) return;
    const path = `${found.member.folder}/${found.entry}`;
    checkIgnored(repository, path, git);
    return `The package "${found.member.name}" is not built in this folder: its entry file "${path}" is missing and Git ignores it. Please run the project's build first, then run Temrax again.`;
  } catch {
    return;
  }
}

/** A hint only. Never open the named file or change the result of verification. */
export function worktreeSetup(
  { repository, git }: GitRepository,
  cwd: string,
  reasons: readonly FailedReason[] | undefined,
): string | undefined {
  try {
    const names = new Set(reasons?.flatMap(({ reason }) => missingNames(reason)));
    const [name] = names;
    if (!name || names.size !== 1 || name.split(/[\\/]/u).includes('..')) return;
    const path = relative(repository, resolve(repository, cwd, name));
    if (
      !path ||
      isAbsolute(path) ||
      /[:\x00-\x1f]/u.test(path) ||
      path.split(sep).some((part) => part === '..' || part.toLowerCase() === '.git')
    )
      return;
    const main = mainCheckoutFolder(repository);
    if (main === repository || !ignoredFile(main, repository, path, git)) return;
    return `Git ignores "${path}", which exists in the main checkout. If the program or its tests produce this file, the run must create it. Do not copy it from another checkout. If this file comes from setup (such as a local configuration or an installed package), run the project's own setup in this worktree. Do not commit this file.`;
  } catch {
    return;
  }
}
