// Which branch a landing came from when somebody squashed it on GitHub by hand and the main line had
// moved before: the landed commit has another tree than the branch, and no decision is stored.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readDeliveryMerges, readLandedHeads } from '../src/index.ts';
import { git, world } from './support/world.ts';

const MAIN = 'refs/heads/toy-main';
const lines = (...changed: readonly [number, string][]) => {
  const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  for (const [at, value] of changed) text[at - 1] = value;
  return `${text.join('\n')}\n`;
};

function project(t: TestContext) {
  const root = world(t);
  const run = (...args: string[]) => git(root, ...args).trim();
  const commit = (message: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    run('add', '--all');
    run('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', message);
    return run('rev-parse', 'HEAD');
  };
  const branch = (name: string, from = 'toy-main') => run('checkout', '--quiet', '-b', name, from);
  const main = () => run('checkout', '--quiet', 'toy-main');
  /** What the button does: the change of the branch as one new commit on the main line of now. */
  const squash = (name: string, title: string) => {
    main();
    run('merge', '--quiet', '--squash', name);
    run('commit', '--quiet', '--no-gpg-sign', '-m', title);
    return run('rev-parse', 'HEAD');
  };
  const heads = async (
    marked: Record<string, string>,
    named: { pullRequest: number; head: string }[] = [],
  ) => {
    const { merges } = await readDeliveryMerges(root, { main: MAIN, idPattern: null });
    const sessions = new Map(Object.entries(marked).map(([id, who]) => [id, new Set([who])]));
    const found = await readLandedHeads(root, { merges, main: MAIN, marked: sessions, named });
    return Object.fromEntries(found);
  };
  commit('Start', { 'shared.txt': lines(), 'other.txt': 'one\n' });
  return { root, run, commit, branch, main, squash, heads };
}

