import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  analyze,
  readJournal,
  streamLayout,
  fileDestination,
  defaultPredicate,
  type ObservationReport,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import { attributeUsage, ROUTED_WORKER } from '@temrax/telemetry';
import { fixtureObject } from '../../telemetry/test/support.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { PROJECT_FILE, projectIdentity } from '../src/project-identity.ts';
import { markCaller, markJob } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import { MODEL } from './support/world.ts';
import {
  changes,
  commit,
  costsOf,
  decisionText,
  digest,
  type Gate,
  landUnmarked,
  OUTPUT,
  priceOf,
  project,
  PULL,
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
  const { world, repository } = project(t, 'tests', false, true);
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
  const { world, repository } = project(t, 'tests', false, true);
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
    readFileSync(line.reportJson, 'utf8'),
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

test("an advisor's and a helper's cost belongs to the change, and a later reading adds facts once", async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
  const now = () => new Date('2030-01-02T03:00:11Z');
  await markCaller({ ...world.host, environment, now }, [
    ...['verify', 'run', '--repository', worktree],
  ]);
  const unit = 100_000;
  const answers = { '02:50': unit, '02:52': 2 * unit, '02:54': 4 * unit };
  const file = sessionElsewhere(world, answers);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  // The second answer is a helper's. The third asked the advisor, whose answer costs as much.
  const helped = { ...JSON.parse(lines[3]!), isSidechain: true, agentId: 'example-agent' };
  const advised = JSON.parse(lines[5]!);
  const [own] = advised.message.usage.iterations;
  advised.message.usage.iterations = [own, { ...own, type: 'advisor_message', model: MODEL }];
  const text = [...lines.slice(0, 3), JSON.stringify(helped), lines[4], JSON.stringify(advised)];
  writeFileSync(file, text.join('\n') + '\n');

  const observe = async () => {
    const { line } = await typed(t, world, repository);
    const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
    const store = join(placesOf(world.home).state, 'observation', place!);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const [delivery] = report.deliveries;
    return { line, delivery: delivery!, report };
  };
  const first = await observe();
  assert.equal(
    Number(first.delivery.costByPart.worker?.maxUsd),
    ((1 + 2 + 4 + 4) * unit * 0.5) / 1e6,
  );
  assert.deepEqual(
    first.delivery.process.roles?.map(({ role }) => role),
    ['advisor', 'author', 'helper'],
  );
  // The file now says how each answer was paid, as a newer client writes it.
  const route = { type: 'api-request-route', provider: 'anthropic', credential: 'login' };
  const paid = JSON.stringify({ ...route, sessionId: SESSION_CANARY });
  writeFileSync(file, [paid, ...text].join('\n') + '\n');
  const second = await observe();
  assert.equal(second.line.appended, 4);
  assert.deepEqual(second.delivery, first.delivery);
  assert.deepEqual(second.report.gaps, first.report.gaps);
  assert.equal((await observe()).line.appended, 0);
});

test('a Codex helper works for the change of the thread that started it', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [caller, helper, foreign, reviewer] = [1, 2, 3, 4].map(
    (digit) => `01a2c3d4-0000-7000-8000-00000000000${digit}`,
  );
  const environment = { ...world.host.environment, CODEX_THREAD_ID: caller };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // The threads worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const keep = (thread: string, parent: string | null, task?: string) => {
    const [meta, ...lines] = structuredClone(rollout);
    Object.assign(meta.payload, { id: thread, session_id: thread, cwd: world.root });
    if (task) {
      const source = { subagent: { other: task } };
      Object.assign(meta.payload, { parent_thread_id: parent, source });
    } else if (parent !== null)
      meta.payload.source = { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
    const text = [meta, ...lines].map((line) => JSON.stringify(line)).join('\n');
    put(
      join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
      text.replaceAll('example-model-b', MODEL).replaceAll('02T04:00', '02T02:00') + '\n',
    );
  };
  keep(caller!, null);
  keep(helper!, caller!);
  // A helper of a thread that did not work here is not read at all.
  keep(foreign!, foreign!.replace('3', '9'));
  // The client's own reviewer names the thread that it judges in another place.
  keep(reviewer!, caller!, 'guardian');
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [
      ['author', 'codex'],
      ['helper', 'codex'],
    ],
  );
  assert.equal(report.figures.unattributed.valued, 0);
  const read = report.run!.sources.find(({ adapter }) => adapter === 'codex-rollout');
  assert.equal(read?.read, 3);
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

