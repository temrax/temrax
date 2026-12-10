import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { parseObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import {
  readDeliveryMerges,
  readWorkWindows,
  readWorktrees,
  stretchesOf,
  subjectDelivery,
  type DeliveryMerge,
} from '../src/index.ts';
import { git, ID_PATTERN, MAIN, toy, type Toy } from './support/deliveries.ts';

const settings = { main: MAIN, idPattern: ID_PATTERN };
const session = (name: string) => createHash('sha256').update(`toy-session\n${name}`).digest('hex');
const windowsOf = (lines: readonly string[]) =>
  lines
    .map((line) => parseObserverEvent(line))
    .filter(
      (event): event is Extract<ObserverEvent, { kind: 'time_span' }> => event.kind === 'time_span',
    )
    .map((event) => [
      event.context.session,
      event.context.delivery,
      event.payload.edge,
      event.occurredAt,
    ]);

// Two deliveries in their own worktrees, a renamed branch, a branch switched inside one worktree,
// a branch never merged, and a merge whose subject names no delivery.
function deliveries(t: Parameters<typeof toy>[0]) {
  const repo: Toy = toy(t);
  const one = repo.worktree('toy-one-x', 'toy/one-x', '2026-01-01T01:00:00Z');
  git(one, '2026-01-01T01:10:00Z', 'branch', '-m', 'toy/one-x', 'toy/one');
  repo.commitIn(one, '2026-01-01T01:20:00Z', 'claim.txt', 'TOY.1\n', 'TOY.1 Claim');
  repo.commitIn(one, '2026-01-01T01:30:00Z', 'one.txt', 'one\n', 'TOY.1 Work');
  const first = repo.squash('toy/one', '2026-01-01T02:00:00Z', 'TOY.1 One thing (#11)');
  const two = repo.worktree('toy-two', 'toy/two-a', '2026-01-01T03:00:00Z');
  repo.commitIn(two, '2026-01-01T03:10:00Z', 'claim.txt', 'TOY.2\n', 'TOY.2 Claim');
  const second = repo.squash('toy/two-a', '2026-01-01T03:30:00Z', 'TOY.2 Part a (#12)');
  git(two, '2026-01-01T03:40:00Z', 'checkout', '--quiet', '-b', 'toy/two-b', 'main');
  repo.commitIn(two, '2026-01-01T03:50:00Z', 'two.txt', 'two b\n', 'TOY.2 Work');
  const third = repo.squash('toy/two-b', '2026-01-01T04:00:00Z', 'TOY.2 Part b (#13)');
  git(two, '2026-01-01T04:10:00Z', 'checkout', '--quiet', '-b', 'toy/three', 'main');
  repo.commitIn(two, '2026-01-01T04:20:00Z', 'three.txt', 'three\n', 'TOY.3 Work, never merged');
  repo.write('2026-01-01T05:00:00Z', 'four.txt', 'four\n', 'A change without a delivery ID (#99)');
  return { repo, one, two, first, second, third };
}

test('a merge subject names the delivery of its first word when the pattern matches it whole', () => {
  assert.equal(subjectDelivery('TOY.1 One thing (#11)', ID_PATTERN), 'TOY.1');
  assert.equal(subjectDelivery('TOY.1 (#11)', ID_PATTERN), 'TOY.1');
  assert.equal(subjectDelivery('TOY.1', ID_PATTERN), 'TOY.1');
  // No ID, another word, or a first word the pattern matches only in part: no delivery.
  assert.equal(subjectDelivery('Toy change without an ID (#12)', ID_PATTERN), null);
  assert.equal(subjectDelivery('TOY.10x Partial (#13)', ID_PATTERN), null);
  assert.equal(subjectDelivery('TOY.1: a colon (#14)', ID_PATTERN), null);
  assert.equal(subjectDelivery(' TOY.1 a leading space (#15)', ID_PATTERN), null);
  assert.equal(subjectDelivery('', ID_PATTERN), null);
  // A pattern without anchors still has to match the whole word.
  assert.equal(subjectDelivery('TOY.10x Partial (#13)', 'TOY\\.[0-9]+'), null);
  assert.equal(subjectDelivery('XTOY.1 Prefixed (#16)', 'TOY\\.[0-9]+'), null);
  assert.equal(subjectDelivery('TOY.1 Unanchored (#17)', 'TOY\\.[0-9]+'), 'TOY.1');
  // A word the pattern admits that is no event identifier names no delivery.
  assert.equal(subjectDelivery('TOY/1 Slash (#18)', '.+'), null);
  assert.equal(subjectDelivery(`${'T'.repeat(65)} Long (#19)`, '.+'), null);
  assert.throws(() => subjectDelivery('TOY.1 (#11)', ''), TypeError);
});

test('a pattern with alternatives matches the whole first word, whichever alternative comes first', async (t) => {
  // The shorter alternative first matches only a prefix of the word; the whole word still counts.
  assert.equal(subjectDelivery('TOY.1 One thing (#11)', 'TOY|TOY\\.[0-9]+'), 'TOY.1');
  assert.equal(subjectDelivery('TOY.1 One thing (#11)', 'TOY\\.[0-9]+|TOY'), 'TOY.1');
  assert.equal(subjectDelivery('TOY Bare (#12)', 'TOY|TOY\\.[0-9]+'), 'TOY');
  assert.equal(subjectDelivery('TOY.1x Longer (#13)', 'TOY|TOY\\.[0-9]+'), null);
  // A pattern that compiles only inside the anchoring group is refused.
  assert.throws(() => subjectDelivery('TOY.1 (#11)', 'TOY)|(TOY'), SyntaxError);
  const repo = toy(t);
  repo.write('2026-01-01T01:00:00Z', 'one.txt', 'one\n', 'TOY.1 Alternatives (#21)');
  const read = await readDeliveryMerges(repo.repository, {
    main: MAIN,
    idPattern: 'TOY|TOY\\.[0-9]+',
  });
  assert.deepEqual([read.merges.map((merge) => merge.delivery), read.unregistered], [['TOY.1'], 0]);
});

test('the pattern takes 1 to 200 characters: 200 are taken, 201 are refused, at the subject and at the reader', async (t) => {
  // The toy pattern, then one alternative of padding up to the length.
  const patternOf = (length: number) => {
    const head = `${ID_PATTERN}|`;
    return `${head}${'Z'.repeat(length - head.length)}`;
  };
  assert.deepEqual([patternOf(200).length, patternOf(201).length], [200, 201]);
  assert.equal(subjectDelivery('TOY.1 One thing (#11)', patternOf(200)), 'TOY.1');
  assert.throws(() => subjectDelivery('TOY.1 One thing (#11)', patternOf(201)), TypeError);
  const repo = toy(t);
  repo.write('2026-01-01T01:00:00Z', 'one.txt', 'one\n', 'TOY.1 At the bound (#21)');
  const read = await readDeliveryMerges(repo.repository, { main: MAIN, idPattern: patternOf(200) });
  assert.deepEqual([read.merges.map((merge) => merge.delivery), read.unregistered], [['TOY.1'], 0]);
  await assert.rejects(
    readDeliveryMerges(repo.repository, { main: MAIN, idPattern: patternOf(201) }),
    TypeError,
  );
});

test('every merge naming a pull request counts: by its subject delivery, else as unregistered', async (t) => {
  const repo = toy(t);
  const at = (hour: number) => `2026-01-01T${String(hour).padStart(2, '0')}:00:00Z`;
  const merge = (hour: number, subject: string) => {
    repo.write(at(hour), `change-${hour}.txt`, `${hour}\n`, subject);
    return git(repo.repository, null, 'rev-parse', 'HEAD').trim();
  };
  const one = merge(1, 'TOY.1 With its ID (#41)');
  merge(2, 'Toy change without an ID (#42)');
  merge(3, 'TOY.10x A first word matched only in part (#43)');
  merge(4, 'TOY.4 No pull request suffix');
  merge(5, 'TOY.5 A suffix not at the end (#45) here');
  const again = merge(6, 'TOY.1 The same delivery once more (#46)');
  const read = await readDeliveryMerges(repo.repository, settings);
  assert.deepEqual(
    read.merges.map((item) => [item.delivery, item.commit, item.pullRequest]),
    [
      ['TOY.1', one, 41],
      ['TOY.1', again, 46],
    ],
  );
  // 42 and 43 name a pull request but no delivery; the two without the suffix are no merges.
  assert.equal(read.unregistered, 2);
  assert.deepEqual(Object.keys(read).sort(), ['merges', 'unregistered']);
});

test('merges on the main line are deliveries through their subject', async (t) => {
  const { repo, first, second, third } = deliveries(t);
  const read = await readDeliveryMerges(repo.repository, settings);
  assert.deepEqual(
    read.merges.map((merge) => [merge.delivery, merge.commit, merge.pullRequest, merge.mergedAt]),
    [
      ['TOY.1', first, 11, '2026-01-01T02:00:00.000Z'],
      ['TOY.2', second, 12, '2026-01-01T03:30:00.000Z'],
      ['TOY.2', third, 13, '2026-01-01T04:00:00.000Z'],
    ],
  );
  // The last commit names pull request 99, but its subject names no delivery.
  assert.equal(read.unregistered, 1);
});

test('a session in a worktree gets the window of the delivery its branch line delivered', async (t) => {
  const { repo, one, two } = deliveries(t);
  const { merges } = await readDeliveryMerges(repo.repository, settings);
  const windows = await readWorkWindows(repo.repository, {
    sessions: [
      // Started before the branch was renamed: the renamed line is the same line.
      { session: session('a'), worktree: one, since: '2026-01-01T01:05:00Z' },
      { session: session('b'), worktree: two, since: '2026-01-01T03:05:00Z' },
      {
        session: session('gone'),
        worktree: join(repo.folder, 'no-such-worktree'),
        since: '2026-01-01T01:00:00Z',
      },
      { session: session('main'), worktree: repo.repository, since: '2026-01-01T01:00:00Z' },
      // A folder that exists but is no worktree of the repository.
      { session: session('beside'), worktree: repo.folder, since: '2026-01-01T01:00:00Z' },
    ],
    merges,
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational',
  });
  assert.deepEqual(windowsOf(windows.lines), [
    // One line from the session's start on, still checked out: open.
    [session('a'), 'TOY.1', 'start', '2026-01-01T01:05:00Z'],
    // Part a, then part b of the same delivery, each until the next checkout.
    [session('b'), 'TOY.2', 'start', '2026-01-01T03:05:00Z'],
    [session('b'), 'TOY.2', 'end', '2026-01-01T03:40:00.000Z'],
    [session('b'), 'TOY.2', 'start', '2026-01-01T03:40:00.000Z'],
    [session('b'), 'TOY.2', 'end', '2026-01-01T04:10:00.000Z'],
  ]);
  // The never-merged line and the main worktree's `main` deliver nothing; the removed folder is no
  // worktree, and neither is the folder beside it.
  assert.deepEqual([windows.placed, windows.unplaced], [2, 2]);
  // No folder or branch name leaves.
  for (const line of windows.lines) {
    assert.doesNotMatch(line, /toy-one|toy-two|toy\/|repository/u);
    assert.equal(line.includes(repo.folder), false);
  }
});

test('a session that began after its stretch ended gets no window of that stretch', async (t) => {
  const { repo, two } = deliveries(t);
  const { merges } = await readDeliveryMerges(repo.repository, settings);
  const windows = await readWorkWindows(repo.repository, {
    sessions: [{ session: session('late'), worktree: two, since: '2026-01-01T03:45:00Z' }],
    merges,
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational',
  });
  assert.deepEqual(windowsOf(windows.lines), [
    [session('late'), 'TOY.2', 'start', '2026-01-01T03:45:00Z'],
    [session('late'), 'TOY.2', 'end', '2026-01-01T04:10:00.000Z'],
  ]);
});

test('a branch line that delivered two deliveries gives no window', async (t) => {
  const { repo, one } = deliveries(t);
  const { merges } = await readDeliveryMerges(repo.repository, settings);
  // The same tree claimed by another delivery: the line is ambiguous, nothing is guessed.
  const twice: DeliveryMerge[] = [...merges, { ...merges[0]!, delivery: 'TOY.9', pullRequest: 19 }];
  const windows = await readWorkWindows(repo.repository, {
    sessions: [{ session: session('a'), worktree: one, since: '2026-01-01T01:05:00Z' }],
    merges: twice,
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational',
  });
  assert.deepEqual([windows.lines.length, windows.placed], [0, 0]);
});

test('the reflog walk splits at checkouts and resets and keeps the commits HEAD held', () => {
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map((x) => x.repeat(40));
  const [ta, tb, tc, td] = ['1', '2', '3', '4'].map((x) => x.repeat(40));
  const text = [
    `HEAD@{1767241200}\0reset: moving to HEAD~1\0${d}\0${td}`,
    `HEAD@{1767240600}\0checkout: moving from toy/a to toy/b\0${c}\0${tc}`,
    `HEAD@{1767240300}\0commit: toy\0${b}\0${tb}`,
    `HEAD@{1767240000}\0Branch: renamed refs/heads/toy/a-x to refs/heads/toy/a\0${a}\0${ta}`,
    'not a reflog line',
    `HEAD@{1767239000}\0commit: an id of another form\0short\0${ta}`,
    '',
  ].join('\n');
  assert.deepEqual(
    stretchesOf(text).map((stretch) => [
      stretch.from,
      stretch.to,
      stretch.held.map((item) => item.commit),
    ]),
    [
      // The oldest stretch starts at the oldest entry the reflog holds (the rename keeps the line).
      ['2026-01-01T04:00:00.000Z', '2026-01-01T04:10:00.000Z', [b, a]],
      ['2026-01-01T04:10:00.000Z', '2026-01-01T04:20:00.000Z', [c]],
      ['2026-01-01T04:20:00.000Z', null, [d]],
    ],
  );
  // No reflog, no record of what was checked out: no stretch at all.
  assert.deepEqual(stretchesOf(''), []);
  assert.deepEqual(stretchesOf('not a reflog line\n'), []);
  // An expired reflog that keeps only its newest entry: nothing before that entry.
  assert.deepEqual(
    stretchesOf(`HEAD@{1767240600}\0commit: toy\0${b}\0${tb}`).map((stretch) => [
      stretch.from,
      stretch.to,
    ]),
    [['2026-01-01T04:10:00.000Z', null]],
  );
});

test('work window inputs are read by their exact shape before Git runs', async (t) => {
  const repo = toy(t);
  const base = {
    merges: [],
    main: MAIN,
    observedAt: '2026-01-02T00:00:00Z',
    stream: 'operational' as const,
  };
  const place = { session: session('a'), worktree: repo.repository, since: '2026-01-01T01:00:00Z' };
  for (const sessions of [
    [{ ...place, session: 'raw-session-id' }],
    [{ ...place, session: session('a').toUpperCase() }],
    [{ ...place, worktree: '' }],
    [{ ...place, since: '2026-01-01 01:00:00' }],
    [{ ...place, since: '2026-02-30T01:00:00Z' }],
    [null],
  ])
    await assert.rejects(
      readWorkWindows(repo.repository, { ...base, sessions: sessions as never }),
      TypeError,
      JSON.stringify(sessions),
    );
  await assert.rejects(
    readWorkWindows(repo.repository, { ...base, sessions: [place], stream: 'other' as never }),
    TypeError,
  );
});

test('worktree folders come as Git wrote them, whatever characters they hold, never quoted', (t) => {
  const repo: Toy = toy(t);
  const names = ['toy wörk', 'toy-"quoted"', 'toy-tab\tname'].filter(
    (name) => process.platform !== 'win32' || !/["\t]/u.test(name),
  );
  const folders = names.map((name, index) =>
    repo.worktree(name, `toy/odd-${index}`, '2026-01-01T01:00:00Z'),
  );
  return readWorktrees(repo.repository).then((listed) => {
    const comparable = (folder: string) =>
      process.platform === 'win32' ? folder.replaceAll('\\', '/').toLowerCase() : folder;
    for (const folder of folders)
      assert.ok(
        listed.some((entry) => comparable(entry) === comparable(folder)),
        `${JSON.stringify(folder)} in ${JSON.stringify(listed)}`,
      );
    assert.ok(listed.every((entry) => !entry.startsWith('"')));
  });
});
