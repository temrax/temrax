// Compare an ordinary folder with the same files in an initialized child.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { git } from './gate-world.ts';
import { verifyWorld } from './verify.ts';
import { gitPath } from './world.ts';

export const save = (dir: string) => {
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'Record fixture']);
  return git(dir, ['rev-parse', 'HEAD']);
};

export function prepare(
  repository: string,
  child: boolean | 'nested',
): {
  target: { repository: string; git: string };
  base: string;
  head: string;
  folder: string;
} {
  const folder = join(repository, 'library');
  mkdirSync(join(folder, 'state'), { recursive: true });
  if (child) git(folder, ['init', '-q', '-b', 'main']);
  if (child === 'nested') prepare(folder, true);
  writeFileSync(join(folder, 'state', 'source'), 'source\n');
  writeFileSync(join(folder, '.gitignore'), 'cache.txt\nstate/.gitignore\n');
  if (child) {
    save(folder);
    writeFileSync(
      join(repository, '.gitmodules'),
      '[submodule "engine"]\n path = library\n url = https://example.invalid/engine.git\n',
    );
    git(repository, ['add', 'library', '.gitmodules']);
    git(repository, ['submodule', 'absorbgitdirs', '--', 'library']);
    git(repository, ['submodule', 'init', '--', 'library']);
  }
  const base = save(repository);
  writeFileSync(join(repository, 'change.txt'), 'parent edit\n');
  const head = save(repository);
  const target = { repository, git: gitPath() };
  return { target, base, head, folder: child === 'nested' ? join(folder, 'library') : folder };
}

export function pair(t: TestContext) {
  return [false, true].map((child) => prepare(verifyWorld(t).repository, child));
}
