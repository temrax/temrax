// From when the work before a session's first mark counts for the change of that mark. Every name,
// time and value is invented.
import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import { readLandedLines, readMainLine, type LandedHead } from '../src/index.ts';
import { commitTime } from '../src/local-git.ts';
import { markWindows, readMarkedSessions, type PlacedMark } from '../src/mark-windows.ts';
import { openCommits, refusedWindows } from '../src/refused.ts';
import { pseudonym } from '../src/digest.ts';
import { squashMemory } from '../src/squash-memory.ts';
import type { SessionPlace } from '../src/work-windows.ts';
import { git, ID_PATTERN, MAIN, toy } from './support/deliveries.ts';
import { usage } from './support/world.ts';

const SESSION = 'a'.repeat(64);
const HERE = 'b'.repeat(64);
const HOOK = 'c'.repeat(64);
const stored = pseudonym('session', SESSION);
const at = (minute: string) => `2026-02-01T${minute}:00.000Z`;

test('a session keeps its time before the branch only when nothing else is known of it', async (t) => {
  const repo = toy(t);
  const elsewhere = repo.worktree('elsewhere', 'toy/elsewhere', at('08:00'));
  // Main moves at 10:00, after the session began. The branch starts there.
  repo.write(at('10:00'), 'other.txt', 'other\n', 'TOY.1 Another change (#1)');
  const branch = repo.worktree('branch', 'toy/branch', at('10:10'));
  repo.commitIn(branch, at('10:20'), 'one.txt', 'one\n', 'TOY.2 Work');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  const old = git(repo.repository, null, 'rev-parse', 'main').trim();
  repo.squash('toy/branch', at('11:00'), 'TOY.2 The change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });

  const mark: PlacedMark = { session: SESSION, worktree: HERE, head, at: at('10:30') };
  const file: SessionPlace = { session: SESSION, worktree: branch, since: at('09:00') };
  const hook = (worktree: string, since: string, until?: string): SessionPlace => ({
    ...{ session: stored, hook: HOOK, worktree, since: at(since) },
    ...(until ? { until: at(until) } : {}),
  });
  const begins = async (
    visits: readonly SessionPlace[],
    marks: readonly PlacedMark[] = [mark],
    heads: readonly LandedHead[] = [],
  ) => {
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, heads, roots: new Map([[HERE, branch]]) },
    });
    const first = { ...usage(), occurredAt: at('09:00'), context: { session: stored } };
    const { lines, since } = markWindows(sessions, {
      ...{ merges, visits, stream: 'operational', observedAt: at('12:00') },
      events: [parseObserverEvent(JSON.stringify(first))],
    });
    // Whatever the change does not get, no other rule places either.
    assert.equal(since.get(stored), at('09:00'));
    const [start] = lines
      .map((line) => parseObserverEvent(line))
      .filter(({ context }) => context.delivery === 'TOY.2');
    return start?.occurredAt?.slice(11, 16);
  };

  assert.equal(await begins([file]), '09:00');
  const until = { ...file, until: at('09:30') };
  assert.equal(await begins([until, hook(branch, '09:30')]), '09:00');

  // It was elsewhere, or nobody knows where it was.
  assert.equal(await begins([]), '10:00');
  assert.equal(await begins([{ ...file, worktree: elsewhere }]), '10:00');
  assert.equal(await begins([{ ...file, since: at('09:10') }]), '10:00');
  assert.equal(await begins([until, hook(branch, '09:40')]), '10:00');
  assert.equal(await begins([until, hook(elsewhere, '09:30', '09:50')]), '10:00');
  assert.equal(await begins([until]), '10:00');

  // It had looked at a change that main held by then.
  const earlier = [{ ...mark, head: old, at: at('10:15') }, mark];
  const other = git(elsewhere, null, 'rev-parse', 'HEAD').trim();
  const landed = { head: other, pullRequest: 1, landing: old };
  assert.equal(await begins([file], earlier, [landed]), '10:00');
  // Without a record of that landing the history of the folder says that it made no such commit.
  assert.equal(await begins([file], earlier), '10:00');
  // One that it made is work of its own.
  assert.equal(await begins([file], [{ ...earlier[0]!, made: true }, mark]), '10:15');

  // Who names the pull request steers it, and that begins before the branch.
  assert.equal(await begins([], [{ ...mark, pullRequest: 2 }]), '09:00');
});

