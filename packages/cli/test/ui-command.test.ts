// `temrax ui` always comes about, with or without a browser, and holds no private value. Every name and
// value is invented.
import assert from 'node:assert/strict';
import { execFileSync, spawn, ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { Server, Socket } from 'node:net';
import { basename, delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acquireLock,
  createInbox,
  observerProgram,
  type ObservationReport,
} from '@temrax/observer';
import { observationDefaults } from '@temrax/core/observation';
import { canaries } from '../../observer/test/support/canaries.ts';
import { intervention } from '../../observer/test/support/world.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { excludedPrograms } from '../../core/test/support/excluded-programs.ts';
import { inspect } from '../../supervisor/test/support/work-root.ts';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { tooOldToRead } from '../src/observe-git.ts';
import { placesOf } from '../src/places.ts';
import { browserFor, showPage, whereToOpen } from '../src/ui/browser.ts';
import { renderPage } from '../src/ui/page.ts';
import { git, MAIN, observed, PATTERN, PROMPT_CANARY, SESSION_CANARY } from './support/observed.ts';
import { assertSameFigures, dataOf } from './support/page.ts';
import { store } from './support/timing-pull.ts';
import { CONFIG, makeWorld, type World } from './support/world.ts';

const lastLine = (world: World) => JSON.parse(world.lines.at(-1)!);
const pageOf = (world: World) => readFileSync(String(lastLine(world).page), 'utf8');

/** Types `temrax ui` in a folder. */
async function typed(t: TestContext, host: Host, folder: string, ...args: string[]) {
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(folder);
  const exit = await run(['ui', ...args], host);
  process.chdir(before);
  return exit;
}

/** A project that is not set up. Its page is the cheapest one, since nothing is collected. */
function fresh(world: World, ...names: string[]): string {
  const folder = join(world.root, ...names);
  mkdirSync(folder, { recursive: true });
  git(folder, null, 'init', '--quiet', '--initial-branch=main');
  return folder;
}

const LISTED = 'list,search,read,file_inherit,directory_inherit';
/** Who beside the user has any right to one of these places, by the operating system's own answer. */
function othersWithRights(places: readonly string[]): string[] {
  if (process.platform === 'darwin') {
    const listed = execFileSync('/bin/ls', ['-lde', ...places], { encoding: 'utf8' });
    if (/^\s*0: /mu.test(listed)) return ['a list of further rights'];
  }
  if (process.platform !== 'win32')
    return places.filter((place) => (statSync(place).mode & 0o077) !== 0);
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [System.Security.Principal.SecurityIdentifier]',
    '$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User',
    "foreach ($place in $env:TEST_PLACES -split '\\|') {",
    '  $rules = (Get-Item -LiteralPath $place).GetAccessControl().GetAccessRules($true, $true, $sid)',
    '  if (-not $rules.Count) { "none $place" }',
    '  $rules | Where-Object { $_.IdentityReference -ne $me } | ForEach-Object { "$($_.IdentityReference) $place" }',
    '}',
  ].join('\n');
  const shell = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const answer = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...{ encoding: 'utf8', windowsHide: true },
    env: { ...process.env, TEST_PLACES: places.join('|') },
  });
  return answer.split('\r\n').filter(Boolean);
}

const SOURCES = (project: ReturnType<typeof observed>) => [
  ...['--repository', project.repository, '--root', project.store],
  ...['--main', MAIN, '--delivery-pattern', PATTERN],
];

test('one call collects once and shows what the report says, without a network', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  // The project got a reviewer after its change had landed.
  writeFileSync(join(project.repository, 'temrax.config.json'), JSON.stringify(CONFIG));
  const commit = ['commit', '--quiet', '--no-gpg-sign', '-am', 'Add a reviewer'];
  git(project.repository, '2030-01-04T00:00:00Z', ...commit);
  const inbox = createInbox({ root: project.store, settings: observationDefaults });
  for (const canary of Object.values(canaries))
    inbox.emit(intervention({ note: `see ${canary}`, session: canary }));

  const network = [
    t.mock.method(Server.prototype, 'listen'),
    t.mock.method(Socket.prototype, 'connect'),
    t.mock.method(globalThis, 'fetch'),
  ];
  let asked = 0;
  const shown: string[] = [];
  const host: Host = {
    ...world.host,
    // A host that collects from GitHub with every `temrax observe`.
    environment: {
      ...world.host.environment,
      TEMRAX_OBS_OBSERVATION_GITHUB_REPOSITORY: 'toy-org/toy-repo',
    },
    github: () => {
      asked += 1;
      throw new Error('The page asks no service.');
    },
    showPage: async (file) => shown.push(file, readFileSync(file, 'utf8')) > 0,
  };
  const state = () => [
    world.listing(project.repository),
    git(project.repository, null, 'for-each-ref'),
  ];
  const before = state();
  assert.equal(await run(['ui', ...SOURCES(project)], host), EXIT.passed);
  assert.deepEqual(state(), before);
  assert.equal(world.lines.length, 1);
  const { page, ...line } = lastLine(world);
  assert.deepEqual(line, {
    ...{ command: 'ui', exit: 0, opened: true },
    ...{ journal: 'collected', code: null },
  });
  assert.equal(dirname(page), join(placesOf(world.home).state, 'ui'));
  const html = readFileSync(page, 'utf8');
  // The browser started once, and the file was whole by then.
  assert.deepEqual(shown, [page, html]);
  assert.equal(html, renderPage(dataOf(html)));
  const reports = join(project.store, '.temrax', 'observation', 'operational', 'reports');
  assert.equal(readdirSync(reports).filter((name) => name.endsWith('.json')).length, 1);
  assert.deepEqual([asked, ...network.map((method) => method.mock.callCount())], [0, 0, 0, 0]);

  // The report over the same journal has the same outcomes.
  const args = ['observe', ...SOURCES(project)];
  assert.equal(await run(args, world.host), EXIT.passed);
  const observedLine = lastLine(world);
  assert.equal(observedLine.appended, 0);
  const report: ObservationReport = JSON.parse(readFileSync(observedLine.reportJson, 'utf8'));
  const { outcomes } = dataOf(html).cost!;
  const usd = (nano: string | null) => (nano === null ? null : Number(nano) / 1e9);
  assert.deepEqual(
    outcomes.map(({ id, state, cost }) => [
      ...[id, state === 'verified', cost.valued, cost.gaps],
      ...[usd(cost.min), usd(cost.max)],
    ]),
    report.deliveries.map(({ delivery, state, cost }) => [
      ...[delivery, state === 'checked', cost.valued, cost.gaps],
      ...[cost.minUsd, cost.maxUsd].map((amount) => (amount === null ? null : Number(amount))),
    ]),
  );
  assertSameFigures(html, report);
  const landed = outcomes.find(({ id }) => id === 'TOY.1')!;
  assert.ok(landed.cost.valued > 0);
  // A role that the project did not have yet is no missing record.
  assert.deepEqual(landed.notYet, ['reviewer']);

  // The same host makes `temrax observe` ask GitHub.
  await run(args, host);
  assert.ok(asked > 0);
  // A GitHub CLI without the question it is for is a mistake, whatever the host names.
  assert.equal(await run(['ui', ...SOURCES(project), '--gh', testGit], host), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'invalid_option');

  const own = [
    PROMPT_CANARY,
    SESSION_CANARY,
    project.worktree,
    world.root,
    'toy/one',
    'Toy Author',
  ];
  for (const canary of [...own, 'toy@example.invalid', 'canary-person', ...Object.values(canaries)])
    for (const form of [canary, JSON.stringify(canary).slice(1, -1), canary.replaceAll('\\', '/')])
      assert.ok(!html.includes(form), canary);
});

