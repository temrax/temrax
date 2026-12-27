// Where the marks cannot tell whose work it was, the changes say that a part may be missing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { placesOf } from '../src/places.ts';
import { git } from './support/observed.ts';
import { byHand, commit, costsOf, doubted, priceOf, put } from './support/observe-outcome.ts';

test('a copy of a change does not get it when Git names the branch that landed', async (t) => {
  const { at, session, says, writes, mark, squash, merge, fetched, report } = byHand(t);
  // The preset button names its branch itself. Its files are those of the copy.
  const one = writes('one', '10:00', 'same.txt', 'Same');
  const copy = writes('copy', '10:01', 'same.txt', 'Same');
  await mark(one, '10:02', session(1));
  await mark(copy, '10:03', session(2));
  merge(one, at('10:04'), 12);
  // The head of the second pull request was fetched, and no session marked it.
  const plain = writes('plain', '10:05', 'plain.txt', 'Plain');
  const second = writes('second', '10:06', 'plain.txt', 'Plain');
  await mark(second, '10:07', session(3));
  squash(plain, at('10:08'), 13);
  fetched(13, plain);
  says(session(1), { '09:58': 1 });
  says(session(2), { '09:59': 2 });
  says(session(3), { '10:06': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2 + 4) });
  // A copy can also be an earlier form of what landed, and nothing here tells them apart.
  assert.deepEqual(doubted(shown), ['12', '13']);
});

for (const [what, name] of [
  ['the gate refused', 'decided'],
  ['somebody fetched while it was open', 'fetched'],
] as const)
  test(`a head that ${what} is not the one that landed`, async (t) => {
    const { at, main, session, says, change, writes, mark, squash, ...hand } = byHand(t);
    const { decided, fetched, report } = hand;
    // The lower branch goes on after that head, and the upper one stands on its last commit.
    const lower = change('lower', at('10:00'), main());
    await mark(lower, '10:01', session(1));
    if (name === 'decided') decided(10, lower, '10:02', 'red');
    else fetched(10, lower);
    commit(lower, at('10:03'), 'second.txt', 'More of the lower change');
    await mark(lower, '10:04', session(1));
    const upper = change('upper', at('10:06'), 'lower');
    await mark(upper, '10:07', session(2));
    squash(writes('others', '10:08', 'others.txt', 'Others'), at('10:08'), 40);
    const edited = writes('edited', '10:09', 'lower.txt', 'Change lower');
    commit(edited, at('10:09'), 'second.txt', 'More of the lower change');
    squash(edited, at('10:10'), 10);
    squash(upper, at('10:12'), 11);
    says(session(1), { '10:00': 1, '10:03': 2 });
    says(session(2), { '10:06': 4 });

    // The commit after that head may have been in either landing, so it is in none, and both say so.
    const open = await report();
    assert.deepEqual(costsOf(open), {
      ...{ 10: [priceOf(1), 0], 11: [priceOf(4), 0], none: priceOf(2) },
    });
    assert.deepEqual(doubted(open), ['10', '11']);
    fetched(10, lower);
    const known = await report();
    assert.deepEqual(costsOf(known), { 10: [priceOf(3), 0], 11: [priceOf(4), 0], none: 0 });
    assert.deepEqual(doubted(known), []);
  });

