// V1.83 addendum counter-tests: an untracked folder whose every file is ignored by committed
// `.gitignore` rules (e.g. `__pycache__/*.pyc` under `*.py[cod]`) counts as ignored, while truly
// empty folders, folders with any unignored file/link, folders with an uncommitted `.gitignore`,
// and folders holding special files stay `dirty_tree`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { commitIndex, isWorkingTreeClean, workingTreeDifference } from '../src/git.ts';
import { admitPlan, executePlan, type Admission } from '../src/index.ts';
import { toyWorld } from './support/approved.ts';
import { ends, executionWorld } from './support/execution.ts';
import { allGreen } from './support/execution-cases.ts';
import { temporaryFolder } from './support/world.ts';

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

test('truly empty folders (flat, nested, or sibling beside ignored files) remain dirty_tree', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = world.toy.repository;

  // Flat truly empty folder.
  mkdirSync(join(root, 'truly-empty'));
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(root, 'truly-empty'), { recursive: true });

  // Nested truly empty folder (`outer/inner/`).
  mkdirSync(join(root, 'outer', 'inner'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(root, 'outer'), { recursive: true });

  // Sibling empty subfolder beside an ignored-only branch (`mix/has/a.pyc` + `mix/empty/`).
  mkdirSync(join(root, 'mix', 'has'), { recursive: true });
  writeFileSync(join(root, 'mix', 'has', 'a.pyc'), 'pyc');
  mkdirSync(join(root, 'mix', 'empty'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');

  // Removing the empty sibling lets the ignored-only branch pass cleanly.
  rmSync(join(root, 'mix', 'empty'), { recursive: true });
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
});

test('links, uncommitted .gitignore, and special files inside untracked folders are handled safely', async (t) => {
  const world = await toyWorld(t, {
    baseFiles: { '.gitignore': 'toy-build-output/\n*.pyc\n' },
  });
  const root = world.toy.repository;
  const outside = temporaryFolder(t, 'v183-link-outside');
  writeFileSync(join(outside, 'secret.txt'), 'outside\n');

  // 1. An uncommitted self-ignoring `.gitignore` inside an untracked folder cannot hide it.
  mkdirSync(join(root, 'self-ign'));
  writeFileSync(join(root, 'self-ign', '.gitignore'), '*\n');
  writeFileSync(join(root, 'self-ign', 'payload.txt'), 'hidden\n');
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(root, 'self-ign'), { recursive: true });

  // 2. An unignored link inside an ignored-only folder refuses (junction on Windows, symlink on POSIX).
  mkdirSync(join(root, 'cache'));
  writeFileSync(join(root, 'cache', 'a.pyc'), 'pyc');
  const linkKind = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(outside, join(root, 'cache', 'escape'), linkKind);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
  rmSync(join(root, 'cache', 'escape'));

  // 3. An ignored link (`*.pyc`) pointing outside is never followed and counts as ignored.
  symlinkSync(outside, join(root, 'cache', 'out.pyc'), linkKind);
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
  rmSync(join(root, 'cache'), { recursive: true });

  // 4. POSIX-only: dangling links, self-loop symlink, and a FIFO inside an ignored-only folder.
  if (process.platform !== 'win32') {
    mkdirSync(join(root, 'posix-links'));
    writeFileSync(join(root, 'posix-links', 'a.pyc'), 'pyc');
    // Unignored dangling symlink refuses.
    symlinkSync('/does/not/exist', join(root, 'posix-links', 'dangling'));
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
    rmSync(join(root, 'posix-links', 'dangling'));

    // Ignored symlink loop (`..`) never recurses infinitely and passes as ignored.
    symlinkSync('..', join(root, 'posix-links', 'loop.pyc'));
    assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
    rmSync(join(root, 'posix-links', 'loop.pyc'));

    // A special file (FIFO) inside an ignored-only folder still refuses.
    execFileSync('mkfifo', [join(root, 'posix-links', 'pipe')]);
    assert.equal(reasonOf(await admitPlan(world.admission())), 'dirty_tree');
    rmSync(join(root, 'posix-links'), { recursive: true });
  }
  assert.equal(reasonOf(await admitPlan(world.admission())), 'admitted');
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