test('a squash after the main line moved leads back to its branch, also a deleted one', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const first = commit('First step', { 'new.txt': 'draft\n' });
  const last = commit('Second step', { 'new.txt': 'done\n', 'more.txt': 'more\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  const landed = squash('work', 'Say what is new (#7)');
  assert.notEqual(run('rev-parse', `${landed}^{tree}`), run('rev-parse', `${last}^{tree}`));
  const stands = { [first]: '7', [last]: '7' };
  assert.deepEqual(await heads({ [last]: 'a' }), stands);
  // Nobody marked the last commit, and the branch goes on after the landing.
  run('checkout', '--quiet', 'work');
  const next = commit('Next idea', { 'more.txt': 'even more\n' });
  assert.deepEqual(await heads({ [first]: 'a' }), stands);
  main();
  run('branch', '--quiet', '-D', 'work');
  assert.deepEqual(await heads({ [next]: 'a' }), stands);
  // The first commit alone is not what landed, and nothing names the last one any more.
  assert.deepEqual(await heads({ [first]: 'a' }), {});
  // Without a mark that leads nowhere there is nothing to look for.
  assert.deepEqual(await heads({}), {});
});

test('a file that both sides changed counts when Git makes the landed content of them', async (t) => {
  const { commit, branch, main, squash, heads, run } = project(t);
  branch('work');
  const mine = commit('Change the end', { 'shared.txt': lines([28, 'mine']) });
  main();
  commit('Change the beginning', { 'shared.txt': lines([2, 'theirs']) });
  squash('work', 'Change the end (#8)');
  assert.deepEqual(await heads({ [mine]: 'a' }), { [mine]: '8' });

  // Somebody edited the result before the landing. Nothing shows the way back then.
  branch('edited');
  const edited = commit('Change the middle', {
    'shared.txt': lines([2, 'theirs'], [28, 'mine'], [15, 'x']),
  });
  main();
  commit('Change the third line', { 'shared.txt': lines([2, 'theirs'], [28, 'mine'], [3, 'y']) });
  run('merge', '--quiet', '--squash', 'edited');
  commit('Change the middle (#9)', {
    'shared.txt': lines([2, 'theirs'], [28, 'mine'], [3, 'y'], [15, 'by hand']),
  });
  assert.deepEqual(await heads({ [mine]: 'a', [edited]: 'a' }), { [mine]: '8' });
  // The head of the pull request itself does, fetched once or named by GitHub.
  const marks = { [edited]: 'a' };
  assert.deepEqual(await heads(marks, [{ pullRequest: 9, head: edited }]), { [edited]: '9' });
  run('update-ref', 'refs/pull/9/head', edited);
  assert.deepEqual(await heads(marks), { [edited]: '9' });
});

test('two candidates stay unknown', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('one');
  const one = commit('Raise the version', { 'version.txt': '2\n' });
  branch('two', 'one');
  run('commit', '--quiet', '--amend', '--no-gpg-sign', '-m', 'Raise the version, too');
  const two = run('rev-parse', 'HEAD');
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('one', 'Raise the version (#4)');
  // Two sessions made the very same change, and one of them landed.
  assert.deepEqual(await heads({ [one]: 'a', [two]: 'b' }), {});
  // A copy without a mark is not looked for: the content that landed is the one of the marked branch.
  assert.deepEqual(await heads({ [one]: 'a' }), { [one]: '4' });
  // One session made both copies, for example with a rebase.
  assert.deepEqual(await heads({ [one]: 'a', [two]: 'a' }), { [one]: '4', [two]: '4' });

  // A change that landed, went away and landed again belongs to neither of the two.
  run('branch', '--quiet', '-D', 'two');
  assert.deepEqual(await heads({ [one]: 'a' }), { [one]: '4' });
  run('revert', '--no-edit', '--no-gpg-sign', 'HEAD');
  squash('one', 'Raise the version again (#5)');
  assert.deepEqual(await heads({ [one]: 'a' }), {});
});

test('stacked branches keep their own heads, and a commit below both stays unknown', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('base');
  const below = commit('Draft the ground', { 'ground.txt': 'draft\n' });
  const base = commit('Lay the ground', { 'ground.txt': 'ground\n' });
  branch('top', 'base');
  const top = commit('Build on it', { 'house.txt': 'house\n' });
  const marks = { [below]: 'a', [base]: 'a', [top]: 'a' };
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('base', 'Lay the ground (#10)');
  assert.deepEqual(await heads(marks), { [below]: '10', [base]: '10' });
  // The second landing brings the house only: the ground stands on the main line already.
  commit('One more change', { 'other.txt': 'three\n' });
  squash('top', 'Build on it (#11)');
  const both = { [base]: '10', [top]: '11' };
  assert.deepEqual(await heads(marks), both);
  run('update-ref', 'refs/pull/10/head', base);
  run('update-ref', 'refs/pull/11/head', top);
  assert.deepEqual(await heads(marks), both);
  // What the branch holds has to stand there as it is, not only a file of that name.
  branch('third', 'top');
  const third = commit('Paint it', { 'ground.txt': 'red\n', 'paint.txt': 'red\n' });
  main();
  commit('Paint it (#12)', { 'paint.txt': 'red\n' });
  assert.deepEqual(await heads({ ...marks, [third]: 'a' }), both);
});

test('a landing that changes no content proves nothing', async (t) => {
  const { run, commit, branch, main, heads } = project(t);
  branch('work');
  const empty = commit('Start the build again', {});
  run('update-index', '--chmod=+x', 'other.txt');
  run('commit', '--quiet', '--no-gpg-sign', '-m', 'Make it a program');
  const mode = run('rev-parse', 'HEAD');
  run('checkout', '--quiet', '--force', 'toy-main');
  commit('Another change', { 'new.txt': 'new\n' });
  run('commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Start the build again (#5)');
  run('update-index', '--chmod=+x', 'other.txt');
  run('commit', '--quiet', '--no-gpg-sign', '-m', 'Make it a program (#6)');
  main();
  assert.deepEqual(await heads({ [empty]: 'a', [mode]: 'a' }), {});
});

test('a branch that took the main line in is compared from its last merge on', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const mine = commit('Change the end', { 'shared.txt': lines([28, 'mine']) });
  main();
  commit('Change the beginning', { 'shared.txt': lines([2, 'theirs']), 'third.txt': 'x\n' });
  run('checkout', '--quiet', 'work');
  run('merge', '--quiet', '--no-gpg-sign', '--no-edit', 'toy-main');
  const merged = run('rev-parse', 'HEAD');
  main();
  commit('Another change', { 'other.txt': 'two\n', 'third.txt': 'y\n' });
  squash('work', 'Change the end (#12)');
  const found = await heads({ [mine]: 'a' });
  assert.deepEqual([found[mine], found[merged]], ['12', '12']);
});