// Where main moves only after the session began to read, nobody can say what it read before.
for (const [where, moved] of [
  ['the landing of a colleague whose head nobody fetched', false],
  ['the landing of a colleague whose head was fetched', false],
  ['the landing of a colleague at that moment', true],
  ['its own fresh worktree', false],
  ['its own fresh worktree, which is gone by now', false],
  ['a commit that stood in the folder before', false],
  ['a commit that the same person made in another folder by then', true],
] as const)
  test(`a session that begins on ${where} ${moved ? 'says that a part may be missing' : 'keeps what it read for its change'}`, async (t) => {
    const { repository, at, main, session, says, change, writes, mark, squash, ...hand } =
      byHand(t);
    const { fetched, remove, landed, report } = hand;
    const push = (head: string) =>
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    let folder = repository;
    let next: string | undefined;
    if (where.endsWith('that moment')) {
      // GitHub puts the commit there for whoever presses the button.
      const theirs = writes('theirs', '09:50', 'theirs.txt', 'Theirs');
      squash(theirs, at('10:01'), 40);
      const words = `${git(repository, null, 'cat-file', 'commit', main())}\n`;
      const by = words.replace(/^committer .*>/mu, 'committer GitHub <noreply@github.com>');
      const input = ['hash-object', '-t', 'commit', '-w', '--stdin'];
      push(execFileSync(testGit, input, { cwd: repository, input: by, encoding: 'utf8' }).trim());
      git(repository, at('10:01'), 'reset', '--quiet', '--hard', main());
    } else if (where.startsWith('the landing')) {
      const theirs = writes('theirs', '09:50', 'theirs.txt', 'Theirs');
      squash(theirs, at('09:51'), 40);
      if (where.endsWith('was fetched')) fetched(40, theirs);
      git(repository, at('09:59'), 'reset', '--quiet', '--hard', main());
    } else if (where.startsWith('its own')) {
      next = join(dirname(repository), 'next');
      const add = ['worktree', 'add', '--quiet', '-b', 'next', next, main()];
      git(repository, at('10:01'), ...add);
      folder = next;
    } else {
      git(repository, at('09:50'), 'reset', '--quiet', '--hard', main());
      if (where.endsWith('before')) push(commit(repository, at('09:52'), 'b.txt', 'B'));
      else {
        push(git(writes('mine', '10:01', 'b.txt', 'B'), null, 'rev-parse', 'HEAD'));
        git(repository, at('10:01'), 'reset', '--quiet', '--hard', main());
      }
    }
    await mark(folder, '10:02', session(1));
    next ??= change('next', at('10:03'), main());
    commit(next, at('10:04'), 'more.txt', 'More');
    await mark(next, '10:05', session(1));
    squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 41);
    landed('Bring it (#37)', '10:07', 'next');
    fetched(37, next);
    if (where.endsWith('by now')) remove(next);
    says(session(1), { '10:00': 1, '10:03': 2 });
    const shown = await report();
    const [own, none] = moved ? [2, 1] : [1 + 2, 0];
    assert.deepEqual(costsOf(shown), { 37: [priceOf(own), 0], none: priceOf(none) });
    assert.deepEqual(doubted(shown), moved ? ['37'] : []);
  });

for (const gone of [false, true])
  test(`a session that begins on the branch below its own gives that change nothing${gone ? ', also when the folder is gone' : ''}`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, remove, report } =
      byHand(t);
    const lower = change('lower', at('09:50'), main());
    const upper = join(dirname(repository), 'upper');
    git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
    await mark(upper, '10:02', session(1));
    commit(upper, at('10:04'), 'upper.txt', 'Change upper');
    await mark(upper, '10:05', session(1));
    fetched(20, lower);
    squash(lower, at('10:06'), 20);
    fetched(21, upper);
    squash(upper, at('10:07'), 21);
    if (gone) remove(upper);
    says(session(1), { '10:00': 1, '10:03': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 21: [priceOf(1 + 2), 0], none: 0 });
    // It began on a commit that its folder did not make, so the change says so.
    assert.deepEqual(doubted(shown), ['21']);
  });

test('a session that begins its next change before the last one landed divides its work there', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  const next = join(dirname(repository), 'next');
  git(repository, at('10:02'), 'worktree', 'add', '--quiet', '-b', 'next', next, main());
  await mark(next, '10:03', session(1));
  squash(first, at('10:06'), 20);
  commit(next, at('10:08'), 'next.txt', 'Change next');
  await mark(next, '10:09', session(1));
  fetched(21, next);
  squash(next, at('10:10'), 21);
  says(session(1), { '10:00': 1, '10:04': 2, '10:07': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown), []);
});

test('what a session reads on a branch of its own below the next one is for the next one', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:02'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:04', session(1));
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(20, lower);
  squash(lower, at('10:07'), 20);
  fetched(21, upper);
  squash(upper, at('10:08'), 21);
  says(session(1), { '10:00': 1, '10:03': 2, '10:05': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown), ['21']);
});

