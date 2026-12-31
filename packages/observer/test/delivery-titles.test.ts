// The title of a delivery, one repository for each way a change can land. Every name is invented.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { StoredDecision } from '../src/index.ts';
import * as observer from '../src/index.ts';
import { deliveryTitles } from '../src/delivery-titles.ts';
import { git, MAIN, toy } from './support/deliveries.ts';

const at = (minute: number) => `2026-01-02T10:${String(minute).padStart(2, '0')}:00Z`;

function shop(t: TestContext) {
  const repo = toy(t);
  const { repository } = repo;
  const rev = (name: string) => git(repository, null, 'rev-parse', name).trim();
  const decisions: StoredDecision[] = [];
  const empty = (folder: string, minute: number, subject: string) =>
    git(folder, at(minute), 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', subject);
  const decide = (pullRequest: number, name: string, minute: number) =>
    decisions.push({
      pullRequest,
      head: rev(name),
      digest: String(pullRequest).repeat(64),
      decidedAt: at(minute),
      merge: {
        base: rev(MAIN),
        tree: rev(`${name}^{tree}`),
        verify: '2'.repeat(64),
        reviewed: false,
      },
    });
  const titles = async () => {
    const line = await observer.readMainLine(
      repository,
      { main: MAIN, idPattern: null },
      decisions,
    );
    const found = await line.titles();
    return line.merges.map(({ delivery, commit }) => [delivery, found.get(commit)]);
  };
  return { repo, repository, empty, decide, titles };
}

test('a squash has its subject without the number of the pull request', async (t) => {
  const { repo, titles } = shop(t);
  repo.write(at(1), 'cart', '1\n', 'M1.1 Start the shop (#1)');
  assert.deepEqual(await titles(), [['1', 'M1.1 Start the shop']]);
});

test('a merge commit has the oldest own commit of its branch, not a merge of main', async (t) => {
  const { repo, repository, empty, titles } = shop(t);
  const topic = repo.worktree('books', 'books', at(1));
  repo.write(at(2), 'other', 'other\n', 'Another change');
  git(topic, at(3), 'merge', '--no-ff', '--quiet', '-m', "Merge branch 'main' into books", 'main');
  empty(topic, 4, 'M1.2 List the books');
  repo.commitIn(topic, at(5), 'books', 'list\n', 'Address review findings');
  const button = 'Merge pull request #2 from shop/books';
  git(repository, at(6), 'merge', '--no-ff', '--quiet', '-m', button, 'books');
  assert.deepEqual(await titles(), [['2', 'M1.2 List the books']]);
});

test('a fast-forward has the oldest commit after its base', async (t) => {
  const { repo, repository, empty, decide, titles } = shop(t);
  const topic = repo.worktree('basket', 'basket', at(1));
  empty(topic, 2, 'M1.3 Add a basket');
  repo.write(at(3), 'other', 'other\n', 'Another change');
  git(topic, at(4), 'merge', '--no-ff', '--quiet', '-m', "Merge branch 'main' into basket", 'main');
  repo.commitIn(topic, at(5), 'basket', 'items\n', 'Address review findings');
  decide(3, 'basket', 6);
  git(repository, null, 'merge', '--ff-only', '--quiet', 'basket');
  assert.deepEqual(await titles(), [['3', 'M1.3 Add a basket']]);
});

test('a rebase has the oldest of the commits that it wrote on main', async (t) => {
  const { repo, repository, decide, titles } = shop(t);
  const topic = repo.worktree('prices', 'prices', at(1));
  repo.commitIn(topic, at(2), 'prices', 'one\n', 'M1.4 Show prices');
  repo.commitIn(topic, at(3), 'prices', 'two\n', 'Address review findings');
  decide(4, 'prices', 4);
  git(repository, at(5), 'cherry-pick', '--no-gpg-sign', 'main..prices');
  assert.deepEqual(await titles(), [['4', 'M1.4 Show prices']]);
});

const commit = (parents: string[], subject: string) => ({ parents, subject });
const graph = new Map([
  ['base', commit([], 'Start')],
  ['first', commit(['base'], 'M2.1 Search\u202e the\u0007 shop')],
  ['head', commit(['first'], 'Address review findings')],
]);
const landing = { commit: 'head', base: 'base', pullRequest: null };

test('a title is text without control or direction marks and ends after 120 characters', () => {
  assert.equal(deliveryTitles([landing], graph).get('head'), 'M2.1 Search the shop');
  const long = new Map(graph).set('first', commit(['base'], '€'.repeat(121)));
  assert.equal(deliveryTitles([landing], long).get('head'), `${'€'.repeat(119)}…`);
});

test('a landing whose base or history the graph does not hold has no title', () => {
  for (const base of [null, 'gone'])
    assert.equal(deliveryTitles([{ ...landing, base }], graph).size, 0);
  // A cut history ends before it reaches the base.
  const cut = new Map(graph).set('first', commit([], 'M2.1 Search the shop'));
  assert.equal(deliveryTitles([landing], cut).size, 0);
});
