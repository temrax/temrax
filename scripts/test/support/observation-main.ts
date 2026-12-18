import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Publish a synthetic project snapshot to the same local ref the launchers read.
export function protectProject(repository: string, entry = true) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: repository,
      windowsHide: true,
      encoding: 'utf8',
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Sample',
        GIT_COMMITTER_NAME: 'Sample',
        GIT_AUTHOR_EMAIL: 'sample@example.invalid',
        GIT_COMMITTER_EMAIL: 'sample@example.invalid',
      },
    });
  if (!existsSync(join(repository, '.git'))) git('init', '-q', '-b', 'main');
  if (entry) git('-c', 'core.symlinks=true', 'add', '--', 'temrax.config.json');
  git('commit', '-qm', 'Synthetic project', '--allow-empty');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
}
