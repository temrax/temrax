// The title of a delivery, one repository for each way a change can land. Every name is invented.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { test, type TestContext } from 'node:test';
import type { StoredDecision } from '../src/index.ts';
import * as observer from '../src/index.ts';
import { deliveryTitles, planTitles } from '../src/delivery-titles.ts';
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
  const read = () => observer.readMainLine(repository, { main: MAIN, idPattern: null }, decisions);
  const titles = async () => {
    const line = await read();
    const found = await line.titles();
    return line.merges.map(({ delivery, commit }) => [delivery, found.get(commit)]);
  };
  return { repo, repository, empty, decide, titles, read };
}

test('a squash has its subject without the number of the pull request', async (t) => {
  const { repo, titles } = shop(t);
  repo.write(at(1), 'cart', '1\n', 'M1.1 Start the shop (#1)');
  assert.deepEqual(await titles(), [['1', 'M1.1 Start the shop']]);
});

test('a merge takes the package name at the observed tip, even after main moves', async (t) => {
  const { repo, repository, empty, read } = shop(t);
  const topic = repo.worktree('classes', 'classes', at(1));
  empty(topic, 2, 'M1.2 Define acceptance criteria');
  repo.commitIn(topic, at(3), 'classes', 'list\n', 'Add classes');
  const button = 'Merge pull request #2 from club/classes';
  git(repository, at(4), 'merge', '--no-ff', '--quiet', '-m', button, 'classes');
  repo.write(
    at(5),
    'docs/plan/M1.md',
    '### M1.2 A member can enrol in a class\n- [x] delivered\n',
    'Name the package',
  );
  const line = await read();
  repo.write(at(6), 'docs/plan/M1.md', '### M1.2 Later wording\n', 'Rename the package');
  assert.deepEqual([...(await line.titles()).values()], ['M1.2 A member can enrol in a class']);
});

