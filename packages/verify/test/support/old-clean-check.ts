// The clean check as it was before one start of `ls-files` answered for the index and the untracked
// files together. It is the reference of clean-check-table.test.ts and uses nothing of the new way.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitEnvironment, gitSettings, type GitRepository } from '../../src/git.ts';

export interface OldAnswer {
  /** Whether `diff-index` finds the commit's tree in the checkout's own index; `null` when it fails. */
  readonly staged: boolean | null;
  /** Whether `hash-object` finds the raw bytes of every file of the commit on the disk. */
  readonly sameBytes: boolean;
  /** The untracked files, and every untracked entry without rules, beside a fresh index of the commit. */
  readonly files: readonly string[];
  readonly entries: readonly string[];
}

export function oldCleanCheck({ git, repository }: GitRepository, commit: string): OldAnswer {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-old-clean-check-'));
  const run = (args: readonly string[], input = '', index?: string) =>
    spawnSync(git, [...gitSettings, ...args], {
      cwd: repository,
      env: { ...gitEnvironment(), ...(index === undefined ? {} : { GIT_INDEX_FILE: index }) },
      input,
      encoding: 'utf8',
      windowsHide: true,
    });
  const names = (text: string) => text.split('\0').filter(Boolean);
  try {
    const compared = run([
      'diff-index',
      '--cached',
      '--ignore-submodules=none',
      '--quiet',
      commit,
    ]).status;
    const files = names(run(['ls-tree', '-r', '-z', '--full-tree', commit]).stdout).flatMap(
      (row) => {
        const [, mode, object, path] = /^(\d{6}) \w+ (\w+)\t(.+)$/su.exec(row)!;
        return mode!.startsWith('100') ? [{ object: object!, path: path! }] : [];
      },
    );
    const isFile = ({ path }: { readonly path: string }) =>
      lstatSync(join(repository, path), { throwIfNoEntry: false })?.isFile() === true;
    const paths = files.map(({ path }) => './' + path + '\n').join('');
    const objects = files.map(({ object }) => object + '\n').join('');
    const sameBytes =
      files.every(isFile) &&
      (files.length === 0 ||
        run(['hash-object', '--no-filters', '--stdin-paths'], paths).stdout === objects);
    const fresh = join(folder, 'index');
    run(['read-tree', commit], '', fresh);
    const others = (...options: readonly string[]) =>
      names(run(['ls-files', '--others', ...options, '-z'], '', fresh).stdout);
    return {
      staged: compared === 0 ? true : compared === 1 ? false : null,
      sameBytes,
      files: others('--exclude-per-directory=.gitignore'),
      entries: others('--directory'),
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