for (const history of ['written anew', 'by a new author', 'with a fast clock'] as const)
  test(`an early number counts, since a branch can be ${history}`, async (t) => {
    const repo = toy(t);
    repo.write(at('08:00'), 'main.txt', 'main\n', 'TOY.1 Another change (#1)');
    const old = git(repo.repository, null, 'rev-parse', 'main').trim();
    const branch = repo.worktree('branch', 'toy/branch', at('10:00'));
    const clock = history === 'with a fast clock' ? '10:30' : '10:01';
    repo.commitIn(branch, at(clock), 'one.txt', 'one\n', 'TOY.2 Work');
    const first = git(branch, null, 'rev-parse', 'HEAD').trim();
    // The architect names the change that it has just opened. Somebody else then builds it.
    if (history === 'written anew') {
      git(branch, at('10:20'), 'reset', '--quiet', '--soft', 'main');
      repo.commitIn(branch, at('10:20'), 'two.txt', 'two\n', 'TOY.2 All of it');
    }
    if (history === 'by a new author')
      git(
        branch,
        at('10:20'),
        ...['commit', '--quiet', '--no-gpg-sign', '--amend', '--reset-author', '--no-edit'],
      );
    const head = git(branch, null, 'rev-parse', 'HEAD').trim();
    repo.squash('toy/branch', at('11:00'), 'TOY.2 The change (#2)');
    const other = repo.worktree('other', 'toy/other', at('11:05'));
    repo.commitIn(other, at('11:06'), 'other.txt', 'other\n', 'TOY.3 Work');
    const next = git(other, null, 'rev-parse', 'HEAD').trim();
    repo.squash('toy/other', at('12:00'), 'TOY.3 The next change (#3)');
    const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
    const heads = [
      { head, pullRequest: 2 },
      { head: next, pullRequest: 3 },
    ];
    const aims = async (...notes: readonly (readonly [string, string, number])[]) => {
      const marks = notes.map(([when, commit, pullRequest]) => ({
        ...{ session: SESSION, worktree: null, head: commit, at: at(when), pullRequest },
      }));
      const input = { marks, merges, main: MAIN, heads, roots: new Map() };
      const own = (await readMarkedSessions(repo.repository, input)).get(stored);
      return own?.marks.map(({ aim }) => aim?.delivery ?? null);
    };
    // From the branch or from the main checkout, and also when the session then goes on to another change.
    for (const from of [first, old]) {
      assert.deepEqual(await aims(['10:05', from, 2]), ['TOY.2']);
      const both = await aims(['10:05', from, 2], ['11:07', from === first ? next : from, 3]);
      assert.deepEqual(both, ['TOY.2', 'TOY.3']);
    }
  });

test('an early number alone keeps the cost but leaves its attribution in doubt', async (t) => {
  const repo = toy(t);
  const main = git(repo.repository, null, 'rev-parse', 'main').trim();
  const branch = repo.worktree('price', 'toy/price', at('11:00'));
  repo.commitIn(branch, at('11:20'), 'price.txt', 'one\n', 'TOY.5 Price');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/price', at('11:30'), 'TOY.5 Price (#5)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const note = (head: string, time: string) => ({
    session: SESSION,
    worktree: null,
    head,
    at: at(time),
    pullRequest: 5,
  });
  const sessions = await readMarkedSessions(repo.repository, {
    marks: [note(main, '10:05'), note(head, '11:21')],
    merges,
    main: MAIN,
    heads: [{ head, pullRequest: 5 }],
    roots: new Map(),
  });
  assert.deepEqual(
    sessions.get(stored)?.marks.map(({ aim, doubts }) => [aim?.delivery, doubts]),
    [
      ['TOY.5', ['TOY.5']],
      ['TOY.5', []],
    ],
  );
  const gaps = (time: string) =>
    markWindows(sessions, {
      merges,
      visits: [],
      stream: 'operational',
      observedAt: at('12:00'),
      events: [
        parseObserverEvent(
          JSON.stringify({ ...usage(), occurredAt: at(time), context: { session: stored } }),
        ),
      ],
    }).doubts.map(({ context }) => context.delivery);
  assert.deepEqual(gaps('10:02'), ['TOY.5']);
  assert.deepEqual(gaps('11:20'), []);
});

