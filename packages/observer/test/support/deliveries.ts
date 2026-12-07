// A throw-away repository with a main line, a package registry, worktrees and squash merges at
// chosen times, below the test's own temporary folder. Every name and value is invented.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { testGit } from '../../../supervisor/test/support/real-git.ts';

export const MAIN = 'refs/heads/main';
export const REGISTRY = 'docs/delivery/packages.md';
export const ID_PATTERN = '^TOY\\.[0-9]+$';

/** Runs Git with an invented identity and, when given, a fixed time for commits and reflogs. */
export function git(folder: string, at: string | null, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  return execFileSync(testGit, args, {
    cwd: folder,
    env: {
      ...env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Toy Author',
      GIT_AUTHOR_EMAIL: 'toy@example.invalid',
      GIT_COMMITTER_NAME: 'Toy Author',
      GIT_COMMITTER_EMAIL: 'toy@example.invalid',
      ...(at === null ? {} : { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }),
    },
    encoding: 'utf8',
    windowsHide: true,
  });
}

export interface Toy {
  /** The main repository folder. */
  readonly repository: string;
  /** A folder for worktrees beside it. */
  readonly folder: string;
  write(at: string, file: string, text: string, message: string): void;
  /** A worktree with a new branch from `main`, created at `at`. */
  worktree(name: string, branch: string, at: string): string;
  commitIn(worktree: string, at: string, file: string, text: string, message: string): void;
  /** Squash-merges the branch's head onto `main` with the subject's pull request suffix. */
  squash(branch: string, at: string, subject: string): string;
}

/** The registry's first link form, `[#n](…/pull/n)`. */
export const hashLink = (n: number) => `[#${n}](https://example.invalid/pull/${n})`;
/** The form a hook that refuses `#NNN` in files leaves, `[n](…/pull/n)`. */
export const bareLink = (n: number) => `[${n}](https://example.invalid/pull/${n})`;

/** The registry text with one row per delivery and its pull requests. */
export function registry(
  rows: readonly (readonly [string, readonly number[]])[],
  link: (n: number) => string = hashLink,
): string {
  return [
    '# Toy packages',
    '',
    '| ID | Title | Requirements | Status | PR |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(
      ([id, pulls]) =>
        `| ${id} | toy package | REQ-TOY-001 | in_progress | ${pulls.map(link).join(', ')} |`,
    ),
    '',
  ].join('\n');
}

export function toy(t: TestContext): Toy {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-deliveries-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const repository = join(folder, 'repository');
  mkdirSync(repository);
  git(repository, null, 'init', '--quiet', '--initial-branch=main');
  const put = (root: string, file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const self: Toy = {
    repository,
    folder,
    write(at, file, text, message) {
      put(repository, file, text);
      git(repository, at, 'add', '--', file);
      git(repository, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
    },
    worktree(name, branch, at) {
      const path = join(folder, name);
      git(repository, at, 'worktree', 'add', '--quiet', '-b', branch, path, 'main');
      return realpathSync.native(path);
    },
    commitIn(worktree, at, file, text, message) {
      put(worktree, file, text);
      git(worktree, at, 'add', '--', file);
      git(worktree, at, 'commit', '--quiet', '--no-gpg-sign', '-m', message);
    },
    squash(branch, at, subject) {
      git(repository, at, 'merge', '--squash', '--quiet', branch);
      git(repository, at, 'commit', '--quiet', '--no-gpg-sign', '-m', subject);
      return git(repository, null, 'rev-parse', 'HEAD').trim();
    },
  };
  self.write('2026-01-01T00:00:00Z', 'README.md', 'toy\n', 'toy start');
  return self;
}