test('a Codex session that began elsewhere counts for the change of its mark', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const thread = '01a2c3d4-0000-7000-8000-000000000001';
  const environment = { ...world.host.environment, CODEX_THREAD_ID: thread };
  const now = () => new Date('2030-01-02T02:00:20Z');
  await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
  // It worked an hour before the change landed.
  const rollout = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .replaceAll('example-thread-1', thread)
    .replaceAll('"/work/example-project"', JSON.stringify(world.root))
    .replaceAll('example-model-b', 'gpt-6.1-sol')
    .replaceAll('02T04:00', '02T02:00');
  put(
    join(world.home, '.codex', 'sessions', `rollout-2030-01-02T04-00-00-${thread}.jsonl`),
    rollout,
  );
  const { line } = await typed(t, world, repository);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  assert.deepEqual(
    delivery?.process.roles?.map(({ role, client }) => [role, client]),
    [['author', 'codex']],
  );
  // 2,500 tokens in, 1,800 of them cached, and 90 out, at 2, 0.10 and 10 USD per million.
  const listed = (700 * 2 + 1800 * 0.1 + 90 * 10) / 1e6;
  assert.equal(Number(delivery!.costByPart.worker!.maxUsd).toFixed(6), listed.toFixed(6));
  assert.equal(report.figures.unattributed.valued, 0);
});