test('an early number that the session corrects on the same commit was a slip', async (t) => {
  const repo = toy(t);
  const branch = repo.worktree('branch', 'toy/branch', at('10:00'));
  repo.commitIn(branch, at('10:01'), 'one.txt', 'one\n', 'TOY.3 Work');
  const commit = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(branch, at('10:20'), 'two.txt', 'two\n', 'TOY.3 More');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/branch', at('10:30'), 'TOY.3 The change (#3)');
  // Only an hour later somebody opens a change that gets the wrong number.
  const other = repo.worktree('other', 'toy/other', at('11:20'));
  repo.commitIn(other, at('11:20'), 'other.txt', 'other\n', 'TOY.5 Work');
  const later = git(other, null, 'rev-parse', 'HEAD').trim();
  git(repo.repository, null, 'merge', '--squash', '--quiet', 'toy/other');
  // Somebody edits the squash, so only a record can name the head of it.
  repo.write(at('11:30'), 'other.txt', 'other, edited\n', 'TOY.5 Another change (#5)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const known = [
    { head, pullRequest: 3 },
    { head: later, pullRequest: 5 },
  ];
  const aims = async (heads: readonly LandedHead[]) => {
    const note = (when: string, pullRequest: number): PlacedMark => ({
      ...{ session: SESSION, worktree: null, head: commit, at: at(when), pullRequest },
    });
    const marks = [note('10:05', 5), note('10:06', 3)];
    const input = { marks, merges, main: MAIN, heads, roots: new Map() };
    const own = (await readMarkedSessions(repo.repository, input)).get(stored);
    return own?.marks.map(({ aim }) => aim?.delivery ?? null);
  };
  // The work before the slip stays without a change.
  assert.deepEqual(await aims(known), [null, 'TOY.3']);
  // Where the commits of the wrong change are not known, nothing speaks against its number.
  assert.deepEqual(await aims([known[0]!]), ['TOY.5', 'TOY.3']);
});

test('a commit belongs to the landing that brought it first, or to none when that is not sure', async (t) => {
  const repo = toy(t);
  const head = (folder: string) => git(folder, null, 'rev-parse', 'HEAD').trim();
  // The committer's clock stands in another time zone: 11:00 there is 09:00 in UTC.
  const lower = repo.worktree('lower', 'toy/lower', at('09:00'));
  repo.commitIn(lower, '2026-02-01T11:00:00+02:00', 'one.txt', 'one\n', 'TOY.1 Work');
  const work = head(lower);
  repo.write(at('09:10'), 'main.txt', 'main\n', 'TOY.3 Another change (#3)');
  git(lower, at('09:20'), 'merge', '--quiet', '--no-edit', '--no-gpg-sign', 'main');
  const merged = head(lower);
  const upper = repo.worktree('upper', 'toy/upper', at('09:30'));
  git(upper, at('09:30'), 'reset', '--quiet', '--hard', merged);
  repo.commitIn(upper, at('09:40'), 'two.txt', 'two\n', 'TOY.2 Work');
  const top = head(upper);
  // Somebody lands the lower branch with a change of their own, then the upper one.
  git(repo.repository, null, 'merge', '--squash', '--quiet', 'toy/lower');
  repo.write(at('10:00'), 'one.txt', 'one, edited\n', 'TOY.1 The lower change (#1)');
  git(repo.repository, null, 'checkout', '--quiet', 'toy/upper', '--', '.');
  repo.write(at('11:00'), 'two.txt', 'two\n', 'TOY.2 The upper change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });

  const aims = async (heads: readonly LandedHead[], when = '09:50') => {
    const marks = [work, merged, top].map((commit, index) => ({
      ...{ session: `${index}`.repeat(64), worktree: null, head: commit, at: at(when) },
    }));
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, heads, roots: new Map() },
    });
    return marks.map(({ session }) => {
      const own = sessions.get(pseudonym('session', session));
      return own ? (own.marks[0]!.aim?.delivery ?? null) : 'past';
    });
  };
  const known = [
    { head: top, pullRequest: 2 },
    { head: merged, pullRequest: 1 },
  ];
  assert.deepEqual(await aims(known), ['TOY.1', 'TOY.1', 'TOY.2']);
  // The landing of the lower branch changed a file of its commit, so it can hold that work. A merge
  // of main is no work: there the commit before it is asked.
  assert.deepEqual(await aims([known[0]!]), [null, null, 'TOY.2']);
  // A command on a commit that has landed says nothing about the change above it.
  assert.deepEqual(await aims(known, '10:30'), ['past', 'past', 'TOY.2']);
});

