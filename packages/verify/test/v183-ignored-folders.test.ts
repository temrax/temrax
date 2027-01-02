// V1.83 addendum counter-tests: an untracked folder whose every file is ignored by committed
// `.gitignore` rules (e.g. `__pycache__/*.pyc` under `*.py[cod]`) counts as ignored, and so does one
// that holds no file at all (V1.195), while folders with any unignored file/link, folders with an
// uncommitted `.gitignore`, and folders holding special files stay `dirty_tree`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  commitIndex,
  isWorkingTreeClean,
  openedName,
  untrackedAdditions,
  workingTreeDifference,
} from '../src/git.ts';
import { admitPlan, executePlan, type Admission } from '../src/index.ts';
import { toyWorld } from './support/approved.ts';
import { ends, executionWorld } from './support/execution.ts';
import { linksToFiles } from './support/links.ts';
import { allGreen } from './support/execution-cases.ts';
import { temporaryFolder, volumeJunction } from './support/world.ts';

const reasonOf = (admission: Admission) =>
  admission.outcome === 'refused' ? admission.reason : admission.outcome;

test('an untracked folder holding only ignored files (including nested) is clean; adding an unignored file refuses', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.py[cod]\n*.class\n' },
  });
  const root = world.toy.repository;

  // Flat `__pycache__/` with only ignored `*.pyc` files.
  mkdirSync(join(root, 'toy', '__pycache__'), { recursive: true });
  writeFileSync(join(root, 'toy', '__pycache__', 'alpha.cpython-312.pyc'), 'bytecode');

  // Nested folders holding only ignored files (`a/b/c/Foo.class`).
  mkdirSync(join(root, 'nested', 'deep', 'classes'), { recursive: true });
  writeFileSync(join(root, 'nested', 'deep', 'classes', 'Foo.class'), 'classbytes');

  const target = { repository: root, git: world.toy.git };
  const idx = commitIndex(target, world.head);
  try {
    assert.deepEqual(await idx.untrackedFiles(true), []);
  } finally {
    await idx.close();
  }
  assert.equal(await workingTreeDifference(target, world.head), null);
  assert.equal(await isWorkingTreeClean(target, world.head), true);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');

  // Adding a single unignored file inside the nested folder makes it dirty immediately.
  const extra = join(root, 'nested', 'deep', 'classes', 'notes.txt');
  writeFileSync(extra, 'unignored\n');
  assert.equal(await isWorkingTreeClean(target, world.head), false);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');

  // Removing that file restores cleanliness.
  rmSync(extra);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('truly empty folders (flat, nested, or sibling beside ignored files) are no change', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = world.toy.repository;

  // Flat truly empty folder.
  mkdirSync(join(root, 'truly-empty'));
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  rmSync(join(root, 'truly-empty'), { recursive: true });

  // Nested truly empty folder (`outer/inner/`).
  mkdirSync(join(root, 'outer', 'inner'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  rmSync(join(root, 'outer'), { recursive: true });

  // Sibling empty subfolder beside an ignored-only branch (`mix/has/a.pyc` + `mix/empty/`).
  mkdirSync(join(root, 'mix', 'has'), { recursive: true });
  writeFileSync(join(root, 'mix', 'has', 'a.pyc'), 'pyc');
  mkdirSync(join(root, 'mix', 'empty'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  // A file in the empty sibling is a change.
  writeFileSync(join(root, 'mix', 'empty', 'file'), '');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');

  // Removing the sibling lets the ignored-only branch pass cleanly.
  rmSync(join(root, 'mix', 'empty'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('one file in a folder without any makes it a change, at any depth and beside ignored files', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = world.toy.repository;
  // As the generators of Spring and Gradle leave them, and beside a file that a rule matches.
  const folders = ['flat', 'toy/static', 'outer/inner', 'mix/empty', 'mix/a/b/c'];
  for (const folder of folders) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, 'mix', 'a.pyc'), 'pyc');
  assert.equal(await workingTreeDifference(world.toy, world.head), null);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  const list = join(temporaryFolder(t, 'v195-list'), 'list');
  const cleanAgain = async (what: string) => {
    assert.deepEqual(await untrackedAdditions(world.toy, world.head), [], what);
    assert.equal(await workingTreeDifference(world.toy, world.head), null, what);
    // Admission takes no list of the user from the settings of the repository.
    world.toy.run('config', '--unset', 'core.excludesFile');
    assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted', what);
    world.toy.run('config', 'core.excludesFile', list);
  };
  // One file in the deepest folder, also a hidden one and one that only a list of the user ignores.
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\n*.excl\n');
  writeFileSync(list, '*.user\n');
  world.toy.run('config', 'core.excludesFile', list);
  execFileSync(world.toy.git, ['-C', root, 'check-ignore', '--quiet', 'flat/only.user']);
  for (const [folder, entry] of [
    ['flat', 'flat/'],
    ['toy/static', 'toy/static/'],
    ['outer/inner', 'outer/'],
    ['mix/empty', 'mix/'],
    ['mix/a/b/c', 'mix/'],
  ] as const)
    for (const name of ['file', '.hidden', 'only.excl', 'only.user']) {
      const file = join(root, folder, name);
      writeFileSync(file, '');
      assert.deepEqual(await untrackedAdditions(world.toy, world.head), [entry], name);
      assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree', name);
      rmSync(file);
      await cleanAgain(`${folder}/${name}`);
    }
  // A folder with the name of an ignore file or of a repository is something, though it is empty.
  for (const name of ['.gitignore', '.git']) {
    const named = join(root, 'outer', 'inner', name);
    mkdirSync(named);
    assert.deepEqual(await untrackedAdditions(world.toy, world.head), ['outer/'], name);
    assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree', name);
    rmdirSync(named);
    await cleanAgain(name);
  }
  // A link is something, wherever it leads, and so is a folder that nobody can read.
  const outside = temporaryFolder(t, 'v195-outside');
  const link = join(root, 'outer', 'inner', 'link');
  symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.deepEqual(await untrackedAdditions(world.toy, world.head), ['outer/']);
  assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree');
  unlinkSync(link);
  await cleanAgain('link');
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const closed = join(root, 'outer', 'inner');
    chmodSync(closed, 0o000);
    assert.deepEqual(await untrackedAdditions(world.toy, world.head), ['outer/']);
    assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree');
    chmodSync(closed, 0o755);
    await cleanAgain('closed');
  }
});

test('the folders of common tools pass with the rules that their projects bring, and only with those', async (t) => {
  // The lines as the generators write them: create-vite, Nx and Quarkus.
  const rules =
    '.vscode/*\n!.vscode/extensions.json\n.nx/cache\n.nx/workspace-data\n.quarkus/cli/\n';
  const world = await toyWorld(t, { baseFiles: { '.gitignore': `toy-build-output/\n${rules}` } });
  const root = world.toy.repository;
  world.toy.write({
    '.vscode/settings.json': '{}\n',
    '.nx/cache/one/result.json': '{}\n',
    '.nx/workspace-data/project-graph.json': '{}\n',
    '.quarkus/cli/plugins/catalog.json': '{}\n',
  });
  mkdirSync(join(root, '.nx', 'cache', 'cloud'));
  assert.equal(world.toy.run('status', '--porcelain'), '');
  assert.deepEqual(await untrackedAdditions(world.toy, world.head), []);
  // The file that the project wants in the commit, and a folder that hides itself.
  world.toy.write({ '.vscode/extensions.json': '{}\n', '.husky/_/.gitignore': '*' });
  assert.deepEqual([...(await untrackedAdditions(world.toy, world.head))].sort(), [
    '.husky/',
    '.vscode/',
  ]);
  rmSync(join(root, '.husky'), { recursive: true });
  rmSync(join(root, '.vscode', 'extensions.json'));
  assert.equal(await workingTreeDifference(world.toy, world.head), null);
  // A rule that nobody has committed yet ignores nothing: the changed file is a change by itself.
  writeFileSync(join(root, 'notes.tmp'), '');
  appendFileSync(join(root, '.gitignore'), '*.tmp\n');
  assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree');
});

test('a parent with nothing but folders that the commit ignores whole is no change, an ordinary file beside them is', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n.husky/_/\nvendor/bundle/\n' },
  });
  const root = world.toy.repository;
  const named = () => untrackedAdditions(world.toy, world.head);
  const admitted = async () => reasonOf(await admitPlan(world.admission()));
  // As Husky and Bundler leave them: ignore files, a repository and links of their own.
  const gem = 'vendor/bundle/ruby/3.4.0/gems/toy';
  world.toy.write({
    '.husky/_/.gitignore': '*',
    '.husky/_/husky.sh': 'x\n',
    [`${gem}/.gitignore`]: '*.log\n!kept.log\n',
    [`${gem}/kept.log`]: 'x\n',
    [`vendor/bundle/${'d/'.repeat(24)}deep.txt`]: 'x\n',
  });
  execFileSync(world.toy.git, ['init', '--quiet', join(root, gem)]);
  symlinkSync(root, join(root, gem, 'way'), process.platform === 'win32' ? 'junction' : 'dir');
  mkdirSync(join(root, 'vendor', 'cache'));
  if (process.platform !== 'win32') execFileSync('mkfifo', [join(root, gem, 'pipe')]);
  assert.equal(world.toy.run('status', '--porcelain'), '');
  assert.deepEqual(await named(), []);
  assert.equal(await admitted(), 'admitted');
  // An ordinary file beside such a folder, an ignore file beside it, and a folder that only looks like it.
  for (const [file, entry] of [
    ['.husky/pre-commit', '.husky/'],
    ['.husky/.gitignore', '.husky/'],
    ['.husky/_a/.gitignore', '.husky/'],
    ['vendor/notes.txt', 'vendor/'],
    ['vendor/.git', 'vendor/'],
    ['vendor/other/.git', 'vendor/'],
  ] as const) {
    world.toy.write({ [file]: '*\n' });
    assert.deepEqual(await named(), [entry], file);
    assert.equal(await admitted(), 'dirty_tree', file);
    rmSync(join(root, file));
    assert.deepEqual(await named(), [], file);
  }
  // With the ordinary file in the commit the parent is tracked, and nothing is left to name.
  world.toy.write({ '.husky/pre-commit': 'x\n', 'vendor/notes.txt': 'x\n' });
  world.toy.run('add', '--', '.husky/pre-commit', 'vendor/notes.txt');
  world.toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy parents');
  assert.deepEqual(await untrackedAdditions(world.toy, world.toy.run('rev-parse', 'HEAD')), []);
});

