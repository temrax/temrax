// Which branch a landing came from when somebody squashed it on GitHub by hand and the main line had
// moved before: the landed commit has another tree than the branch, and no decision is stored.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { readDeliveryMerges, readLandedHeads } from '../src/index.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { git, world } from './support/world.ts';

const MAIN = 'refs/heads/toy-main';
const lines = (...changed: readonly (readonly [number, string])[]) => {
  const text = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`);
  for (const [at, value] of changed) text[at - 1] = value;
  return `${text.join('\n')}\n`;
};

function project(t: TestContext) {
  const root = world(t);
  const run = (...args: string[]) => git(root, ...args).trim();
  const commit = (message: string, files: Record<string, string>, ...options: string[]) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    run('add', '--all');
    run('commit', '--quiet', '--allow-empty', '--no-gpg-sign', ...options, '-m', message);
    return run('rev-parse', 'HEAD');
  };
  const branch = (name: string, from = 'toy-main') => run('checkout', '--quiet', '-b', name, from);
  const main = () => run('checkout', '--quiet', 'toy-main');
  /** What the button does: the change of the branch as one new commit on the main line of now. */
  const squash = (name: string, title: string, ...options: string[]) => {
    main();
    run('merge', '--quiet', '--squash', name);
    run('commit', '--quiet', '--no-gpg-sign', ...options, '-m', title);
    return run('rev-parse', 'HEAD');
  };
  const heads = async (
    marked: Record<string, string>,
    named: { pullRequest: number; head: string }[] = [],
    recorded: { pullRequest: number; head: string }[] = [],
  ) => {
    const { merges } = await readDeliveryMerges(root, { main: MAIN, idPattern: null });
    const sessions = new Map(Object.entries(marked).map(([id, who]) => [id, new Set([who])]));
    const found = await readLandedHeads(root, {
      ...{ merges, main: MAIN, marked: sessions },
      ...{ named, recorded },
    });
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

test('stacked branches keep their own commits', async (t) => {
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
  const both = { [below]: '10', [base]: '10', [top]: '11' };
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
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const mine = commit('Say what is new', { 'new.txt': 'new\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  run('cherry-pick', '--no-gpg-sign', mine);
  branch('other', 'toy-main~2');
  const other = commit('Say more', { 'more.txt': 'more\n' });
  squash('other', 'Say more (#3)');
  assert.deepEqual(await heads({ [mine]: 'a', [other]: 'b' }), { [other]: '3' });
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

test('the same change of somebody else is not taken for the one that landed', async (t) => {
  const { commit, branch, main, squash, heads, run } = project(t);
  const other = '--author=Robot <robot@example.invalid>';
  branch('robot');
  commit('Raise the version', { 'version.txt': '2\n' }, other);
  branch('mine', 'toy-main');
  const mine = commit('Raise the version', { 'version.txt': '2\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('robot', 'Raise the version (#4)', other);
  // The robot's branch is gone, and its commit too some weeks later.
  run('branch', '--quiet', '-D', 'robot');
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
});

test('an address that GitHub uses for the author is learned from a landing that is certain', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  const web = '--author=Toy <1+toy@example.invalid>';
  branch('work');
  const mine = commit('Say what is new', { 'new.txt': 'new\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('work', 'Say what is new (#6)', web);
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
  branch('next');
  const next = commit('Say more', { 'more.txt': 'more\n' });
  squash('next', 'Say more (#7)', web);
  assert.equal(run('rev-parse', 'HEAD^{tree}'), run('rev-parse', `${next}^{tree}`));
  assert.deepEqual(await heads({ [mine]: 'a', [next]: 'a' }), { [mine]: '6' });

  // GitHub names everybody else who wrote a commit of the branch in a line of its own.
  branch('pair', 'toy-main~2');
  const pair = commit('Work together', { 'pair.txt': 'pair\n' });
  main();
  run('merge', '--quiet', '--squash', 'pair');
  const line = 'Co-authored-by: Toy Author <TOY@example.invalid>';
  const robot = '--author=Robot <robot@example.invalid>';
  run('commit', '--quiet', '--no-gpg-sign', robot, '-m', `Work together (#8)\n\n${line}`);
  assert.deepEqual(await heads({ [pair]: 'a' }), { [pair]: '8' });
});

