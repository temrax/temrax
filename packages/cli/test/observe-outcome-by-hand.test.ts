// A change that somebody merged on GitHub by hand has its author, and work that landed elsewhere is not its own.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/observed.ts';
import {
  byHand,
  commit,
  costsOf,
  landUnmarked,
  priceOf,
  unmarkedBranch,
} from './support/observe-outcome.ts';

test('a stacked branch that merged main keeps its own work, below a landing that somebody edited', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, fetched, costs } = byHand(t);
  const base = change('base', at('10:00'));
  await mark(base, '10:01', session(1));
  const top = change('top', at('10:05'), 'base');
  await mark(top, '10:06', session(2));
  landUnmarked(
    repository,
    'edited',
    [{ at: at('10:07'), file: 'base.txt', message: 'With a suggestion' }],
    { at: at('10:08'), title: 'Land it (#10)' },
  );
  git(
    ...[top, at('10:09'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit'],
    ...['-X', 'ours', main()],
  );
  await mark(top, '10:10', session(2));
  squash(top, at('10:12'), 11);
  says(session(1), { '09:58': 1 });
  says(session(2), { '10:04': 2, '10:08': 4 });
  assert.deepEqual(await costs(), { 11: [priceOf(2 + 4), 0], none: priceOf(1) });
  fetched(10, base);
  fetched(11, top);
  assert.deepEqual(await costs(), { 10: [priceOf(1), 0], 11: [priceOf(2 + 4), 0], none: 0 });
});

for (const whole of [true, false])
  test(`a branch that lands twice gives each landing its own work, the first head ${whole ? 'marked' : 'without a mark'}`, async (t) => {
    const { repository, at, session, says, change, mark, squash, fetched, costs } = byHand(t);
    const branch = change('twice', at('10:00'));
    await mark(branch, '10:01', session(1));
    if (!whole) commit(branch, at('10:01'), 'more.txt', 'More');
    const first = git(branch, null, 'rev-parse', 'HEAD');
    squash(branch, at('10:02'), 10);
    // The main line moves, so the second landing has other files than the branch.
    landUnmarked(
      repository,
      'others',
      [{ at: at('10:03'), file: 'others.txt', message: 'Others' }],
      { at: at('10:04'), title: 'Land it (#40)' },
    );
    commit(branch, at('10:05'), 'twice.txt', 'Again');
    await mark(branch, '10:06', session(1));
    landUnmarked(repository, 'hand', [{ at: at('10:07'), file: 'twice.txt', message: 'Again' }], {
      at: at('10:08'),
      title: 'Land it (#11)',
    });
    says(session(1), { '09:58': 1, '10:04': 2 });
    assert.deepEqual(
      await costs(),
      whole ? { 10: [priceOf(1), 0], none: priceOf(2) } : { none: priceOf(1 + 2) },
    );
    fetched(10, branch, first);
    fetched(11, branch);
    assert.deepEqual(await costs(), { 10: [priceOf(1), 0], 11: [priceOf(2), 0], none: 0 });
  });

