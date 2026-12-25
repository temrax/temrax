// Session marks, branch attribution and planning/building roles in `temrax observe`.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { markCaller, markJob } from '../src/session-mark.ts';
import {
  changes,
  commit,
  costsOf,
  decisionText,
  digest,
  OUTPUT,
  priceOf,
  project,
  put,
  reported,
  sessionElsewhere,
  typed,
} from './support/observe-outcome.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { store } from './support/timing-pull.ts';

for (const inside of [false, true])
  test(`a session with several changes is divided at its marks, begun ${inside ? 'in the first one' : 'elsewhere'}`, async (t) => {
    const { world, repository } = project(t, 'tests', false);
    const { mark, change, squash } = changes(world, repository);
    // Main ends with a commit of no pull request. A session looks at it and makes nothing of it.
    git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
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
    put(join(marks, `${digest('b')}.json`), '{"schemaVersion":3,"kind":"session-mark"}');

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
  const { world, repository } = project(t, 'tests', false);
  const { main, mark, change, squash, merge } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const branch = (folder: string, minute: string, name: string) => {
    git(folder, at(minute), 'checkout', '--quiet', '--no-track', '-b', name, main());
    commit(folder, at(minute), `${name}.txt`, `Change ${name}`);
  };
  const rebase = (folder: string, minute: string) =>
    git(folder, at(minute), '-c', 'commit.gpgSign=false', 'rebase', '--quiet', main());
  const from = (name: string) => realpathSync.native(join(world.root, name));
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');

  // Two sessions stay in their folder: one made another commit there first, one only this change.
  const busy = change('busy', at('09:08'));
  const rebased = join(world.root, 'rebased');
  git(repository, at('09:04'), 'worktree', 'add', '--quiet', '-b', 'rebased', rebased, 'main');
  // Somebody else lands a change, and main moves while all of them are at work.
  squash(change('others', at('09:20')), at('09:30'), 30);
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
    const { world, repository } = project(t, 'tests', false);
    const { main, mark, change, squash } = changes(world, repository);
    const at = (minute: string) => `2030-01-02T${minute}:00Z`;
    const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000020${digit}`;
    git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');

    // The upper branch starts on the lower one. Each has a commit that its session marked, and one above.
    const lower = change('lower', at('10:00'));
    await mark(lower, '10:01', session(1));
    const head = commit(lower, at('10:02'), 'second.txt', 'More of the lower change');
    const upper = change('upper', at('10:05'), 'lower');
    await mark(upper, '10:06', session(2));
    commit(upper, at('10:10'), 'more.txt', 'More of the upper change');
    await mark(upper, '10:11', session(2));

    // Two landings by hand. The second one is the lower branch, edited on the way.
    squash(change('others', at('10:06')), at('10:07'), 40);
    const edited = change('edited', at('10:07'), main());
    commit(edited, at('10:07'), 'lower.txt', 'Change lower, with a suggestion');
    commit(edited, at('10:07'), 'second.txt', 'More of the lower change');
    squash(edited, at('10:08'), 41);
    squash(upper, at('10:15'), 42);
    const record = (pulls: readonly number[]) => {
      if (pulls.length === 0) return;
      // Both heads hold the lower commits, and only the upper one was marked itself.
      const decided = (pullRequest: number, head: string) =>
        decisionText('tests', {
          ...{ repository: 'toy-org/toy-repo', pullRequest, base: main(), head },
          tree: git(repository, null, 'rev-parse', `${head}^{tree}`),
        });
      const above = git(upper, null, 'rev-parse', 'HEAD');
      const texts = pulls.map((pull) => decided(pull, pull === 41 ? head : above));
      store(repository, 'decisions', texts, at('10:15'));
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
  const { world, repository } = project(t, 'tests', false);
  const { main, mark, change } = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  // The history came from another repository, where the numbers went further.
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  commit(repository, at('04:00'), 'imported.txt', 'Imported (#25)');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');

  const records: string[] = [];
  let stored: string | undefined;
  for (const [index, pullRequest] of [20, 21, 22, 25].entries()) {
    const minute = (second: number) => `1${index}:0${second}`;
    const base = main();
    const worktree = change(`change-${pullRequest}`, at(minute(1)), base);
    const session = `1f2e3d4c-0000-4000-8000-00000000040${index}`;
    await mark(worktree, minute(2), session);
    sessionElsewhere(world, { [minute(0)]: 2 ** index * OUTPUT }, session);
    // `temrax deliver` moves the main line to the head itself.
    const head = git(worktree, null, 'rev-parse', 'HEAD');
    const tree = git(worktree, null, 'rev-parse', 'HEAD^{tree}');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base, head, tree };
    records.push(decisionText('tests', subject));
    stored = store(repository, 'decisions', records, at(minute(4)), stored);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', head);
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

test('a session counts however large its file is', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  const now = () => new Date('2030-01-02T03:00:11Z');
  await markCaller({ ...world.host, environment, now }, [
    ...['verify', 'run', '--repository', worktree],
  ]);
  const file = sessionElsewhere(world, { '02:50': 100_000 });
  const picture = JSON.stringify({ type: 'example-picture', data: 'x'.repeat(1024 * 1024) });
  writeFileSync(file, `${picture}\n`.repeat(65) + readFileSync(file, 'utf8'));
  const { sentence } = await typed(t, world, repository);
  assert.match(sentence!, /0\.05/u);
});

test('a session names its role, and the answer says when no client session called', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const name = async (environment: Record<string, string>, ...args: string[]) => {
    const host = { ...world.host, environment: { ...world.host.environment, ...environment } };
    const exit = await run(['observe', 'session', '--repository', repository, ...args], host);
    const { session, refusal, hint } = JSON.parse(world.lines.at(-1)!);
    // Only a note that failed says what to do about it: this very command, and nothing wider.
    const again = /outside the sandbox: temrax observe session (.+)$/u.exec(hint ?? '')?.[1];
    assert.equal(again, session === 'not_marked' ? args.join(' ') : undefined);
    return [exit, session ?? refusal];
  };
  const caller = { CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  assert.deepEqual(await name({}, '--role', 'architect'), [EXIT.passed, 'no_session']);
  for (const args of [
    [],
    ['--role', ''],
    ['--role', 'The Architect'],
    ['--role', 'architect', '--pull-request', '21x'],
    ['--role', 'architect', '--pull-request', '0'],
  ])
    assert.deepEqual(await name(caller, ...args), [EXIT.refused, 'invalid_option']);
  assert.ok(!existsSync(placesOf(world.home).sessionMarks));
  // Any role of the project's own matrix is a name.
  assert.deepEqual(await name(caller, '--role', 'implementer-risk'), [EXIT.passed, 'marked']);
  const { sessionMarks } = placesOf(world.home);
  assert.equal(readdirSync(sessionMarks).length, 1);
  // A store that cannot be written fails neither this command nor the one of a work job.
  rmSync(sessionMarks, { recursive: true });
  put(sessionMarks, 'A file in place of the folder');
  assert.deepEqual(await name(caller, '--role', 'architect'), [EXIT.passed, 'not_marked']);
  const numbered = ['--role', 'architect', '--pull-request', '21'];
  assert.deepEqual(await name(caller, ...numbered), [EXIT.passed, 'not_marked']);
  markJob(world.host, randomUUID(), 'work-codex');
  assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
});

test('planning counts for the pull request it names, in a session of its own or before the building', async (t) => {
  const { world, repository } = project(t, 'tests', false);
  const main = 'refs/remotes/origin/main';
  const on = (minute: string, session: string) => ({
    ...world.host,
    environment: { ...world.host.environment, CLAUDE_CODE_SESSION_ID: session },
    now: () => new Date(`2030-01-02T${minute}:30Z`),
  });
  // The first line and the last line of a procedure, and a command that SHIP starts.
  const name = async (minute: string, session: string, folder: string, ...words: string[]) => {
    const argv = ['observe', 'session', '--repository', folder, '--role', ...words];
    assert.equal(await run(argv, on(minute, session)), EXIT.passed);
    assert.equal(JSON.parse(world.lines.at(-1)!).session, 'marked');
  };
  const check = (minute: string, session: string, folder: string) =>
    markCaller(on(minute, session), ['verify', 'run', '--repository', folder]);
  const draft = (branch: string, minute: string) => {
    const at = `2030-01-02T${minute}:00Z`;
    const folder = join(world.root, branch);
    git(repository, at, 'worktree', 'add', '--quiet', '-b', branch, folder, main);
    commit(folder, at, `${branch}.md`, `Describe ${branch}`);
    return folder;
  };
  const land = (folder: string, minute: string, pull: number) => {
    const tree = git(folder, null, 'rev-parse', 'HEAD^{tree}');
    const message = `Land it (#${pull})`;
    const at = `2030-01-02T${minute}:00Z`;
    const landed = git(repository, at, 'commit-tree', tree, '-p', main, '-m', message);
    git(repository, null, 'update-ref', main, landed);
  };
  const [spec, define, ship, both] = ['a', 'b', 'c', 'd'].map(
    (digit) => `1f2e3d4c-0000-4000-8000-00000000000${digit}`,
  ) as [string, string, string, string];

  // SPEC opens the pull request of the plan, stops, and lands it after the owner's yes.
  await name('10:00', spec, repository, 'architect');
  const plan = draft('plan', '10:02');
  await name('10:02', spec, plan, 'architect', '--pull-request', '21');
  await check('10:04', spec, plan);
  land(plan, '10:05', 21);
  // DEFINE opens the draft of the first package in a second session, SHIP builds it in a third.
  await name('10:06', define, repository, 'architect');
  const first = draft('first', '10:08');
  await name('10:08', define, first, 'architect', '--pull-request', '22');
  await name('10:10', ship, first, 'implementer');
  commit(first, '2030-01-02T10:12:00Z', 'first.txt', 'Build first');
  await check('10:12', ship, first);
  land(first, '10:14', 22);
  // One session defines the second package and goes on to build it.
  await name('10:15', both, repository, 'architect');
  const second = draft('second', '10:17');
  await name('10:17', both, second, 'architect', '--pull-request', '23');
  await name('10:19', both, second, 'implementer');
  commit(second, '2030-01-02T10:21:00Z', 'second.txt', 'Build second');
  await check('10:21', both, second);
  land(second, '10:23', 23);

  // Each answer costs a different power of two, so a sum names its answers.
  const unit = 100_000;
  sessionElsewhere(world, { '10:01': unit, '10:04': 2 * unit }, spec);
  sessionElsewhere(world, { '10:07': 4 * unit, '10:09': 8 * unit }, define);
  sessionElsewhere(world, { '10:11': 16 * unit, '10:13': 32 * unit }, ship);
  sessionElsewhere(
    world,
    { '10:16': 64 * unit, '10:18': 128 * unit, '10:20': 256 * unit, '10:22': 512 * unit },
    both,
  );
  const { exit, line } = await typed(t, world, repository);
  assert.equal(exit, EXIT.passed);
  const [store] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const { deliveries, figures }: ObservationReport = JSON.parse(
    readFileSync(join(placesOf(world.home).state, 'observation', store!, line.reportJson), 'utf8'),
  );
  // 100,000 output tokens at 0.50 USD per million.
  const usd = (units: number) => (units * unit * 0.5) / 1e6;
  assert.deepEqual(
    Object.fromEntries(
      deliveries.flatMap(({ delivery, cost, costByPart: { architect, worker } }) =>
        cost.valued
          ? [[delivery, [cost, architect, worker].map((part) => Number(part?.maxUsd ?? 0))]]
          : [],
      ),
    ),
    {
      // Everything, the planning and the building.
      21: [usd(1 + 2), usd(1 + 2), 0],
      22: [usd(4 + 16 + 32), usd(4), usd(16 + 32)],
      23: [usd(64 + 128 + 256 + 512), usd(64 + 128), usd(256 + 512)],
    },
  );
  // What DEFINE said after it had named the draft belongs to no change until it names one again.
  assert.equal(Number(figures.unattributed.maxUsd), usd(8));
});