test('older work below a landed head is not taken along when it landed on its own', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('base');
  const base = commit('Lay the ground', { 'ground.txt': 'ground\n' });
  branch('top', 'base');
  const top = commit('Build on it', { 'house.txt': 'house\n' });
  main();
  // The first one landed with a correction that somebody typed on GitHub.
  commit('Lay the ground (#10)', { 'ground.txt': 'firm ground\n' });
  run('checkout', '--quiet', 'top');
  run('merge', '--quiet', '--no-gpg-sign', '--no-edit', '-X', 'theirs', 'toy-main');
  const merged = run('rev-parse', 'HEAD');
  const last = commit('Paint it', { 'house.txt': 'red house\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('top', 'Build on it (#11)');
  const marks = { [base]: 'a', [top]: 'a', [merged]: 'a', [last]: 'a' };
  const found = await heads(marks);
  assert.deepEqual([found[base], found[top], found[last]], [undefined, '11', '11']);

  // A commit that landed twice stays open, also below a later landing.
  branch('again');
  const once = commit('Raise the version', { 'version.txt': '2\n' });
  main();
  commit('One more change', { 'other.txt': 'three\n' });
  squash('again', 'Raise the version (#12)');
  run('revert', '--no-edit', '--no-gpg-sign', 'HEAD');
  squash('again', 'Raise the version (#13)');
  run('checkout', '--quiet', 'again');
  const more = commit('Say why', { 'why.txt': 'why\n' });
  squash('again', 'Say why (#14)');
  assert.deepEqual(await heads({ [once]: 'a', [more]: 'a' }), { [more]: '14' });
});

test('a record or a known head counts alone, for its landing and for its commits', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('one');
  const one = commit('Raise the version', { 'version.txt': '2\n' });
  branch('copy', 'toy-main');
  const copy = commit('Raise the version, too', { 'version.txt': '2\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('one', 'Raise the version (#4)');
  run('branch', '--quiet', '-D', 'one');
  assert.deepEqual(await heads({ [copy]: 'b' }), { [copy]: '4' });
  // A stored decision names another head for this pull request.
  assert.deepEqual(await heads({ [copy]: 'b' }, [], [{ pullRequest: 4, head: one }]), {});
  // The commit of a record goes with no other landing.
  run('checkout', '--quiet', 'copy');
  const next = commit('Say why', { 'why.txt': 'why\n' });
  squash('copy', 'Say why (#5)');
  const record = [{ pullRequest: 9, head: copy }];
  assert.deepEqual(await heads({ [copy]: 'b', [next]: 'b' }, [], record), { [next]: '5' });
  // GitHub named the head of the first one, so its copy is out. So is the head of another pull request.
  const known = await heads({ [one]: 'a', [copy]: 'b' }, [{ pullRequest: 4, head: one }]);
  assert.deepEqual([known[one], known[copy], known[next]], ['4', undefined, '5']);
  run('branch', '--quiet', '-D', 'copy');
  run('update-ref', 'refs/pull/7/head', copy);
  assert.deepEqual(await heads({ [copy]: 'b' }), {});
});

test('a head that came after a landing of the same number belongs to another project', async (t) => {
  const { root, run, commit, branch, main, heads } = project(t);
  commit('Imported with its history (#12)', { 'old.txt': 'old\n' });
  branch('new', 'toy-main~1');
  const mine = commit('New work', { 'new.txt': 'new\n' });
  // Older work that leads nowhere either, so the landing is not too old to be looked at.
  const file = join(root, '.git', 'older');
  const text = run('cat-file', 'commit', mine).replace(/ \d+ \+/gu, ' 1500000000 +');
  writeFileSync(file, `${text}\n`);
  const older = run('hash-object', '-t', 'commit', '-w', file);
  main();
  const { merges } = await readDeliveryMerges(root, { main: MAIN, idPattern: null });
  const marked = new Map([mine, older].map((id) => [id, new Set(['a'])]));
  const named = [{ pullRequest: 12, head: mine }];
  const read = async (list: typeof merges) =>
    (await readLandedHeads(root, { main: MAIN, marked, named, recorded: [], merges: list })).get(
      mine,
    );
  assert.equal(await read(merges), '12');
  const mergedAt = '2020-01-01T00:00:00Z';
  assert.equal(await read(merges.map((merge) => ({ ...merge, mergedAt }))), undefined);
  // Two landings of one number: the number alone does not say which.
  assert.equal(await read([...merges, ...merges]), undefined);
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
});

test('a commit that stays open is not taken by a later landing of its branch', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  const end = [28, 'mine'] as const;
  branch('twice');
  const twice = commit('Change the end', { 'shared.txt': lines(end) });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('twice', 'Change the end (#12)');
  run('revert', '--no-edit', '--no-gpg-sign', 'HEAD');
  squash('twice', 'Change the end (#13)');
  // The next landing changes the same file.
  run('checkout', '--quiet', 'twice');
  const next = commit('Change the middle', { 'shared.txt': lines(end, [15, 'middle']) });
  squash('twice', 'Change the middle (#14)');
  assert.deepEqual(await heads({ [twice]: 'a', [next]: 'a' }), { [next]: '14' });

  // So it is with a copy: nobody knows which of the two landed.
  const done = [end, [15, 'middle']] as const;
  branch('one');
  const one = commit('Change the start', { 'shared.txt': lines(...done, [2, 'start']) });
  branch('two', 'toy-main');
  const two = commit('Change the start, too', { 'shared.txt': lines(...done, [2, 'start']) });
  main();
  commit('One more change', { 'other.txt': 'three\n' });
  squash('one', 'Change the start (#15)');
  run('checkout', '--quiet', 'one');
  const last = commit('Change line eight', {
    'shared.txt': lines(...done, [2, 'start'], [8, 'eight']),
  });
  squash('one', 'Change line eight (#16)');
  assert.deepEqual(await heads({ [one]: 'a', [two]: 'b', [last]: 'a' }), { [last]: '16' });
});

test('what could not be compared leaves the others open, too', async (t) => {
  const { root, run, commit, branch, main, squash, heads } = project(t);
  branch('one');
  const one = commit('Change the end', { 'shared.txt': lines([28, 'mine']) });
  branch('two', 'toy-main');
  // Another way to the same landed content: its own text is gone later.
  const two = commit('Change the end and the third line', {
    'shared.txt': lines([28, 'mine'], [2, 'theirs']),
  });
  main();
  commit('Change the beginning', { 'shared.txt': lines([2, 'theirs']) });
  squash('one', 'Change the end (#8)');
  assert.deepEqual(await heads({ [one]: 'a' }), { [one]: '8' });
  assert.deepEqual(await heads({ [one]: 'a', [two]: 'b' }), {});
  const blob = run('rev-parse', `${two}:shared.txt`);
  // The landed content is the same one, so only another name of it can go missing.
  assert.equal(blob, run('rev-parse', 'HEAD:shared.txt'));
  const start = run('rev-parse', `${two}^:shared.txt`);
  rmSync(join(root, '.git', 'objects', start.slice(0, 2), start.slice(2)), { force: true });
  assert.deepEqual(await heads({ [one]: 'a' }), {});
});

test('hidden changes and other modes are changes, too', async (t) => {
  const { run, commit, branch, heads } = project(t);
  const module = (id: string) => run('update-index', '--add', '--cacheinfo', `160000,${id},module`);
  commit('Hide the module', {
    '.gitmodules': '[submodule "module"]\n\tpath = module\n\turl = ./x\n\tignore = all\n',
  });
  branch('work');
  writeFileSync(join(run('rev-parse', '--show-toplevel'), 'new.txt'), 'new\n');
  run('add', 'new.txt');
  module('1'.repeat(40));
  run('commit', '--quiet', '--no-gpg-sign', '-m', 'Add a file and move the module');
  const mine = run('rev-parse', 'HEAD');
  run('checkout', '--quiet', '--force', 'toy-main');
  commit('Another change', { 'other.txt': 'two\n' });
  commit('Add a file (#4)', { 'new.txt': 'new\n' });
  assert.deepEqual(await heads({ [mine]: 'a' }), {});

  branch('mode');
  writeFileSync(join(run('rev-parse', '--show-toplevel'), 'tool.txt'), 'tool\n');
  run('add', 'tool.txt');
  run('update-index', '--chmod=+x', 'tool.txt');
  run('commit', '--quiet', '--no-gpg-sign', '-m', 'Add a tool');
  const tool = run('rev-parse', 'HEAD');
  run('checkout', '--quiet', '--force', 'toy-main');
  commit('Another change', { 'other.txt': 'three\n' });
  commit('Add a tool (#5)', { 'tool.txt': 'tool\n' });
  assert.deepEqual(await heads({ [tool]: 'a' }), {});
});

test('two tries of one session above a common commit stay unknown, a remote branch counts', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('one');
  const common = commit('Start', { 'note.txt': 'draft\n' });
  const one = commit('First try', { 'note.txt': 'done\n' });
  branch('two', common);
  const two = commit('Second try', { 'note.txt': 'done\n' });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('one', 'Take a note (#6)');
  const marks = { [common]: 'a' };
  assert.deepEqual(await heads(marks), {});
  run('branch', '--quiet', '-D', 'two');
  // Only the remote-tracking branch is left of the first one.
  run('update-ref', 'refs/remotes/origin/one', one);
  run('branch', '--quiet', '-D', 'one');
  assert.deepEqual(await heads(marks), { [common]: '6', [one]: '6' });
  assert.notEqual(one, two);
});

test('one branch that landed twice stays unknown, whichever way each landing shows it', async (t) => {
  const { run, commit, branch, main, squash, heads } = project(t);
  branch('work');
  const mine = commit('Change the end', { 'shared.txt': lines([28, 'mine']) });
  main();
  commit('Another change', { 'other.txt': 'two\n' });
  squash('work', 'Change the end (#4)');
  assert.deepEqual(await heads({ [mine]: 'a' }), { [mine]: '4' });
  run('revert', '--no-edit', '--no-gpg-sign', 'HEAD');
  // The second time Git has to merge the file.
  commit('Change the beginning', { 'shared.txt': lines([2, 'theirs']) });
  squash('work', 'Change the end again (#6)');
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
});

test('two names that are no text are two names', async (t) => {
  const { root, run, commit, branch, main, heads } = project(t);
  const blob = run('hash-object', '-w', 'other.txt');
  const add = (byte: number, message: string) => {
    const input = Buffer.concat([
      Buffer.from(`100644 ${blob} 0\t`),
      Buffer.from([byte]),
      Buffer.from('.txt\0'),
    ]);
    execFileSync(testGit, ['update-index', '--add', '-z', '--index-info'], { cwd: root, input });
    run('commit', '--quiet', '--no-gpg-sign', '-m', message);
    const id = run('rev-parse', 'HEAD');
    run('reset', '--quiet', '--hard', 'HEAD~1');
    return id;
  };
  branch('work');
  const mine = add(0xe4, 'Add a file');
  main();
  commit('Another change', { 'new.txt': 'new\n' });
  run('update-ref', MAIN, add(0xf6, 'Add a file (#4)'));
  assert.deepEqual(await heads({ [mine]: 'a' }), {});
  run('update-ref', MAIN, `${MAIN}~1`);
  run('update-ref', MAIN, add(0xe4, 'Add a file (#5)'));
  assert.deepEqual(await heads({ [mine]: 'a' }), { [mine]: '5' });
});