test('a second mark on a commit of its own that main took does not divide a session again', async (t) => {
  const { repository, at, main, session, says, change, mark, fetched, squash, report } = byHand(t);
  const first = change('first', at('10:01'), main());
  await mark(first, '10:02', session(1));
  // Somebody pushes the branch to main as it is, and nothing names a pull request.
  const head = git(first, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  git(repository, at('10:03'), 'reset', '--quiet', '--hard', head);
  await mark(repository, '10:05', session(1));
  const next = change('next', at('10:06'), main());
  await mark(next, '10:07', session(1));
  fetched(21, next);
  squash(next, at('10:08'), 21);
  says(session(1), { '10:00': 1, '10:04': 2, '10:06': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 21: [priceOf(2 + 4), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), []);
});

test('a change says so when the next one was built on it only after main had it', async (t) => {
  const { repository, at, main, session, says, change, mark, merge, squash, fetched, report } =
    byHand(t);
  const lower = change('lower', at('09:50'), main());
  await mark(lower, '09:51', session(2));
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  merge(lower, at('10:03'), 20);
  git(upper, at('10:04'), 'reset', '--quiet', '--hard', main());
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(21, upper);
  squash(upper, at('10:07'), 21);
  says(session(1), { '10:00': 1, '10:05': 2 });
  says(session(2), { '09:50': 4 });
  const shown = await report();
  // It can have looked at the lower change, or have begun the upper one there.
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1 + 4), 0], 21: [priceOf(2), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('both changes say so when it shows only later that a session began on the lower one', async (t) => {
  const {
    repository,
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    fetched,
    landed,
    report,
  } = byHand(t);
  const lower = change('lower', at('09:50'), main());
  const first = git(lower, null, 'rev-parse', 'HEAD');
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  fetched(20, lower);
  squash(lower, at('10:03'), 20);
  says(session(1), { '10:00': 1 });
  // Until the session goes on, it can have looked at the lower change.
  const early = await report();
  assert.deepEqual([costsOf(early), doubted(early)], [{ 20: [priceOf(1), 0], none: 0 }, ['20']]);
  squash(writes('others', '10:04', 'others.txt', 'Others'), at('10:04'), 40);
  const onto = git(repository, null, 'rev-parse', `${first}^`);
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  git(
    upper,
    at('10:06'),
    '-c',
    'commit.gpgSign=false',
    'rebase',
    '--quiet',
    '--force-rebase',
    onto,
  );
  await mark(upper, '10:06', session(1));
  landed('Bring it (#21)', '10:07', 'upper');
  fetched(21, upper);
  says(session(1), { '10:00': 1, '10:05': 2 });
  const shown = await report();
  // The journal keeps the first answer.
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('the next change says so when main took the branch below without its number', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, squash, fetched, report } =
    byHand(t);
  const lower = change('lower', at('09:50'), main());
  const upper = join(dirname(repository), 'upper');
  git(repository, at('10:01'), 'worktree', 'add', '--quiet', '-b', 'upper', upper, 'lower');
  await mark(upper, '10:02', session(1));
  landed('Bring it', '10:03', 'lower', git(lower, null, 'rev-parse', 'HEAD'));
  git(upper, at('10:04'), 'reset', '--quiet', '--hard', main());
  commit(upper, at('10:05'), 'upper.txt', 'Change upper');
  await mark(upper, '10:06', session(1));
  fetched(21, upper);
  squash(upper, at('10:07'), 21);
  says(session(1), { '10:00': 1, '10:05': 2 });
  const shown = await report();
  // Main moved at 10:03, so what was read before stays open.
  assert.equal(costsOf(shown).none, priceOf(1));
  assert.deepEqual(doubted(shown), ['21']);
});

test('every change that may have brought a commit says so, until one whose files prove it', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, fetched, remove, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  // It is written anew, and the upper one stands on the new form.
  git(lower, at('10:02'), 'commit', '--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words');
  const upper = change('upper', at('10:03'), 'lower');
  const last = change('last', at('10:04'), 'upper');
  fetched(20, lower);
  fetched(21, upper);
  fetched(22, last);
  // Somebody threw the upper one away and landed something else under its number.
  squash(writes('anew', '10:05', 'anew.txt', 'Written anew'), at('10:05'), 21);
  squash(lower, at('10:06'), 20);
  squash(last, at('10:07'), 22);
  remove(lower);
  says(session(1), { '10:00': 1 });
  const shown = await report();
  assert.equal(costsOf(shown).none, priceOf(1));
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('two changes say that work may be missing when a later record gives it to the other one', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:02'), 'lower');
  await mark(upper, '10:03', session(2));
  squash(writes('others', '10:03', 'others.txt', 'Others'), at('10:03'), 40);
  // The upper one lands first and brings both. Nobody knows its head before the first collection.
  landed('Bring it (#21)', '10:04', 'upper');
  const head = git(lower, null, 'rev-parse', 'HEAD');
  landed('Merge pull request #20 from toy-org/lower', '10:05', 'lower', head);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:02': 2 });
  assert.deepEqual(costsOf(await report()), { 20: [priceOf(1), 0], none: priceOf(2) });
  fetched(21, upper);
  for (let again = 0; again < 2; again += 1) {
    const shown = await report();
    // The journal keeps the first answer, so the work counts for neither.
    assert.deepEqual(costsOf(shown), { 21: [priceOf(2), 0], none: priceOf(1) });
    assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
  }
});

for (const gone of [false, true])
  test(`a change says that work may be missing when its branch went on after the gate and was pushed by hand${gone ? ', its folder gone' : ''}`, async (t) => {
    const { repository, at, main, session, says, change, mark, decided, remove, report } =
      byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    decided(12, branch, '10:02');
    // Another session goes on in the folder, and writes its commit anew.
    commit(branch, at('10:03'), 'more.txt', 'More');
    await mark(branch, '10:04', session(2));
    git(branch, at('10:05'), 'commit', '--amend', '--quiet', '--no-gpg-sign', '-m', 'Better');
    await mark(branch, '10:05', session(2));
    const more = git(branch, null, 'rev-parse', 'HEAD');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', more);
    if (gone) remove(branch);
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:03': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2) });
    assert.deepEqual(doubted(shown), ['12']);
  });

for (const [where, sign] of [
  ['main', false],
  ['a branch that had landed by then', true],
] as const)
  test(`a session that reads in a folder on ${where} and works in another one loses nothing in silence`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, report } =
      byHand(t);
    const old = change('old', at('09:50'), main());
    fetched(21, old);
    squash(old, at('09:55'), 21);
    const reading = join(dirname(repository), 'reading');
    const start = sign ? 'refs/pull/21/head' : main();
    git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, start);
    await mark(reading, '10:02', session(1));
    const next = change('next', at('10:03'), main());
    await mark(next, '10:05', session(1));
    fetched(37, next);
    squash(next, at('10:07'), 37);
    says(session(1), { '10:01': 1, '10:04': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 37: [priceOf(1 + 2), 0], none: 0 });
    assert.deepEqual(doubted(shown), sign ? ['37'] : []);
  });