test('a merge commit does not take over the commits of a branch that had landed below it', async (t) => {
  const repo = toy(t);
  const lower = repo.worktree('lower', 'toy/lower', at('09:00'));
  repo.commitIn(lower, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
  const work = git(lower, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(lower, at('09:10'), 'more.txt', 'more\n', 'TOY.1 More');
  const head = git(lower, null, 'rev-parse', 'HEAD').trim();
  git(lower, at('09:20'), 'checkout', '--quiet', '-b', 'toy/upper');
  repo.commitIn(lower, at('09:20'), 'two.txt', 'two\n', 'TOY.2 Work');
  const top = git(lower, null, 'rev-parse', 'HEAD').trim();
  // Somebody squashes the lower branch with an edit. The upper one lands as it is, so main holds both.
  git(repo.repository, null, 'merge', '--squash', '--quiet', 'toy/lower');
  repo.write(at('10:00'), 'one.txt', 'one, edited\n', 'TOY.1 The lower change (#1)');
  const merge = ['merge', '--quiet', '--no-ff', '--no-gpg-sign', '-X', 'ours'];
  git(repo.repository, at('11:00'), ...merge, '-m', 'TOY.2 The upper change (#2)', 'toy/upper');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  assert.deepEqual(
    merges.map(({ delivery }) => delivery),
    ['TOY.1', 'TOY.2'],
  );
  const aims = async (heads: readonly LandedHead[]) => {
    const marks = [work, top].map((commit, index) => ({
      ...{ session: `${index}`.repeat(64), worktree: null, head: commit, at: at('09:30') },
    }));
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, heads, roots: new Map() },
    });
    return marks.map(
      ({ session }) => sessions.get(pseudonym('session', session))?.marks[0]!.aim?.delivery,
    );
  };
  assert.deepEqual(await aims([{ head, pullRequest: 1 }]), ['TOY.1', 'TOY.2']);
  // Nobody knows the head of the squash, and it changed a file of the lower commit.
  assert.deepEqual(await aims([]), [undefined, 'TOY.2']);
});

for (const marked of [false, true])
  test(`a lower branch that grew keeps what it shares with the upper one, its head ${marked ? 'marked' : 'recorded'}`, async (t) => {
    const repo = toy(t);
    const lower = repo.worktree('lower', 'toy/lower', at('09:00'));
    repo.commitIn(lower, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
    const work = git(lower, null, 'rev-parse', 'HEAD').trim();
    const upper = repo.worktree('upper', 'toy/upper', at('09:10'));
    git(upper, at('09:10'), 'reset', '--quiet', '--hard', work);
    repo.commitIn(upper, at('09:10'), 'two.txt', 'two\n', 'TOY.2 Work');
    const top = git(upper, null, 'rev-parse', 'HEAD').trim();
    repo.commitIn(lower, at('09:20'), 'more.txt', 'more\n', 'TOY.1 More');
    const head = git(lower, null, 'rev-parse', 'HEAD').trim();
    // The head of the lower branch never reaches main. Its first commit does, with the upper one.
    repo.squash('toy/lower', at('10:00'), 'TOY.1 The lower change (#1)');
    const merge = ['merge', '--quiet', '--no-ff', '--no-gpg-sign'];
    git(repo.repository, at('11:00'), ...merge, '-m', 'TOY.2 The upper change (#2)', 'toy/upper');
    const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
    const commits = marked ? [work, top, head] : [work, top];
    const marks = commits.map((commit, index) => ({
      ...{ session: `${index}`.repeat(64), worktree: null, head: commit, at: at('09:30') },
    }));
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, roots: new Map() },
      heads: marked ? [] : [{ head, pullRequest: 1 }],
    });
    assert.deepEqual(
      marks.map(
        ({ session }) => sessions.get(pseudonym('session', session))?.marks[0]!.aim?.delivery,
      ),
      ['TOY.1', 'TOY.2', 'TOY.1'].slice(0, commits.length),
    );
  });

