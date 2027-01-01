import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { executePlan, worktreeCaseCheck } from '../src/index.ts';
import { ends, executionWorld, toyAdapter } from './support/execution.ts';
import { executed, green, red, reasonOf, withReuse } from './support/reuse.ts';
import { testStep, toyRepository } from './support/world.ts';

const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

test('a listed member with zero cases permits an own pass, but a foreign failure cannot be retried or reused', async (t) => {
  const own = 'toy/test/alpha.test.ts';
  const peer = 'toy-build-output/linked/' + own;
  const world = await executionWorld(t, {
    groups: [
      {
        group: 'toy-alpha',
        steps: [testStep(own, { members: [peer, own], inputs: 'repository' })],
      },
    ],
  });
  const toy = world.world.toy;
  toy.run('worktree', 'add', '--quiet', '--detach', 'toy-build-output/linked', 'HEAD');
  const proof = (foreign: number) =>
    toyAdapter(toy.repository, (step) => ({
      outcome: 'answered',
      output: {
        step: step.id,
        cases: { total: 3, passed: 3 - foreign, failed: foreign, skipped: 0 },
        files: [
          { path: peer, testKind: 'unit', cases: foreign, failed: foreign },
          { path: own, testKind: 'unit', cases: 3 - foreign, failed: 0 },
        ],
        images: [],
        fingerprint: null,
      },
    }));
  const first = executed(
    await executePlan(withReuse(world, { alpha: ends(0, green) }, 1, { adapter: proof(0) })),
  );
  assert.equal(first.verdict, 'passed');
  const second = executed(
    await executePlan(
      withReuse(world, { alpha: [ends(1, red), ends(0, green)] }, 2, { adapter: proof(1) }),
    ),
  );
  assert.equal(second.reuse.state, 'granted');
  assert.equal(reasonOf(second, world, 'alpha'), 'inputs_changed');
  assert.equal(second.verdict, 'blocked');
  assert.partialDeepStrictEqual(second.obligations[0], {
    outcome: 'blocked',
    reason: 'other_worktree',
  });
  assert.equal(world.witnessed.length, 2);
});

test('the worktree check respects the command folder, siblings, boundaries and the selected Git', (t) => {
  const toy = toyRepository(t, { 'one.test.ts': '// example\n' });
  const root = toy.repository;
  toy.run('worktree', 'add', '--quiet', '--detach', 'peer tree', 'HEAD');
  const check = worktreeCaseCheck(toy);
  assert.ok(typeof check === 'function');
  mkdirSync(join(root, 'sub'));
  assert.equal(check(join(root, 'sub'), ['../peer tree/one.test.ts']), true);
  assert.equal(check(root, [join(root, 'peer tree', 'one.test.ts')]), true);
  symlinkSync(join(root, 'peer tree'), join(root, 'alias'), dirLinkType);
  assert.equal(check(root, ['alias/one.test.ts']), true);
  assert.equal(check(root, ['peer tree 2/one.test.ts', 'one.test.ts', 'peer tree']), false);
  assert.equal(worktreeCaseCheck({ git: toy.git, repository: join(root, 'peer tree') }), null);
  assert.equal(
    worktreeCaseCheck({ git: join(root, 'missing-git'), repository: root }),
    'unreadable',
  );
});