test('the next change says so when a session marked its own landed change once more', async (t) => {
  const { at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  const first = change('first', at('09:50'), main());
  await mark(first, '09:51', session(1));
  fetched(21, first);
  squash(first, at('09:55'), 21);
  await mark(first, '10:02', session(1));
  const next = change('next', at('10:03'), main());
  await mark(next, '10:05', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '09:50': 4, '10:01': 1, '10:04': 2 });
  const shown = await report();
  // It can have closed the first change, or have begun the next one there.
  assert.deepEqual(costsOf(shown), {
    ...{ 21: [priceOf(4), 0], 37: [priceOf(2), 0], none: priceOf(1) },
  });
  assert.deepEqual(doubted(shown), ['37']);
});

test('the mark of a commit hook shows whose commit it is, also when the folder is gone', async (t) => {
  const {
    world,
    repository,
    at,
    main,
    session,
    says,
    change,
    mark,
    squash,
    fetched,
    remove,
    report,
  } = byHand(t);
  const pushed = change('pushed', at('10:01'), main());
  await mark(pushed, '10:01', session(1));
  // The hook writes the first form of a mark, without anything but the commit.
  const { sessionMarks } = placesOf(world.home);
  const [name] = readdirSync(sessionMarks) as [string];
  const written = JSON.parse(readFileSync(join(sessionMarks, name), 'utf8'));
  const { project: _project, role: _role, pullRequest: _number, made: _made, ...first } = written;
  writeFileSync(join(sessionMarks, name), JSON.stringify({ ...first, schemaVersion: 1 }));
  const head = git(pushed, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  remove(pushed);
  // The next branch had begun before the push, so nothing else keeps the work apart.
  const next = change('next', at('10:03'), `${head}^`);
  await mark(next, '10:05', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '10:00': 1, '10:04': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 37: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), []);
});