test('a marked Antigravity conversation counts for its change, one of a routed worker only once', async (t) => {
  const { world, repository, worktree } = project(t, 'tests', false);
  const [author, worker, unmarked] = [1, 2, 3].map(
    (digit) => `0a1b2c3d-0000-4000-8000-00000000000${digit}`,
  );
  const now = () => new Date('2030-01-02T02:00:20Z');
  const marks = () => readdirSync(placesOf(world.home).sessionMarks).length;
  for (const [conversation, routed] of [
    [author, {}],
    [worker, { [ROUTED_WORKER]: '1' }],
  ] as const) {
    const named = { ANTIGRAVITY_CONVERSATION_ID: conversation, ...routed };
    const environment = { ...world.host.environment, ...named };
    await markCaller({ ...world.host, environment, now }, ['qa', '--repository', worktree]);
    // The routed worker leaves none.
    assert.equal(marks(), 1);
  }
  const answer = {
    ...{ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' },
    ...{ created_at: '2030-01-02T02:00:10Z', model: 'gemini-4-neon-high' },
    ...{ input_tokens: 100_000, cache_read_tokens: 0, output_tokens: 10_000 },
  };
  for (const [conversation, client] of [
    [author, 'antigravity'],
    [worker, 'antigravity-cli'],
    [unmarked, 'antigravity-cli'],
  ])
    put(
      join(
        ...[world.home, '.gemini', client!, 'brain', conversation!],
        ...['.system_generated', 'logs', 'transcript.jsonl'],
      ),
      JSON.stringify(answer) + '\n',
    );
  // The worker's own result counts its conversation, also when the call names its folder: 5,000
  // tokens in and 750 out.
  const work = JSON.parse(
    readFileSync(new URL('../../schema/test/fixtures/v2/work.json', import.meta.url), 'utf8'),
  );
  Object.assign(work, { job: '0a1b2c3d-0000-4000-8000-000000000009', conversation: worker });
  Object.assign(work.attempts[0], { model: 'gemini-4-carbon', apiEquivalentCostUsd: 0.035 });
  const head = git(worktree, null, 'rev-parse', 'HEAD');
  Object.assign(work.binding, {
    delivery: String(PULL),
    base: git(worktree, null, 'rev-parse', 'HEAD~2'),
    head,
  });
  const job = join(placesOf(world.home).routerResults, work.job);
  put(join(job, 'result.json'), JSON.stringify(work));
  put(join(job, PROJECT_FILE), JSON.stringify(await projectIdentity(process.platform, repository)));

  const named = join(world.home, '.gemini', 'antigravity-cli', 'brain', worker!);
  const option = ['--antigravity-conversation', named];
  const { line } = await typed(t, world, repository, {}, option);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
  const [delivery] = report.deliveries;
  const run = { client: 'antigravity', model: 'gemini-4-neon', effort: 'high' };
  assert.deepEqual(
    delivery?.process.roles?.filter(({ client }) => client === 'antigravity'),
    [{ role: 'author', ...run }],
  );
  // 100,000 tokens in at 3 USD and 10,000 out at 15 USD per million, and what the worker's job
  // recorded. Whether the input was written to a cache (3.75 USD) is not known.
  const { maxUsd, valued } = delivery!.costByPart.worker!;
  assert.equal(valued, 2);
  assert.equal(Number(maxUsd).toFixed(3), (0.375 + 0.15 + 0.035).toFixed(3));
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(
    report.run!.sources.find(({ adapter }) => adapter === 'antigravity-transcript')?.read,
    2,
  );
});

/** Deliveries of a change that has not landed: their test runs, and what GitHub says of the pull request. */
function delivering(t: TestContext) {
  const { world, repository } = project(t, 'tests', false, true);
  const hand = changes(world, repository);
  const at = (minute: string) => `2030-01-02T${minute}:00Z`;
  const records: string[] = [];
  let hasStored = false;
  /** The gate decides about the head of a folder, on the main line of this moment. */
  function decided(pullRequest: number, folder: string, minute: string, gate: Gate = 'tests') {
    const [head, tree] = git(folder, null, 'rev-parse', 'HEAD', 'HEAD^{tree}').split('\n');
    const subject = { repository: 'toy-org/toy-repo', pullRequest, base: hand.main(), head, tree };
    records.push(decisionText(gate, subject));
    storeFast(repository, 'decisions', records, at(minute), hasStored);
    hasStored = true;
  }
  /** One commit on the main line under a title of its own. */
  function landed(message: string, minute: string, branch: string) {
    const originMain = 'refs/remotes/origin/main';
    const merged = ['merge-tree', '--write-tree', originMain, branch];
    const [tree] = git(repository, null, ...merged).split('\n');
    const commit = git(
      repository,
      at(minute),
      'commit-tree',
      tree!,
      '-p',
      originMain,
      '-m',
      message,
    );
    git(repository, null, 'update-ref', originMain, commit);
  }
  const session = (digit: number) => `1f2e3d4c-0000-4000-8000-00000000030${digit}`;
  const says = (id: string, answers: Readonly<Record<string, number>>) =>
    sessionElsewhere(
      world,
      Object.fromEntries(Object.entries(answers).map(([when, count]) => [when, count * OUTPUT])),
      id,
    );
  const report = async () => (await reported(t, world, repository)).report;
  const results = join(placesOf(world.home).state, 'verify', 'results');
  /** The test run of a delivery, and the collection that `temrax deliver` starts after it. */
  async function tested(folder: string, pull: number, verdict: 'passed' | 'failed' | 'blocked') {
    const run = fixtureObject('verify-result-v1.json');
    const candidate = git(folder, null, 'rev-parse', 'HEAD');
    if (verdict === 'failed') run.counts = { ...run.counts, passed: 4, failed: 1 };
    const reason = { passed: null, failed: 'red_evidence', blocked: 'no_results' }[verdict];
    const name = `${pull}-${candidate}`;
    put(
      join(results, name, 'verify-result.json'),
      JSON.stringify({ ...run, candidate, verdict, reason }),
    );
    const host = { ...world.host, github: () => assert.fail('nobody asks GitHub') };
    const github = [
      '--fetch',
      '--github-repository',
      'toy-org/toy-repo',
      '--github-pull-request',
      `${pull}`,
    ];
    const { exit, line } = await typed(t, { ...world, host }, folder, {}, github);
    assert.equal(exit, EXIT.passed);
    return line;
  }
  let latestReport: ObservationReport | undefined;
  async function rows() {
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
    const { report } = await reported(t, world, repository);
    latestReport = report;
    assertSameFigures(html, report);
    const shown = dataOf(html).cost!.outcomes.filter((item) => Number(item.pullRequest) >= 10);
    return shown.map(({ pullRequest, state, reasons, cost }) => ({
      ...{ pullRequest, state, reasons, usd: Number(cost.max) / 1e9 },
    }));
  }
  const lastReport = () => {
    assert.ok(latestReport);
    return latestReport;
  };
  const more = { repository, at, session, says, decided, landed, report, lastReport };
  return { ...hand, ...more, tested, rows };
}

test('a refused delivery is a row with its reason and its cost until the change lands', async (t) => {
  const {
    at,
    main,
    session,
    says,
    change,
    mark,
    squash,
    decided,
    tested,
    rows,
    report,
    lastReport,
  } = delivering(t);
  // The same session landed another change first.
  const first = change('first', at('10:00'), main());
  await mark(first, '10:01', session(1));
  squash(first, at('10:02'), 12);
  const second = change('second', at('10:04'), main());
  await mark(second, '10:06', session(1));
  says(session(1), { '10:00': 1, '10:05': 2, '10:08': 4 });
  const landed = await rows();
  assert.deepEqual(landed, [
    {
      ...{ pullRequest: 12, state: 'not_verified', usd: priceOf(1) },
      reasons: ['verification_missing', 'review_missing'],
    },
  ]);

  const line = await tested(second, 13, 'failed');
  assert.deepEqual([line.deliveries, line.verifyResultsAwaitingBinding], [3, 1]);
  const refused = { pullRequest: 13, state: 'refused', reasons: ['red_evidence'] };
  // The page asks no service. It remembers the pull request from the collection after the delivery.
  assert.deepEqual(await rows(), [...landed, { ...refused, usd: priceOf(2) }]);
  assert.deepEqual(costsOf(lastReport()), {
    ...{ 12: [priceOf(1), 0], 13: [priceOf(2), 0], none: priceOf(4) },
  });

  // The next delivery passes the tests and the gate, and nobody has fetched the landing yet.
  commit(second, at('10:09'), 'second.txt', 'Mend it');
  await mark(second, '10:10', session(1));
  await tested(second, 13, 'passed');
  decided(13, second, '10:11');
  assert.deepEqual(await rows(), landed);
  squash(second, at('10:12'), 13);
  assert.deepEqual(costsOf(await report()), {
    ...{ 12: [priceOf(1), 0], 13: [priceOf(2 + 4), 0], none: 0 },
  });
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state }) => [pullRequest, state]),
    [
      [12, 'not_verified'],
      [13, 'earlier'],
    ],
  );
});

