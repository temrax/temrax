import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { gitEnvironment, gitSettings, type GitRepository } from './git.ts';

function below(root: string, path: string): boolean {
  const part = relative(root, path);
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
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
      const folder = first.slice('worktree '.length);
      if (below(root, folder)) folders.push(folder);
    }
    if (!folders.length) return null;
    const foreign = (path: string) => folders.some((folder) => below(folder, path));
    return (cwd, sources) => {
      for (const source of sources) {
        const path = resolve(cwd, source);
        if (foreign(path)) return true;
        // A link in the project can give the same file a second name. Only resolve
        // local paths. Some tools report generated files that have already gone.
        if (!below(root, path)) continue;
        try {
          if (foreign(realpathSync.native(path))) return true;
        } catch (error) {
          if (!(
            error instanceof Error &&
            'code' in error &&
            (error.code === 'ENOENT' || error.code === 'ENOTDIR')
          ))
            return 'unreadable';
        }
      }
      return false;
    };
  } catch {
    return 'unreadable';
  }
}
