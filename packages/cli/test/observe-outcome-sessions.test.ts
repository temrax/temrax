// How marks divide the work of one session between several changes.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { type ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { placesOf } from '../src/places.ts';
import { markCaller } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import {
  changes,
  commit,
  costsOf,
  decisionText,
  digest,
  landUnmarked,
  OUTPUT,
  priceOf,
  project,
  put,
  reported,
  sessionElsewhere,
  storeFast,
  typed,
} from './support/observe-outcome.ts';

for (const inside of [false, true])
  test(`a session with several changes is divided at its marks, begun ${inside ? 'in the first one' : 'elsewhere'}`, async (t) => {
    const { world, repository } = project(t, 'tests', false, true);
    const { mark, change, squash } = changes(world, repository);
    // Main ends with a commit of no pull request. A session looks at it and makes nothing of it.
    commit(repository, '2030-01-02T09:50:00Z', 'note.txt', 'Write a note');
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
    const looking = '1f2e3d4c-0000-4000-8000-00000000000e';
    await mark(repository, '09:55', looking);

    // Each answer costs a different power of two, so a sum names its answers.
    const unit = OUTPUT;
    const answers = {
      '10:00': unit, // reading before the first change: first
      '10:03': 128 * unit, // before a check of the second, which lands later: second
      '10:04': 2 * unit, // before the amended commit was checked: first
      '10:06': 4 * unit, // while the first change lands: first
      '10:08': 8 * unit, // after that landing: second
      '10:11': 16 * unit, // before the check of the third: no landed change
      '10:13': 32 * unit, // before the last check of the second: second
      '10:17': 64 * unit, // after the last landing: no change
    };
    const words = {
      '10:01': unit, // before it named the first change
      '10:09': 2 * unit, // before its command for the second one, though the first had landed
      '10:15': 4 * unit, // after its last word: no change
    };
    const usd = priceOf;
    // The implementer's cost and the architect's.
    const expected = {
      21: [usd(1 + 2 + 4), usd(1)],
      22: [usd(128 + 8 + 32), usd(2)],
      none: usd(16 + 64 + 4 + 256),
    };
    const observe = () => reported(t, world, repository);
    const costs = costsOf;
    /** What both sessions have said by then. */
    const talk = (until = '24:00') => {
      const said = (all: Readonly<Record<string, number>>) =>
        Object.fromEntries(Object.entries(all).filter(([minute]) => minute <= until));
      const folder = inside ? realpathSync.native(join(world.root, 'first')) : undefined;
      sessionElsewhere(world, said(answers), SESSION_CANARY, folder);
      sessionElsewhere(world, said(words), steering);
      sessionElsewhere(world, { '09:54': 256 * unit }, looking);
    };

    // Another session steers both changes and says so. It names the pull requests, not a commit.
    const steering = '1f2e3d4c-0000-4000-8000-00000000000b';
    const steer = (minute: string, pull: number) =>
      run(['observe', 'session', '--role', 'architect', '--pull-request', `${pull}`], {
        ...world.host,
        environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: steering },
        now: () => new Date(`2030-01-02T${minute}:30Z`),
      });
    const before = process.cwd();
    t.after(() => process.chdir(before));
    process.chdir(repository);
    assert.deepEqual([await steer('10:03', 21), await steer('10:14', 22)], [0, 0]);
    assert.equal(JSON.parse(world.lines.at(-1)!).session, 'marked');
    process.chdir(before);

    // The first change: checked, amended, checked again and landed. The second one had a word between.
    const first = change('first', '2030-01-02T10:01:00Z');
    const second = change('second', '2030-01-02T10:01:30Z');
    await mark(first, '10:02');
    await mark(second, '10:03');
    git(
      first,
      '2030-01-02T10:03:00Z',
      'commit',
      '--quiet',
      '--no-gpg-sign',
      '--amend',
      '-m',
      'New',
    );
    await mark(first, '10:05');
    squash(first, '2030-01-02T10:07:00Z', 21);
    // `temrax deliver` collects after each landing, so one of the two worlds collects here, too.
    if (inside) {
      talk('10:06');
      const { report } = await observe();
      assert.deepEqual(costs(report), { 21: expected[21], none: usd(128 + 256) });
    }
    // A third one starts at the new main line and never lands.
    git(repository, null, 'update-ref', 'refs/heads/main', 'refs/remotes/origin/main');
    await mark(second, '10:10');
    await mark(change('third', '2030-01-02T10:11:00Z'), '10:12');
    // A command of the steering session on that commit keeps the role it named.
    await mark(second, '10:13', steering);
    await mark(second, '10:14');
    squash(second, '2030-01-02T10:16:00Z', 22);
    // Its folder and its branch are gone before anybody collects.
    git(repository, null, 'worktree', 'remove', '-f', second);
    git(repository, null, 'branch', '--quiet', '-D', 'second');
    // A check of the main line after the landing is no work on another change.
    await mark(repository, '10:18');

    // Two files that hold no mark: a write cut short, and a version of a later Temrax.
    const marks = placesOf(world.home).sessionMarks;
    put(join(marks, `${digest('a')}.json`), '{"schemaVersion":2,"kind":"session-ma');
    put(join(marks, `${digest('b')}.json`), '{"schemaVersion":4,"kind":"session-mark"}');

    talk();
    // A session without a mark that began at the same place outside is none of this project's.
    sessionElsewhere(world, answers, '1f2e3d4c-0000-4000-8000-00000000000c');
    const { report } = await observe();
    assert.deepEqual(costs(report), expected);
    const read = report.run!.sources.find(({ adapter }) => adapter === 'claude-transcript');
    assert.equal(read?.read, 3);
    assert.deepEqual(
      report.gaps
        .filter((gap) => gap.adapter === 'session-mark' && gap.key)
        .map(({ key, records }) => [key, records]),
      [
        ['source/invalid_record', 1],
        ['source/unknown_format_version', 1],
      ],
    );
    // Neither a session's name nor a folder stands in a mark or in the store.
    for (const file of world.listing(join(world.home, '.temrax'))) {
      const path = join(world.home, '.temrax', file);
      if (!statSync(path).isFile()) continue;
      const text = readFileSync(path, 'utf8');
      for (const canary of [
        SESSION_CANARY,
        steering,
        'elsewhere',
        JSON.stringify(world.root).slice(1, -1),
      ])
        assert.ok(!text.includes(canary), `${canary} in ${file}`);
    }
    assert.deepEqual(
      report.deliveries
        .find(({ delivery }) => delivery === '21')
        ?.process.roles?.map((r) => r.role),
      ['architect', 'author'],
    );
    // Seconds of work and of waiting for the user, and from the first question to the landing.
    // Nobody waits for the user while either session works, so the first two add up to the third.
    assert.deepEqual(
      report.deliveries
        .filter(({ delivery }) => delivery in expected)
        .map(({ process: { secondsByPhase, waitSecondsByReason, startToMergeSeconds } }) => [
          secondsByPhase?.turn,
          waitSecondsByReason?.owner,
          startToMergeSeconds,
        ]),
      [
        // Three answers of the implementer and one of the architect, from 09:59:40 to 10:07:00.
        [4 * 20, 440 - 4 * 20, 440],
        // The same for the second, from 10:02:40 to 10:16:00. The architect waited for the user
        // while the implementer went back to the first change.
        [4 * 20, 800 - 4 * 20, 800],
      ],
    );

    // Nothing is needed any more: the folders and the session's own file are gone.
    git(repository, null, 'worktree', 'remove', '-f', first);
    rmSync(join(world.home, '.claude'), { recursive: true });
    const again = await observe();
    assert.deepEqual([again.line.appended, costs(again.report)], [0, expected]);
  });

