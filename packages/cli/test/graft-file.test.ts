// V1.195: `info/grafts` of a repository gives a commit other parents, for every Git that reads it.
// The gate, verification, the observer, the router and the local adapter all read the parents that the
// commits themselves name, so they judge and form the same merge. Repositories are invented.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { predictedMerge } from '@temrax/verify';
import { runGit } from '../../observer/src/git-ref-destination.ts';
import { isAncestor } from '../../observer/src/local-git.ts';
import { workGitEnvironment } from '../../router/src/work/tree.ts';
import {
  addCheckout,
  checkAdvance,
  mergeCommit,
  mergeTree,
  removeCheckout,
} from '../../vcs-github/src/git.ts';
import { git as localGit } from '../../vcs-local/src/git.ts';
import { gitPath } from './support/world.ts';

test('every part of Temrax reads the parents that the commits name, whatever a graft file says', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-grafts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, 'repository');
  mkdirSync(repository);
  const git = (...args: string[]) =>
    execFileSync(gitPath(), args, { cwd: repository, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (name: string, text: string) => {
    writeFileSync(join(repository, name), text);
    git('add', '-A');
    const author = ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid'];
    git(...author, '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', name);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch=main');
  const fork = commit('price.txt', 'price 1\n');
  const base = commit('price.txt', 'price 2\n');
  git('checkout', '--quiet', '-b', 'topic', fork);
  const head = commit('cart.txt', 'cart 2\n');
  const next = commit('cart.txt', 'cart 3\n');
  const local = { repository, git: gitPath() };
  const treeOf = (id: string) => git('rev-parse', `${id}^{tree}`);
  const environment = workGitEnvironment(
    Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as {
      [name: string]: string;
    },
  );
  const ofWorker = () => {
    try {
      const args = ['merge-base', '--is-ancestor', base, head];
      execFileSync(gitPath(), args, { cwd: repository, env: environment, stdio: 'pipe' });
      return true;
    } catch {
      return false;
    }
  };
  const answers = async () => {
    const folder = join(root, 'checkout');
    const merge = await mergeCommit(local, base, head);
    assert.ok('commit' in merge);
    await addCheckout(local, merge.commit, folder);
    const price = execFileSync(gitPath(), ['-C', folder, 'show', 'HEAD:price.txt']).toString();
    await removeCheckout(local, folder);
    return {
      gate: await mergeTree(local, base, head),
      merge,
      price,
      verification: (await predictedMerge(local, base, head))?.tree,
      diverged: await checkAdvance(local, base, head, treeOf(head)),
      forward: await checkAdvance(local, head, next, treeOf(next)),
      observer: await isAncestor(repository, base, head),
      journal: (await runGit(repository, ['rev-list', '--parents', '-n', '1', head])).stdout
        .toString()
        .trim(),
      adapter: (
        await localGit(join(repository, '.git'), ['merge-base', '--is-ancestor', base, head])
      ).code,
      worker: ofWorker(),
    };
  };
  const without = await answers();
  assert.deepEqual(without.gate, { tree: without.verification });
  assert.deepEqual(
    [without.price, without.diverged, without.forward, without.observer],
    ['price 2\n', 'non_fast_forward', 'head', false],
  );
  assert.deepEqual(
    [without.journal, without.adapter, without.worker],
    [`${head} ${fork}`, 1, false],
  );

  mkdirSync(join(repository, '.git', 'info'), { recursive: true });
  writeFileSync(join(repository, '.git', 'info', 'grafts'), `${head} ${base}\n`);
  // Git by itself takes the other parent from it.
  assert.equal(git('rev-list', '--parents', '-n', '1', head), `${head} ${base}`);
  assert.deepEqual(await answers(), without);
});