test('a change that the gate let through has its author after every button of GitHub that names it', async (t) => {
  const { repository, at, main, says, change, mark, ...hand } = byHand(t);
  const { decided, landed, remove, report } = hand;
  const others = (minute: string, pull: number) =>
    landUnmarked(
      repository,
      `others-${pull}`,
      [{ at: at(minute), file: `others-${pull}.txt`, message: `Change others-${pull}` }],
      { at: at(minute), title: `Land it (#${pull})` },
    );
  let minute = 600;
  let answers = 1;
  /** A session builds two commits, the gate lets them through, and somebody lands them five minutes later. */
  const deliver = async (
    pull: number,
    moved: boolean,
    land: (when: string, head: string) => void,
    issue = true,
  ) => {
    const when = (after: number) => {
      const time = minute + after;
      return `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}`;
    };
    const branch = `change-${pull}`;
    const folder = change(branch, at(when(1)), 'refs/remotes/origin/main');
    if (issue)
      commit(folder, at(when(2)), `more-${pull}.txt`, `Mention the wrong total (#${800 + pull})`);
    await mark(folder, when(3), `1f2e3d4c-0000-4000-8000-0000000005${pull}`);
    says(`1f2e3d4c-0000-4000-8000-0000000005${pull}`, { [when(0)]: answers });
    const head = decided(pull, folder, when(4));
    if (moved) others(when(5), 100 + pull);
    land(when(9), head);
    remove(folder, branch);
    minute += 10;
    answers *= 2;
  };
  /** "Rebase and merge" writes each commit anew. */
  const rebase = (when: string, head: string) => {
    const originMain = 'refs/remotes/origin/main';
    const base = git(repository, null, 'merge-base', originMain, head);
    for (const line of git(
      repository,
      null,
      'rev-list',
      '--reverse',
      '--format=%H%x00%s',
      `${base}..${head}`,
    )
      .split('\n')
      .filter((entry) => entry.includes('\0'))) {
      const [one, words] = line.split('\0');
      const files = [`--merge-base=${one}^`, originMain, one!];
      const [tree] = git(repository, null, 'merge-tree', '--write-tree', ...files).split('\n');
      const written = git(
        repository,
        at(when),
        'commit-tree',
        tree!,
        '-p',
        originMain,
        '-m',
        words!,
      );
      git(repository, null, 'update-ref', originMain, written);
    }
  };
  await deliver(12, true, (when, head) => landed('Bring it (#12)', when, head));
  await deliver(13, false, (when, head) => landed('Bring it', when, head, head));
  await deliver(14, true, (when, head) => landed('Bring it', when, head, head));
  await deliver(15, true, (when, head) =>
    landed('Merge pull request #15 from toy-org/change-15', when, head, head),
  );
  await deliver(16, false, rebase);
  // Another commit came after the decision, so what landed is not what was let through.
  const more = (when: string, head: string) => {
    const files = git(repository, null, 'rev-parse', `${head}^{tree}`);
    rebase(when, git(repository, at(when), 'commit-tree', files, '-p', head, '-m', 'One more'));
  };
  await deliver(10, false, more);
  await deliver(11, false, more, false);
  // Git holds nothing that names these two, so they stay unknown.
  await deliver(17, true, rebase);
  await deliver(18, true, (when, head) => landed('Bring it', when, head));
  // Main stood still, so the landed files prove what was tested, whatever the title says.
  await deliver(28, false, (when, head) => landed('Bring it (#28)', when, head));
  await deliver(29, false, (when, head) => landed('Bring it', when, head));
  // Two other pull requests bring the same files one after the other. Nobody merged this one.
  await deliver(19, false, (when, head) => {
    for (const [index, revision] of [`${head}^`, head].entries()) {
      const files = git(repository, null, 'rev-parse', `${revision}^{tree}`);
      const title = `A part of it (#${20 + index})`;
      const part = git(repository, at(when), 'commit-tree', files, '-p', main(), '-m', title);
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', part);
    }
  });

  const shown = await report();
  assert.deepEqual(costsOf(shown), {
    ...Object.fromEntries(
      [12, 13, 14, 15, 16].map((pull, power) => [pull, [priceOf(2 ** power), 0]]),
    ),
    ...{ 28: [priceOf(512), 0], 29: [priceOf(1024), 0] },
    none: priceOf(32 + 64 + 128 + 256 + 2048),
  });
  const known = shown.deliveries.filter(
    ({ delivery }) =>
      Number(delivery) >= 10 && Number(delivery) < 30 && ![20, 21].includes(Number(delivery)),
  );
  assert.deepEqual(
    known.map(({ delivery, state, process }) => [delivery, state, process.startToMergeSeconds]),
    // Only where main stood still, what landed is what was tested. The time runs until somebody merged.
    [
      ['12', 'not_checked', 560],
      ['13', 'checked', 560],
      ['14', 'not_checked', 560],
      ['15', 'not_checked', 560],
      ['16', 'checked', 560],
      ['28', 'checked', 560],
      ['29', 'checked', 560],
    ],
  );
  // The commits of the rebase are parts of their change. The number in their words is an issue.
  const names = shown.deliveries.map(({ delivery }) => delivery);
  assert.deepEqual([names.includes('816'), names.includes('16')], [false, true]);
});

