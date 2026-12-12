import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createLocalVcs } from '@temrax/vcs-local';

export function shelfGit(root: string, directory: string) {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
    ),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Toy Shelf',
    GIT_AUTHOR_EMAIL: 'shelf@example.invalid',
    GIT_COMMITTER_NAME: 'Toy Shelf',
    GIT_COMMITTER_EMAIL: 'shelf@example.invalid',
    GIT_AUTHOR_DATE: '2001-02-03T04:05:06Z',
    GIT_COMMITTER_DATE: '2001-02-03T04:05:06Z',
  };
  return function git(args: string[], input?: string) {
    return execFileSync('git', ['--git-dir', directory, ...args], {
      cwd: root,
      env,
      input,
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  };
}

export async function createShelf(root: string, initialState: string) {
  if (initialState !== 'toy-still-shelf' && initialState !== 'toy-moving-shelf') {
    throw new Error('Unknown shelf: ' + initialState);
  }
  const directory = join(root, 'shelf.git');
  const vcs = await createLocalVcs(directory);
  const git = shelfGit(root, directory);
  const tree = git(['mktree'], '');
  function commit(message: string, parent?: string) {
    return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
  }
  const base = commit('Empty toy shelf');
  const head = commit('Add a paper toy', base);
  const main = 'refs/heads/main';
  git(['update-ref', main, base]);
  git(['update-ref', 'refs/heads/candidate', head]);
  function beforeMerge() {
    if (initialState === 'toy-moving-shelf') {
      git(['update-ref', main, commit('Restock the shelf', base), base]);
    }
    return git(['rev-parse', main]);
  }
  return {
    directory,
    vcs,
    base,
    head,
    tree,
    beforeMerge,
    readMain: () => git(['rev-parse', main]),
  };
}