test('only plan files at the top of docs/plan count towards a unique name', async (t) => {
  const { repo, titles } = shop(t);
  const plan = '## M1 Find books\n### M2 Read books\n### M1.2 Second name\n';
  repo.write(at(1), 'docs/plan/PLAN.md', plan, 'M1 Add plan (#1)');
  repo.write(at(2), 'docs/plan/M1.md', '### M1.2 First name\n### M1.3   ', 'M2 Plan (#2)');
  repo.write(at(3), 'docs/plan/SOURCE.md', '### M1 Ignore source', 'M1.2 Ambiguous (#3)');
  repo.write(at(4), 'docs/plan/nested/M1.md', '### M2 Ignore nested', 'M1.3 Empty (#4)');
  repo.write(at(5), 'docs/plan/M2.txt', '### M1.4 Ignore text', 'M1.4 Unknown (#5)');
  assert.deepEqual(await titles(), [
    ['1', 'M1 Find books'],
    ['2', 'M2 Read books'],
    ['3', 'M1.2 Ambiguous'],
    ['4', 'M1.3 Empty'],
    ['5', 'M1.4 Unknown'],
  ]);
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

test('a plan name is cleaned and shortened like a subject and a second heading cancels it', () => {
  const subjects = deliveryTitles([landing], graph);
  const chapter = '### M2.1 Browse\u202e the\u0007 ' + '📚'.repeat(120) + '\n- [x] delivered';
  assert.equal(planTitles(subjects, [chapter]).get('head'), `M2.1 Browse the ${'📚'.repeat(103)}…`);
  for (const other of ['## M2.1 Other', '### M2.1', chapter])
    assert.equal(planTitles(subjects, [chapter, other]).get('head'), 'M2.1 Search the shop');
});

test('only the first landing of a delivered package takes its heading', () => {
  const subjects = new Map([
    ['first', 'M2.1 Enable enrolment'],
    ['fix', 'M2.1 Fix crash on empty class'],
  ]);
  const chapter = '### M2.1 A member can enrol\n- [x] delivered';
  const titles = planTitles(subjects, [chapter]);
  assert.equal(titles.subjects?.get('first'), 'M2.1 Enable enrolment');
  assert.deepEqual(
    [...titles.values()],
    ['M2.1 A member can enrol', 'M2.1 Fix crash on empty class'],
  );
  const withProvider = '### M2.1 A member can enrol\n- [x] delivered: openai';
  assert.equal(planTitles(subjects, [withProvider]).get('first'), 'M2.1 A member can enrol');
});

test('an open, dropped, ambiguous or missing delivery tick leaves the subject alone', () => {
  const subjects = new Map([['one', 'M2.1 Own words']]);
  for (const status of [
    '- [ ] delivered',
    '- [ ] delivered: openai',
    '- [x] delivered:',
    '- [x] dropped: replaced',
    '- [ ] delivered\n- [x] delivered',
    '### M2.2 Another package\n- [x] delivered',
    '~~~\n- [x] delivered\n~~~',
    '',
  ]) {
    const file = '### M2.1 A member can enrol\n' + status;
    assert.equal(planTitles(subjects, [file]).get('one'), 'M2.1 Own words', status);
  }
});

test('matching milestone names in the plan and its chapter agree, conflicting ones do not', () => {
  const subjects = new Map([
    ['one', 'M2 packages'],
    ['two', 'M2 Revise scope'],
  ]);
  const plan = '### M2 Manage classes';
  const chapter = '# M2 Manage classes\n### M2.1 A member can enrol\n- [x] delivered';
  assert.deepEqual(
    [...planTitles(subjects, [plan, chapter]).values()],
    ['M2 Manage classes', 'M2 Revise scope'],
  );
  assert.equal(planTitles(subjects, [plan, '# M2 Other']).get('one'), 'M2 packages');
});

test('a heading needs an exact ID and a name outside examples', () => {
  const subjects = new Map([
    ['one', 'M1.2 Original'],
    ['two', 'M1.2a Define'],
    ['three', 'M1.2a: Original'],
    ['four', 'Read M1.2a'],
    ['five', 'M2 Missing'],
  ]);
  const plan = [
    '## M1.2 ###',
    '### M1.20 Different',
    '~~~md',
    '### M1.2a Example',
    '~~~',
    '### M1.2a First\u2028 step ###',
    '- [X] delivered',
    '    ### M1.2a Indented code',
    'M2 Plain text',
  ].join('\r\n');
  assert.deepEqual(
    [...planTitles(subjects, [plan]).values()],
    ['M1.2 Original', 'M1.2a First step', 'M1.2a: Original', 'Read M1.2a', 'M2 Missing'],
  );
});

test('the page reads eligible files once and keeps the subjects if it cannot check every heading', async (t) => {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const tip = 'c'.repeat(40);
  let log = [
    [base, base, at(1), 'Start', ''],
    [head, head, at(2), 'M1 Add plan (#1)', base],
    [tip, tip, at(3), 'M1.2 Define acceptance (#2)', head],
  ]
    .map((fields) => fields.join('\0'))
    .join('\n');
  const plan = '## M1 Buy books\n';
  const chapter = '### M1.2 Pay for books\n- [x] delivered\n';
  const files =
    `100644 blob ${base}   ${plan.length}\tdocs/plan/PLAN.md\0` +
    `100644 blob ${tip}   ${chapter.length}\tdocs/plan/M1.md\0` +
    `100644 blob ${head}   42\tdocs/plan/SOURCE.md\0` +
    `120000 blob ${head}   12\tdocs/plan/M3.md\0`;
  let listing = files;
  let batch = `${base} blob ${plan.length}\n${plan}\n${tip} blob ${chapter.length}\n${chapter}\n`;
  const calls: string[] = [];
  t.mock.method(
    childProcess,
    'execFile',
    (
      _git: string,
      args: string[],
      _options: unknown,
      done: (error: null, output: Buffer) => void,
    ) => {
      const command = args.find((arg) => ['log', 'ls-tree', 'cat-file'].includes(arg))!;
      calls.push(command);
      if (command === 'ls-tree') assert.ok(args.includes(tip));
      done(null, Buffer.from(command === 'log' ? log : command === 'ls-tree' ? listing : batch));
      return {};
    },
  );
  const line = await observer.readMainLine(import.meta.dirname, { main: MAIN, idPattern: null });
  assert.deepEqual(calls, ['log']);
  const original = ['M1 Add plan', 'M1.2 Define acceptance'];
  assert.deepEqual([...(await line.titles(tip)).values()], original);
  assert.deepEqual(calls, ['log']);
  assert.deepEqual([...(await line.titles(base)).values()], ['M1 Buy books', 'M1.2 Pay for books']);
  assert.deepEqual(calls.splice(0), ['log', 'ls-tree', 'cat-file']);
  batch = '';
  assert.deepEqual([...(await line.titles()).values()], original);
  assert.deepEqual(calls.splice(0), ['ls-tree', 'cat-file']);
  const more = (length: number, bytes: number) =>
    Array.from({ length }, (_, i) => `100644 blob ${head} ${bytes}\tdocs/plan/M${i + 2}.md\0`).join(
      '',
    );
  for (const extra of [more(1, 1048577), more(16, 1048576), more(499, 10)]) {
    listing = files + extra;
    assert.deepEqual([...(await line.titles()).values()], original);
    assert.deepEqual(calls.splice(0), ['ls-tree']);
  }
  log = log.replace('M1 ', '').replace('M1.2 ', '');
  const plain = await observer.readMainLine(import.meta.dirname, { main: MAIN, idPattern: null });
  assert.deepEqual([...(await plain.titles()).values()], ['Add plan', 'Define acceptance']);
  assert.deepEqual(calls, ['log']);
});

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