test('a folder that nobody can read is no change where the commit ignores it whole, and one anywhere else', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    return t.skip('here every folder can be read');
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\nvendor/bundle/\n*.rb\n' },
  });
  const { toy, head } = world;
  toy.write({ 'vendor/bundle/deep/a.rb': 'x\n', 'vendor/other/a.rb': 'x\n' });
  symlinkSync('a.rb', join(toy.repository, 'vendor/bundle/deep/link'));
  assert.equal(await workingTreeDifference(toy, head), null);
  // Without the right to list it, and with that right alone.
  for (const mode of [0o000, 0o444])
    for (const [path, difference] of [
      ['vendor/bundle', null],
      ['vendor/bundle/deep', null],
      // The rule for the files in it cannot say what else lies there.
      ['vendor/other', mode === 0o000 ? 'dirty_tree' : null],
      ['vendor', 'dirty_tree'],
    ] as const) {
      const folder = join(toy.repository, path);
      chmodSync(folder, mode);
      const label = `${path} ${mode.toString(8)}`;
      try {
        assert.equal(await workingTreeDifference(toy, head), difference, label);
        assert.deepEqual(
          await untrackedAdditions(toy, head),
          difference === null ? [] : ['vendor/'],
          label,
        );
        const admission = reasonOf(await admitPlan(world.admission()));
        assert.equal(admission, difference ?? 'admitted', label);
      } finally {
        chmodSync(folder, 0o755);
      }
    }
  assert.equal(await workingTreeDifference(toy, head), null);
});