test('a commit without a readable time ends nothing', async (t) => {
  assert.equal(commitTime('1893456000'), '2030-01-01T00:00:00.000Z');
  for (const none of [undefined, '', '-1', '%ct', '99999999999999', '999999999999'])
    assert.equal(commitTime(none), '1970-01-01T00:00:00.000Z', none);

  const repo = toy(t);
  const base = git(repo.repository, null, 'rev-parse', 'HEAD').trim();
  const branch = repo.worktree('branch', 'toy/branch', at('09:00'));
  repo.commitIn(branch, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
  // Another program wrote this commit. Git keeps such an offset and prints it.
  const seconds = Date.parse(at('09:00')) / 1000;
  const text = git(branch, null, 'cat-file', 'commit', 'HEAD').replaceAll('+0000', '+051800');
  assert.ok(text.includes(`${seconds} +051800`));
  const file = join(repo.folder, 'commit');
  writeFileSync(file, text);
  const write = ['hash-object', '-t', 'commit', '-w', '--literally', file];
  const broken = git(branch, null, ...write).trim();
  git(branch, at('09:00'), 'reset', '--quiet', '--hard', broken);
  repo.commitIn(branch, at('09:10'), 'two.txt', 'two\n', 'TOY.1 More');
  const top = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.write(at('09:20'), 'other.txt', 'other\n', 'TOY.3 Another change (#3)');
  repo.squash('toy/branch', at('10:00'), 'TOY.1 The change (#1)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const sessions = await readMarkedSessions(repo.repository, {
    ...{ merges, main: MAIN, roots: new Map(), heads: [{ head: top, pullRequest: 1 }] },
    marks: [{ session: SESSION, worktree: null, head: broken, at: at('09:05') }],
  });
  assert.equal(sessions.get(stored)?.marks[0]!.aim?.delivery, 'TOY.1');
  // The same commit as the head of a landing that main holds itself.
  const decision = { base, head: broken, headOnMain: true, verify: null, level: null };
  const [line] = await readLandedLines(repo.repository, [{ ...merges[0]!, decision }]);
  assert.equal(line?.committedAt, at('09:00'));
});

test('a file that came and went on the lower branch does not hide its landing', async (t) => {
  const repo = toy(t);
  const lower = repo.worktree('lower', 'toy/lower', at('09:00'));
  writeFileSync(join(lower, 'draft.txt'), 'draft\n');
  git(lower, null, 'add', 'draft.txt');
  repo.commitIn(lower, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
  const work = git(lower, null, 'rev-parse', 'HEAD').trim();
  git(lower, null, 'rm', '--quiet', 'draft.txt');
  repo.commitIn(lower, at('09:10'), 'one.txt', 'one, better\n', 'TOY.1 Drop the draft');
  git(lower, at('09:20'), 'checkout', '--quiet', '-b', 'toy/upper');
  repo.commitIn(lower, at('09:20'), 'two.txt', 'two\n', 'TOY.2 Work');
  const top = git(lower, null, 'rev-parse', 'HEAD').trim();
  repo.write(at('10:00'), 'one.txt', 'one, edited\n', 'TOY.1 The lower change (#1)');
  repo.write(at('11:00'), 'two.txt', 'two\n', 'TOY.2 The upper change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const sessions = await readMarkedSessions(repo.repository, {
    ...{ merges, main: MAIN, roots: new Map(), heads: [{ head: top, pullRequest: 2 }] },
    marks: [{ session: SESSION, worktree: null, head: work, at: at('09:30') }],
  });
  const [mark] = sessions.get(stored)!.marks;
  assert.deepEqual([mark!.aim, mark!.doubts], [null, ['TOY.2']]);
});

test('a landing that leaves a file of a commit to the upper one casts no doubt on it', async (t) => {
  const repo = toy(t);
  const branch = repo.worktree('branch', 'toy/branch', at('09:00'));
  // Everybody writes to the list of changes.
  writeFileSync(join(branch, 'CHANGES.md'), 'One\n');
  git(branch, null, 'add', 'CHANGES.md');
  repo.commitIn(branch, at('09:00'), 'one.txt', 'one\n', 'TOY.2 Work');
  const first = git(branch, null, 'rev-parse', 'HEAD').trim();
  git(
    branch,
    at('09:05'),
    'commit',
    '--quiet',
    '--no-gpg-sign',
    '--allow-empty',
    '-m',
    'TOY.2 Again',
  );
  const empty = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(branch, at('09:10'), 'two.txt', 'two\n', 'TOY.2 More');
  const top = git(branch, null, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(repo.repository, 'CHANGES.md'), 'Other\n');
  git(repo.repository, null, 'add', 'CHANGES.md');
  repo.write(at('09:30'), 'other.txt', 'other\n', 'TOY.1 Another change (#1)');
  git(repo.repository, null, 'checkout', '--quiet', 'toy/branch', '--', '.');
  repo.write(at('10:00'), 'two.txt', 'two\n', 'TOY.2 The change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const aim = async (head = first) => {
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ merges, main: MAIN, roots: new Map(), heads: [{ head: top, pullRequest: 2 }] },
      marks: [{ session: SESSION, worktree: null, head, at: at('09:05') }],
    });
    return sessions.get(stored)?.marks[0]!.aim?.delivery;
  };
  assert.equal(await aim(), 'TOY.2');
  // A commit without a file of its own can hide in any landing, and nothing of it is missing.
  assert.equal(await aim(empty), 'TOY.2');

  // Without the files of that landing nobody can rule it out.
  const tree = git(repo.repository, null, 'rev-parse', 'main~1^{tree}').trim();
  const file = join(repo.repository, '.git', 'objects', tree.slice(0, 2), tree.slice(2));
  chmodSync(file, 0o666);
  rmSync(file);
  assert.equal(await aim(), undefined);
});