test('work that began after a landing is not taken for its branch', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const mine = commit('Raise the version', { 'version.txt': '2\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('work', 'Raise the version (#4)');
  run('branch', '--quiet', '-D', 'work');
  run('revert', '--no-edit', '--no-gpg-sign', 'HEAD');
  // The same change once more, an hour later and not landed.
  const tree = run('rev-parse', `${mine}^{tree}`);
  const later = `${Math.floor(Date.now() / 1000) + 3600} +0000`;
  const text = [
    `tree ${tree}`,
    `parent ${run('rev-parse', `${mine}^`)}`,
    `author Toy <toy@example.invalid> ${later}`,
    `committer Toy <toy@example.invalid> ${later}`,
    ...['', 'Raise the version again', ''],
  ].join('\n');
  const file = join(run('rev-parse', '--absolute-git-dir'), 'again');
  writeFileSync(file, text);
  const again = run('hash-object', '-t', 'commit', '-w', file);
  assert.deepEqual(await heads({ [again]: 'b' }), {});
  assert.deepEqual(await heads({ [mine]: 'a', [again]: 'b' }), { [mine]: '4' });
});

test('a rebase merge names no pull request, so nothing is said about it', async (t) => {
  const { run, commit, branch, main, heads } = project(t);
  branch('work');
  const mine = commit('Say what is new', { 'new.txt': 'new\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  run('cherry-pick', '--no-gpg-sign', mine);
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
});

test('the search writes nothing into the project and survives missing commits', async (t) => {
  const { root, run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const mine = commit('Change the end', { 'shared.txt': lines([28, 'mine']) });
  main();
  commit('Change the beginning', { 'shared.txt': lines([2, 'theirs']) });
  squash('work', 'Change the end (#8)');
  const state = () => [
    run('count-objects', '-v'),
    run('for-each-ref'),
    run('status', '--porcelain'),
  ];
  const before = state();
  assert.deepEqual(await heads({ [mine]: 'a', ['0'.repeat(40)]: 'b' }), { [mine]: '8' });
  assert.deepEqual(state(), before);
  // The content the branch started from is gone, as in a partial clone. Nobody is asked for it.
  const blob = run('rev-parse', `${mine}^:shared.txt`);
  rmSync(join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  run('config', 'extensions.partialClone', 'origin');
  run('config', 'core.repositoryFormatVersion', '1');
  run('config', 'remote.origin.promisor', 'true');
  run('config', 'remote.origin.url', join(root, 'nowhere.git'));
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
});

test('the preset merge button of GitHub makes a delivery, and only its own merge commit does', async (t) => {
  const { root, run, commit, branch, main } = project(t);
  const subject = (number: number) => `Merge pull request #${number} from toy-org/work`;
  const merge = (message: string, ...names: string[]) => {
    main();
    run('merge', '--quiet', '--no-ff', '--no-gpg-sign', '-m', message, ...names);
  };
  for (const name of ['one', 'two', 'three', 'four']) {
    branch(name);
    commit(`Work on ${name}`, { [`${name}.txt`]: `${name}\n` });
  }
  merge(`${subject(1)}\n\nWork on one`, 'one');
  // Another program's words, a commit that merges nothing, and one that merges two branches at once.
  merge("Merge branch 'two' (see pull request #2 from toy-org/two)", 'two');
  commit(subject(3), { 'plain.txt': 'plain\n' });
  merge(subject(4), 'three', 'four');
  const read = async (idPattern: string | null) =>
    (await readDeliveryMerges(root, { main: MAIN, idPattern })).merges;
  assert.deepEqual(
    (await read(null)).map(({ delivery, pullRequest, base }) => [delivery, pullRequest, base]),
    [['1', 1, run('rev-parse', 'one^')]],
  );
  // A pattern names deliveries by the first word, which is no name here.
  assert.deepEqual(await read('[A-Za-z]+'), []);
});
