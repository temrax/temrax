import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { createLocalVcs, type LocalOptions } from '../src/local.ts';

const command = fileURLToPath(new URL('../src/merge.ts', import.meta.url));

export async function fixture(t: TestContext, options?: LocalOptions) {
  const root = await mkdtemp(join(tmpdir(), 'temrax-pull-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'repo.git');
  const vcs = await createLocalVcs(directory, options);
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  function git(args: string[], input?: string) {
    return execFileSync(testGit, ['--git-dir', directory, ...args], {
      cwd: root,
      env,
      input,
      encoding: 'utf8',
    });
  }
  const tree = git(['mktree'], '').trim();
  function commit(message: string, parent?: string) {
    return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]).trim();
  }
  const base = commit('initial');
  const head = commit('candidate', base);
  git(['update-ref', 'refs/heads/main', base]);
  function cli(...args: string[]) {
    // A parent process may itself be running inside Git. The adapter must still select its own repo.
    return spawnSync(process.execPath, [command, ...args], {
      cwd: root,
      env: { ...env, GIT_DIR: root, GIT_INDEX_FILE: join(root, 'unused-index') },
      encoding: 'utf8',
    });
  }
  function replaceFile(id: number, fields: unknown) {
    const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(fields)).trim();
    const replacement = git(['mktree'], `100644 blob ${blob}\tpr.json\n`).trim();
    git(['update-ref', `refs/temrax/pulls/${id}`, replacement]);
  }
  const pair = { id: 1, base, head };
  // Every fixture commit has the empty tree, so a fast-forward to `head` publishes `tree`.
  const request = { ...pair, tree };
  return { directory, root, vcs, pair, tree, request, git, commit, cli, replaceFile };
}