test('a rule that no commit holds covers no parent, though it names the folder in it', async (t) => {
  const world = await toyWorld(t);
  const root = world.toy.repository;
  world.toy.write({ '.husky/_/.gitignore': '*', '.husky/_/husky.sh': 'x\n' });
  assert.deepEqual(await untrackedAdditions(world.toy, world.head), ['.husky/']);
  assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree');
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\n.husky/_/\n');
  assert.deepEqual(await untrackedAdditions(world.toy, world.head), ['.husky/']);
  assert.equal(await workingTreeDifference(world.toy, world.head), 'dirty_tree');
  // A rule of the commit that a later rule takes back covers nothing either.
  const back = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n.husky/_/\n!.husky/_/\n' },
  });
  back.toy.write({ '.husky/_/.gitignore': '*', '.husky/_/husky.sh': 'x\n' });
  assert.deepEqual(await untrackedAdditions(back.toy, back.head), ['.husky/']);
  assert.equal(await workingTreeDifference(back.toy, back.head), 'dirty_tree');
});

test('a tracked rule file with another spelling frees a folder only where Windows opens it as .gitignore', async (t) => {
  // On Windows NTFS, Git opens a tracked `.GITIGNORE` as `.gitignore` (same file on disk).
  // On case-sensitive systems, `.GITIGNORE` is not `.gitignore` and never frees the folder.
  for (const [name, difference] of [
    ['.gitignore', null],
    ['.GITIGNORE', process.platform === 'win32' ? null : 'dirty_tree'],
  ] as const) {
    const { toy } = await toyWorld(t);
    toy.write({ [`toy/${name}`]: '*.pyc\n' });
    toy.run('add', '--', `toy/${name}`);
    toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy rules');
    const head = toy.run('rev-parse', 'HEAD');
    assert.equal(await workingTreeDifference(toy, head), null, name);
    toy.write({ 'toy/cache/a.pyc': 'x' });
    assert.equal(await workingTreeDifference(toy, head), difference, name);
    // On case-sensitive systems, an untracked `.gitignore` beside a tracked `.GITIGNORE` must never pass.
    if (name === '.GITIGNORE' && process.platform !== 'win32') {
      toy.write({ 'toy/.gitignore': '*.pyc\n' });
      assert.equal(
        await workingTreeDifference(toy, head),
        'dirty_tree',
        'untracked beside tracked',
      );
    }
  }
});

test('folders without a file count up to the depth that Git can answer for', async (t) => {
  const { toy, head } = await toyWorld(t);
  mkdirSync(join(toy.repository, 'deep', ...new Array<string>(22).fill('d')), { recursive: true });
  assert.deepEqual(await untrackedAdditions(toy, head), []);
  assert.equal(await workingTreeDifference(toy, head), null);
  mkdirSync(join(toy.repository, 'deep', ...new Array<string>(23).fill('d')));
  assert.deepEqual(await untrackedAdditions(toy, head), ['deep/']);
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
});

test('a tracked file or folder that nobody can read never counts as clean, nor does a line break in a name', async (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0)
    return t.skip('here every file can be read, or no name holds a line break');
  const { toy, head } = await toyWorld(t);
  for (const path of ['toy/src/alpha.ts', 'toy/src', 'toy']) {
    const place = join(toy.repository, path);
    const mode = lstatSync(place).mode;
    chmodSync(place, 0o000);
    try {
      const answer = await workingTreeDifference(toy, head).catch(() => 'an error');
      assert.ok(answer === 'an error' || answer === 'dirty_tree', `${path}: ${answer}`);
    } finally {
      chmodSync(place, mode);
    }
    assert.equal(await workingTreeDifference(toy, head), null, path);
  }
  toy.write({ 'toy/one\ntwo.txt': 'x\n' });
  toy.run('add', '--all', 'toy');
  toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy line break');
  assert.equal(await workingTreeDifference(toy, toy.run('rev-parse', 'HEAD')), 'dirty_tree');
});