for (const [what, lands] of [
  ['stays open', null],
  ['lands two minutes after it', '10:09'],
] as const)
  test(`a change says that its beginning is borrowed when the branch its session read on ${what}`, async (t) => {
    const { repository, at, main, session, says, change, mark, squash, fetched, report } =
      byHand(t);
    const theirs = change('theirs', at('09:50'), main());
    fetched(21, theirs);
    const reading = join(dirname(repository), 'reading');
    git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, 'theirs');
    await mark(reading, '10:02', session(1));
    const next = change('next', at('10:03'), main());
    await mark(next, '10:05', session(1));
    fetched(37, next);
    squash(next, at('10:07'), 37);
    if (lands) squash(theirs, at(lands), 21);
    // Whatever the session reaches after that says so as well.
    const last = change('last', at('10:10'), main());
    await mark(last, '10:12', session(1));
    fetched(38, last);
    squash(last, at('10:13'), 38);
    says(session(1), { '10:01': 1, '10:04': 2, '10:11': 4 });
    const shown = await report();
    // Nobody can say for which of them it read.
    assert.deepEqual(costsOf(shown), {
      ...(lands ? { 21: [priceOf(1), 0] } : {}),
      ...{ 37: [priceOf(2), 0], 38: [priceOf(4), 0], none: lands ? 0 : priceOf(1) },
    });
    assert.deepEqual(doubted(shown).toSorted(), [...(lands ? ['21'] : []), '37', '38']);
  });

test('a session is not taken for another one that made a commit in the same folder', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, report } = byHand(t);
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const fix = commit(repository, at('10:02'), 'fix.txt', 'A small fix');
  await mark(repository, '10:02', session(2));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  await mark(repository, '10:04', session(1));
  const next = change('next', at('10:05'), `${fix}^`);
  await mark(next, '10:06', session(1));
  fetched(37, next);
  squash(next, at('10:07'), 37);
  says(session(1), { '10:01': 1, '10:05': 2 });
  says(session(2), { '10:01': 4 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 37: [priceOf(1 + 2), 0], none: priceOf(4) });
  // Both work for one person, so nothing proves whose commit it is.
  assert.deepEqual(doubted(shown), ['37']);
});

test('a head that main holds through the change above it does not explain a landing that a colleague wrote', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, decided, report } =
    byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(12, lower, '10:02', 'red');
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  squash(writes('anew', '10:05', 'anew.txt', 'Written anew'), at('10:05'), 12);
  const head = git(upper, null, 'rev-parse', 'HEAD');
  landed('Merge pull request #13 from toy-org/upper', '10:06', head, head);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], 13: [priceOf(2), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['12']);
});