test('a landing from before a commit was made says nothing about it', async (t) => {
  const repo = toy(t);
  repo.write(at('09:00'), 'one.txt', 'one\n', 'TOY.1 One (#1)');
  repo.write(at('09:10'), 'one.txt', 'two\n', 'TOY.2 Two (#2)');
  // The branch ends with the files of the first landing.
  const branch = repo.worktree('branch', 'toy/branch', at('09:20'));
  repo.commitIn(branch, at('09:20'), 'new.txt', 'new\n', 'TOY.3 Work');
  const first = git(branch, null, 'rev-parse', 'HEAD').trim();
  git(branch, null, 'rm', '--quiet', 'new.txt');
  repo.commitIn(branch, at('09:30'), 'one.txt', 'one\n', 'TOY.3 Back');
  const top = git(branch, null, 'rev-parse', 'HEAD').trim();
  // Somebody else's landing can hold the first commit of the branch.
  repo.write(at('09:40'), 'new.txt', 'new, edited\n', 'TOY.4 New (#4)');
  git(repo.repository, null, 'rm', '--quiet', 'new.txt');
  repo.write(at('10:00'), 'one.txt', 'one\n', 'TOY.3 Back (#3)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const sessions = await readMarkedSessions(repo.repository, {
    ...{ merges, main: MAIN, roots: new Map() },
    marks: [
      { session: SESSION, worktree: null, head: first, at: at('09:25') },
      { session: SESSION, worktree: null, head: top, at: at('09:35') },
    ],
  });
  assert.deepEqual(
    sessions.get(stored)?.marks.map(({ aim }) => aim?.delivery),
    [undefined, 'TOY.3'],
  );
});

test('a change says that work is left out only where the session did some', () => {
  const doubtful = (minute: string) => ({
    ...{
      at: at(minute),
      aim: null,
      doubts: ['TOY.2'],
      role: 'author',
      next: 'author',
      runsOn: true,
    },
    mark: { session: SESSION, worktree: null, head: 'd'.repeat(40), at: at(minute) },
  });
  const sessions = new Map([
    [stored, { id: SESSION, marks: ['10:00', '11:00', '12:00'].map(doubtful) }],
  ]);
  const work = ['09:00', '09:30', '11:30'].map((minute) =>
    parseObserverEvent(
      JSON.stringify({ ...usage(), occurredAt: at(minute), context: { session: stored } }),
    ),
  );
  const landing = {
    delivery: 'TOY.2',
    commit: 'e'.repeat(40),
    tree: 'f'.repeat(40),
    pullRequest: 2,
  };
  const landed = [{ ...landing, base: null, mergedAt: at('12:30') }];
  const read = (events: readonly ObserverEvent[], marked = sessions, merges = landed) =>
    markWindows(marked, {
      ...{ merges, visits: [], stream: 'operational', observedAt: at('13:00') },
      events: [...work, ...events],
    });
  const { doubts, settled } = read([]);
  // Nothing was done between ten and eleven.
  assert.deepEqual(
    doubts.map(({ context }) => context.delivery),
    ['TOY.2', 'TOY.2'],
  );
  assert.equal(settled.size, 0);
  for (const gap of doubts) assert.deepEqual(parseObserverEvent(JSON.stringify(gap)), gap);

  // The same doubt stays, and one that is gone or belongs to another change now retires.
  assert.equal(read(doubts).settled.size, 0);
  const seen = (names: string[]) =>
    new Map([
      [
        stored,
        {
          id: SESSION,
          marks: sessions.get(stored)!.marks.map((mark) => ({ ...mark, doubts: names })),
        },
      ],
    ]);
  const ids = new Set(doubts.map(({ eventId }) => eventId));
  assert.deepEqual(read(doubts, seen([])).settled, ids);
  // While nothing shows the landing, nothing is known about it.
  assert.equal(read(doubts, seen([]), []).settled.size, 0);
  const moved = read(doubts, seen(['TOY.3']));
  assert.deepEqual([moved.settled, moved.doubts.length], [ids, 2]);
});