for (const [how, reason] of [
  ['failed', 'red_evidence'],
  ['blocked', 'no_results'],
  ['passed', null],
] as const)
  test(`a change whose last test run ${how} is ${reason ? 'refused' : 'only open'}`, async (t) => {
    const { at, main, session, says, change, mark, tested, rows } = delivering(t);
    const folder = change('only', at('10:00'), main());
    await mark(folder, '10:01', session(1));
    says(session(1), { '10:00': 1 });
    await tested(folder, 13, how);
    const row = { pullRequest: 13, state: 'refused', reasons: [reason], usd: priceOf(1) };
    assert.deepEqual(await rows(), reason === null ? [] : [row]);
  });

test('the gate refuses a delivery until it decides otherwise or main holds the files', async (t) => {
  const { repository, at, main, session, says, change, mark, landed, decided, rows, lastReport } =
    delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(20, lower, '10:02', 'red');
  // The upper branch stands on the lower one, whose work is not its own.
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(2));
  decided(21, upper, '10:05', 'red');
  says(session(1), { '10:00': 1 });
  says(session(2), { '10:03': 2 });
  const row = (pullRequest: number, usd: number) => ({
    ...{ pullRequest, state: 'refused', reasons: ['verify_missing'], usd },
  });
  assert.deepEqual(await rows(), [row(20, priceOf(1)), row(21, priceOf(2))]);
  decided(21, upper, '10:06');
  assert.deepEqual(await rows(), [row(20, priceOf(1))]);
  // Somebody landed it by hand, under a title of its own.
  landed('Bring it', '10:07', 'lower');
  assert.deepEqual(await rows(), []);
  assert.equal(git(repository, null, 'log', '-1', '--format=%s', main()), 'Bring it');
  assert.equal(costsOf(lastReport()).none, priceOf(1 + 2));
});

test('a refused change is over when "Rebase and merge" brought its files, and another one stays', async (t) => {
  const { repository, at, main, session, change, mark, decided, rows } = delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  decided(20, lower, '10:02', 'red');
  const other = change('other', at('10:03'), main());
  await mark(other, '10:04', session(2));
  decided(21, other, '10:05', 'red');
  const upper = change('upper', at('10:06'), 'lower');
  await mark(upper, '10:07', session(3));
  decided(22, upper, '10:08');
  const states = async () => (await rows()).map(({ pullRequest, state }) => [pullRequest, state]);
  assert.deepEqual(await states(), [
    [20, 'refused'],
    [21, 'refused'],
  ]);
  // The button writes both commits of the upper one anew. Main ends with other files than the lower one has.
  for (const branch of ['lower', 'upper']) {
    const words = git(repository, null, 'log', '-1', '--format=%B', branch);
    const written = ['commit-tree', `${branch}^{tree}`, '-p', main(), '-m', words];
    const commit = git(repository, at('10:09'), ...written);
    git(repository, null, 'update-ref', 'refs/remotes/origin/main', commit);
  }
  assert.deepEqual(await states(), [
    [22, 'earlier'],
    [21, 'refused'],
  ]);
});

