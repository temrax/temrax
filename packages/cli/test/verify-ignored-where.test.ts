// `temrax verify run` on a file that Git ignores. A `.gitignore` in the project counts. The user's own list and
// `.git/info/exclude` do not, although `git status` is clean, and the sentence says so. Every name is invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures, untrackedCure } from '../src/cures.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { project } from './support/init-project.ts';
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
      `The checkout holds what is neither committed nor ignored by a .gitignore in the project: "${name}". The operating system writes such files by itself. Add the line "/${name}" to .gitignore and commit it. Your own ignore list and .git/info/exclude do not count, because they are not part of the commit.`,
    ]);
  // A tool hides its folder itself.
  const pytest = join(w.repository, 'test', '.pytest_cache');
  mkdirSync(pytest);
  writeFileSync(join(pytest, '.gitignore'), '# made by the tool\n*\n');
  assert.deepEqual(await verifyWith(), [
    EXIT.domainBlocked,
    'dirty_tree',
    'The checkout holds what is neither committed nor ignored by a .gitignore in the project: "test/.pytest_cache/". A tool fills "test/.pytest_cache/" anew and hides it with a .gitignore of its own, so git status does not show it. Add the line "test/.pytest_cache/" to .gitignore and commit it. Your own ignore list and .git/info/exclude do not count, because they are not part of the commit.',
  ]);
  rmSync(pytest, { recursive: true });
  // The file that Claude Code writes for one person.
  const allowed = '.claude/settings.local.json';
  mkdirSync(join(w.repository, '.claude'));
  writeFileSync(join(w.repository, '.claude', 'settings.json'), '{}\n');
  git(w.repository, ['add', '--force', '.claude/settings.json']);
  git(w.repository, ['commit', '--quiet', '--message', 'Set up']);
  writeFileSync(list, `Thumbs.db\nnotes.txt\n**/${allowed}\n`);
  const [, , saved] = await verifyWith(allowed);
  assert.match(
    saved,
    /Claude Code writes "\.claude\/settings\.local\.json" when you allow a command for good, and ignores it only in your own list\. Add the line "\.claude\/settings\.local\.json" to \.gitignore and commit it\./u,
  );
  assert.deepEqual(await verifyWith('notes.txt'), [
    EXIT.domainBlocked,
    'dirty_tree',
    'The checkout holds what is neither committed nor ignored by a .gitignore in the project: "notes.txt". Commit what belongs to your change, and add what a command left behind to .gitignore. Your own ignore list and .git/info/exclude do not count, because they are not part of the commit. Git status does not show an empty folder.',
  ]);
});

