import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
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

function ignoredFile(main: string, checkout: string, path: string, git: string): boolean {
  if (fileState(main, path) !== 'file' || fileState(checkout, path) !== 'absent') return false;
  // check-ignore rejects literal pathspec magic. The path below cannot start with ':'.
  const env = gitEnvironment();
  delete env['GIT_LITERAL_PATHSPECS'];
  for (const cwd of [main, checkout]) {
    execFileSync(git, [...gitSettings, 'check-ignore', '--quiet', '--', path], {
      cwd,
      env,
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
  }
  return true;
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