test('work before the branch of the first mark can have begun belongs to no change', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  const { main, mark, change, squash, merge } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const branch = (folder: string, minute: string, name: string) => {
    git(folder, at(minute), 'checkout', '--quiet', '--no-track', '-b', name, main());
    commit(folder, at(minute), `${name}.txt`, `Change ${name}`);
  };
  const rebase = (folder: string, minute: string) =>
    git(folder, at(minute), '-c', 'commit.gpgSign=false', 'rebase', '--quiet', main());
  const from = (name: string) => realpathSync.native(join(world.root, name));

  // Two sessions stay in their folder: one made another commit there first, one only this change.
  const busy = change('busy', at('09:08'));
  const rebased = join(world.root, 'rebased');
  git(repository, at('09:04'), 'worktree', 'add', '--quiet', '-b', 'rebased', rebased, 'main');
  // Somebody else lands a change, and main moves while all of them are at work.
  landUnmarked(
    repository,
    'others',
    [{ at: at('09:20'), file: 'others.txt', message: 'Change others' }],
    { at: at('09:30'), title: 'Land it (#30)' },
  );
  const late = change('late', at('09:40'), main());
  const button = change('button', at('09:41'), main());
  const moved = change('moved', at('09:50'), main());
  branch(repository, '09:42', 'fresh');
  branch(busy, '09:43', 'next');
  commit(rebased, at('09:51'), 'rebased.txt', 'Change rebased');

  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000010${digit}`;
  await mark(late, '10:00', session(1));
  await mark(repository, '10:01', session(2));
  await mark(busy, '10:02', session(3));
  await mark(button, '10:03', session(4));
  squash(late, at('10:05'), 31);
  squash(repository, at('10:06'), 32);
  squash(busy, at('10:07'), 33);
  merge(button, at('10:08'), 34);
  // Both were written before the landings above and put on top of them for their own.
  rebase(moved, '10:20');
  rebase(rebased, '10:21');
  await mark(moved, '10:22', session(5));
  await mark(rebased, '10:23', session(6));
  squash(moved, at('10:25'), 35);
  squash(rebased, at('10:26'), 36);

  // Each answer costs a different power of two, so a sum names its answers.
  const answer = (power: number) => 2 ** power * OUTPUT;
  sessionElsewhere(world, { '09:00': answer(0), '09:35': answer(1) }, session(1));
  sessionElsewhere(
    world,
    { '09:05': answer(2), '09:36': answer(3) },
    session(2),
    realpathSync.native(repository),
  );
  sessionElsewhere(world, { '09:07': answer(4), '09:37': answer(5) }, session(3), from('busy'));
  git(
    repository,
    null,
    'worktree',
    'add',
    '--quiet',
    '-b',
    'idle',
    join(world.root, 'idle'),
    'main',
  );
  sessionElsewhere(world, { '09:03': answer(6), '09:38': answer(7) }, session(4), from('idle'));
  sessionElsewhere(
    world,
    { '09:01': answer(8), '09:45': answer(9), '10:12': answer(10) },
    session(5),
  );
  sessionElsewhere(
    world,
    { '09:06': answer(11), '10:13': answer(12) },
    session(6),
    from('rebased'),
  );

  const usd = (...powers: number[]) => priceOf(powers.reduce((sum, power) => sum + 2 ** power, 0));
  const { report } = await reported(t, world, repository);
  assert.deepEqual(costsOf(report), {
    31: [usd(1), 0],
    // Nothing else is known of the session, so its reading before main moved counts, too.
    32: [usd(2, 3), 0],
    33: [usd(5), 0],
    34: [usd(7), 0],
    // The rebase moved the branch to 10:08. Its work began after the landing of 09:30.
    35: [usd(9, 10), 0],
    36: [usd(11, 12), 0],
    none: usd(0, 4, 6, 8),
  });
});

for (const recorded of [[], [42], [41, 42]])
  test(`a branch does not get the work of the one below it, whose landing is ${recorded.includes(41) ? 'recorded' : 'unknown'}, ${recorded.length} decisions`, async (t) => {
    const { world, repository } = project(t, 'tests', false, true);
    const { main, mark, change, squash } = changes(world, repository);
    const at = (minute: string) => `2030-01-02T${minute}:00Z`;
    const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000020${digit}`;

    // The gate decided on what main was before both landings.
    const base = main();
    // The upper branch starts on the lower one. Each has a commit that its session marked, and one above.
    const lower = change('lower', at('10:00'));
    await mark(lower, '10:01', session(1));
    const head = commit(lower, at('10:02'), 'second.txt', 'More of the lower change');
    const upper = change('upper', at('10:05'), 'lower');
    await mark(upper, '10:06', session(2));
    commit(upper, at('10:10'), 'more.txt', 'More of the upper change');
    await mark(upper, '10:11', session(2));

    // Two landings by hand. The second one is the lower branch, edited on the way.
    landUnmarked(
      repository,
      'others',
      [{ at: at('10:06'), file: 'others.txt', message: 'Change others' }],
      { at: at('10:07'), title: 'Land it (#40)' },
    );
    landUnmarked(
      repository,
      'edited',
      [
        { at: at('10:07'), file: 'edited.txt', message: 'Change edited' },
        { at: at('10:07'), file: 'lower.txt', message: 'Change lower, with a suggestion' },
        { at: at('10:07'), file: 'second.txt', message: 'More of the lower change' },
      ],
      { at: at('10:08'), title: 'Land it (#41)' },
    );
    squash(upper, at('10:15'), 42);
    const record = (pulls: readonly number[]) => {
      if (pulls.length === 0) return;
      // Both heads hold the lower commits, and only the upper one was marked itself.
      const decided = (pullRequest: number, head: string) =>
        decisionText('tests', {
          ...{ repository: 'toy-org/toy-repo', pullRequest, base, head },
          tree: git(repository, null, 'rev-parse', `${head}^{tree}`),
        });
      const above = git(upper, null, 'rev-parse', 'HEAD');
      const texts = pulls.map((pull) => decided(pull, pull === 41 ? head : above));
      storeFast(repository, 'decisions', texts, at('10:15'));
    };
    record(recorded);

    sessionElsewhere(world, { '09:58': OUTPUT }, session(1));
    sessionElsewhere(world, { '10:04': 2 * OUTPUT, '10:09': 4 * OUTPUT }, session(2));
    /** The costs, and the work that the upper change does not get because of a doubt. */
    const shown = async () => {
      const { report } = await reported(t, world, repository);
      const { coverage } = report.deliveries.find(({ delivery }) => delivery === '42')!;
      return [costsOf(report), coverage.gapEvents['attribution/missing_source'] ?? 0];
    };
    const both = { 41: [priceOf(1), 0], 42: [priceOf(2 + 4), 0], none: 0 };
    if (recorded.includes(41)) return assert.deepEqual(await shown(), [both, 0]);
    // The amount can be too low, so the change says that a part of it may be missing.
    const upperOnly = [{ 42: [priceOf(2 + 4), 0], none: priceOf(1) }, 1];
    assert.deepEqual(await shown(), upperOnly);
    assert.deepEqual(await shown(), upperOnly);
    record([41, 42]);
    assert.deepEqual(await shown(), [both, 0]);
  });