test('a fetched head gives the lower branch its later commits, also when the upper one lands as it is', async (t) => {
  const { repository, at, main, session, says, change, mark, merge, fetched, costs } = byHand(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:02'), 'lower');
  await mark(upper, '10:03', session(2));
  commit(lower, at('10:04'), 'second.txt', 'More of the lower change');
  await mark(lower, '10:05', session(1));
  landUnmarked(repository, 'others', [{ at: at('10:06'), file: 'others.txt', message: 'Others' }], {
    at: at('10:06'),
    title: 'Land it (#40)',
  });
  landUnmarked(
    repository,
    'edited',
    [
      { at: at('10:07'), file: 'lower.txt', message: 'Change lower' },
      { at: at('10:07'), file: 'second.txt', message: 'More of the lower change' },
    ],
    { at: at('10:08'), title: 'Land it (#10)' },
  );
  fetched(10, lower);
  merge(upper, at('10:10'), 11);
  says(session(1), { '10:00': 1, '10:04': 8 });
  says(session(2), { '10:02': 2 });
  assert.deepEqual(await costs(), { 10: [priceOf(9), 0], 11: [priceOf(2), 0], none: 0 });
});

test('a number that the history of a fork had already does not take the own change of that number', async (t) => {
  const { repository, at, main, session, says, change, mark, ...hand } = byHand(t);
  landUnmarked(
    repository,
    'imported',
    [{ at: at('05:00'), file: 'imported.txt', message: 'Imported' }],
    { at: at('05:01'), title: 'Merge pull request #12 from toy-org/branch', merge: true },
  );
  const own = change('own', at('10:00'), main());
  await mark(own, '10:01', session(1));
  landUnmarked(repository, 'others', [{ at: at('10:02'), file: 'others.txt', message: 'Others' }], {
    at: at('10:02'),
    title: 'Land it (#40)',
  });
  const ownHead = git(own, null, 'rev-parse', 'HEAD');
  hand.landed('Bring it (#12)', '10:03', ownHead);
  says(session(1), { '10:00': 1 });
  assert.deepEqual(await hand.costs(), { none: priceOf(1) });

  // What the page shows, for a number of an issue as well. Git takes what is there.
  const github = join(dirname(repository), 'github');
  git(repository, null, 'clone', '--quiet', '--bare', repository, github);
  git(github, null, 'update-ref', 'refs/pull/12/head', ownHead);
  const heads = [57, 12].map((number) => `refs/pull/${number}/head*:refs/pull/${number}/head*`);
  git(repository, null, 'fetch', '--quiet', github, ...heads);
  assert.deepEqual(await hand.costs(), { 12: [priceOf(1), 0], none: 0 });
});

test('work that landed without the name of a pull request does not go to the next change of its session', async (t) => {
  const { at, main, session, says, change, mark, squash, landed, report, missing } = byHand(t);
  // Somebody merged it with a title of their own, so only main holds the marked commit.
  const unnamed = change('unnamed', at('10:00'), main());
  await mark(unnamed, '10:01', session(1));
  const next = change('next', at('10:03'), main());
  const head = git(unnamed, null, 'rev-parse', 'HEAD');
  landed('Bring it', '10:04', head, head);
  await mark(next, '10:05', session(1));
  squash(next, at('10:06'), 12);
  // A commit that somebody put on main directly says nothing about the work before it.
  const plain = change('plain', at('10:10'), main());
  await mark(plain, '10:11', session(2));
  landed('Write a note', '10:12', git(plain, null, 'rev-parse', 'HEAD'));
  const last = change('last', at('10:20'), main());
  await mark(last, '10:21', session(2));
  squash(last, at('10:22'), 13);
  says(session(1), { '10:00': 1, '10:03': 2 });
  says(session(2), { '10:10': 4, '10:20': 8 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 12: [priceOf(2), 0], 13: [priceOf(8), 0], none: priceOf(1 + 4) },
  });
  assert.equal(await missing(), true);
});