test('a rule covers the parent only for the commits that hold it', async (t) => {
  const { toy, head } = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n.husky/_/\n' },
  });
  toy.write({ '.husky/_/.gitignore': '*', '.husky/_/husky.sh': 'x\n' });
  assert.deepEqual(await untrackedAdditions(toy, head), []);
  assert.equal(await workingTreeDifference(toy, head), null);
  // A later commit takes it back.
  toy.write({ '.gitignore': 'toy-build-output/\n' });
  toy.run('add', '--', '.gitignore');
  toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy rule taken back');
  const later = toy.run('rev-parse', 'HEAD');
  assert.deepEqual(await untrackedAdditions(toy, later), ['.husky/']);
  assert.equal(await workingTreeDifference(toy, later), 'dirty_tree');
});

test('a link to a file is one entry on every system: clean where a rule of the commit matches it, else a change', async (t) => {
  if (!linksToFiles(t)) return;
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\nvendor/bundle/\n' },
  });
  const { toy, head } = world;
  const root = toy.repository;
  const lay = (target: string, path: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path), 'file');
    assert.equal(lstatSync(join(root, path)).isSymbolicLink(), true, path);
  };
  const says = async (named: readonly string[], what: string) => {
    assert.deepEqual(await untrackedAdditions(toy, head), named, what);
    const difference = named.length === 0 ? null : 'dirty_tree';
    assert.equal(await workingTreeDifference(toy, head), difference, what);
    assert.equal(reasonOf(await admitPlan(world.admission())), difference ?? 'admitted', what);
  };
  // Matched by a rule, wherever they lead, and one in a folder that the commit ignores as a whole.
  lay('../toy/src/alpha.ts', 'matched/a.pyc');
  lay('nowhere', 'matched/b.pyc');
  lay('../../toy/src/alpha.ts', 'vendor/bundle/any');
  mkdirSync(join(root, 'empty', 'inner'), { recursive: true });
  await says([], 'matched');
  // Matched by none: beside a matched one, one that leads nowhere, and one in a folder without a file.
  for (const [target, path, entry] of [
    ['../toy/src/alpha.ts', 'matched/notes.txt', 'matched/'],
    ['nowhere', 'matched/notes.txt', 'matched/'],
    ['nowhere', 'alone/notes.txt', 'alone/'],
    ['../../toy/src/alpha.ts', 'empty/inner/notes.txt', 'empty/'],
    ['../toy/src/alpha.ts', 'vendor/any', 'vendor/'],
  ] as const) {
    lay(target, path);
    await says([entry], `${path} to ${target}`);
    unlinkSync(join(root, path));
    await says([], `${path} undone`);
  }
});

test('a rule of the commit counts whatever its bytes are, a negated one as well', async (t) => {
  // The second one is in plain ASCII, the first one is no UTF-8. Both match `a.pyc` alone.
  for (const letters of [Buffer.from([0x61, 0xff]), Buffer.from('ab')])
    for (const [before, difference] of [
      ['cache/[', null],
      ['cache/*.pyc\n!cache/[', 'dirty_tree'],
    ] as const) {
      const world = await toyWorld(t);
      const { toy } = world;
      const rules = [Buffer.from(`toy-build-output/\n${before}`), letters, Buffer.from('].pyc\n')];
      writeFileSync(join(toy.repository, '.gitignore'), Buffer.concat(rules));
      toy.run('add', '--', '.gitignore');
      toy.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy rule');
      const head = toy.run('rev-parse', 'HEAD');
      toy.write({ 'cache/a.pyc': 'x' });
      const what = `${before}${letters.toString('hex')}`;
      const status = toy.run('status', '--porcelain', '--untracked-files=all');
      assert.equal(status, difference === null ? '' : '?? cache/a.pyc', what);
      assert.deepEqual(
        await untrackedAdditions(toy, head),
        difference === null ? [] : ['cache/'],
        what,
      );
      assert.equal(await workingTreeDifference(toy, head), difference, what);
    }
});

test('an ignored file at a limit is clean, and one beyond it makes its folder a change', async (t) => {
  const { toy, head } = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = toy.repository;
  // A path below `long` that has this many bytes from the root of the file system.
  const ofBytes = (bytes: number) => {
    let left = bytes - Buffer.byteLength(join(root, 'long'), 'utf8') - 1;
    const parts = ['long'];
    for (; left > 240; left -= 201) parts.push('d'.repeat(200));
    const path = [...parts, `${'d'.repeat(left - 4)}.pyc`].join('/');
    assert.equal(Buffer.byteLength(join(root, path), 'utf8'), bytes);
    return path;
  };
  // 23 folders above the file, and 24.
  const pairs = [[`deep/${'d/'.repeat(22)}a.pyc`, `deep/${'d/'.repeat(23)}a.pyc`]];
  // macOS opens no path of more than 1,024 bytes, and only Windows takes `a.` for `a`.
  if (process.platform !== 'darwin') pairs.push([ofBytes(3899), ofBytes(3900)]);
  if (process.platform === 'win32') pairs.push(['dot/a/x.pyc', 'dot/a./x.pyc']);
  for (const [within, beyond] of pairs as [string, string][]) {
    const [inside, outside] = [within, beyond].map((path) => join(root, ...path.split('/')));
    mkdirSync(dirname(inside!), { recursive: true });
    writeFileSync(inside!, 'x');
    const clean = async () => {
      assert.deepEqual(await untrackedAdditions(toy, head), [], within);
      assert.equal(await workingTreeDifference(toy, head), null, within);
    };
    await clean();
    mkdirSync(dirname(outside!), { recursive: true });
    writeFileSync(outside!, 'x');
    assert.deepEqual(await untrackedAdditions(toy, head), [`${within.split('/')[0]}/`], beyond);
    assert.equal(await workingTreeDifference(toy, head), 'dirty_tree', beyond);
    unlinkSync(outside!);
    if (dirname(outside!) !== dirname(inside!)) rmdirSync(dirname(outside!));
    await clean();
  }
});

