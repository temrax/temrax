// Which answers of Git a command remembers, and which it asks for every time. The counter is in
// support/git-starts.ts.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inCommand } from '@temrax/core';
import { configurationBytes } from '../src/provenance.ts';
import {
  changedPaths,
  commonDirectory,
  githubCheckout,
  githubRemote,
  isAncestor,
  isWorkingTreeClean,
  mergeBase,
  resolveCommit,
  runGit,
  trackedEntries,
  treeOf,
  treePaths,
  untrustedConfigurationKeys,
  type GitRepository,
} from '../src/git.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';
import { toyRepository, type ToyRepository } from './support/world.ts';

type Ask = (target: GitRepository) => Promise<unknown>;

async function startsOf(toy: ToyRepository, work: () => Promise<unknown>): Promise<number> {
  return (await countGitStarts(toy.git, work)).starts.length;
}

/** A project on GitHub with two commits on a branch `topic`. */
function project(context: TestContext) {
  const toy = toyRepository(context);
  const base = toy.run('rev-parse', 'HEAD');
  const head = toy.commit({ 'toy/new.txt': 'new\n' });
  toy.run('branch', '--move', 'topic');
  toy.run('remote', 'add', 'origin', 'https://github.com/toy/box.git');
  return { toy, base, head };
}

test('what a full ID names is asked for once in a command, and again in the next', async (context) => {
  const { toy, base, head } = project(context);
  const readers: Readonly<Record<string, Ask>> = {
    resolveCommit: (target) => resolveCommit(target, head),
    treeOf: (target) => treeOf(target, head),
    trackedEntries: (target) => trackedEntries(target, head),
    treePaths: (target) => treePaths(target, head),
    changedPaths: (target) => changedPaths(target, base, head),
    configurationBytes: (target) => configurationBytes(target, head),
  };
  for (const [name, ask] of Object.entries(readers)) {
    const alone = await ask(toy);
    const inOne = () =>
      inCommand(async () => {
        assert.deepEqual(await ask(toy), alone, name);
        // Neither a write nor the end of the live answers changes what an ID names.
        await runGit(toy, ['update-ref', 'refs/heads/other', base]);
        assert.deepEqual(await ask(toy), alone, name);
      });
    // One question and the write.
    assert.equal(await startsOf(toy, inOne), 2, name);
    assert.equal(await startsOf(toy, inOne), 2, name);
    assert.equal(
      await startsOf(toy, async () => {
        await ask(toy);
        await ask(toy);
      }),
      2,
      name,
    );
  }
});

test('settings, origin and history are asked for once until a ref of ours is written', async (context) => {
  const { toy, base, head } = project(context);
  const readers: Readonly<Record<string, Ask>> = {
    untrustedConfigurationKeys,
    githubRemote,
    commonDirectory,
    isAncestor: (target) => isAncestor(target, base, head),
    isNoAncestor: (target) => isAncestor(target, head, base),
    mergeBase: (target) => mergeBase(target, base, head),
  };
  for (const [name, ask] of Object.entries(readers)) {
    const alone = await ask(toy);
    await inCommand(async () => {
      const twice = async () => {
        assert.deepEqual(await ask(toy), alone, name);
        assert.deepEqual(await ask(toy), alone, name);
      };
      assert.equal(await startsOf(toy, twice), 1, name);
      await runGit(toy, ['update-ref', 'refs/heads/other', base]);
      assert.equal(await startsOf(toy, twice), 1, name);
    });
  }
});

test('a setting and an origin that changed are seen once a ref of ours was written', async (context) => {
  const { toy, base } = project(context);
  await inCommand(async () => {
    assert.deepEqual(await untrustedConfigurationKeys(toy), []);
    assert.equal((await githubRemote(toy))?.name, 'toy/box');
    toy.run('config', 'filter.toy.clean', 'cat');
    toy.run('remote', 'set-url', 'origin', 'https://github.com/toy/other.git');
    await runGit(toy, ['update-ref', 'refs/heads/other', base]);
    assert.deepEqual(await untrustedConfigurationKeys(toy), ['filter.toy.clean']);
    assert.equal((await githubRemote(toy))?.name, 'toy/other');
  });
});

test('HEAD, the branch, the working tree and the index are asked for every time', async (context) => {
  const { toy, head } = project(context);
  await inCommand(async () => {
    assert.equal(await resolveCommit(toy, 'HEAD'), head);
    assert.equal((await githubCheckout(toy))?.branch, 'topic');
    assert.equal(await isWorkingTreeClean(toy, head), true);
    writeFileSync(join(toy.repository, 'toy/new.txt'), 'old\n');
    assert.equal(await isWorkingTreeClean(toy, head), false);
    toy.run('add', '--all');
    assert.equal(await isWorkingTreeClean(toy, head), false);
    toy.run('reset', '--quiet', '--hard');
    assert.equal(await isWorkingTreeClean(toy, head), true);
    writeFileSync(join(toy.repository, 'beside.txt'), 'beside\n');
    assert.equal(await isWorkingTreeClean(toy, head), false);
    toy.run('switch', '--quiet', '--create', 'next');
    const next = toy.commit({});
    assert.equal(await resolveCommit(toy, 'HEAD'), next);
    assert.equal((await treePaths(toy, 'HEAD')).includes('beside.txt'), true);
    assert.deepEqual(await githubCheckout(toy), { name: 'toy/box', branch: 'next', head: next });
  });
});

test('a missing object is never remembered: it is found as soon as it is there', async (context) => {
  const { toy, head } = project(context);
  const other = toyRepository(context);
  await inCommand(async () => {
    assert.equal(await resolveCommit(other, head), null);
    assert.equal(await configurationBytes(other, head), 'no_object');
    await assert.rejects(treeOf(other, head), { code: 'git_failed' });
    await assert.rejects(isAncestor(other, head, head), { code: 'git_failed' });
    other.run('fetch', '--quiet', toy.repository, 'topic');
    assert.equal(await resolveCommit(other, head), head);
    assert.equal(Buffer.isBuffer(await configurationBytes(other, head)), true);
    assert.equal(await treeOf(other, head), toy.run('rev-parse', 'HEAD^{tree}'));
    assert.equal(await isAncestor(other, head, head), true);
  });
});

test('another repository, program or environment is another question', async (context) => {
  const { toy, head } = project(context);
  const copy = toyRepository(context);
  copy.run('fetch', '--quiet', toy.repository, 'topic');
  const { starts } = await countGitStarts(toy.git, () =>
    inCommand(async () => {
      assert.equal(await resolveCommit(toy, head), head);
      assert.equal(await resolveCommit(copy, head), head);
      process.env['TEMRAX_MEMORY_TOY'] = 'other';
      try {
        assert.equal(await resolveCommit(toy, head), head);
        await assert.rejects(resolveCommit({ ...toy, git: join(toy.repository, 'none') }, head));
      } finally {
        delete process.env['TEMRAX_MEMORY_TOY'];
      }
      assert.equal(await resolveCommit(toy, head), head);
    }),
  );
  assert.deepEqual(subcommands(starts), ['rev-parse', 'rev-parse', 'rev-parse']);
});

test('a caller that changes its list does not change the next answer', async (context) => {
  const { toy, head } = project(context);
  await inCommand(async () => {
    const paths = await treePaths(toy, head);
    const count = paths.length;
    paths.length = 0;
    assert.equal((await treePaths(toy, head)).length, count);
  });
});
