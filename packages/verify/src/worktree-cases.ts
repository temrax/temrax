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
 * Resolves `target` to its canonical path, walking up past genuinely absent trailing segments
 * (for example, generated test files that have already gone). Any unresolved link, permission
 * failure, non-directory traversal, or missing root returns `null`.
 */
function canonicalPath(target: string): string | null {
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
 * Resolves a POSIX path containing `..` segment by segment so symlinks before `..` are followed
 * before ascending, even when the trailing file no longer exists. Any `..` after an absent segment,
 * broken link, non-directory traversal, or unreadable entry returns `null`.
 */
function canonicalPosixRaw(base: string, source: string): string | null {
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
      let base: string | undefined;
      for (const source of sources) {
        if (base === undefined) {
          const resolvedCwd = canonicalPath(resolve(cwd));
          if (resolvedCwd === null) return 'unreadable';
          base = resolvedCwd;
        }
        const path = resolve(base, source);
        if (foreign(path)) return true;
        // On POSIX, `link/../file` follows `link` before ascending, whereas `resolve` collapses `..`
        // lexically. Resolve segment by segment so deleted files behind `link/..` stay caught.
        const real =
          process.platform !== 'win32' && /(?:^|\/)\.\.(?:\/|$)/u.test(source)
            ? canonicalPosixRaw(base, source)
            : canonicalPath(path);
        if (real === null) return 'unreadable';
        if (foreign(real)) return true;
      }
      return false;
    };
  } catch {
    return 'unreadable';
  }
}