test('a change says so when only a head of it is known that did not land', async (t) => {
  const {
    world,
    repository,
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    decided,
    remove,
    report,
  } = byHand(t);
  const thrown = change('thrown', at('10:00'), main());
  await mark(thrown, '10:01', session(1));
  decided(40, thrown, '10:02', 'red');
  remove(thrown);
  // A colleague wrote the change anew, in a clone of their own.
  squash(writes('anew', '10:04', 'anew.txt', 'Written anew'), at('10:05'), 40);
  says(session(1), { '10:00': 1 });
  const observation = join(world.home, '.temrax');
  const memory = () => world.listing(observation).filter((name) => name.endsWith('squashes.json'));
  const state = () => [world.listing(repository), git(repository, null, 'for-each-ref')];
  const before = state();
  // In a clone whose history was cut off Git can answer otherwise, so nothing is remembered there.
  const shallow = join(repository, '.git', 'shallow');
  writeFileSync(shallow, `${git(repository, null, 'rev-list', '--max-parents=0', 'HEAD')}\n`);
  assert.deepEqual([doubted(await report()), memory()], [['40'], []]);
  rmSync(shallow);
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 40: [priceOf(1), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['40']);
  // A second collection sees the work in its place and still says so.
  assert.deepEqual(doubted(await report()), ['40']);
  // Git worked out a squash for that. The repository has nothing of it.
  assert.deepEqual(state(), before);
  // The answer is remembered, so the next collection takes it from there, whatever it says.
  const [file] = memory() as [string];
  const remembered = JSON.parse(readFileSync(join(observation, file), 'utf8'));
  const landed = git(repository, null, 'rev-parse', `${main()}^{tree}`);
  for (const squash of Object.keys(remembered.trees)) remembered.trees[squash] = landed;
  writeFileSync(join(observation, file), JSON.stringify(remembered));
  assert.deepEqual(doubted(await report()), []);
});

test('the sign of an older head stays when main gets its commits through a landing without a name', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  fetched(12, branch);
  squash(writes('anew', '10:02', 'anew.txt', 'Written anew'), at('10:03'), 12);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 12: [priceOf(1), 0], none: 0 }, ['12']];
  assert.deepEqual(await signs(), expected);
  // Somebody goes on with the branch and merges it under a title of their own.
  commit(branch, at('10:04'), 'more.txt', 'More');
  const head = git(branch, null, 'rev-parse', 'HEAD');
  landed('Bring it', '10:05', head, head);
  assert.deepEqual(await signs(), expected);
});

test('a change that got its work by equal files says so when its head turns out to be another one', async (t) => {
  const { at, main, session, says, writes, mark, squash, fetched, report } = byHand(t);
  const mine = writes('mine', '10:00', 'same.txt', 'Same');
  await mark(mine, '10:01', session(1));
  const theirs = writes('theirs', '10:02', 'same.txt', 'Same');
  squash(theirs, at('10:03'), 11);
  says(session(1), { '10:00': 1 });
  const early = await report();
  assert.deepEqual([costsOf(early), doubted(early)], [{ 11: [priceOf(1), 0], none: 0 }, []]);
  fetched(11, theirs);
  const shown = await report();
  // The journal keeps the first answer.
  assert.deepEqual([costsOf(shown), doubted(shown)], [{ 11: [priceOf(1), 0], none: 0 }, ['11']]);
  assert.ok(main());
});