test('a folder may hold 100,000 ignored files and not one more', async (t) => {
  // The count is the same code everywhere. A hosted Windows runner needs 40 seconds for so many files.
  if (process.platform === 'win32') return t.skip('the order asks for the number elsewhere');
  const { toy, head } = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const folder = join(toy.repository, 'many');
  mkdirSync(folder);
  for (let first = 0; first < 100_000; first += 500)
    await Promise.all(
      Array.from({ length: 500 }, (_, at) => writeFile(join(folder, `${first + at}.pyc`), '')),
    );
  assert.deepEqual(await untrackedAdditions(toy, head), []);
  assert.equal(await workingTreeDifference(toy, head), null);
  const last = join(folder, '100000.pyc');
  writeFileSync(last, '');
  assert.deepEqual(await untrackedAdditions(toy, head), ['many/']);
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
  rmSync(last);
  assert.equal(await workingTreeDifference(toy, head), null);
  // A folder counts as a file does.
  const more = join(folder, 'more');
  mkdirSync(more);
  assert.deepEqual(await untrackedAdditions(toy, head), ['many/']);
  assert.equal(await workingTreeDifference(toy, head), 'dirty_tree');
  rmSync(more, { recursive: true });
  assert.equal(await workingTreeDifference(toy, head), null);
});

