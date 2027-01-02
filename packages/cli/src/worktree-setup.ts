import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readProjectManifest } from '@temrax/core/project-files';
import { readWorkspaces } from '@temrax/core/workspaces';
import { gitEnvironment, gitSettings, type GitRepository } from '@temrax/verify';
import type { FailedReason } from './commands/failure-text.ts';
import { mainCheckoutFolder } from './observe-root.ts';

// Only a missing-file diagnostic names a candidate. A source line or a module name
// alone says nothing about the file or where the runner looked for it.
function missingNames(message: string) {
  const errors =
    /ENOENT: no such file or directory, open '([^'\n]+)'|FileNotFoundError: \[Errno 2\] No such file or directory: '([^'\n]+)'|java\.nio\.file\.NoSuchFileException: ([^\n]+)/gu;
  return Array.from(message.matchAll(errors), (match) => match[1] ?? match[2] ?? match[3]);
}

// Stop before following a link, including a directory junction.
function fileState(root: string, path: string) {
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

/** Returns when Git ignores `path` in the checkout at `cwd`, and throws otherwise. */
function checkIgnored(cwd: string, path: string, git: string): void {
  // check-ignore rejects literal pathspec magic. The paths given here cannot start with ':'.
  const env = gitEnvironment();
  delete env['GIT_LITERAL_PATHSPECS'];
  execFileSync(git, [...gitSettings, 'check-ignore', '--quiet', '--', path], {
    cwd,
    env,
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

// A test tool that cannot load a package says so and names it, or the file it looked for inside
// node_modules. A message that only mentions a package says nothing about loading it.
function unloadedPackages(message: string): string[] {
  const errors =
    /(?:Failed to resolve (?:entry for package|import)|Cannot find (?:module|package)) ['"]([^'"\n]+)['"]/gu;
  return Array.from(message.matchAll(errors), (match) => {
    const wanted = match[1]!.replaceAll('\\', '/');
    const inside = wanted.split('/node_modules/');
    if (inside.length === 1) return wanted;
    const parts = inside.at(-1)!.split('/');
    return parts.slice(0, parts[0]!.startsWith('@') ? 2 : 1).join('/');
  });
}

/** The files a manifest names for loading its package: `exports` of ".", or without it `main`. */
function entryFiles(manifest: Readonly<Record<string, unknown>>): string[] {
  const named: string[] = [];
  const add = (value: unknown): void => {
    if (typeof value === 'string') named.push(value.replace(/^\.\//u, ''));
    else if (typeof value === 'object' && value !== null && !Array.isArray(value))
      for (const [condition, own] of Object.entries(value)) if (condition !== 'types') add(own);
  };
  const exported = manifest['exports'];
  if (exported === undefined) {
    add(manifest['main']);
    add(manifest['module']);
  } else {
    const paths = typeof exported === 'object' && exported !== null && !Array.isArray(exported);
    const subpaths = paths && Object.keys(exported).some((key) => key.startsWith('.'));
    add(subpaths ? (exported as Record<string, unknown>)['.'] : exported);
  }
  // Without an ending the runtime tries several files, so a missing one says nothing.
  return named.filter(
    (file) => /^(?![/.])[^*:]+\.[A-Za-z]+$/u.test(file) && !file.split('/').includes('..'),
  );
}

/**
 * A hint only: a test could not load a package of this workspace, and the entry file of that
 * package is missing here and ignored by Git, so it is not built in this folder.
 */
export function unbuiltPackage(
  { repository, git }: GitRepository,
  reasons: readonly FailedReason[] | undefined,
): string | undefined {
  try {
    const wanted = new Set(reasons?.flatMap(({ reason }) => unloadedPackages(reason)));
    if (wanted.size === 0) return;
    const workspaces = readWorkspaces(repository);
    if (workspaces.outcome !== 'found') return;
    for (const member of workspaces.members) {
      const manifest = readProjectManifest(join(repository, ...member.split('/')));
      const name = manifest?.['name'];
      if (typeof name !== 'string' || !wanted.has(name)) continue;
      for (const entry of entryFiles(manifest!)) {
        const path = `${member}/${entry}`;
        if (fileState(repository, join(...path.split('/'))) !== 'absent') continue;
        checkIgnored(repository, path, git);
        return `The package "${name}" is not built in this folder: its entry file "${path}" is missing and Git ignores it. Please run the project's build first, then run Temrax again.`;
      }
    }
    return;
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
    return `Git ignores "${path}", which exists in the main checkout. Please run the project's own setup in this worktree and retry without committing the file.`;
  } catch {
    return;
  }
}