test('the line for .gitignore stands there only when every entry is a file of an operating system', () => {
  assert.match(
    cures.untracked(['.DS_Store', 'src/.DS_Store']),
    /: "\.DS_Store", "src\/\.DS_Store"\. .* Add the lines "\/\.DS_Store", "src\/\.DS_Store" to \.gitignore/u,
  );
  assert.match(
    cures.untracked(['.DS_Store', 'src/Thumbs.db']),
    /Add the lines "\/\.DS_Store", "src\/Thumbs\.db" to \.gitignore/u,
  );
  const husky = (path: string) => (path === '.husky/_/' ? 'hidden' : 'other');
  assert.match(
    cures.untracked(['.DS_Store', '.husky/_/'], husky),
    /by itself\. A tool fills "\.husky\/_\/" anew .* Add the lines "\/\.DS_Store", "\.husky\/_\/" to/u,
  );
  const mixed = cures.untracked(['.husky/_/', 'out.log'], husky);
  assert.match(mixed, /Commit what belongs to your change/u);
  assert.match(mixed, /Add the line "\.husky\/_\/" to \.gitignore/u);
  assert.equal(
    cures.untracked(['.claude/'], () => 'empty'),
    'The checkout holds what is neither committed nor ignored by a .gitignore in the project: ".claude/". No file lies in ".claude/", and git status does not show an empty folder. Delete it, or commit a file in it if the project needs it.',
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

test('a worktree inside the checkout and self-hidden folders ask Git before advising .gitignore', async (t) => {
  const { folder } = project(t, { 'a.txt': '', 'src/b.txt': '' });
  const target = { repository: folder, git: gitPath() };
  const hint = async () => (await untrackedCure(target, git(folder, ['rev-parse', 'HEAD'])))!;

  // A worktree inside the checkout never gets a .gitignore suggestion.
  const inside = join(folder, '.claude', 'worktrees', 'next');
  git(folder, ['worktree', 'add', '--quiet', '-b', 'next', inside]);
  const said = await hint();
  assert.match(
    said,
    /A worktree of this repository lies in "\.claude\/", and the test tool would count its tests/u,
  );
  assert.match(said, /Run Temrax in that worktree, or remove it with "git worktree remove"\./u);
  assert.doesNotMatch(said, /\.gitignore and commit|Commit what belongs/u);
  git(folder, ['worktree', 'remove', inside]);
  assert.equal(git(folder, ['status', '--porcelain']), '');
  assert.equal(await hint(), null);
  rmSync(join(folder, '.claude'), { recursive: true, force: true });

  // Another repository is no worktree of this one, and nobody is told to delete a file.
  mkdirSync(join(folder, 'other', 'deep'), { recursive: true });
  git(join(folder, 'other'), ['init', '--quiet']);
  writeFileSync(join(folder, 'other', 'deep', 'x'), '');
  const foreignRepo = await hint();
  assert.match(foreignRepo, /Commit what belongs to your change/u);
  assert.doesNotMatch(foreignRepo, /worktree|[Dd]elete/u);
  rmSync(join(folder, 'other'), { recursive: true, force: true });

  // A folder with a bare `*` hides everything in Git -> hidden-folder advice.
  mkdirSync(join(folder, 'cache'));
  writeFileSync(join(folder, 'cache', '.gitignore'), '*\n');
  writeFileSync(join(folder, 'cache', 'item.tmp'), '');
  assert.equal(git(folder, ['status', '--porcelain', '--untracked-files=all']), '');
  const selfHidden = await hint();
  assert.match(
    selfHidden,
    /A tool fills "cache\/" anew and hides it with a \.gitignore of its own, so git status does not show it\. Add the line "\/cache\/" to \.gitignore and commit it\./u,
  );
  rmSync(join(folder, 'cache'), { recursive: true, force: true });

  // A folder whose `.gitignore` shows visible files (negation OR leading space before `*`)
  // must NOT be treated as self-hidden and must NOT advise ignoring the folder.
  for (const rules of ['*\n!keep.ts\n', ' *\n', '*\n!.gitignore\n'] as const) {
    mkdirSync(join(folder, 'output'));
    writeFileSync(join(folder, 'output', '.gitignore'), rules);
    writeFileSync(join(folder, 'output', 'keep.ts'), '');
    assert.notEqual(
      git(folder, ['status', '--porcelain', '--untracked-files=all']),
      '',
      JSON.stringify(rules),
    );
    const shown = await hint();
    assert.match(shown, /Commit what belongs to your change/u, JSON.stringify(rules));
    assert.doesNotMatch(shown, /A tool fills|Add the line/u, JSON.stringify(rules));
    rmSync(join(folder, 'output'), { recursive: true, force: true });
  }
});

test('following the advice leaves new source visible in a folder of the same name', async (t) => {
  const { folder } = project(t, { 'src/cart.js': '' });
  const target = { repository: folder, git: gitPath() };
  const hint = async () => (await untrackedCure(target, git(folder, ['rev-parse', 'HEAD'])))!;
  for (const name of ['#cache', 'cache', 'cache[1]']) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, '.gitignore'), '*\n');
    writeFileSync(join(folder, name, 'item.tmp'), '');
  }
  mkdirSync(join(folder, 'src', 'cache'));
  writeFileSync(join(folder, 'src', 'cache', 'store.js'), '');
  const before = await hint();
  const lines = /Add the lines (.+?) to \.gitignore/u.exec(before)?.[1];
  assert.ok(lines, before);
  const rules = lines.split(', ').map((line) => line.slice(1, -1));
  writeFileSync(join(folder, '.gitignore'), rules.join('\n') + '\n');
  git(folder, ['add', '.gitignore']);
  git(folder, ['commit', '--quiet', '-m', 'Ignore the three caches']);
  assert.equal(
    git(folder, ['status', '--porcelain', '--untracked-files=all']),
    '?? src/cache/store.js',
  );
  assert.deepEqual(rules.sort(), ['/#cache/', '/cache/', '/cache\\[1\\]/']);
  const after = await hint();
  assert.match(after, /"src\/cache\//u);
  assert.doesNotMatch(after, /A tool fills/u);
});
