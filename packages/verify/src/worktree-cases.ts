import { spawnSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gitEnvironment, gitSettings, type GitRepository } from './git.ts';

function below(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * Resolves a Windows path after `resolve(cwd, source)`, walking up past absent trailing segments
 * (for example, generated test files that have already gone). Any unresolved link, permission
 * failure, non-directory traversal, or missing root returns `null`.
 */
function canonicalWindowsPath(target: string): string | null {
  let current = target;
  const missing: string[] = [];
  while (true) {
    try {
      const real = realpathSync.native(current);
      if (!missing.length) return real;
      if (!statSync(real).isDirectory()) return null;
      return join(real, ...missing.reverse());
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return null;
      // A broken link exists at its own entry even though its target does not.
      // Never walk past a link or an unreadable entry.
      try {
        lstatSync(current);
        return null;
      } catch (statError) {
        if (errorCode(statError) !== 'ENOENT') return null;
      }
      const parent = dirname(current);
      if (parent === current) return null;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Resolves a POSIX source from an already-canonical `base` folder segment by segment so symlinks
 * are followed before `..`, even when the trailing file no longer exists. Any `..` after an absent
 * segment, broken link, non-directory traversal, or unreadable entry returns `null`.
 */
function canonicalPosixPath(base: string, source: string): string | null {
  let current = isAbsolute(source) ? '/' : base;
  const segments = source.split('/').filter((segment) => segment !== '' && segment !== '.');
  let missing: string[] | null = null;
  for (const segment of segments) {
    if (missing !== null) {
      if (segment === '..') return null;
      missing.push(segment);
      continue;
    }
    const next = current === '/' ? '/' + segment : current + '/' + segment;
    try {
      current = realpathSync.native(next);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return null;
      try {
        lstatSync(next);
        return null;
      } catch (statError) {
        if (errorCode(statError) !== 'ENOENT') return null;
      }
      try {
        if (!statSync(current).isDirectory()) return null;
      } catch {
        return null;
      }
      if (segment === '..') return null;
      missing = [segment];
    }
  }
  return missing === null ? current : join(current, ...missing);
}

type CaseCheck = (cwd: string, sources: Iterable<string>) => boolean | 'unreadable';

const FOLDER_ENDING = process.platform === 'win32' ? /(?:^|[\\/])\.{0,2}$/u : /(?:^|\/)\.{0,2}$/u;

/**
 * Check counted sources against Git's other worktrees beneath this checkout.
 * Without nested roots callers can avoid a second reading of the command reports.
 */
export function worktreeCaseCheck({
  repository,
  git,
}: GitRepository): CaseCheck | 'unreadable' | null {
  const result = spawnSync(git, [...gitSettings, 'worktree', 'list', '--porcelain', '-z'], {
    cwd: repository,
    env: gitEnvironment(),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (result.status !== 0 || result.error || !result.stdout.length) return 'unreadable';
  try {
    const root = realpathSync.native(repository);
    const records = new TextDecoder('utf-8', { fatal: true }).decode(result.stdout).split('\0\0');
    const folders: string[] = [];
    for (const record of records) {
      if (!record) continue;
      const [first, ...fields] = record.split('\0');
      if (!first?.startsWith('worktree ')) return 'unreadable';
      if (
        fields.includes('bare') ||
        fields.some((field) => field === 'prunable' || field.startsWith('prunable '))
      )
        continue;
      const folder = realpathSync.native(first.slice('worktree '.length));
      if (below(root, folder)) folders.push(folder);
    }
    if (!folders.length) return null;
    const foreign = (path: string) => folders.some((folder) => below(folder, path));
    return (cwd, sources) => {
      let posixBase: string | null | undefined;
      let unreadable = false;
      for (const source of sources) {
        if (FOLDER_ENDING.test(source)) {
          unreadable = true;
          continue;
        }
        let real: string | null;
        if (process.platform === 'win32') {
          real = canonicalWindowsPath(resolve(cwd, source));
        } else {
          if (posixBase === undefined) {
            try {
              const resolved = realpathSync.native(cwd);
              posixBase = statSync(resolved).isDirectory() ? resolved : null;
            } catch {
              posixBase = null;
            }
          }
          real = posixBase === null ? null : canonicalPosixPath(posixBase, source);
        }
        if (real === null) {
          unreadable = true;
          continue;
        }
        if (foreign(real)) return true;
      }
      return unreadable ? 'unreadable' : false;
    };
  } catch {
    return 'unreadable';
  }
}