test('the next change says so when a push by hand hides the tip on which the session began', async (t) => {
  const { repository, at, main, session, says, change, writes, mark, squash, fetched, report } =
    byHand(t);
  const other = change('other', at('09:50'), main());
  squash(writes('theirs', '09:51', 'theirs.txt', 'Theirs'), at('09:51'), 40);
  git(repository, at('09:52'), 'reset', '--quiet', '--hard', main());
  await mark(repository, '10:01', session(1));
  git(other, at('10:02'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const next = change('next', at('10:03'), main());
  await mark(next, '10:04', session(1));
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  fetched(41, next);
  squash(next, at('10:05'), 41);
  says(session(1), { '10:00': 1, '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 41: [priceOf(1 + 2), 0], none: 0 });
  assert.deepEqual(doubted(shown), ['41']);
});

test('a merge keeps its number when the gate looked at the same commit for the branch above', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    merge,
    squash,
    landed,
    decided,
    fetched,
    report,
  } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  // The branch above has no commit of its own yet.
  decided(21, lower, '10:02', 'red');
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  merge(lower, at('10:05'), 20);
  squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
  landed('Bring it (#21)', '10:07', 'upper');
  fetched(21, upper);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
  // Both numbers have that head in a record, so neither of them is certain.
  assert.deepEqual(doubted(shown).toSorted(), ['20', '21']);
});

test('the sign of an older head stays when a push by hand hides the landing', async (t) => {
  const { repository, at, main, session, says, change, writes, mark, squash, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  fetched(12, branch);
  const other = change('other', at('10:01'), main());
  squash(writes('anew', '10:02', 'anew.txt', 'Written anew'), at('10:03'), 12);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 12: [priceOf(1), 0], none: 0 }, ['12']];
  assert.deepEqual(await signs(), expected);
  // The first parents of main lead along the other branch from now on.
  git(other, at('10:05'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  assert.deepEqual(await signs(), expected);
});

test('the sign of an older head stays when the folder that showed the way is gone', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, fetched, remove, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
  git(branch, at('10:02'), 'commit', ...words);
  fetched(40, branch);
  squash(writes('anew', '10:04', 'anew.txt', 'Written anew'), at('10:05'), 40);
  says(session(1), { '10:00': 1 });
  const signs = async () => {
    const shown = await report();
    return [costsOf(shown), doubted(shown)];
  };
  const expected = [{ 40: [priceOf(1), 0], none: 0 }, ['40']];
  assert.deepEqual(await signs(), expected);
  remove(branch);
  assert.deepEqual(await signs(), expected);
});

test('a landing that names no pull request leaves the commits of a branch above it open', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, report, ...hand } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:05'), 'lower');
  await mark(upper, '10:06', session(2));
  // The lower branch was squashed under another title after main had moved.
  squash(writes('others', '10:07', 'others.txt', 'Others'), at('10:07'), 40);
  hand.landed('Bring it', '10:08', 'lower');
  hand.landed('Bring the upper one (#11)', '10:12', 'upper');
  hand.fetched(11, upper);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:05': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 11: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), ['11']);
});

for (const gone of [false, true])
  test(`a commit that was written anew before the landing counts ${gone ? 'nowhere without its folder, and the change says so' : 'through its folder'}`, async (t) => {
    const { at, main, session, says, change, mark, squash, decided, remove, report } = byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    put(join(branch, 'forgotten.txt'), 'Forgotten\n');
    git(branch, null, 'add', '--', 'forgotten.txt');
    const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
    git(branch, at('10:02'), 'commit', ...words);
    decided(12, branch, '10:03');
    squash(branch, at('10:04'), 12);
    if (gone) remove(branch);
    says(session(1), { '10:00': 1 });
    const shown = await report();
    assert.deepEqual(
      costsOf(shown),
      gone ? { none: priceOf(1) } : { 12: [priceOf(1), 0], none: 0 },
    );
    assert.deepEqual(doubted(shown), gone ? ['12'] : []);
    if (gone) return;
    // What was placed once stays so, also when nothing shows any more how.
    remove(branch);
    const again = await report();
    assert.deepEqual([costsOf(again), doubted(again)], [costsOf(shown), []]);
  });

test('a change says that work may be missing when the branch went on after the head that is known', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    writes,
    mark,
    squash,
    landed,
    decided,
    report,
    ...hand
  } = byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  decided(12, branch, '10:02');
  // Another branch goes on from the head of a pull request that landed exactly so.
  const other = change('other', at('10:03'), main());
  await mark(other, '10:04', session(2));
  decided(13, other, '10:05');
  const above = change('above', at('10:06'), 'other');
  await mark(above, '10:07', session(3));
  commit(branch, at('10:08'), 'more.txt', 'More');
  await mark(branch, '10:09', session(1));
  squash(writes('others', '10:10', 'others.txt', 'Others'), at('10:10'), 40);
  landed('Bring it (#12)', '10:11', 'branch');
  landed('Bring the other (#13)', '10:12', 'other');
  says(session(1), { '10:00': 1, '10:08': 2 });
  says(session(2), { '10:03': 4 });
  says(session(3), { '10:06': 8 });
  const open = await report();
  const known = { 12: [priceOf(1), 0], 13: [priceOf(4), 0] };
  assert.deepEqual(costsOf(open), { ...known, none: priceOf(2 + 8) });
  assert.deepEqual(doubted(open), ['12']);
  assert.equal(await hand.missing(), false);
  hand.fetched(12, branch);
  const shown = await report();
  assert.deepEqual(costsOf(shown), { ...known, 12: [priceOf(3), 0], none: priceOf(8) });
  assert.deepEqual(doubted(shown), []);
});