test('a nested worktree reached through a link is refused, while unresolvable paths stay unconfirmed and own tests pass', (t) => {
  const toy = toyRepository(t, { 'one.test.ts': '// example\n' });
  const root = toy.repository;
  const parent = dirname(root);
  const linkRepo = join(parent, 'repo-link');
  symlinkSync(root, linkRepo, dirLinkType);
  // Ordinary project without nested worktrees passes directly and through a link.
  assert.equal(worktreeCaseCheck(toy), null);
  assert.equal(worktreeCaseCheck({ git: toy.git, repository: linkRepo }), null);

  toy.run('worktree', 'add', '--quiet', '--detach', 'peer tree', 'HEAD');
  const outsideLink = join(parent, 'outside-link');
  symlinkSync(join(root, 'peer tree'), outsideLink, dirLinkType);

  const checkDirect = worktreeCaseCheck(toy);
  const checkLinked = worktreeCaseCheck({ git: toy.git, repository: linkRepo });
  assert.ok(typeof checkDirect === 'function');
  assert.ok(typeof checkLinked === 'function');

  // Refusals: nested worktree reached via project link, reported link path, external link, or deleted leaf.
  for (const check of [checkDirect, checkLinked]) {
    assert.equal(check(linkRepo, ['peer tree/one.test.ts']), true);
    assert.equal(check(root, [join(linkRepo, 'peer tree', 'one.test.ts')]), true);
    assert.equal(check(linkRepo, [join(linkRepo, 'peer tree', 'one.test.ts')]), true);
    assert.equal(check(root, [join(outsideLink, 'one.test.ts')]), true);
    assert.equal(check(root, [join(linkRepo, 'peer tree', 'gone.test.ts')]), true);
  }

  // Unresolvable paths count as unconfirmed ('unreadable'), never as belonging to the project (false).
  const target = join(parent, 'dangling-target');
  mkdirSync(target);
  const dangling = join(root, 'dangling');
  symlinkSync(target, dangling, dirLinkType);
  rmSync(target, { recursive: true });
  assert.equal(checkDirect(root, ['dangling/one.test.ts']), 'unreadable');
  assert.equal(checkDirect(root, ['dangling']), 'unreadable');
  assert.equal(checkDirect(dangling, ['one.test.ts']), 'unreadable');
  assert.equal(checkDirect(root, ['one.test.ts/child.test.ts']), 'unreadable');
  assert.equal(checkDirect(root, ['one.test.ts/']), 'unreadable');
  assert.equal(checkDirect(root, ['one.test.ts/.']), 'unreadable');
  assert.equal(checkDirect(root, ['one.test.ts/..']), 'unreadable');
  if (process.platform === 'win32') {
    assert.equal(checkDirect(root, ['one.test.ts\\']), 'unreadable');
    assert.equal(checkDirect(root, ['one.test.ts\\.']), 'unreadable');
  }

  // A linked command folder inside a nested worktree pointing back to an ordinary folder:
  // Windows collapses `..` before following junctions (reaching the nested worktree), while POSIX
  // follows the directory symlink first (reaching the project's own root).
  const ownSub = join(root, 'own-sub');
  mkdirSync(ownSub);
  writeFileSync(join(ownSub, 'sub.test.ts'), '// sub\n');
  const linkedCwd = join(root, 'peer tree', 'cwd');
  symlinkSync(ownSub, linkedCwd, dirLinkType);
  if (process.platform === 'win32') {
    assert.equal(checkDirect(linkedCwd, ['../one.test.ts']), true);
    assert.equal(checkDirect(join(linkRepo, 'peer tree', 'cwd'), ['../one.test.ts']), true);
    assert.equal(checkDirect(linkedCwd, ['..\\one.test.ts']), true);
  } else {
    assert.equal(checkDirect(linkedCwd, ['../one.test.ts']), false);
    assert.equal(checkDirect(join(linkRepo, 'peer tree', 'cwd'), ['../one.test.ts']), false);
  }

  // Valid counterpart: the project's own test passes directly, from a command folder, and via a link.
  assert.equal(checkDirect(root, ['one.test.ts']), false);
  assert.equal(checkDirect(ownSub, ['sub.test.ts']), false);
  assert.equal(checkDirect(ownSub, ['../one.test.ts']), false);
  assert.equal(checkDirect(join(linkRepo, 'own-sub'), ['../one.test.ts']), false);
  assert.equal(checkDirect(linkRepo, ['one.test.ts']), false);
  assert.equal(checkDirect(root, [join(linkRepo, 'one.test.ts')]), false);
  assert.equal(checkLinked(linkRepo, ['one.test.ts']), false);

  if (process.platform !== 'win32') {
    const nestedSub = join(root, 'peer tree', 'sub');
    mkdirSync(nestedSub, { recursive: true });
    symlinkSync(nestedSub, join(root, 'subdir'), 'dir');
    const generated = join(root, 'peer tree', 'generated.js');
    writeFileSync(generated, '// generated\n');
    for (const check of [checkDirect, checkLinked]) {
      assert.equal(check(root, ['subdir/../generated.js']), true);
      assert.equal(check(linkRepo, ['subdir/../generated.js']), true);
    }
    rmSync(generated);
    for (const check of [checkDirect, checkLinked]) {
      assert.equal(check(root, ['subdir/../generated.js']), true);
      assert.equal(check(linkRepo, ['subdir/../generated.js']), true);
      assert.equal(check(root, [`${linkRepo}/subdir/../generated.js`]), true);
    }
    assert.equal(checkDirect(root, ['gone-dir/../own.js']), 'unreadable');
    assert.equal(
      checkDirect(join(root, 'missing-cwd'), ['../peer tree/one.test.ts']),
      'unreadable',
    );
    const appDir = join(root, 'app');
    mkdirSync(appDir);
    assert.equal(checkDirect(appDir, ['../own-missing.js']), false);
    assert.equal(checkDirect(root, ['own-missing.js']), false);

    // POSIX repository and cwd given as `link/..` where `link` points into a subfolder of the repo.
    const projectLink = join(parent, 'project-link');
    symlinkSync(ownSub, projectLink, 'dir');
    const linkedParent = `${projectLink}/..`;
    const checkViaLinkParent = worktreeCaseCheck({ git: toy.git, repository: linkedParent });
    assert.ok(typeof checkViaLinkParent === 'function');
    for (const check of [checkDirect, checkViaLinkParent]) {
      assert.equal(check(linkedParent, ['peer tree/one.test.ts']), true);
      assert.equal(check(linkedParent, ['peer tree/gone.test.ts']), true);
      assert.equal(check(root, [`${linkedParent}/peer tree/one.test.ts`]), true);
      assert.equal(check(linkedParent, ['one.test.ts']), false);
    }
  }
});