for (const how of [
  'on main itself',
  'on a branch that main took as it was',
  'after the next branch had begun',
])
  test(`a commit that a session pushes to main itself, ${how}, gives nothing to its next change`, async (t) => {
    const { repository, at, main, session, says, change, mark, landed, fetched, report } =
      byHand(t);
    const push = (head: string) =>
      git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    let next = how.startsWith('after') ? change('next', at('10:00'), main()) : null;
    if (how === 'on main itself') {
      git(repository, null, 'reset', '--quiet', '--hard', main());
      const fix = commit(repository, at('10:02'), 'fix.txt', 'A small fix');
      await mark(repository, '10:03', session(1));
      push(fix);
    } else {
      const fix = change('pushed', at('10:02'), main());
      await mark(fix, '10:03', session(1));
      push(git(fix, null, 'rev-parse', 'HEAD'));
    }
    next ??= change('next', at('10:05'), main());
    commit(next, at('10:06'), 'more.txt', 'More');
    await mark(next, '10:07', session(1));
    landUnmarked(
      repository,
      'others',
      [{ at: at('10:08'), file: 'others.txt', message: 'Others' }],
      { at: at('10:08'), title: 'Land it (#40)' },
    );
    landed('Bring it (#37)', '10:09', 'next');
    fetched(37, next);
    // The answer before the push and the one after it came after the commit on which the next branch stands.
    says(session(1), { '10:01': 4, '10:03': 1, '10:06': 2 });
    assert.deepEqual(costsOf(await report()), { 37: [priceOf(2), 0], none: priceOf(4 + 1) });
  });

test('a session that looks at two branches of somebody else counts for each of them', async (t) => {
  const { repository, at, session, says, mark, squash, fetched, report } = byHand(t);
  const lower = unmarkedBranch(repository, 'lower', [
    { at: at('09:50'), file: 'lower.txt', message: 'Change lower' },
  ]);
  const upper = unmarkedBranch(
    repository,
    'upper',
    [{ at: at('09:52'), file: 'upper.txt', message: 'Change upper' }],
    'lower',
  );
  const reading = join(dirname(repository), 'reading');
  git(repository, at('09:58'), 'worktree', 'add', '--quiet', '--detach', reading, 'lower');
  await mark(reading, '10:02', session(1));
  git(reading, at('10:03'), 'checkout', '--quiet', '--detach', 'upper');
  await mark(reading, '10:05', session(1));
  fetched(20, lower);
  squash(lower, at('10:07'), 20);
  fetched(21, upper);
  squash(upper, at('10:08'), 21);
  says(session(1), { '10:01': 1, '10:04': 2 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 20: [priceOf(1), 0], 21: [priceOf(2), 0], none: 0 },
  });
});

test('a number that a commit on main names itself, or a session after the landing, gives nothing away', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, landed, report, world } =
    byHand(t);
  // The number in the words is that of an issue.
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const fix = commit(repository, at('10:01'), 'fix.txt', 'Fix the total (#7)');
  await mark(repository, '10:02', session(1));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  const next = change('next', at('10:04'), main());
  await mark(next, '10:05', session(1));
  squash(next, at('10:06'), 37);
  // A session that steers names a change that has landed, and then the next one.
  const steer = async (minute: string, pull: number) => {
    const before = process.cwd();
    process.chdir(repository);
    const exit = await run(
      ['observe', 'session', '--role', 'architect', '--pull-request', `${pull}`],
      {
        ...world.host,
        environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session(2) },
        now: () => new Date(`2030-01-02T${minute}:30Z`),
      },
    );
    process.chdir(before);
    assert.equal(exit, EXIT.passed);
  };
  await steer('10:08', 37);
  await steer('10:11', 38);
  const other = unmarkedBranch(repository, 'other', [
    { at: at('10:09'), file: 'other.txt', message: 'Change other' },
  ]);
  landed('Bring another (#38)', '10:12', git(repository, null, 'rev-parse', other));
  says(session(1), { '10:00': 1, '10:03': 2 });
  says(session(2), { '10:07': 4, '10:10': 8 });
  const shown = await report();
  assert.deepEqual(costsOf(shown).none, priceOf(1 + 4));
  const parts = shown.deliveries.flatMap(({ delivery, costByPart: { worker, architect } }) =>
    worker?.valued || architect?.valued
      ? [[delivery, worker?.maxUsd ?? null, architect?.maxUsd ?? null]]
      : [],
  );
  assert.deepEqual(
    parts.map(([delivery, ...costs]) => [delivery, ...costs.map((usd) => usd && Number(usd))]),
    [
      ['37', priceOf(2), null],
      ['38', null, priceOf(8)],
    ],
  );
});