test('a number that an older landing had already takes no work from the changes since', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  const { main, mark, change } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  // The history came from another repository, where the numbers went further.
  commit(repository, at('04:00'), 'imported.txt', 'Imported (#25)');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');

  const records: string[] = [];
  let hasStored = false;
  for (const [index, pullRequest] of [20, 21, 22, 25].entries()) {
    const minute = (second: number) => `1${index}:0${second}`;
    const base = main();
    const worktree = change(`change-${pullRequest}`, at(minute(1)), base);
    const session = `1f2e3d4c-0000-4000-8000-00000000040${index}`;
    await mark(worktree, minute(2), session);
    sessionElsewhere(world, { [minute(0)]: 2 ** index * OUTPUT }, session);
    // `temrax deliver` moves the main line to the head itself.
    const [head, tree] = git(worktree, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base, head: head!, tree: tree! };
    records.push(decisionText('tests', subject));
    storeFast(repository, 'decisions', records, at(minute(4)), hasStored);
    hasStored = true;
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head!);
  }
  const { report } = await reported(t, world, repository);
  assert.deepEqual(costsOf(report), {
    20: [priceOf(1), 0],
    21: [priceOf(2), 0],
    22: [priceOf(4), 0],
    25: [priceOf(8), 0],
    none: 0,
  });
});