for (const [form, words] of [
  ['stands on it', []],
  ['stands on another form of it', ['--amend', '--quiet', '--no-gpg-sign', '-m', 'New']],
] as const)
  test(`a change says that work may be missing when its folder is gone and the later commit ${form}`, async (t) => {
    const { at, main, session, says, change, writes, mark, squash, landed, decided, ...hand } =
      byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    decided(12, branch, '10:02');
    if (words.length > 0) git(branch, at('10:03'), 'commit', ...words);
    commit(branch, at('10:04'), 'more.txt', 'More');
    await mark(branch, '10:05', session(1));
    squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
    landed('Bring it (#12)', '10:07', 'branch');
    const head = git(branch, null, 'rev-parse', 'HEAD');
    hand.remove(branch);
    says(session(1), { '10:00': 1, '10:04': 2 });
    const shown = await hand.report();
    assert.deepEqual(costsOf(shown), { 12: [priceOf(1), 0], none: priceOf(2) });
    assert.deepEqual(doubted(shown), ['12']);
    // Somebody fetches the head.
    git(hand.repository, null, 'update-ref', 'refs/pull/12/head', head);
    const known = await hand.report();
    assert.deepEqual(costsOf(known), { 12: [priceOf(1 + 2), 0], none: 0 });
    assert.deepEqual(doubted(known), []);
  });

test('a change says that work may be missing when main holds only another form of it, without a name', async (t) => {
  const { at, main, session, says, change, writes, mark, squash, landed, fetched, report } =
    byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  // Another branch took the first form of the commit, then the branch was written anew.
  const other = change('other', at('10:02'), 'branch');
  const old = git(other, null, 'rev-parse', 'HEAD');
  git(
    branch,
    at('10:03'),
    'commit',
    '--amend',
    '--quiet',
    '--no-gpg-sign',
    '-m',
    'In better words',
  );
  commit(branch, at('10:04'), 'more.txt', 'More');
  await mark(branch, '10:05', session(2));
  squash(writes('others', '10:06', 'others.txt', 'Others'), at('10:06'), 40);
  landed('Bring it (#12)', '10:07', 'branch');
  landed('Bring the other', '10:08', old, old);
  fetched(12, branch);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:04': 2 });
  const shown = await report();
  assert.deepEqual(costsOf(shown), { 12: [priceOf(2), 0], none: priceOf(1) });
  assert.deepEqual(doubted(shown), ['12']);
});

for (const named of [true, false])
  test(`a commit that two landings brought in two forms counts for neither, the first ${named ? 'with' : 'without'} a name`, async (t) => {
    const { at, main, session, says, change, mark, landed, fetched, remove, report } = byHand(t);
    const lower = change('lower', at('10:00'), main());
    await mark(lower, '10:01', session(1));
    const upper = change('upper', at('10:02'), 'lower');
    await mark(upper, '10:03', session(2));
    // The upper branch keeps the first form of the commit.
    const words = ['--amend', '--quiet', '--no-gpg-sign', '-m', 'In better words'];
    git(lower, at('10:04'), 'commit', ...words);
    const head = git(lower, null, 'rev-parse', 'HEAD');
    if (named) landed('Bring the lower one (#10)', '10:05', head);
    else landed('Bring it', '10:05', head, head);
    if (named) fetched(10, lower);
    remove(lower);
    landed('Bring the upper one (#11)', '10:06', 'upper');
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:02': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 11: [priceOf(2), 0], none: priceOf(1) });
    assert.deepEqual(doubted(shown), named ? ['10', '11'] : ['11']);
  });
