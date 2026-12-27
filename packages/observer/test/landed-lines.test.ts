// Which commits each delivery brought, when the main line holds them itself. The history is drawn
// below by hand, and so are the expected commits: what the head holds and the base does not.
//
//   s - x - a1 - a2 - m1 -- B -- m2 ------- c3 - e0 - e1 -- H
//    \            \    \   /      \        /       \       /
//     o            b1 --\-'        c2 ----'         h1 ----'
//                        c1 ------/
import assert from 'node:assert/strict';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { countGitStarts } from '../../verify/test/support/git-starts.ts';
import { observerProgram } from '../src/git-program.ts';
import { readLandedLines, type DeliveryMerge } from '../src/index.ts';
import { git, MAIN, toy } from './support/deliveries.ts';

const NOBODY = 'f'.repeat(40);

function drawn(t: TestContext) {
  const { repository, folder } = toy(t);
  const tree = git(repository, null, 'rev-parse', 'HEAD^{tree}').trim();
  const ids = new Map<string, string>();
  const time = (minute: number) => new Date(Date.UTC(2026, 0, 2, 0, minute)).toISOString();
  const commit = (name: string, minute: number, ...parents: string[]) => {
    const from = parents.flatMap((parent) => ['-p', ids.get(parent)!]);
    const id = git(repository, time(minute), 'commit-tree', tree, ...from, '-m', name).trim();
    ids.set(name, id);
  };
  commit('s', 1);
  commit('o', 2, 's');
  commit('x', 3, 's');
  commit('a1', 4, 'x');
  commit('a2', 5, 'a1');
  commit('b1', 6, 'a2');
  commit('m1', 7, 'a2');
  commit('B', 8, 'm1', 'b1');
  commit('c1', 9, 'm1');
  commit('m2', 10, 'B');
  // A branch that had merged main before it landed.
  commit('c2', 11, 'c1', 'm2');
  commit('c3', 12, 'c2');
  // The clock of `e0` was wrong: by the times, it comes after the two commits on top of it.
  commit('e0', 90, 'c3');
  commit('e1', 13, 'e0');
  // A rebase put this one where it stands. Its author's clock still says when it was first written.
  git(repository, null, 'checkout', '--quiet', '--detach', ids.get('e0')!);
  const words = ['--quiet', '--no-gpg-sign', '--allow-empty', '--date', time(-600), '-m', 'h1'];
  git(repository, time(14), 'commit', ...words);
  ids.set('h1', git(repository, null, 'rev-parse', 'HEAD').trim());
  commit('H', 15, 'e1', 'h1');
  git(repository, null, 'update-ref', MAIN, ids.get('H')!);
  let count = 0;
  const merge = (commitName: string, base: string, head: string, headOnMain = true) => {
    count += 1;
    return {
      delivery: String(count),
      commit: ids.get(commitName)!,
      tree,
      mergedAt: time(100 + count),
      pullRequest: count,
      decision: {
        base: ids.get(base) ?? base,
        head: ids.get(head) ?? head,
        headOnMain,
        verify: null,
        level: null,
      },
    } satisfies DeliveryMerge;
  };
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  const landed = async (merges: readonly DeliveryMerge[], from = repository) =>
    Object.fromEntries(
      (await readLandedLines(from, merges)).map(({ merge: { delivery }, commits, committedAt }) => [
        delivery,
        [[...commits].map((id) => names.get(id)).sort(), new Date(committedAt).getUTCMinutes()],
      ]),
    );
  return { repository, folder, merge, landed };
}

test('each delivery gets the commits its head holds and its base does not, with the time of the head', async (t) => {
  const { repository, folder, merge, landed } = drawn(t);
  const merges = [
    // Moved forward to its head, two commits.
    merge('a2', 'x', 'a2'),
    // Landed as a merge commit. The branch began below the base.
    merge('B', 'm1', 'b1'),
    merge('c3', 'm2', 'c3'),
    merge('H', 'e1', 'h1'),
  ];
  const expected = {
    1: [['a1', 'a2'], 5],
    2: [['b1'], 6],
    3: [['c1', 'c2', 'c3'], 12],
    4: [['h1'], 14],
  };
  assert.deepEqual(await landed(merges), expected);
  // However many there are, Git is asked as often as for one.
  const starts = async (some: readonly DeliveryMerge[], from = repository) =>
    (await countGitStarts(observerProgram(from, 'git')!, () => readLandedLines(from, some))).starts
      .length;
  assert.deepEqual([await starts(merges.slice(0, 1)), await starts(merges)], [3, 3]);
  // In another order the same comes out.
  assert.deepEqual(await landed(merges.toReversed()), expected);

  // A clone that holds only the last four steps knows the base of the last delivery alone.
  const shallow = `${folder}/shallow`;
  const part = ['--bare', '--depth=4', '--branch=main'];
  git(folder, null, 'clone', '--quiet', ...part, `file://${repository}`, shallow);
  assert.deepEqual(await landed(merges, shallow), { 4: expected[4] });
  assert.equal(await starts(merges, shallow), 3);
});

test('a delivery that the reading of the main line cannot answer is asked for alone, or left out', async (t) => {
  const { merge, landed } = drawn(t);
  const merges = [
    merge('a2', 'x', 'a2'),
    // Its base stands beside the main line, so it holds less than the first base does.
    merge('B', 'o', 'b1'),
    // Git has no such base, and no such head.
    merge('c3', NOBODY, 'c3'),
    merge('c3', 'm2', NOBODY),
    // The base holds the head already.
    merge('H', 'e1', 'a2'),
    // A squash: its head never came onto the main line.
    merge('H', 'e1', 'h1', false),
  ];
  assert.deepEqual(await landed(merges), {
    1: [['a1', 'a2'], 5],
    2: [['a1', 'a2', 'b1', 'x'], 6],
  });
  assert.deepEqual(await landed([merges[2]!]), {});
  assert.deepEqual(await landed([]), {});
});