test('a collection that fails leaves the journal on the page with the time of the last one', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  const show = async (at: string) => {
    const host = { ...world.host, now: () => new Date(at) };
    assert.equal(await run(['ui', ...SOURCES(project)], host), EXIT.passed);
    const html = pageOf(world);
    assert.ok(!html.includes(JSON.stringify(world.root).slice(1, -1)));
    const { journal, cost } = dataOf(html);
    assert.deepEqual(
      [lastLine(world).journal, lastLine(world).code],
      [journal.state, journal.code],
    );
    return { journal, outcomes: cost?.outcomes, at: dataOf(html).collectedAt };
  };
  const saved = '2030-02-01T00:00:00.000Z';
  const later = '2030-02-01T01:00:00.000Z';
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(saved) });
  const good = await show(saved);
  t.mock.timers.setTime(Date.parse(later));
  assert.equal(await run(['observe', ...SOURCES(project)], world.host), EXIT.passed);
  const { collectedAt } = lastLine(world).staleness;
  assert.deepEqual([good.journal.state, good.outcomes?.length], ['collected', 1]);

  const stream = join(project.store, '.temrax', 'observation', 'operational');
  const held = acquireLock(stream, { retired: join(stream, 'retired-locks') });
  assert.ok(held.status === 'acquired');
  const busy = await show('2030-02-02T00:00:00.000Z').finally(() => held.lease.release());
  assert.deepEqual([busy.journal.state, busy.journal.code], ['stored', 'busy']);
  // The failed call wrote a report, too, and is not the last collection.
  assert.equal(good.at, saved);
  assert.equal(collectedAt, later);
  assert.equal(busy.journal.lastCollection, saved);
  assert.equal(busy.at, saved);
  assert.deepEqual(busy.outcomes, good.outcomes);

  // The report cannot be written, which ends the collection with an error of the system.
  const reports = join(stream, 'reports');
  renameSync(reports, `${reports}-aside`);
  writeFileSync(reports, 'A file in place of the folder');
  const broken = await show('2030-02-03T00:00:00.000Z');
  assert.equal(broken.journal.state, 'stored');
  assert.ok(broken.journal.code);
  assert.match(broken.journal.message!, /folder|directory/u);
  assert.ok(world.output.stderr.includes(broken.journal.message!));
  assert.deepEqual(broken.outcomes, good.outcomes);
  rmSync(reports);
  renameSync(`${reports}-aside`, reports);
  assert.equal((await show('2030-02-04T00:00:00.000Z')).journal.state, 'collected');
});

