// `temrax verify run` on a file that Git ignores. A `.gitignore` in the project counts. The user's own list and
// `.git/info/exclude` do not, although `git status` is clean, and the sentence says so. Every name is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('only a .gitignore in the project ignores a file, and the sentence says so', async (t) => {
  const w = verifyWorld(
    t,
    { schemaVersion: 7, evidence: { verify: { effectLevel: 'required' } } },
    { ...PROJECT, '.gitignore': '.DS_Store\n' },
  );
  const list = join(w.root, 'own-ignore');
  writeFileSync(list, 'Thumbs.db\nnotes.txt\n');
  const settings = join(w.root, 'own.gitconfig');
  writeFileSync(settings, `[core]\n excludesFile = ${JSON.stringify(list)}\n`);
  const previous = process.env['GIT_CONFIG_GLOBAL'];
  t.after(() => {
    if (previous === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
    else process.env['GIT_CONFIG_GLOBAL'] = previous;
  });
  process.env['GIT_CONFIG_GLOBAL'] = settings;
  mkdirSync(join(w.repository, '.git', 'info'), { recursive: true });
  writeFileSync(join(w.repository, '.git', 'info', 'exclude'), 'desktop.ini\n');

  const verifyWith = async (...paths: string[]) => {
    for (const path of paths) writeFileSync(join(w.repository, path), '');
    const status = ['-C', w.repository, 'status', '--porcelain', '--untracked-files=all'];
    assert.equal(execFileSync(gitPath(), status, { encoding: 'utf8' }), '', 'Git ignores them all');
    const argv = ['--repository', w.repository, '--base', w.base, '--git', gitPath()];
    const exit = await run(['verify', 'run', ...argv], w.host);
    for (const path of paths) rmSync(join(w.repository, path));
    return [exit, w.line().reason, w.line().hint];
  };
  assert.deepEqual(await verifyWith('.DS_Store', 'test/.DS_Store'), [EXIT.passed, null, undefined]);
  // The user's own list, and the list of this clone.
  for (const name of ['Thumbs.db', 'desktop.ini'])
    assert.deepEqual(await verifyWith(name), [
      EXIT.domainBlocked,
      'dirty_tree',
      `The checkout holds what is neither committed nor ignored by a .gitignore in the project: "${name}". The operating system writes such files by itself. Add the line "${name}" to .gitignore and commit it. Your own ignore list and .git/info/exclude do not count, because they are not part of the commit.`,
    ]);
  assert.deepEqual(await verifyWith('notes.txt'), [
    EXIT.domainBlocked,
    'dirty_tree',
    'The checkout holds what is neither committed nor ignored by a .gitignore in the project: "notes.txt". Commit what belongs to your change, and add what a command left behind to .gitignore. Your own ignore list and .git/info/exclude do not count, because they are not part of the commit. Git status does not show an empty folder.',
  ]);
});

test('the line for .gitignore stands there only when every entry is a file of an operating system', () => {
  assert.match(
    cures.untracked(['.DS_Store', 'src/.DS_Store']),
    /: "\.DS_Store", "src\/\.DS_Store"\. .* Add the line "\.DS_Store" to \.gitignore/u,
  );
  assert.match(
    cures.untracked(['.DS_Store', 'src/Thumbs.db']),
    /Add the lines "\.DS_Store", "Thumbs\.db" to \.gitignore/u,
  );
  const left = ['1', '2', '3', '4', '5'].map((name) => `${name}/.DS_Store`);
  for (const paths of [
    ['.DS_Store', 'out.log'],
    [...left, 'out.log'],
    ['.DS_Store/'],
    ['a.DS_Store'],
  ])
    assert.doesNotMatch(cures.untracked(paths), /operating system/u, paths.join(' '));
});