test('a recorded head with a damaged history costs only what it would have said', async (t) => {
  const repo = toy(t);
  const lower = repo.worktree('lower', 'toy/lower', at('09:00'));
  repo.commitIn(lower, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
  const work = git(lower, null, 'rev-parse', 'HEAD').trim();
  const upper = repo.worktree('upper', 'toy/upper', at('09:05'));
  git(upper, at('09:05'), 'reset', '--quiet', '--hard', work);
  repo.commitIn(upper, at('09:05'), 'two.txt', 'two\n', 'TOY.2 Work');
  const top = git(upper, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(lower, at('09:10'), 'more.txt', 'more\n', 'TOY.1 More');
  const lost = git(lower, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(lower, at('09:15'), 'last.txt', 'last\n', 'TOY.1 Last');
  const head = git(lower, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/lower', at('10:00'), 'TOY.1 The lower change (#1)');
  repo.write(at('10:10'), 'other.txt', 'other\n', 'TOY.3 Another change (#3)');
  repo.squash('toy/upper', at('11:00'), 'TOY.2 The upper change (#2)');
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });
  const aims = async () => {
    const marks = [work, top].map((commit, index) => ({
      ...{ session: `${index}`.repeat(64), worktree: null, head: commit, at: at('09:30') },
    }));
    const heads = [
      { head, pullRequest: 1 },
      { head: top, pullRequest: 2 },
    ];
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, heads, roots: new Map() },
    });
    return marks.map(
      ({ session }) => sessions.get(pseudonym('session', session))?.marks[0]!.aim?.delivery,
    );
  };
  assert.deepEqual(await aims(), ['TOY.1', 'TOY.2']);
  const file = join(repo.repository, '.git', 'objects', lost.slice(0, 2), lost.slice(2));
  chmodSync(file, 0o666);
  rmSync(file);
  // The lower landing can hold the first commit, and its head cannot say so any more.
  assert.deepEqual(await aims(), [undefined, 'TOY.2']);
});

test('a squash is worked out once, and what is remembered in another form counts as nothing', async (t) => {
  const repo = toy(t);
  const branch = repo.worktree('branch', 'toy/branch', at('09:00'));
  repo.commitIn(branch, at('09:00'), 'one.txt', 'one\n', 'TOY.1 Work');
  const older = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.commitIn(branch, at('09:10'), 'two.txt', 'two\n', 'TOY.1 More');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.write(at('09:20'), 'other.txt', 'other\n', 'TOY.3 Another change (#3)');
  repo.squash('toy/branch', at('10:00'), 'TOY.1 The change (#1)');
  const { merges, line } = await readMainLine(repo.repository, {
    ...{ main: MAIN, idPattern: ID_PATTERN },
  });
  const folder = repo.repository;
  const file = join(folder, 'squashes.json');
  const doubts = async (named: string) => {
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ merges, line, main: MAIN, roots: new Map(), squashes: squashMemory(folder) },
      heads: [{ head: named, pullRequest: 1 }],
      marks: [{ session: SESSION, worktree: null, head: older, at: at('09:05') }],
    });
    return sessions.get(stored)!.marks[0]!.doubts;
  };
  assert.deepEqual([await doubts(head), await doubts(older)], [[], ['TOY.1']]);
  // One landing, one question: what nobody asked for any more is gone.
  const kept = () => JSON.parse(readFileSync(file, 'utf8')).trees as Record<string, string>;
  const [name] = Object.keys(kept());
  assert.deepEqual(Object.keys(kept()), [`${merges.at(-1)!.base} ${older}`]);
  // The next collection takes the answer from here, whatever it says.
  const landed = merges.at(-1)!.tree;
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, trees: { [name!]: landed } }));
  assert.deepEqual(await doubts(older), []);
  for (const other of [
    '{',
    '{"schemaVersion":2,"trees":{}}',
    `{"schemaVersion":1,"trees":{"${name}":"x"}}`,
  ]) {
    writeFileSync(file, other);
    assert.deepEqual(await doubts(older), ['TOY.1']);
    assert.deepEqual(Object.keys(kept()), [name]);
  }
});