test('a mark counts for its own project only, not for a fork with the same commit', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const origin = (owner: string) => `https://github.com/${owner}/toy-repo.git`;
  git(repository, null, 'remote', 'add', 'origin', origin('toy-org'));
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  const clone = (name: string, owner: string) => {
    const folder = join(world.root, name);
    git(world.root, null, 'clone', '--quiet', repository, folder);
    git(folder, null, 'checkout', '--quiet', '--detach', head);
    git(folder, null, 'remote', 'set-url', 'origin', origin(owner));
    return folder;
  };
  const mark = (folder: string, at: string, session = SESSION_CANARY) => {
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session };
    const command = ['verify', 'run', '--repository', folder];
    return markCaller({ ...world.host, environment, now: () => new Date(at) }, command);
  };
  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const source = report.run!.sources.find(({ adapter }) => adapter === 'claude-transcript');
    return [source?.read, report.deliveries[0]!.costByPart.worker!.valued];
  };
  sessionElsewhere(world, { '02:50': 100_000, '02:54': 100_000 });
  const fork = clone('fork', 'another-org');
  await mark(fork, '2030-01-02T02:52:00Z');
  assert.deepEqual(await observe(), [0, 0]);
  // Another one began in the change's own folder and counts for it, until its only mark says that
  // it worked for the fork.
  const visitor = '1f2e3d4c-0000-4000-8000-00000000000f';
  sessionElsewhere(world, { '02:59': 100_000 }, visitor, realpathSync.native(worktree));
  assert.deepEqual(await observe(), [1, 1]);
  await mark(fork, '2030-01-02T02:59:30Z', visitor);
  assert.deepEqual(await observe(), [1, 0]);
  // Another clone of the same repository is the same project. The work before the fork's mark stays out.
  await mark(clone('second', 'Toy-Org'), '2030-01-02T02:56:00Z');
  assert.deepEqual(await observe(), [2, 1]);
});