test('links, uncommitted .gitignore, and special files inside untracked folders are handled safely', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = world.toy.repository;
  const outside = temporaryFolder(t, 'v183-link-outside');
  writeFileSync(join(outside, 'secret.txt'), 'outside\n');

  // 1. An uncommitted self-ignoring `.gitignore` (lowercase or uppercase) or `.git` inside an
  // untracked folder cannot hide it.
  for (const name of ['.gitignore', '.GITIGNORE']) {
    mkdirSync(join(root, 'self-ign'));
    writeFileSync(join(root, 'self-ign', name), '*\n');
    writeFileSync(join(root, 'self-ign', 'payload.txt'), 'hidden\n');
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', name);
    rmSync(join(root, 'self-ign'), { recursive: true });
  }
  mkdirSync(join(root, 'nested-git', '.git'), { recursive: true });
  writeFileSync(join(root, 'nested-git', 'a.pyc'), 'pyc');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(root, 'nested-git'), { recursive: true });

  // 2. An unignored link/junction inside an ignored-only folder MUST refuse regardless of its
  // target (empty folder, only ignored files, bare .git repo, missing/dangling, or file inside).
  const outEmpty = temporaryFolder(t, 'v183-link-empty');
  const outIgnored = temporaryFolder(t, 'v183-link-ignored');
  writeFileSync(join(outIgnored, 'only.pyc'), 'pyc');
  const outBareGit = temporaryFolder(t, 'v183-link-bare');
  execFileSync(world.toy.git, ['init', '--bare', '--quiet', outBareGit], { stdio: 'pipe' });
  const outMissing = join(temporaryFolder(t, 'v183-link-missing-parent'), 'absent');

  mkdirSync(join(root, 'cache'));
  writeFileSync(join(root, 'cache', 'a.pyc'), 'pyc');
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  for (const [label, target] of [
    ['outside-unignored', outside],
    ['outside-empty', outEmpty],
    ['outside-ignored-only', outIgnored],
    ['outside-bare-git', outBareGit],
  ] as const) {
    symlinkSync(target, join(root, 'cache', 'escape'), linkKind);
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', label);
    unlinkSync(join(root, 'cache', 'escape'));
  }
  // Dangling junction/symlink target (create target, link, then remove target).
  mkdirSync(outMissing);
  symlinkSync(outMissing, join(root, 'cache', 'escape-missing'), linkKind);
  rmSync(outMissing, { recursive: true, force: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', 'dangling-junction');
  unlinkSync(join(root, 'cache', 'escape-missing'));

  // A link matched only by `.git/info/exclude` (never read) or a negated `!keep.pyc` rule refuses.
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\n*.excl\n');
  symlinkSync(outEmpty, join(root, 'cache', 'from-exclude.excl'), linkKind);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', 'info-exclude');
  unlinkSync(join(root, 'cache', 'from-exclude.excl'));

  // 3. An ignored link (`*.pyc` in committed `.gitignore`) pointing outside is never followed and counts as ignored.
  symlinkSync(outside, join(root, 'cache', 'out.pyc'), linkKind);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  rmSync(join(root, 'cache'), { recursive: true });

  // 3b. A negated rule (`!keep.pyc`) in committed `.gitignore` refuses a link matching it.
  const negWorld = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n!keep.pyc\n' },
  });
  mkdirSync(join(negWorld.toy.repository, 'cache'));
  writeFileSync(join(negWorld.toy.repository, 'cache', 'a.pyc'), 'pyc');
  symlinkSync(outEmpty, join(negWorld.toy.repository, 'cache', 'keep.pyc'), linkKind);
  assert.equal(reasonOf(await admitPlan(negWorld.admission())), 'dirty_tree', 'negated-gitignore');
  unlinkSync(join(negWorld.toy.repository, 'cache', 'keep.pyc'));
  assert.equal(reasonOf(await admitPlan(negWorld.admission())), 'admitted');

  // 4. POSIX-only: dangling links, self-loop symlink, overlong (>4000B) path, and a FIFO.
  if (process.platform !== 'win32') {
    mkdirSync(join(root, 'posix-links'));
    writeFileSync(join(root, 'posix-links', 'a.pyc'), 'pyc');
    // Unignored dangling symlink refuses.
    symlinkSync('/does/not/exist', join(root, 'posix-links', 'dangling'));
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
    unlinkSync(join(root, 'posix-links', 'dangling'));

    // Ignored symlink loop (`..`) never recurses infinitely and passes as ignored.
    symlinkSync('..', join(root, 'posix-links', 'loop.pyc'));
    assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
    unlinkSync(join(root, 'posix-links', 'loop.pyc'));

    // A special file (FIFO) inside an ignored-only folder still refuses.
    execFileSync('mkfifo', [join(root, 'posix-links', 'pipe')]);
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
    rmSync(join(root, 'posix-links'), { recursive: true });

    // An ignored-only folder with a nested path approaching Git's 4096-byte PATH_MAX fails closed. macOS
    // opens no path of more than 1,024 bytes, so the test cannot make one there.
    if (process.platform !== 'darwin') {
      const segment = 'd'.repeat(180);
      const deepSegments = Array.from({ length: 22 }, () => segment);
      const deepDir = join(root, 'deep-ignored', ...deepSegments);
      assert.ok(
        Buffer.byteLength(deepDir, 'utf8') >= 3900 && Buffer.byteLength(deepDir, 'utf8') < 4080,
      );
      mkdirSync(deepDir, { recursive: true });
      writeFileSync(join(deepDir, 'a.pyc'), 'pyc');
      writeFileSync(join(root, 'deep-ignored', 'top.pyc'), 'pyc');
      assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree', 'overlong-path');
      rmSync(join(root, 'deep-ignored'), { recursive: true });
    }
  }
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('one listing names every folder that holds more than ignored files, and no other', async (t) => {
  // Where case counts, Git takes this name for an ordinary file, which a rule can hide.
  const capital = process.platform === 'linux' ? '.GITIGNORE\n' : '';
  // HFS+ passes over the character in it. Elsewhere it is an ordinary name, which a rule can hide.
  const hidden = '.git\u200cignore';
  // The last one matches everything in a folder `own-…`, so that only a name in it can count.
  const rules = `toy-build-output/\n*.py[cod]\n*.class\n!keep.pyc\n${hidden}\n${capital}own-*/*\n`;
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': rules, 'docs/.gitignore': '*.log\n' },
  });
  const root = world.toy.repository;
  const write = (path: string, text = 'x') => {
    const file = join(root, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const link = (target: string, path: string) =>
    symlinkSync(target, join(root, ...path.split('/')), kind);
  const outside = temporaryFolder(t, 'v183-outside');
  writeFileSync(join(outside, 'secret.txt'), 'x');
  writeFileSync(join(outside, '.gitignore'), '*\n');
  const outsideIgnored = temporaryFolder(t, 'v183-outside-ignored');
  writeFileSync(join(outsideIgnored, 'a.pyc'), 'x');
  const gone = join(temporaryFolder(t, 'v183-gone'), 'target');
  mkdirSync(gone);
  // A user's own ignore file, which Git reads by itself.
  const user = temporaryFolder(t, 'v183-user');
  writeFileSync(join(user, 'ignore'), '*.user\n');
  const file = join(user, 'ignore').replaceAll('\\', '/');
  writeFileSync(join(user, 'gitconfig'), `[core]\n\texcludesFile = "${file}"\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  });
  process.env.GIT_CONFIG_GLOBAL = join(user, 'gitconfig');
  mkdirSync(join(user, 'git'));
  writeFileSync(join(user, 'git', 'ignore'), '*.user\n');
  const xdg = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  });
  process.env.XDG_CONFIG_HOME = user;

  // Only ignored files, and ignored links that nobody follows: outside, and round in a circle.
  write('clean-flat/__pycache__/a.pyc');
  write('clean-nested/deep/classes/A.class');
  write('clean-links/a.pyc');
  write('clean-names/a b.pyc');
  write('clean-names/über.pyc');
  mkdirSync(join(root, 'clean-link-alone'));
  link(outside, 'clean-link-alone/out.pyc');
  write('own-near/.gitkeep');
  write('own-near/.gitignore.cache');
  write('own-near/git');
  // The rule stands in an ignore file further down, which the commit holds too.
  write('docs/logs/a.log');
  link(outside, 'clean-links/out.pyc');
  link(join(root, 'clean-links'), 'clean-links/self.pyc');
  const target = { repository: root, git: world.toy.git };
  assert.equal(await workingTreeDifference(target, world.head), null);

  // Folders without a file are never listed, alone or beside ignored files.
  mkdirSync(join(root, 'empty', 'inner'), { recursive: true });
  assert.equal(await workingTreeDifference(target, world.head), null);
  mkdirSync(join(root, 'empty-flat'));
  write('gap/a.pyc');
  mkdirSync(join(root, 'gap', 'inner'));
  write('deep-file/x/a.pyc');
  write('deep-file/x/y/notes.txt');
  write('link/a.pyc');
  // An ignored link beside it does not cover it.
  link(outside, 'link/out.pyc');
  link(outsideIgnored, 'link/escape');
  write('link-alone/a.pyc');
  link(outsideIgnored, 'link-alone/escape');
  write('dangling/a.pyc');
  link(gone, 'dangling/escape');
  rmSync(gone, { recursive: true });
  // Rules of the user alone. The second one matches a clean folder, whose file the commit ignores.
  appendFileSync(join(root, '.git', 'info', 'exclude'), '\n*.excl\n__pycache__/\n');
  write('exclude-file/only.excl');
  write('user-file/only.user');
  // Git itself hides this file, so the rule of the user is in force.
  execFileSync(world.toy.git, ['-C', root, 'check-ignore', '--quiet', 'user-file/only.user']);
  write('negated/keep.pyc');
  write('negated/a.pyc');
  write('own-flat/a.pyc');
  write('own-flat/.gitignore', '*\n');
  // An ignore file further down counts, unless the commit ignores the folder that it lies in.
  write('rule-below/a.pyc');
  write('rule-below/sub/.gitignore', '*\n');
  write('rule-below/sub/payload.txt');
  write('rule-alone/sub/.gitignore', '*\n');
  write('rule-alone/sub/a.pyc');
  write('own-rule/a.pyc');
  write('own-rule/sub/.gitignore', '*\n');
  write('own-rule/sub/payload.txt');
  write('own-capital/a.pyc');
  write('own-capital/.GITIGNORE', '*\n');
  write('own-hidden/a.pyc');
  write(`own-hidden/${hidden}`, '*\n');
  write('own-hidden-git/a.pyc');
  write('own-hidden-git/.g\u200dit/b.pyc');
  // Rules that no commit holds, in a folder that is tracked.
  write('toy/.gitignore', '.gitignore\n*.tmp\n');
  write('toy/fresh/a.tmp');
  write('own-git/a.pyc');
  write('own-git/.git/b.pyc');
  write('own-git-capital/a.pyc');
  write('own-git-capital/.GIT/b.pyc');
  write('own-git-file/a.pyc');
  write('own-git-file/.git', 'gitdir: nowhere\n');
  write('own-git-real/a.pyc');
  execFileSync(world.toy.git, ['init', '--quiet', join(root, 'own-git-real')]);
  const expected = [
    ...['dangling/', 'deep-file/', 'exclude-file/', 'link/', 'negated/'],
    ...['own-capital/', 'own-git/', 'own-hidden/', 'own-hidden-git/', 'user-file/'],
    ...['rule-below/', 'rule-alone/'],
  ];
  expected.push('toy/fresh/', 'link-alone/', 'own-flat/', 'own-git-capital/');
  expected.push('own-git-file/', 'own-git-real/');
  if (process.platform === 'win32') {
    // Windows opens `dotted` for this name, so Git finds nothing there and can answer for nothing.
    write('dotted./payload.txt');
    write('dotted-ignored./a.pyc');
    write('dotted-below/inner./a.pyc');
    write('own-dotted/a.pyc');
    write('own-dotted/payload.');
    write('own-volume/a.pyc');
    volumeJunction(outsideIgnored, join(root, 'own-volume', 'inner'));
    mkdirSync(join(root, 'volume-below'));
    volumeJunction(outsideIgnored, join(root, 'volume'));
    volumeJunction(outsideIgnored, join(root, 'volume-below', 'inner'));
    write('volume-below/a.pyc');
    // A rule matches the name of this one, but not what lies behind it.
    write('volume-matched/a.pyc');
    volumeJunction(outside, join(root, 'volume-matched', 'inner.pyc'));
    expected.push(
      'dotted./',
      'dotted-ignored./',
      'dotted-below/',
      'own-dotted/',
      'own-volume/',
      'volume/',
      'volume-below/',
      'volume-matched/',
    );
  }
  if (process.platform !== 'win32') {
    write('pipe/a.pyc');
    execFileSync('mkfifo', [join(root, 'pipe', 'b.pyc')]);
    expected.push('pipe/');
  }
  // One folder more than Git can answer for, and the last that it can.
  write(`deep/${'d/'.repeat(23)}a.pyc`);
  write(`deeper/${'d/'.repeat(24)}a.pyc`);
  write(`clean-deep/${'d/'.repeat(22)}a.pyc`);
  expected.push('deep/', 'deeper/');
  // Close to the longest path that Git reads, which is longer than any on macOS. Two bytes for each
  // letter, so that a count of letters is far below.
  if (process.platform !== 'darwin') {
    const folder = `${'ü'.repeat(122)}/`;
    const long = `long/${folder.repeat(16)}a.pyc`;
    assert.ok(Buffer.byteLength(long, 'utf8') >= 3900 && join(root, long).length < 3900);
    write(long);
    write(`clean-long/${folder.repeat(14)}a.pyc`);
    expected.push('long/');
    // To the byte: a full path of 3,900 bytes, and one of 3,899.
    const ofBytes = (name: string, bytes: number) => {
      let left = bytes - Buffer.byteLength(join(root, name), 'utf8') - 1;
      const parts = [name];
      for (; left > 240; left -= 201) parts.push('d'.repeat(200));
      parts.push(`${'d'.repeat(left - 4)}.pyc`);
      const path = parts.join('/');
      assert.equal(Buffer.byteLength(join(root, path), 'utf8'), bytes);
      write(path);
    };
    ofBytes('exact', 3900);
    ofBytes('clean-exact', 3899);
    expected.push('exact/');
  }
  const listed = async () => {
    const index = commitIndex(target, world.head);
    try {
      return [...(await index.untrackedFiles(true))].sort();
    } finally {
      await index.close();
    }
  };
  assert.deepEqual(await listed(), expected.sort());
  // Without what no rule covers, these two hold ignored files alone.
  rmSync(join(root, 'negated', 'keep.pyc'));
  rmSync(join(root, 'deep-file', 'x', 'y'), { recursive: true });
  const undone = ['negated/', 'deep-file/'];
  assert.deepEqual(
    await listed(),
    expected.filter((path) => !undone.includes(path)),
  );
});

test('a folder that a rule of the commit ignores whole may hold anything, and committed rules cover what others do not', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\nwhole/\n*.excl\n*.user\n*.tmp\n' },
  });
  const root = world.toy.repository;
  world.toy.write({
    'exclude-file/only.excl': 'x',
    'user-file/only.user': 'x',
    'toy/fresh/a.tmp': 'x',
    'whole/notes.txt': 'x',
    'whole/.gitignore': '!*\n',
    [`whole/${'d/'.repeat(24)}notes.txt`]: 'x',
    'whole/nested/notes.txt': 'x',
  });
  mkdirSync(join(root, 'whole', 'empty'));
  execFileSync(world.toy.git, ['init', '--quiet', join(root, 'whole', 'nested')]);
  const target = { repository: root, git: world.toy.git };
  const index = commitIndex(target, world.head);
  try {
    assert.deepEqual(await index.untrackedFiles(true), []);
  } finally {
    await index.close();
  }
  assert.equal(await workingTreeDifference(target, world.head), null);
});

test('what a file system opens as a letter of the ignore file is that letter for openedName', (t) => {
  const folder = temporaryFolder(t, 'v183-letters');
  for (const letter of new Set('gitignore')) writeFileSync(join(folder, letter), letter);
  let opened = 0;
  for (let code = 0x20; code < 0x10000; code += 1) {
    const name = String.fromCharCode(code);
    // Half of a pair alone is no name.
    if (!name.isWellFormed()) continue;
    const file = join(folder, name);
    try {
      if (!lstatSync(file).isFile()) continue;
    } catch {
      continue;
    }
    assert.equal(openedName(name), readFileSync(file, 'utf8'), code.toString(16));
    opened += 1;
  }
  // Each of the seven letters itself, and its capital where names are told apart without case.
  assert.equal(opened, existsSync(join(folder, 'G')) ? 14 : 7);
});

test('a name with a dotless letter is a file of its own and hides nothing', async (t) => {
  const { toy, head } = await toyWorld(t);
  const alike = '.g\u0131tignore';
  toy.write({ [`toy/${alike}`]: '*\n', 'toy/planted.test.ts': 'planted\n' });
  const index = commitIndex(toy, head);
  t.after(() => index.close());
  assert.deepEqual(await index.untrackedFiles(), [`toy/${alike}`, 'toy/planted.test.ts']);
  // Beside the real one there are two files, each with its own content.
  toy.write({ 'toy/.gitignore': 'real\n' });
  const names = readdirSync(join(toy.repository, 'toy')).filter((name) => name.endsWith('ignore'));
  assert.deepEqual(names.sort(), ['.gitignore', alike]);
  assert.equal(readFileSync(join(toy.repository, 'toy', alike), 'utf8'), '*\n');
  assert.equal(readFileSync(join(toy.repository, 'toy', '.gitignore'), 'utf8'), 'real\n');
});

test('a name is read past exactly the characters that Git passes over for HFS+', () => {
  const ranges = [
    [0x200c, 0x200f],
    [0x202a, 0x202e],
    [0x206a, 0x206f],
    [0xfeff, 0xfeff],
  ] as const;
  for (const [first, last] of ranges)
    for (let code = first - 1; code <= last + 1; code += 1) {
      const isPassed = code >= first && code <= last;
      const name = `.Git${String.fromCharCode(code)}Ignore`;
      assert.equal(openedName(name) === '.gitignore', isPassed, code.toString(16));
    }
});

test('executePlan (verify run / deliver) passes when ignored-only folders exist before or are created during a run', async (t) => {
  const world = await executionWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.py[cod]\n' },
  });
  const root = world.world.toy.repository;
  // Pre-existing `__pycache__/pre.pyc` before verification starts (user ran tests earlier).
  mkdirSync(join(root, 'toy', '__pycache__'), { recursive: true });
  writeFileSync(join(root, 'toy', '__pycache__', 'pre.pyc'), 'pre-bytecode');

  const run = await executePlan(
    world.input({
      ...allGreen,
      // Step creates another ignored-only folder (`tests/__pycache__/run.pyc`) during execution.
      build: ends(0, undefined, (checkout) => {
        mkdirSync(join(checkout, 'tests', '__pycache__'), { recursive: true });
        writeFileSync(join(checkout, 'tests', '__pycache__', 'run.pyc'), 'run-bytecode');
      }),
    }),
  );
  assert.equal(run.outcome, 'executed');
  if (run.outcome === 'executed') assert.equal(run.verdict, 'passed');
});
