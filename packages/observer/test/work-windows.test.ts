import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { parseObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import {
  readDeliveryMerges,
  readWorkWindows,
  readWorktrees,
  registryRows,
  stretchesOf,
  type DeliveryMerge,
} from '../src/index.ts';
import {
  bareLink,
  git,
  hashLink,
  ID_PATTERN,
  MAIN,
  REGISTRY,
  registry,
  toy,
  type Toy,
} from './support/deliveries.ts';

const settings = { main: MAIN, registry: REGISTRY, idPattern: ID_PATTERN };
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
// a branch never merged, and a merge no registry row links.
function deliveries(t: Parameters<typeof toy>[0]) {
  const repo: Toy = toy(t);
  const one = repo.worktree('toy-one-x', 'toy/one-x', '2026-01-01T01:00:00Z');
  git(one, '2026-01-01T01:10:00Z', 'branch', '-m', 'toy/one-x', 'toy/one');
  repo.commitIn(one, '2026-01-01T01:20:00Z', REGISTRY, registry([['TOY.1', [11]]]), 'TOY.1 Claim');
  repo.commitIn(one, '2026-01-01T01:30:00Z', 'one.txt', 'one\n', 'TOY.1 Work');
  const first = repo.squash('toy/one', '2026-01-01T02:00:00Z', 'TOY.1 One thing (#11)');
  const two = repo.worktree('toy-two', 'toy/two-a', '2026-01-01T03:00:00Z');
  repo.commitIn(
    two,
    '2026-01-01T03:10:00Z',
    REGISTRY,
    registry([
      ['TOY.1', [11]],
      ['TOY.2', [12, 13]],
    ]),
    'TOY.2a Claim',
  );
  const second = repo.squash('toy/two-a', '2026-01-01T03:30:00Z', 'TOY.2a Part a (#12)');
  git(two, '2026-01-01T03:40:00Z', 'checkout', '--quiet', '-b', 'toy/two-b', 'main');
  repo.commitIn(two, '2026-01-01T03:50:00Z', 'two.txt', 'two b\n', 'TOY.2b Work');
  const third = repo.squash('toy/two-b', '2026-01-01T04:00:00Z', 'TOY.2b Part b (#13)');
  git(two, '2026-01-01T04:10:00Z', 'checkout', '--quiet', '-b', 'toy/three', 'main');
  repo.commitIn(two, '2026-01-01T04:20:00Z', 'three.txt', 'three\n', 'TOY.3 Work, never merged');
  repo.write('2026-01-01T05:00:00Z', 'four.txt', 'four\n', 'A change outside the registry (#99)');
  return { repo, one, two, first, second, third };
}

test('registry rows link pull requests to delivery ids that match the pattern whole', () => {
  const rows = registryRows(
    [
      registry([
        ['TOY.1', [11]],
        ['TOY.2', [12, 13]],
      ]),
      '| TOY.10x | not a whole match | | | [#14](https://example.invalid/pull/14) |',
      '| TOY.4 | no link | | | #15 |',
      '| TOY 5 | a space | | | [#16](https://example.invalid/pull/16) |',
    ].join('\n'),
    ID_PATTERN,
  );
  assert.deepEqual(
    rows.map((row) => [row.id, [...row.pullRequests]]),
    [
      ['TOY.1', [11]],
      ['TOY.2', [12, 13]],
    ],
  );
  assert.throws(() => registryRows('', ''), TypeError);
  // A pattern without anchors still has to match the whole id.
  assert.deepEqual(
    registryRows(
      '| TOY.10x | partial | | | [#14](https://example.invalid/pull/14) |',
      'TOY\\.[0-9]+',
    ).map((row) => row.id),
    [],
  );
});

test('a registry link names the pull request of its target, unless its label names another', () => {
  const pull = (n: number) => `https://example.invalid/pull/${n}`;
  const read = (cell: string) =>
    registryRows(`| TOY.1 | toy | | | ${cell} |`, ID_PATTERN).flatMap((row) => [
      ...row.pullRequests,
    ]);
  assert.deepEqual(read(`[#21](${pull(21)})`), [21]);
  assert.deepEqual(read(`[22](${pull(22)})`), [22]);
  assert.deepEqual(read(`[the pull request](${pull(23)})`), [23]);
  assert.deepEqual(read(`[024](${pull(24)})`), [24]);
  // A label that names a different number than the target links nothing.
  assert.deepEqual(read(`[25](${pull(26)})`), []);
  assert.deepEqual(read(`[#27](${pull(28)})`), []);
  assert.deepEqual(read(`[#29](${pull(29)}), [30](${pull(31)}), [32](${pull(32)})`), [29, 32]);
  // A target that names no pull request: only the first form's `#n` label links.
  assert.deepEqual(read('[#33](../changes/33)'), [33]);
  assert.deepEqual(read('[34](../changes/34)'), []);
  assert.deepEqual(read(`[35](${pull(35)}/files)`), []);
  assert.deepEqual(read(`[36](${pull(36)}?tab=checks)`), []);
  assert.deepEqual(read(`[37](${pull(0)})`), []);
  // Text that is no link links nothing.
  assert.deepEqual(read(`#38 ${pull(38)} [39] (${pull(39)})`), []);
  // A link never spans cells.
  assert.deepEqual(read(`[4 | 0](${pull(40)})`), []);
  assert.deepEqual(read(`[41] | (${pull(41)})`), []);
  // An unclosed bracket neither swallows the link after it nor hides its label.
  assert.deepEqual(read(`[99]([#42](${pull(42)})`), [42]);
  assert.deepEqual(read(`[unfinished [43](${pull(44)})`), []);
  assert.deepEqual(read(`[45](${pull(45)} [46](${pull(46)})`), [46]);
});

// Unclosed brackets with no `]` after them: a scan that runs to the end of the text from each one
// is quadratic (about 10 s here on a desktop), a linear one takes milliseconds. The bound leaves a
// wide margin both ways.
test('a registry row full of unclosed brackets is read in linear time', () => {
  const started = performance.now();
  const rows = registryRows(
    [
      `| TOY.1 | toy | [47](https://example.invalid/pull/47) | ${'['.repeat(200_000)} |`,
      `| TOY.2 | toy | ${'[x]('.repeat(50_000)} | [48](https://example.invalid/pull/48) |`,
    ].join('\n'),
    ID_PATTERN,
  );
  const elapsed = performance.now() - started;
  assert.deepEqual(
    rows.map((row) => [row.id, [...row.pullRequests]]),
    [
      ['TOY.1', [47]],
      ['TOY.2', [48]],
    ],
  );
  assert.ok(elapsed < 2000, `read in ${Math.round(elapsed)} ms`);
});

test('merges whose rows use the bare link form count when read again at their own commits', async (t) => {
  const repo = toy(t);
  const rows = (...lines: readonly string[]) =>
    [
      '| ID | Title | Requirements | Status | PR |',
      '| --- | --- | --- | --- | --- |',
      ...lines.map((cells) => `| ${cells} |`),
      '',
    ].join('\n');
  const first = 'TOY.1 | first form | | delivered | ' + hashLink(41);
  const second = 'TOY.2 | bare form | | delivered | ' + bareLink(42);
  const mislabelled = 'TOY.3 | mislabelled | | delivered | [44](https://example.invalid/pull/43)';
  const twice = [
    'TOY.4 | twice | | delivered | ' + bareLink(45),
    'TOY.5 | twice | | | ' + bareLink(45),
  ];
  const at = (hour: number, minute = 0) =>
    `2026-01-01T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;
  const deliver = (hour: number, number: number, text: string) => {
    const branch = `toy/pr-${number}`;
    const folder = repo.worktree(`toy-pr-${number}`, branch, at(hour));
    repo.commitIn(folder, at(hour, 10), REGISTRY, text, `TOY Row for ${number}`);
    return repo.squash(branch, at(hour, 30), `TOY Change (#${number})`);
  };
  const one = deliver(1, 41, rows(first));
  const two = deliver(2, 42, rows(first, second));
  deliver(3, 43, rows(first, second, mislabelled));
  deliver(4, 45, rows(first, second, mislabelled, ...twice));
  // A later fix of the mislabelled row does not reach back: rows are read at each merge's commit.
  repo.write(
    at(5),
    REGISTRY,
    rows(first, second, 'TOY.3 | fixed | | delivered | ' + bareLink(43), ...twice),
    'TOY.3 Row fixed (#46)',
  );
  const read = await readDeliveryMerges(repo.repository, settings);
  assert.deepEqual(
    read.merges.map((merge) => [merge.delivery, merge.commit, merge.pullRequest]),
    [
      ['TOY.1', one, 41],
      ['TOY.2', two, 42],
    ],
  );
  // 43 (mislabelled at its merge) and 46 (no row) are unregistered; 45 is linked twice.
  assert.deepEqual([read.unregistered, read.ambiguous], [2, 1]);
});

test('a merge that two registry rows link is ambiguous, never given to either', async (t) => {
  const repo = toy(t);
  const one = repo.worktree('toy-twice', 'toy/twice', '2026-01-01T01:00:00Z');
  repo.commitIn(
    one,
    '2026-01-01T01:10:00Z',
    REGISTRY,
    registry([
      ['TOY.1', [21]],
      ['TOY.2', [21]],
    ]),
    'Two rows, one pull request',
  );
  repo.squash('toy/twice', '2026-01-01T02:00:00Z', 'TOY.1 Twice (#21)');
  const read = await readDeliveryMerges(repo.repository, settings);
  assert.deepEqual([read.merges.length, read.unregistered, read.ambiguous], [0, 0, 1]);
});

test('merges on the main line are deliveries through the registry row that links their pull request', async (t) => {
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
  // The last commit names pull request 99, which no row links.
  assert.deepEqual([read.unregistered, read.ambiguous], [1, 0]);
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