test('a delivery of a branch that had merged main says nothing about the change that main held', async (t) => {
  const { repository, at, main, session, says, change, mark, decided, fetched, report } = byHand(t);
  // A session pushes a commit to main, and the decision of the next change stands on it.
  git(repository, null, 'reset', '--quiet', '--hard', main());
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  const fix = commit(repository, at('10:03'), 'fix.txt', 'A small fix');
  await mark(repository, '10:04', session(1));
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', fix);
  const merging = ['-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main()];
  git(branch, at('10:05'), ...merging);
  await mark(branch, '10:06', session(1));
  decided(12, branch, '10:07');
  const head = git(branch, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  says(session(1), { '09:59': 1, '10:02': 2, '10:05': 4 });
  const delivered = { 12: [priceOf(1 + 4), 0] };
  const seconds = ({ deliveries }: ObservationReport) =>
    deliveries.find(({ delivery }) => delivery === '12')!.process.startToMergeSeconds;
  const first = await report();
  assert.deepEqual(costsOf(first), { ...delivered, none: priceOf(2) });
  // Another branch merges this state of main and is pushed as it is. Its merge is no landing of the first,
  // and the head of the first is on main through it, which says nothing either.
  const other = change('other', at('10:02'), fix);
  await mark(other, '10:08', session(2));
  git(other, at('10:09'), ...merging.slice(0, -1), main());
  const pushed = git(other, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', pushed);
  fetched(12, branch);
  says(session(2), { '10:07': 8 });
  const second = await report();
  assert.deepEqual(costsOf(second), { ...delivered, none: priceOf(2 + 8) });
  // From the first question at 09:58:40 to the decision at 10:07. After the push the first parents of main lead
  // along the other branch, so the landing is not seen any more. The merge of that branch is not taken for it.
  assert.deepEqual([seconds(first), seconds(second)], [500, null]);
});

test('a head that landed later than another change brought it divides like any other commit', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, fetched, report } = byHand(t);
  // The upper branch lands first, under a title of its own, and the lower one goes on.
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  fetched(11, lower);
  const upper = unmarkedBranch(
    repository,
    'upper',
    [{ at: at('10:02'), file: 'upper.txt', message: 'Change upper' }],
    'lower',
  );
  const head = git(repository, null, 'rev-parse', upper);
  landed('Bring it', '10:03', head, head);
  const next = change('next', at('10:05'), main());
  await mark(next, '10:06', session(1));
  landed('Bring the next (#13)', '10:07', 'next');
  commit(lower, at('10:08'), 'more.txt', 'More');
  landed('Bring the lower one (#11)', '10:09', 'lower');
  says(session(1), { '10:00': 1, '10:04': 2 });
  assert.deepEqual(costsOf(await report()), { 13: [priceOf(2), 0], none: priceOf(1) });
});

test('a session that begins on a landing keeps what it read there for its change', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, decided, report } = byHand(t);
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  decided(21, first, '10:02');
  const head = git(first, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  git(repository, null, 'reset', '--quiet', '--hard', head);
  await mark(repository, '10:04', session(2));
  const second = change('second', at('10:05'), main());
  await mark(second, '10:06', session(2));
  squash(second, at('10:07'), 22);
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2, '10:05': 4 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 21: [priceOf(1), 0], 22: [priceOf(2 + 4), 0], none: 0 },
  });
});