test('a change keeps the work after the refusal of the one that stands on it', async (t) => {
  const { at, main, session, says, change, mark, squash, decided, lastReport, rows } =
    delivering(t);
  const lower = change('lower', at('10:00'), main());
  await mark(lower, '10:01', session(1));
  const upper = change('upper', at('10:03'), 'lower');
  await mark(upper, '10:04', session(1));
  decided(21, upper, '10:05', 'red');
  // The session goes back to the lower branch and lands it.
  await mark(lower, '10:08', session(1));
  squash(lower, at('10:10'), 20);
  says(session(1), { '10:00': 1, '10:03': 2, '10:07': 4, '10:09': 8 });
  assert.deepEqual(
    (await rows()).map(({ pullRequest, state, usd }) => [pullRequest, state, usd]),
    [
      [20, 'not_verified', priceOf(1 + 4 + 8)],
      [21, 'refused', priceOf(2)],
    ],
  );
  assert.equal(costsOf(lastReport()).none, 0);
});

test('a multi-project Antigravity conversation counts only this project and reports undecidable turns without USD', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  // A second project on the same computer where the same conversation also works.
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  // Main of this project moves at 10:00 so delivery 21's branch starts at 10:00.
  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const first = change('first', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(first, '2030-01-02T10:40:00Z', 21);

  const shared = '0a1b2c3d-0000-4000-8000-0000000000a1';
  const localOnly = '0a1b2c3d-0000-4000-8000-0000000000a2';
  const markAgy = (folder: string, at: string, id = shared) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: id },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );
  await markAgy(other, '09:00:00');
  await markAgy(first, '10:30:00');
  await markAgy(other, '11:30:00');

  // Transcript with 200 foreign turns before 09:00, 2 undecidable turns before branch start (10:00),
  // 1 own turn for PR #21 (10:20), 3 foreign turns before 11:30, and 2 undecidable turns after 11:30.
  const step = (index: number, at: string, input: number, output: number) => ({
    step_index: index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: `2030-01-02T${at}Z`,
    model: 'gemini-4-neon-high',
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: output,
  });
  const sharedSteps = [
    ...Array.from({ length: 200 }, (_, i) =>
      step(
        i,
        `08:${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
        200_000,
        20_000,
      ),
    ),
    step(200, '09:30:00', 100_000, 10_000),
    step(201, '09:40:00', 100_000, 10_000),
    step(202, '10:20:00', 100_000, 10_000),
    step(203, '11:10:00', 100_000, 10_000),
    step(204, '11:15:00', 100_000, 10_000),
    step(205, '11:20:00', 100_000, 10_000),
    step(206, '11:45:00', 100_000, 10_000),
    step(207, '11:50:00', 100_000, 10_000),
  ];
  const transcriptPath = (id: string) =>
    join(
      world.home,
      '.gemini',
      'antigravity',
      'brain',
      id,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
  put(transcriptPath(shared), sharedSteps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  const observeOnce = async () => {
    const stderrBefore = world.output.stderr.length;
    const { exit, line } = await typed(t, world, repository);
    assert.equal(exit, EXIT.passed);
    const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
    const markdown = readFileSync(line.report, 'utf8');
    const stderr = world.output.stderr.slice(stderrBefore);
    return { line, report, markdown, stderr };
  };

  const firstRun = await observeOnce();
  const pr21 = firstRun.report.deliveries.find((d) => d.delivery === '21');
  assert.ok(pr21);
  // 100,000 input at 3.75 USD max + 10,000 output at 15 USD per million = 0.525 USD.
  assert.equal(pr21.costByPart.worker?.valued, 1);
  assert.equal(Number(pr21.costByPart.worker?.maxUsd).toFixed(3), '0.525');
  // Pre-branch undecidable work at 09:30/09:40 still warns that early reading may be missing.
  assert.equal(pr21.coverage.gapEvents['attribution/missing_source'], 1);
  // Neither the 203 proven-foreign turns nor the 4 undecidable turns enter unattributed USD.
  assert.equal(firstRun.report.figures.unattributed.valued, 0);
  assert.equal(firstRun.report.figures.unattributed.maxUsd, null);
  assert.equal(firstRun.report.figures.undecidableSharedUsage, 4);
  assert.equal(firstRun.line.undecidableSharedUsage, 4);
  assert.ok(
    firstRun.report.gaps.some(
      (g) => g.id === 'shared_session_usage_undecidable' && g.records === 4,
    ),
  );
  assert.match(firstRun.markdown, /shared_session_usage_undecidable.*4/u);
  assert.match(firstRun.stderr, /4 responses from sessions used in other projects/u);

  // Only the 1 own usage entered the journal, never the 207 foreign/undecidable ones.
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const journal = await readJournal(
    fileDestination(streamLayout(store, { namespace: 'observation' }, 'operational')),
  );
  const agyUsages = journal.entries.filter(
    ({ event }) => event.source.adapter === 'antigravity-transcript' && event.kind === 'usage',
  );
  assert.equal(agyUsages.length, 1);

  // Second run hits session memory and keeps the exact same count without appending.
  const secondRun = await observeOnce();
  assert.equal(secondRun.line.reusedSessions, 1);
  assert.equal(secondRun.line.appended, 0);
  assert.equal(secondRun.report.figures.undecidableSharedUsage, 4);

  // UI excludes all foreign and undecidable turns from `unbound` and shows the single count.
  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), EXIT.passed);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const pageData = dataOf(html);
  assert.deepEqual(pageData.cost?.unbound, []);
  assert.equal(pageData.cost?.undecidableSharedUsage, 4);

  // When a later delivery lands in this project, previously undecidable turns (11:45, 11:50) bind to it.
  git(repository, null, 'reset', '--quiet', '--hard', 'refs/remotes/origin/main');
  commit(repository, '2030-01-02T11:40:00Z', 'second-base.txt', 'Prepare second');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const second = change('second', '2030-01-02T11:42:00Z', 'refs/remotes/origin/main');
  await markAgy(second, '11:55:00');
  squash(second, '2030-01-02T11:58:00Z', 22);
  const afterSecond = await observeOnce();
  const pr22 = afterSecond.report.deliveries.find((d) => d.delivery === '22');
  assert.equal(pr22?.costByPart.worker?.valued, 2);
  assert.equal(Number(pr22?.costByPart.worker?.maxUsd).toFixed(3), '1.050');
  assert.equal(afterSecond.report.figures.unattributed.valued, 0);
  assert.equal(afterSecond.report.figures.undecidableSharedUsage, 2);

  // Single-project counterpart: an Antigravity conversation marked only here keeps real unattributed USD.
  await markAgy(first, '10:31:00', localOnly);
  put(
    transcriptPath(localOnly),
    [step(0, '10:25:00', 100_000, 10_000), step(1, '12:10:00', 100_000, 10_000)]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );
  const withSingle = await observeOnce();
  assert.equal(withSingle.report.figures.unattributed.valued, 1);
  assert.equal(Number(withSingle.report.figures.unattributed.maxUsd).toFixed(3), '0.525');
  assert.equal(withSingle.report.figures.undecidableSharedUsage, 2);
});

test('multi-project Claude Code and Codex sessions follow the same rule as Antigravity', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const branch = change('both', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(branch, '2030-01-02T10:40:00Z', 31);

  const claudeId = '1f2e3d4c-0000-4000-8000-0000000000c1';
  const codexId = '01a2c3d4-0000-7000-8000-0000000000c2';
  const markEnv = (env: Record<string, string>, folder: string, at: string) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ...env },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );

  // Claude Code session: foreign at 08:30 (before 09:00 mark), own at 10:20 (PR #31), undecidable at 11:10.
  await markEnv({ CLAUDE_CODE_SESSION_ID: claudeId }, other, '09:00:00');
  await markEnv({ CLAUDE_CODE_SESSION_ID: claudeId }, branch, '10:30:00');
  sessionElsewhere(world, { '08:30': 4 * OUTPUT, '10:20': OUTPUT, '11:10': 2 * OUTPUT }, claudeId);

  // Codex session: foreign at 08:40 (before 09:00 mark), own at 10:22 (PR #31), undecidable at 11:15.
  await markEnv({ CODEX_THREAD_ID: codexId }, other, '09:00:00');
  await markEnv({ CODEX_THREAD_ID: codexId }, branch, '10:30:00');
  const [meta, ...rest] = readFileSync(
    new URL('../../telemetry/test/fixtures/codex-rollout-0.171.0.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  Object.assign(meta.payload, { id: codexId, session_id: codexId, cwd: world.root });
  const tokenLine = rest.find(
    (entry) =>
      entry.type === 'event_msg' &&
      entry.payload?.type === 'token_count' &&
      entry.payload?.info !== null,
  );
  const turnCtx = rest.find((entry) => entry.type === 'turn_context');
  turnCtx.payload.model = 'gpt-6.1-sol';
  const cumulative = (stepIndex: number, at: string) => ({
    ...structuredClone(tokenLine),
    timestamp: `2030-01-02T${at}Z`,
    payload: {
      ...structuredClone(tokenLine.payload),
      info: {
        ...structuredClone(tokenLine.payload.info),
        total_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: stepIndex * OUTPUT,
          reasoning_output_tokens: 0,
          total_tokens: stepIndex * OUTPUT,
        },
        last_token_usage: {
          input_tokens: 0,
          cached_input_tokens: 0,
          cache_write_input_tokens: 0,
          output_tokens: OUTPUT,
          reasoning_output_tokens: 0,
          total_tokens: OUTPUT,
        },
      },
    },
  });
  put(
    join(world.home, '.codex', 'sessions', `rollout-2030-01-02T08-00-00-${codexId}.jsonl`),
    [
      { ...meta, timestamp: '2030-01-02T08:00:00Z' },
      { ...turnCtx, timestamp: '2030-01-02T08:00:01Z' },
      cumulative(1, '08:40:00'),
      cumulative(2, '10:22:00'),
      cumulative(3, '11:15:00'),
    ]
      .map((entry) => JSON.stringify(entry))
      .join('\n') + '\n',
  );

  const { report } = await reported(t, world, repository);
  const pr31 = report.deliveries.find((d) => d.delivery === '31');
  assert.equal(pr31?.costByPart.worker?.valued, 2);
  // Claude 100k output at 0.50 USD/M (0.05) + Codex gpt-6.1-sol 100k output at 10 USD/M (1.00).
  assert.equal(Number(pr31?.costByPart.worker?.maxUsd).toFixed(2), (priceOf(1) + 1).toFixed(2));
  assert.equal(report.figures.unattributed.valued, 0);
  assert.equal(report.figures.unattributed.maxUsd, null);
  assert.equal(report.figures.undecidableSharedUsage, 2);
});

test('an existing 1.4.0 journal keeps every delivery cost to the cent while leaving shared foreign and undecidable turns out of unattributed cost', async (t) => {
  const { world, repository } = project(t, 'tests', false, true);
  git(repository, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  const { change, squash } = changes(world, repository);
  const other = join(world.root, 'other-project');
  mkdirSync(other);
  git(other, null, 'init', '--quiet', '--initial-branch=main');
  git(other, null, 'remote', 'add', 'origin', 'https://github.com/other-org/other-repo.git');
  commit(other, '2030-01-02T08:00:00Z', 'other.txt', 'Other project');

  commit(repository, '2030-01-02T10:00:00Z', 'base.txt', 'Move main');
  git(repository, null, 'update-ref', 'refs/remotes/origin/main', 'main');
  const first = change('first', '2030-01-02T10:10:00Z', 'refs/remotes/origin/main');
  squash(first, '2030-01-02T10:40:00Z', 41);
  const second = change('second', '2030-01-02T11:00:00Z', 'refs/remotes/origin/main');
  squash(second, '2030-01-02T11:40:00Z', 42);

  const shared = '0a1b2c3d-0000-4000-8000-0000000000d1';
  const markAgy = (folder: string, at: string) =>
    markCaller(
      {
        ...world.host,
        environment: { ...world.host.environment, ANTIGRAVITY_CONVERSATION_ID: shared },
        now: () => new Date(`2030-01-02T${at}Z`),
      },
      ['qa', '--repository', folder],
    );
  await markAgy(first, '10:30:00');
  await markAgy(second, '11:30:00');

  const step = (index: number, at: string, input: number, output: number) => ({
    step_index: index,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: `2030-01-02T${at}Z`,
    model: 'gemini-4-neon-high',
    input_tokens: input,
    cache_read_tokens: 0,
    output_tokens: output,
  });
  const initialSteps = [
    // 50 foreign turns before 09:00 (still stored in the pre-upgrade 1.4.0 journal)
    ...Array.from({ length: 50 }, (_, i) =>
      step(i, `08:${String(i).padStart(2, '0')}:00`, 200_000, 20_000),
    ),
    // 2 undecidable turns before branch start (10:00)
    step(50, '09:30:00', 100_000, 10_000),
    step(51, '09:45:00', 100_000, 10_000),
    // Delivery 41 own work
    step(52, '10:20:00', 100_000, 10_000),
    // Delivery 42 own work
    step(53, '11:20:00', 200_000, 20_000),
    // 1 undecidable turn after last mark
    step(54, '12:10:00', 100_000, 10_000),
  ];
  const transcript = join(
    world.home,
    '.gemini',
    'antigravity',
    'brain',
    shared,
    '.system_generated',
    'logs',
    'transcript.jsonl',
  );
  put(transcript, initialSteps.map((s) => JSON.stringify(s)).join('\n') + '\n');

  // Step 1: Collect before any foreign mark exists -> writes ALL 55 turns into journal segments (1.4.0 state).
  const before = await reported(t, world, repository);
  assert.equal(before.report.figures.unattributed.valued, 53);
  const [place] = readdirSync(join(placesOf(world.home).state, 'observation'));
  const store = join(placesOf(world.home).state, 'observation', place!);
  const journalDir = join(store, '.temrax', 'observation', 'operational', 'journal');
  const snapshotSegments = () =>
    new Map(
      readdirSync(journalDir)
        .filter((name) => name.endsWith('.jsonl'))
        .sort()
        .map((name) => [name, readFileSync(join(journalDir, name), 'utf8')] as const),
    );
  const segments140 = snapshotSegments();
  const lines140 = [...segments140.values()].flatMap((text) => text.trim().split('\n'));
  // Baseline 1.4.0 analysis on this exact journal (no sharedSessions option):
  const baseDeliveries = before.report.deliveries.map((d) => ({
    delivery: d.delivery,
    merges: [],
  }));
  const analysis140 = analyze({
    journalLines: lines140,
    attribution: attributeUsage(lines140),
    deliveries: baseDeliveries,
    predicate: defaultPredicate,
    catalog: bundledCatalog,
    expectedSources: [],
  });
  const cost140 = new Map(
    before.report.deliveries.map((d) => [d.delivery, [d.cost.minUsd, d.cost.maxUsd] as const]),
  );
  assert.ok(Number(analysis140.unattributed.maxNano ?? 0n) > 0);

  // Step 2: Now the foreign mark at 09:00 proves this conversation worked in another project.
  await markAgy(other, '09:00:00');
  const upgraded = await reported(t, world, repository);
  // Existing 1.4.0 journal segments are never rewritten.
  const segmentsAfterUpgrade = snapshotSegments();
  for (const [name, content] of segments140) assert.equal(segmentsAfterUpgrade.get(name), content);
  // Every delivery keeps its exact cost to the cent.
  for (const delivery of upgraded.report.deliveries) {
    assert.deepEqual([delivery.cost.minUsd, delivery.cost.maxUsd], cost140.get(delivery.delivery));
  }
  assert.equal(upgraded.report.figures.unattributed.valued, 0);
  assert.equal(upgraded.report.figures.unattributed.maxUsd, null);
  // Deduplicated against the transcript on disk: 3 undecidable turns (09:30, 09:45, 12:10), not 6.
  assert.equal(upgraded.report.figures.undecidableSharedUsage, 3);

  // Step 3: Appending 1 new undecidable turn to the transcript raises the count to 4 without storing it.
  put(
    transcript,
    [...initialSteps, step(55, '12:20:00', 100_000, 10_000)]
      .map((s) => JSON.stringify(s))
      .join('\n') + '\n',
  );
  const afterNewTurn = await reported(t, world, repository);
  assert.deepEqual(snapshotSegments(), segmentsAfterUpgrade);
  assert.equal(afterNewTurn.report.figures.unattributed.valued, 0);
  assert.equal(afterNewTurn.report.figures.undecidableSharedUsage, 4);

  assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), EXIT.passed);
  const html = readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8');
  const pageData = dataOf(html);
  assert.deepEqual(pageData.cost?.unbound, []);
  assert.equal(pageData.cost?.undecidableSharedUsage, 4);
});