test('each start of a project gets its page, and a folder without a project is refused', async (t) => {
  const world = makeWorld(t);
  rmSync(join(world.home, '.temrax'), { recursive: true, force: true });
  assert.equal(await typed(t, world.host, world.root), EXIT.refused);
  assert.equal(lastLine(world).refusal, 'missing_option');
  assert.ok(!existsSync(join(world.home, '.temrax')));

  const folder = fresh(world, 'fresh');
  const show = async () => {
    assert.equal(await typed(t, world.host, folder), EXIT.passed);
    assert.ok(!pageOf(world).includes(JSON.stringify(world.root).slice(1, -1)));
    const { journal, cost } = dataOf(pageOf(world));
    return [journal.state, journal.code, cost?.outcomes.length ?? null];
  };
  const main = 'refs/remotes/origin/main';
  // A wrong option is refused as in a project that is set up, and starts no browser.
  const empty = join(world.root, 'empty');
  mkdirSync(empty);
  // Only Windows starts it without the end of its name.
  writeFileSync(join(world.root, 'gh.exe'), '');
  const missing = join(world.root, 'missing');
  const wrong = async (...more: (readonly [refusal: string, ...args: string[]])[]) => {
    const pages = join(placesOf(world.home).state, 'ui');
    const before = readFileSync(join(pages, readdirSync(pages)[0]!), 'utf8');
    const showPage = async () => assert.fail('a browser started');
    for (const [refusal, ...args] of [
      ['invalid_option', '--stream', 'bogus'],
      ['invalid_option', '--delivery-pattern', '('],
      ['invalid_option', '--expect', 'No Adapter'],
      ['invalid_option', '--record-repository', 'no name'],
      ['invalid_option', '--claude-projects', 'relative'],
      ['invalid_option', '--git', 'relative'],
      ['invalid_option', '--main', 'main'],
      ['source_missing', '--git', missing],
      ['source_missing', '--git', process.execPath],
      ['source_missing', '--vcs', 'github', '--gh', missing],
      ['invalid_option', '--queue-runs', empty],
      ...(process.platform === 'win32'
        ? []
        : ([['source_missing', '--vcs', 'github', '--gh', join(world.root, 'gh')]] as const)),
      ['source_missing', '--root', missing],
      ['source_missing', '--router-results', missing],
      ['source_missing', '--codex-home', missing],
      ['source_missing', '--antigravity-conversation', missing],
      ['source_missing', '--main', 'refs/heads/missing'],
      ['source_missing', '--config-dir', empty],
      ...more,
    ] as const) {
      const exit = await typed(t, { ...world.host, showPage }, folder, ...args);
      assert.deepEqual([exit, lastLine(world).refusal], [EXIT.refused, refusal], args.join(' '));
    }
    assert.deepEqual(readdirSync(pages).length, 1);
    assert.equal(readFileSync(join(pages, readdirSync(pages)[0]!), 'utf8'), before);
    const right = ['--stream', 'evaluation', '--git', testGit.replace(/\.exe$/iu, '')];
    assert.equal(await typed(t, world.host, folder, ...right), EXIT.passed);
  };
  const land = (config: string | null, at: string) => {
    writeFileSync(join(folder, 'README.md'), at);
    if (config !== null) writeFileSync(join(folder, 'temrax.config.json'), config);
    git(folder, null, 'add', '--all');
    git(folder, at, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Old change (#1)');
    git(folder, null, 'update-ref', main, 'HEAD');
  };
  // This is the first command on the computer, and later ones refuse a state that others can write.
  assert.deepEqual((await show())[0], 'not_set_up');
  const { owned, shared } = inspect(placesOf(world.home).state);
  assert.deepEqual([owned, shared], [true, false]);
  await wrong();
  // The host names the repository whose records count, so this option has what it needs.
  const environment = {
    ...world.host.environment,
    TEMRAX_OBS_OBSERVATION_RECORD_REPOSITORY: 'toy-org/toy-repo',
  };
  assert.equal(
    await typed(t, { ...world.host, environment }, folder, '--queue-runs', empty),
    EXIT.passed,
  );
  land(null, '2030-01-01T00:00:00Z');
  assert.deepEqual((await show())[0], 'not_set_up');
  await wrong();
  // A damaged configuration is not a missing one.
  land('{"schemaVersion":12}\n', '2030-01-01T01:00:00Z');
  assert.deepEqual(await show(), ['unreadable', 'config_refused', null]);
  await wrong();
  // Set up in a project with a history: its earlier changes are no outcomes of Temrax.
  land('{"schemaVersion":2}\n', '2030-01-01T02:00:00Z');
  assert.deepEqual(await show(), ['collected', null, 0]);
  await wrong(
    ['invalid_option', '--config-dir', folder, '--git', 'relative'],
    ['source_missing', '--config-dir', folder, '--main', 'refs/heads/missing'],
  );
});

// Keep a real Git available through a directory alias, but hide the usual installation places.
function pathOnly(t: TestContext, root: string) {
  const native = realpathSync.native;
  const hidden = t.mock.method(realpathSync, 'native', (file: string, ...args: unknown[]) => {
    if (typeof file === 'string' && !file.startsWith(root) && /[/\\](git|gh)(\.exe)?$/iu.test(file))
      throw new Error('no standard installation');
    return Reflect.apply(native, realpathSync, [file, ...args]);
  });
  const saved = new Map(
    ['PATH', 'NoDefaultCurrentDirectoryInExePath'].map((key) => [key, process.env[key]]),
  );
  const restore = () => {
    hidden.mock.restore();
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(restore);
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  process.env.PATH = '';
  return restore;
}

test('the observer prefers the installed Git to another search path entry', (t) => {
  const usual =
    process.platform === 'win32'
      ? ['ucrt64\\bin', 'mingw64\\bin', 'cmd'].map((folder) =>
          join('C:\\Program Files\\Git', folder, 'git.exe'),
        )
      : ['/usr/bin/git'];
  const installed = usual.find((file) => existsSync(file));
  if (!installed) return t.skip('no standard Git');
  const world = makeWorld(t);
  const folder = fresh(world, 'project');
  const outside = join(world.root, 'outside');
  symlinkSync(dirname(testGit), outside, 'junction');
  const saved = process.env.PATH;
  try {
    process.env.PATH = outside;
    assert.equal(observerProgram(folder, 'git'), installed);
  } finally {
    if (saved === undefined) delete process.env.PATH;
    else process.env.PATH = saved;
  }
});

test('observe and ui select Git outside the checkout from absolute PATH entries', async (t) => {
  const world = makeWorld(t);
  const folder = fresh(world, 'project');
  writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(folder, null, 'add', '--all');
  git(folder, '2030-01-01T00:00:00Z', 'commit', '-qm', 'Set up');
  git(folder, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  // The records of a store are read in one go, by a call of its own.
  store(folder, 'decisions', ['{}\n']);
  const tools = join(world.root, 'tools');
  symlinkSync(dirname(testGit), tools, 'junction');
  const windows = process.platform === 'win32';
  const gitName = windows ? 'git.exe' : 'git';
  const ghName = windows ? 'gh.exe' : 'gh';
  const excluded = excludedPrograms(folder, [gitName, ghName]);
  pathOnly(t, world.root);
  process.env.PATH = excluded.entries.join(delimiter);
  assert.equal(observerProgram(folder, 'git'), undefined);
  assert.equal(observerProgram(folder, 'gh'), undefined);
  assert.equal(
    await run(['observe', '--repository', folder, '--main', MAIN], world.host),
    EXIT.refused,
  );
  assert.equal(lastLine(world).refusal, 'repository_unreadable');
  assert.equal(await typed(t, world.host, folder), EXIT.passed);
  assert.equal(dataOf(pageOf(world)).journal.code, 'repository_unreadable');
  const external = join(world.root, 'external');
  mkdirSync(external);
  const gh = join(external, ghName);
  copyFileSync(join(folder, ghName), gh);
  process.env.PATH += delimiter + external;
  if (!windows) {
    chmodSync(gh, 0o644);
    assert.equal(observerProgram(folder, 'gh'), undefined);
    chmodSync(gh, 0o755);
  }
  assert.equal(observerProgram(folder, 'gh'), gh);
  process.env.PATH += delimiter + tools;
  assert.equal(observerProgram(folder, 'git'), join(tools, gitName));
  const starts = channel('child_process');
  const children: ChildProcess[] = [];
  const capture = (event: unknown) => children.push((event as { process: ChildProcess }).process);
  starts.subscribe(capture);
  t.after(() => {
    starts.unsubscribe(capture);
  });
  assert.equal(await typed(t, world.host, folder), EXIT.passed);
  assert.equal(lastLine(world).journal, 'collected');
  assert.equal(await typed(t, world.host, folder, '--config-dir', folder), EXIT.passed);
  assert.equal(lastLine(world).journal, 'collected');
  assert.equal(
    await run(['observe', '--repository', folder, '--main', MAIN], world.host),
    EXIT.passed,
  );
  excluded.untouched();
  const programs = children.map((child) => child.spawnfile);
  assert.ok(programs.includes(join(tools, gitName)));
  for (const program of programs) {
    assert.doesNotMatch(program, /^(git|gh)(\.exe)?$/iu);
    assert.notEqual(dirname(program), folder);
  }
});

test('only a Git that cannot list worktrees field by field is too old to read a project', () => {
  const old = ['2.17.1', '2.34.1', '2.35.8', '1.9.5'];
  assert.deepEqual(
    old.map((version) => tooOldToRead(`git version ${version}\n`)),
    old,
  );
  assert.equal(tooOldToRead('git version 2.35.2.windows.1\n'), '2.35.2.windows.1');
  for (const version of ['2.36.0', '2.39.5', '2.50.1 (Apple Git-155)', '3.0.0'])
    assert.equal(tooOldToRead(`git version ${version}\n`), null, version);
  assert.equal(tooOldToRead('no version at all'), null);
});

// A script can stand in for Git on POSIX only.
test(
  'observe and ui name a Git that is too old, and no version when it is not the cause',
  { skip: process.platform === 'win32' },
  async (t) => {
    const world = makeWorld(t);
    const folder = fresh(world, 'project');
    writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":2}\n');
    git(folder, null, 'add', '--all');
    git(folder, '2030-01-01T00:00:00Z', 'commit', '-qm', 'Set up');
    git(folder, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const tools = join(world.root, 'old-tools');
    mkdirSync(tools);
    const program = join(tools, 'git');
    // As Git before 2.36: it does everything but "worktree list -z".
    const standIn = (version: string) =>
      writeFileSync(
        program,
        `#!/bin/sh\ncase " $* " in\n*" --version "*) echo "git version ${version}"; exit 0;;\n*" worktree list "*) exit 129;;\nesac\nexec "${testGit}" "$@"\n`,
        { mode: 0o755 },
      );
    pathOnly(t, world.root);
    process.env.PATH = tools;
    const unread = 'Git could not read the project folder.';
    const line = 'Git could not read the repository or its main line.';
    const cure = ` Temrax needs Git 2.38 or newer; this is 2.34.1 (${program}).`;
    const observe = async (...more: string[]) => {
      const args = ['observe', '--repository', folder, '--main', MAIN, ...more];
      assert.equal(await run(args, world.host), EXIT.refused);
      const { refusal, message } = lastLine(world);
      assert.equal(refusal, 'repository_unreadable');
      return message;
    };
    const observations = join(world.root, 'observations');
    mkdirSync(observations, { mode: 0o700 });
    const root = ['--root', observations];
    standIn('2.34.1');
    assert.equal(await observe(), unread + cure);
    assert.equal(await observe(...root), line + cure);
    assert.equal(await typed(t, world.host, folder), EXIT.passed);
    assert.equal(dataOf(pageOf(world)).journal.message, unread + cure);
    standIn('2.50.1');
    assert.equal(await observe(), unread);
    assert.equal(await observe(...root), line);
  },
);

test('what keeps Temrax from reading a project is named on its page, and a wrong option still refused', async (t) => {
  const world = makeWorld(t);
  const folder = fresh(world, 'fresh');
  const missing = join(world.root, 'missing');
  const show = async (host: Partial<Host>, code: string) => {
    assert.equal(await typed(t, { ...world.host, ...host }, folder), EXIT.passed);
    const { journal, cost } = dataOf(pageOf(world));
    assert.deepEqual([journal.state, journal.code, cost], ['unreadable', code, null]);
    if (code === 'repository_unreadable')
      assert.equal(journal.message, 'Git could not read the project folder.');
    assert.ok(journal.message);
    if (code === 'failed') {
      assert.match(journal.message, /folder|directory/u);
      assert.match(journal.message, /run temrax ui again/u);
      assert.ok(world.output.stderr.includes(journal.message));
    }
    for (const wrong of [
      ['--stream', 'bogus'],
      ['--root', missing],
    ])
      assert.equal(await typed(t, { ...world.host, ...host }, folder, ...wrong), EXIT.refused);
  };
  writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":2}\n');
  git(folder, null, 'add', '--all');
  git(folder, '2030-01-01T00:00:00Z', 'commit', '--quiet', '--no-gpg-sign', '-m', 'Set up');
  git(folder, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  // The host names a folder that is gone. The call named nothing.
  const environment = {
    ...world.host.environment,
    TEMRAX_OBS_OBSERVATION_ROUTER_RESULTS: missing,
  };
  await show({ environment }, 'source_missing');
  const records = (name: string) => ({
    ...world.host.environment,
    TEMRAX_OBS_OBSERVATION_RECORD_REPOSITORY: name,
  });
  for (const name of ['', 'no name']) await show({ environment: records(name) }, 'invalid_option');
  git(folder, null, 'remote', 'add', 'origin', 'https://github.com/toy-org/toy-repo.git');
  // No installation at a usual place or on PATH for the independent journal readers.
  const restore = pathOnly(t, world.root);
  await show({}, 'repository_unreadable');
  for (const right of [[], ['--queue-runs', world.root], ['--main', MAIN]]) {
    assert.equal(await typed(t, world.host, folder, '--git', testGit, ...right), EXIT.passed);
    assert.equal(lastLine(world).code, 'repository_unreadable');
  }
  const absent = ['--git', testGit, '--main', 'refs/heads/missing'];
  assert.equal(await typed(t, world.host, folder, ...absent), EXIT.refused);
  restore();
  // The main folder was moved, so Git cannot read its worktree any more. It keeps its page.
  await show({ environment }, 'source_missing');
  const page = (await typed(t, world.host, folder), lastLine(world).page);
  const original = readFileSync(page);
  const worktree = join(world.root, 'secret-branch');
  git(folder, null, 'worktree', 'add', '--quiet', worktree);
  renameSync(folder, `${folder}-moved`);
  assert.equal(await typed(t, world.host, worktree), EXIT.passed);
  const { journal, code, page: shown } = lastLine(world);
  assert.deepEqual(
    [journal, code, shown],
    ['unreadable', 'repository_unreadable', page.replace(/\.html$/u, '.status.html')],
  );
  assert.ok(original.equals(readFileSync(page)));
  assert.equal(dataOf(pageOf(world)).journal.message, 'Git could not read the project folder.');
  assert.ok(!pageOf(world).includes('secret-branch'));
  assert.equal(await typed(t, world.host, worktree, '--stream', 'bogus'), EXIT.refused);
  renameSync(`${folder}-moved`, folder);
  // The next cases start without a saved page. The move above no longer removes it.
  unlinkSync(page);
  // The place of the records cannot be made.
  const place = join(placesOf(world.home).state, 'observation');
  rmSync(place, { recursive: true, force: true });
  writeFileSync(place, 'A file in place of the folder');
  await show({}, 'failed');
  rmSync(place);
  // Somebody keeps the home folder itself in Git. The records would lie in that checkout.
  git(world.home, null, 'init', '--quiet');
  await show({}, 'root_inside_checkout');
});

test('the command names the file, with or without a browser', async (t) => {
  const world = makeWorld(t);
  const folder = fresh(world, 'fresh');
  for (const [args, browser, starts] of [
    [['--no-open'], true, 0],
    [[], false, 1],
    [[], true, 1],
  ] as const) {
    let started = 0;
    const showPage = async () => ++started > 0 && browser;
    world.output.stderr = '';
    const before = world.lines.length;
    assert.equal(await typed(t, { ...world.host, showPage }, folder, ...args), EXIT.passed);
    assert.equal(world.lines.length, before + 1);
    const { page, opened } = lastLine(world);
    assert.deepEqual([started, opened], [starts, starts === 1 && browser]);
    assert.ok(existsSync(page));
    // A browser that was started may show nothing, so the user learns the place then too.
    assert.ok(world.output.stderr.includes(page));
    const first =
      'No saved page for this version yet. This can take a while once, later pages open at once.';
    const result = opened
      ? `Opened in your browser. If you do not see the page, open this file: ${page}`
      : `Open this file in your browser: ${page}`;
    if (starts) assert.ok(world.output.stderr.startsWith(first + '\n'));
    assert.ok(world.output.stderr.endsWith(result + '\n'));
  }
});

test('a journal in Git is collected there, and GitHub only says whose it is', async (t) => {
  const observation = { predicate: 'default', destination: 'git-ref' };
  const evidence = { date: '2026-01-01', evidence: 'check', decision: 'decision' };
  const team = {
    ...{ schemaVersion: 7, operation: { mode: 'team' }, observation },
    delivery: { stages: [{ component: 'queue-gate', stage: 'required', ...evidence }] },
    mergeGovernance: { approvers: ['toy-owner'] },
  };
  for (const [config, args, questions, journal] of [
    [{ schemaVersion: 2, observation }, [], 0, 'journal'],
    [team, ['--vcs', 'github', '--gh', testGit], 1, 'private/person-toy-member/journal'],
  ] as const) {
    const world = makeWorld(t);
    const project = observed(world, config);
    const asked: string[] = [];
    const github = (program: string) => ({
      run: async (fields: readonly string[]) => {
        asked.push([program, ...fields].join(' '));
        const answer = { data: { viewer: { login: 'toy-member' } } };
        return { exit: 0, stdout: Buffer.from(JSON.stringify(answer)) };
      },
    });
    const before = project.files(project.repository);
    const call = ['ui', ...SOURCES(project), ...args];
    assert.equal(await run(call, { ...world.host, github }), EXIT.passed, world.lines.at(-1));
    assert.deepEqual([lastLine(world).journal, lastLine(world).code], ['collected', null]);
    assert.deepEqual(
      dataOf(pageOf(world)).cost?.outcomes.map(({ id, cost }) => [id, cost.valued > 0]),
      [['TOY.1', true]],
    );
    assert.ok(!pageOf(world).includes('toy-member'));
    assert.deepEqual(project.files(project.repository), before);
    const ref = `refs/temrax/observation/operational/${journal}:entries.jsonl`;
    assert.ok(git(project.repository, null, 'show', ref).includes('"claude-transcript"'));
    assert.equal(asked.length > 0, questions > 0);
    for (const question of asked)
      assert.ok(question.startsWith(testGit) && question.endsWith('query { viewer { login } }'));
  }
});

test('the page is private, replaced in one step and never shared by two projects', async (t) => {
  const world = makeWorld(t);
  const first = fresh(world, 'a', 'project');
  const show = async (folder: string, day: number) => {
    const now = () => new Date(`2030-02-0${day}T00:00:00Z`);
    assert.equal(await typed(t, { ...world.host, now }, folder), EXIT.passed);
    return String(lastLine(world).page);
  };
  // A first call on this computer, by a user whose new files everybody may read and change.
  rmSync(join(world.home, '.temrax'), { recursive: true, force: true });
  const umask = process.umask(0);
  const page = await show(first, 1).finally(() => process.umask(umask));
  assert.deepEqual(othersWithRights([dirname(page), page]), []);
  // Somebody opened the folder to everybody since. The next page is private again, and so is the old one.
  const open = (place: string) =>
    process.platform === 'darwin'
      ? execFileSync('/bin/chmod', ['+a', `everyone allow ${LISTED}`, place])
      : process.platform === 'win32'
        ? execFileSync(join(process.env.SystemRoot!, 'System32', 'icacls.exe'), [
            ...[place, '/inheritance:e', '/grant', '*S-1-1-0:(OI)(CI)F', '*S-1-5-11:(OI)(CI)R'],
          ])
        : chmodSync(place, 0o777);
  open(dirname(page));
  assert.notDeepEqual(othersWithRights([dirname(page), page]), []);
  assert.equal(await show(first, 1), page);
  assert.deepEqual(othersWithRights([dirname(page), page]), []);
  // A reader that opened the first page still holds all of it.
  const reader = join(world.root, 'reader.html');
  linkSync(page, reader);
  const text = readFileSync(page, 'utf8');
  assert.equal(await show(first, 2), page);
  assert.equal(readFileSync(reader, 'utf8'), text);
  assert.equal(dataOf(readFileSync(page, 'utf8')).generatedAt, '2030-02-02T00:00:00.000Z');
  assert.equal(readdirSync(dirname(page)).length, 1);

  const own = readFileSync(page, 'utf8');
  const other = await show(fresh(world, 'b', 'project'), 3);
  assert.notEqual(other, page);
  assert.equal(readFileSync(page, 'utf8'), own);
  git(first, null, 'commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Start');
  const worktree = join(world.root, 'worktree');
  git(first, null, 'worktree', 'add', '--quiet', worktree);
  mkdirSync(join(worktree, 'docs'));
  assert.equal(await show(join(worktree, 'docs'), 4), page);
  assert.equal(dataOf(readFileSync(page, 'utf8')).project.name, 'project');

  // A link in place of the folder, or of the one above it, is refused. Nothing is written behind it.
  const { state } = placesOf(world.home);
  const target = join(world.root, 'target');
  mkdirSync(target);
  for (const place of [join(state, 'ui'), state]) {
    renameSync(place, `${place}-aside`);
    symlinkSync(target, place, 'junction');
    assert.equal(await typed(t, world.host, first), EXIT.refused);
    assert.equal(lastLine(world).refusal, 'source_refused');
    assert.deepEqual(readdirSync(target), []);
    unlinkSync(place);
    renameSync(`${place}-aside`, place);
  }
  assert.equal(await show(first, 5), page);
});

test('a browser is started only where the user can see it, and no shell reads the path', (t) => {
  const world = makeWorld(t);
  const awkward = "a b&c%PATH%#'d;e^$(x)";
  const posix = `/toy/${awkward}/x.html`;
  const windows = `D:\\toy\\${awkward}\\x.html`;
  const share = `\\\\wsl.localhost\\Toy${posix.replaceAll('/', '\\')}`;
  const system = { SystemRoot: 'C:\\Windows' };
  const tools = join(world.root, 'desktop');
  const project = join(world.root, 'project');
  const names = ['xdg-open', 'tasklist.exe', 'explorer.exe'];
  const excluded = excludedPrograms(project, names);
  mkdirSync(tools);
  for (const name of names) writeFileSync(join(tools, name), '', { mode: 0o755 });
  const PATH = [...excluded.entries, tools].join(delimiter);
  const wsl = { WSL_DISTRO_NAME: 'Toy', WSL_INTEROP: '/run/toy', PATH };
  for (const [platform, environment, file, program, expected] of [
    ['win32', system, windows, 'C:\\Windows\\explorer.exe', windows],
    ['darwin', {}, posix, '/usr/bin/open', posix],
    ['linux', { DISPLAY: ':0', PATH }, posix, join(tools, 'xdg-open'), posix],
    ['linux', { WAYLAND_DISPLAY: 'toy', PATH }, posix, join(tools, 'xdg-open'), posix],
    ['linux', wsl, posix, join(tools, 'explorer.exe'), share],
  ] as const) {
    const start = (more = {}) =>
      browserFor(
        file,
        platform,
        { ...environment, ...more },
        (name, argument) => {
          if (platform === 'darwin') return 'Aqua';
          if (name.endsWith('tasklist.exe')) {
            assert.equal(
              name,
              platform === 'win32'
                ? 'C:\\Windows\\System32\\tasklist.exe'
                : join(tools, 'tasklist.exe'),
            );
            return '"tasklist.exe","4711","Console","1","9 K"';
          }
          assert.deepEqual([name, argument], ['/usr/bin/wslpath', ['-w', posix]]);
          return share;
        },
        project,
      );
    assert.deepEqual(start(), [program, [expected]]);
    if (platform === 'linux') assert.equal(start({ PATH: excluded.entries.join(delimiter) }), null);
    // The screen of a remote shell is not the one the user looks at.
    assert.equal(start({ SSH_CONNECTION: 'toy' }), null, platform);
  }
  assert.equal(browserFor(posix, 'linux', {}), null);
  excluded.untouched();
  // A service on Windows, and a job of macOS that nobody at the screen started.
  const services = '"tasklist.exe","4711","Services","0","9 K"';
  const inWsl = (answer: string) =>
    browserFor(
      posix,
      'linux',
      wsl,
      (name) => (name.endsWith('tasklist.exe') ? answer : share),
      project,
    );
  assert.equal(inWsl(services), null);
  assert.ok(inWsl(services.replace('"Services","0"', '"Console","1"')));
  const consoleSession = services.replace('"Services","0"', '"Console","1"');
  const convert = (name: string) => (name.endsWith('tasklist.exe') ? consoleSession : share);
  for (const name of ['tasklist.exe', 'explorer.exe']) {
    const only = join(world.root, name);
    mkdirSync(only);
    writeFileSync(join(only, name), '', { mode: 0o755 });
    assert.equal(
      browserFor(posix, 'linux', { ...wsl, PATH: only, DISPLAY: ':0' }, convert, project),
      null,
    );
  }
  assert.equal(
    browserFor(posix, 'linux', wsl, () => consoleSession, project),
    null,
  );
  for (const [platform, answer, starts, SESSIONNAME] of [
    ['win32', services, false],
    ['win32', services, false, 'Services'],
    ['win32', services, false, 'Console'],
    ['win32', services.replace('"Services","0"', '"Console","1"'), true],
    ['win32', services.replace('"Services","0"', '"RDP-Tcp#3","12"'), true],
    ['win32', 'INFO: No tasks are running which match the specified criteria.', false],
    ['darwin', 'Aqua', true],
    ['darwin', 'Background', false],
    ['darwin', 'System', false],
  ] as const) {
    const [file, environment] =
      platform === 'win32' ? [windows, { ...system, SESSIONNAME }] : [posix, {}];
    const asked: string[] = [];
    const program = browserFor(file, platform, environment, (name, argument) => {
      asked.push(name, ...argument);
      return answer;
    });
    assert.equal(program !== null, starts, answer);
    assert.ok(asked.includes(platform === 'win32' ? `PID eq ${process.pid}` : 'managername'));
  }
  // Without access to Windows, WSL names the file, also where Linux programs have a display.
  assert.equal(browserFor(posix, 'linux', { WSL_DISTRO_NAME: 'Toy', DISPLAY: ':0' }), null);
});

test('Explorer can hand off an existing page with exit code one, but a start error is a failure', async (t) => {
  const { root } = makeWorld(t);
  const page = join(root, 'test & page #1.html');
  const project = join(root, 'checkout');
  mkdirSync(project);
  for (const file of ['tasklist.exe', 'explorer.exe', 'xdg-open'])
    writeFileSync(join(root, file), '', { mode: 0o755 });
  const desktop = (program: string) =>
    program === '/usr/bin/wslpath'
      ? 'D:\\test page.html'
      : '"tasklist.exe","4711","Console","1","9 K"';
  for (const [platform, environment] of [
    ['win32', { SystemRoot: 'D:\\System Root', PATH: root }],
    ['linux', { WSL_DISTRO_NAME: 'Toy', WSL_INTEROP: 'yes', PATH: root }],
    ['linux', { DISPLAY: ':0', PATH: root }],
  ] as const) {
    const starts: unknown[] = [];
    const open = (result: number | Error | 'throw') =>
      showPage(page, platform, environment, project, desktop, (name, args, options) => {
        starts.push([name, args, Boolean(options.shell)]);
        if (result === 'throw') throw new Error('cannot start');
        const child = new ChildProcess();
        queueMicrotask(() => {
          if (result instanceof Error) child.emit('error', result);
          else child.emit('exit', result, null);
        });
        return child;
      });
    assert.equal(await open(1), false);
    assert.deepEqual(starts, []);
    writeFileSync(page, '');
    if ('DISPLAY' in environment) {
      assert.equal(await open(1), false);
      assert.deepEqual(starts, [[join(root, 'xdg-open'), [page], false]]);
      unlinkSync(page);
      continue;
    }
    assert.equal(await open(1), true);
    assert.equal(await open(0), true);
    assert.equal(await open(3), false);
    assert.equal(await open(new Error('missing opener')), false);
    assert.equal(await open('throw'), false);
    const expected =
      platform === 'win32'
        ? ['D:\\System Root\\explorer.exe', [page], false]
        : [join(root, 'explorer.exe'), ['D:\\test page.html'], false];
    assert.deepEqual(starts, Array(5).fill(expected));
    unlinkSync(page);
  }
});

test('where the page cannot open here, the user learns how to get it', () => {
  const file = '/toy/a b/x.html';
  const share = String.raw`\\wsl.localhost\Toy\toy\a b\x.html`;
  const wsl = { WSL_DISTRO_NAME: 'Toy' };
  const words = (environment = {}) =>
    whereToOpen(file, environment, (program, argument) => {
      assert.deepEqual([program, argument], ['/usr/bin/wslpath', ['-w', file]]);
      return share;
    });
  assert.equal(words(), `Open this file in your browser: ${file}`);
  assert.ok(words(wsl).startsWith(`${words()}\n`) && words(wsl).endsWith(share));
  // Windows on the other end of a remote shell is not the one that holds the distribution.
  for (const remote of [{ SSH_TTY: 'toy' }, { SSH_CONNECTION: 'toy', ...wsl }])
    assert.match(words(remote), /remote shell. Copy the file/u);
  const unknown = whereToOpen(file, wsl, () => {
    throw new Error('no wslpath');
  });
  assert.equal(unknown, words());
});

test(
  'the command does not wait for the browser, and one that fails or is missing is no error',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const world = makeWorld(t);
    const folder = fresh(world, 'fresh');
    const home = join(world.root, 'a b&c;#$(touch pwned)');
    const programs = join(world.root, 'programs');
    const [record, finish] = [join(world.root, 'record'), join(world.root, 'finish')];
    for (const path of [home, programs]) mkdirSync(path);
    // Nothing else is on the search path, so no browser of this computer can start.
    symlinkSync(testGit, join(programs, 'git'));
    const excluded = excludedPrograms(folder, ['xdg-open', 'xdg-mime']);
    const program = (name: string, script: string) => {
      writeFileSync(join(programs, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      chmodSync(join(programs, name), 0o755);
    };
    const type = async (opener: string | null) => {
      rmSync(join(programs, 'xdg-open'), { force: true });
      if (opener !== null) program('xdg-open', opener);
      const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
      const child = spawn(process.execPath, [main, 'ui'], {
        cwd: folder,
        env: { HOME: home, DISPLAY: ':0', PATH: [...excluded.entries, programs].join(delimiter) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk));
      child.stderr.resume();
      const [exit] = await once(child, 'exit');
      assert.equal(exit, EXIT.passed);
      excluded.untouched();
      return JSON.parse(output);
    };
    // A browser that stays open and talks. It ends when the test says so, and after a minute anyway.
    const stay = `printf '%s\\n' "$#" "$1" > '${record}'; echo noise; echo noise >&2
n=0; while [ ! -e '${finish}' ] && [ $n -lt 600 ]; do n=$((n+1)); /bin/sleep 0.1; done
echo "$n" >> '${record}'`;
    try {
      const { page, opened } = await type(stay);
      assert.equal(opened, true);
      // The command ended first, and the path reached the browser as one word.
      assert.deepEqual(readFileSync(record, 'utf8').trimEnd().split('\n'), ['1', page]);
      assert.ok(page.startsWith(home) && existsSync(page));
      assert.ok(!existsSync(join(home, 'snap')));
      assert.ok(!existsSync(join(folder, 'pwned')));
    } finally {
      writeFileSync(finish, '');
    }
    for (const opener of ['exit 1', 'exit 3', null])
      assert.equal((await type(opener)).opened, false);

    // A browser from a snap may not read hidden folders. It gets a copy where it may.
    const readable = join(home, 'snap', 'toy-browser', 'common', 'temrax');
    const seen = async (entry: string) => {
      program('xdg-mime', `[ "$*" = 'query default text/html' ] && echo '${entry}'`);
      rmSync(record, { force: true });
      const { page, opened } = await type(`printf '%s' "$1" > '${record}'`);
      return { page, opened, shown: existsSync(record) ? readFileSync(record, 'utf8') : null };
    };
    for (const entry of ['toy-browser.desktop', 'org.toy_browser.desktop', '']) {
      const { page, shown } = await seen(entry);
      assert.equal(shown, page, entry);
    }
    program('xdg-mime', 'exit 1');
    const original = await type(`printf '%s' "$1" > '${record}'`);
    assert.equal(readFileSync(record, 'utf8'), original.page);
    assert.ok(!existsSync(join(home, 'snap')));
    const { page, shown } = await seen('toy-browser_web.desktop');
    assert.equal(shown, join(readable, basename(page)));
    assert.equal(readFileSync(shown, 'utf8'), readFileSync(page, 'utf8'));
    assert.deepEqual(othersWithRights([readable, shown]), []);
    // A desktop start by an agent uses the same path for the preview and the final page.
    const commit = (date: string, subject: string) => {
      git(folder, date, 'commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', subject);
      git(folder, null, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    };
    writeFileSync(join(folder, 'temrax.config.json'), '{"schemaVersion":2}\n');
    git(folder, null, 'add', '--', 'temrax.config.json');
    commit('2030-01-01T00:00:00Z', 'Set up');
    const initial = await seen('toy-browser_web.desktop');
    assert.equal(dataOf(readFileSync(initial.page, 'utf8')).journal.state, 'collected');
    commit('2030-01-02T00:00:00Z', 'TOY.2 Second (#12)');
    const early = join(world.root, 'early.html');
    const final = await type(`/bin/cp "$1" '${early}'`);
    assert.ok('collectionStartedAt' in dataOf(readFileSync(early, 'utf8')));
    assert.equal(final.page, initial.page);
    assert.equal(readFileSync(initial.shown!, 'utf8'), readFileSync(final.page, 'utf8'));
    assert.ok(!('collectionStartedAt' in dataOf(readFileSync(initial.shown!, 'utf8'))));

    // What the snap put there instead of the folder is not followed.
    const target = join(world.root, 'target');
    mkdirSync(target);
    rmSync(readable, { recursive: true });
    symlinkSync(target, readable);
    const refused = await seen('toy-browser_web.desktop');
    assert.deepEqual([refused.opened, refused.shown], [false, null]);
    assert.deepEqual(readdirSync(target), []);
  },
);