test('a change that lands as its own commit keeps the work up to its landing, and the next one what came after', async (t) => {
  const { repository, at, main, session, says, change, mark, squash, decided, report } = byHand(t);
  const first = change('first', at('10:00'), main());
  // The tests, the review and the delivery each mark the last commit, long after it was written.
  await mark(first, '10:01', session(1));
  await mark(first, '10:03', session(1));
  await mark(first, '10:05', session(1));
  decided(21, first, '10:07');
  const head = git(first, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  git(repository, null, 'reset', '--quiet', '--hard', head);
  await mark(repository, '10:09', session(1));
  const second = change('second', at('10:11'), main());
  await mark(second, '10:12', session(1));
  squash(second, at('10:14'), 22);
  const before = { '10:00': 1, '10:02': 2, '10:04': 4, '10:06': 8 };
  says(session(1), { ...before, '10:08': 16, '10:10': 32, '10:13': 64 });
  assert.deepEqual(costsOf(await report()), {
    ...{ 21: [priceOf(1 + 2 + 4 + 8), 0], 22: [priceOf(16 + 32 + 64), 0], none: 0 },
  });
});

for (const pushed of [true, false])
  test(`a commit that was written anew does not count for the next change of its branch, ${pushed ? 'pushed by hand' : 'landed without its number'}`, async (t) => {
    const { repository, at, main, session, says, change, mark, landed, fetched, report } =
      byHand(t);
    const branch = change('branch', at('10:00'), main());
    await mark(branch, '10:01', session(1));
    git(
      branch,
      at('10:02'),
      'commit',
      '--amend',
      '--quiet',
      '--no-gpg-sign',
      '-m',
      'In better words',
    );
    const head = git(branch, null, 'rev-parse', 'HEAD');
    if (pushed) git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
    else {
      landUnmarked(
        repository,
        'others',
        [{ at: at('10:03'), file: 'others.txt', message: 'Others' }],
        { at: at('10:03'), title: 'Land it (#40)' },
      );
      landed('Bring it', '10:04', 'branch');
    }
    // The branch goes on under a new number.
    commit(branch, at('10:06'), 'more.txt', 'More');
    await mark(branch, '10:07', session(2));
    landed('Bring more (#16)', '10:08', 'branch');
    fetched(16, branch);
    says(session(1), { '10:00': 1 });
    says(session(2), { '10:06': 2 });
    const shown = await report();
    assert.deepEqual(costsOf(shown), { 16: [priceOf(2), 0], none: priceOf(1) });
  });

test('the changes before a delivery whose branch had merged main stay on the main line', async (t) => {
  const { repository, at, main, session, says, change, mark, merge, decided, report } = byHand(t);
  const deliver = (pull: number, folder: string, minute: string) => {
    decided(pull, folder, minute);
    const head = git(folder, null, 'rev-parse', 'HEAD');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  };
  const upper = change('upper', at('10:00'), main());
  // The gate let this commit through for a pull request of its own, and only the next one landed it.
  await mark(upper, '10:01', session(1));
  decided(20, upper, '10:01');
  const first = change('first', at('10:02'), main());
  await mark(first, '10:03', session(2));
  deliver(21, first, '10:04');
  const second = change('second', at('10:05'), main());
  await mark(second, '10:06', session(3));
  merge(second, at('10:07'), 22);
  git(upper, at('10:08'), '-c', 'commit.gpgSign=false', 'merge', '--quiet', '--no-edit', main());
  const head = commit(upper, at('10:09'), 'more.txt', 'Mention the wrong total (#8)');
  await mark(upper, '10:10', session(1));
  deliver(23, upper, '10:11');
  assert.equal(main(), head);
  says(session(1), { '10:00': 1, '10:09': 2 });
  says(session(2), { '10:02': 4 });
  says(session(3), { '10:05': 8 });
  // Nobody collected before. The first parents of main lead along the last branch now.
  const shown = await report();
  assert.deepEqual(
    shown.deliveries.map(({ delivery }) => delivery).filter((delivery) => delivery !== '8'),
    ['21', '22', '23'],
  );
  assert.deepEqual(costsOf(shown), {
    21: [priceOf(4), 0],
    22: [priceOf(8), 0],
    23: [priceOf(1 + 2), 0],
    none: 0,
  });
});

test('a landing that changed nothing proves nobody, and one under an older base is no rebase', async (t) => {
  const { at, main, session, says, change, mark, landed, decided, report, repository } = byHand(t);
  const branch = change('branch', at('10:00'), main());
  await mark(branch, '10:01', session(1));
  landed('Bring it', '10:02', 'branch');
  landed('Bring it again (#12)', '10:03', 'branch');
  // The gate lets both through on the same main. The lower one lands as it is, then the upper one anew.
  const lower = change('lower', at('10:10'), main());
  await mark(lower, '10:11', session(2));
  const upper = change('upper', at('10:12'), 'lower');
  await mark(upper, '10:13', session(3));
  decided(21, upper, '10:14');
  decided(20, lower, '10:15');
  const head = git(lower, null, 'rev-parse', 'HEAD');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
  landed('Change upper', '10:17', 'upper');
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:10': 2 });
  says(session(3), { '10:12': 4 });
  assert.deepEqual(costsOf(await report()), { 20: [priceOf(2), 0], none: priceOf(1 + 4) });
});