test('a delivery after a mark of another project begins no earlier than its branch', async (t) => {
  const repo = toy(t);
  repo.write(at('10:00'), 'other.txt', 'other\n', 'TOY.1 Another change (#1)');
  const branch = repo.worktree('branch', 'toy/branch', at('10:10'));
  repo.commitIn(branch, at('10:20'), 'one.txt', 'one\n', 'TOY.2 Work');
  const head = git(branch, null, 'rev-parse', 'HEAD').trim();
  repo.squash('toy/branch', at('11:00'), 'TOY.2 The change (#2)');
  const refusedBranch = repo.worktree('refused', 'toy/refused', at('11:10'));
  repo.commitIn(refusedBranch, at('11:20'), 'refused.txt', 'refused\n', 'TOY.3 Refused work');
  const refusedHead = git(refusedBranch, null, 'rev-parse', 'HEAD').trim();
  const { merges } = await readMainLine(repo.repository, { main: MAIN, idPattern: ID_PATTERN });

  const foreign: PlacedMark = {
    session: SESSION,
    worktree: null,
    head: 'f'.repeat(40),
    at: at('09:00'),
    elsewhere: true,
  };
  const own: PlacedMark = { session: SESSION, worktree: HERE, head, at: at('10:30') };
  const eventAt = (minute: string) =>
    parseObserverEvent(
      JSON.stringify({ ...usage(), occurredAt: at(minute), context: { session: stored } }),
    );
  const run = async (marks: readonly PlacedMark[], minutes: readonly string[]) => {
    const sessions = await readMarkedSessions(repo.repository, {
      ...{ marks, merges, main: MAIN, roots: new Map([[HERE, branch]]) },
    });
    const result = markWindows(sessions, {
      ...{ merges, visits: [], stream: 'operational', observedAt: at('12:00') },
      events: minutes.map(eventAt),
    });
    const starts = result.lines
      .map((line) => parseObserverEvent(line))
      .filter(
        (event) =>
          event.kind === 'time_span' &&
          event.payload.edge === 'start' &&
          event.context.delivery === 'TOY.2',
      )
      .map((event) => event.occurredAt?.slice(11, 16));
    return { starts, doubts: result.doubts.map((gap) => gap.context.delivery) };
  };

  // Work between the foreign mark (09:00) and the branch base (10:00) stays out of TOY.2,
  // and TOY.2 discloses that earlier reading may be missing.
  const withBetween = await run([foreign, own], ['08:30', '09:30', '10:25']);
  assert.deepEqual(withBetween.starts, ['10:00', '10:30']);
  assert.deepEqual(withBetween.doubts, ['TOY.2']);

  // Without usage between 09:00 and 10:00, TOY.2 still starts at 10:00 and raises no doubt.
  const withoutBetween = await run([foreign, own], ['08:30', '10:25']);
  assert.deepEqual(withoutBetween.starts, ['10:00', '10:30']);
  assert.deepEqual(withoutBetween.doubts, []);

  // A steering mark naming the pull request still starts right after the foreign mark.
  const steered = await run([foreign, { ...own, pullRequest: 2 }], ['08:30', '09:30', '10:25']);
  assert.deepEqual(steered.starts, ['09:00']);
  assert.deepEqual(steered.doubts, []);

  // Refused delivery after a foreign mark also clamps to its branch base (11:00).
  const foreignBeforeRefused: PlacedMark = { ...foreign, at: at('10:40') };
  const refusedMark: PlacedMark = {
    session: SESSION,
    worktree: null,
    head: refusedHead,
    at: at('11:30'),
  };
  const refusedSessions = await readMarkedSessions(repo.repository, {
    ...{ marks: [foreignBeforeRefused, refusedMark], merges, main: MAIN, roots: new Map() },
  });
  const refused = [{ pullRequest: 3, head: refusedHead, at: at('11:35') }];
  const commits = await openCommits(repo.repository, refused, MAIN);
  const refusedLines = await refusedWindows(repo.repository, refusedSessions, {
    ...{ refused, commits, merges, visits: [], stream: 'operational', observedAt: at('12:00') },
    events: ['10:50', '11:25'].map(eventAt),
  });
  const refusedStarts = refusedLines
    .map((line) => parseObserverEvent(line))
    .filter(
      (event) =>
        event.kind === 'time_span' &&
        event.payload.edge === 'start' &&
        event.context.delivery === '3',
    )
    .map((event) => event.occurredAt?.slice(11, 16));
  assert.deepEqual(refusedStarts, ['11:00', '11:30']);
});
