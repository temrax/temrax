import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { cliBaseEnvironment } from '../src/providers.ts';
import { deliverProject, project, pythonProgram } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath, makeHost } from './support/world.ts';
import { typedIn } from './support/typed-in.ts';
import { placesOf } from '../src/places.ts';
import { setup, greenDigests } from './support/delivery.ts';

test('one clean checkout supplies the exact update, without any pasted input', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.command, 'deliver');
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  // The expected pair comes from the two independently committed fixture trees.
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
});

test('a project with its own test command is set up, verified and merged', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command');
  // Its base switches the collection off.
  let collections = 0;
  const background = () => collections++;
  const exit = await deliverProject({ ...hostFor([row]), background }, target);
  assert.equal(collections, 0);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'merged');
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  assert.deepEqual(
    service.advances().map((x) => [x.variables.base, x.variables.head]),
    [[world.base, world.head]],
  );
  // The unchanged head keeps its result: each of the two commands has run once.
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n');
  assert.equal(starts().length, 2);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  assert.equal(JSON.parse(world.world.lines.at(-1)!).green, line.green);
  assert.equal(starts().length, 2);
  assert.equal(git(world.work, ['status', '--porcelain']), '');
});

test('a project with its own test command goes into the merge queue of main, and a red one does not', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'command', true);
  const exit = await deliverProject(hostFor([row]), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  assert.equal(line.outcome, 'enqueued');
  // The queue gets exactly the verified head, and nothing moves main directly.
  assert.deepEqual(
    service.enqueues().map((call) => call.variables.head),
    [world.head],
  );
  assert.deepEqual(service.advances(), []);
  // The queue takes no branch that is behind main, not even with an unrelated change.
  row.base = world.commitOn(world.base, { 'docs/other.md': 'Unrelated.\n' }, 'Unrelated change');
  git(world.work, ['checkout', '--quiet', row.branch]);
  await assert.rejects(deliverProject(hostFor([row]), target), {
    code: 'base_changed',
    message: /through this merge path/u,
  });
  assert.equal(service.enqueues().length, 1);

  const red = await setup(t, 'failing-command', true);
  assert.equal(await deliverProject(red.hostFor([red.row]), red.target), EXIT.domainBlocked);
  const stopped = JSON.parse(red.world.world.lines.at(-1)!);
  assert.equal(stopped.outcome, 'blocked');
  assert.deepEqual(
    stopped.commands.map((command: { failed: string[] }) => command.failed),
    [[], ['keeps']],
  );
  assert.deepEqual([red.service.enqueues(), red.service.advances()], [[], []]);
});

test('ambiguous, foreign, draft or stale pulls stop before executing the project', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  assert.equal(await run(['deliver', '--green', '0'.repeat(64)], world.host), EXIT.refused);
  for (const rows of [
    [],
    [row, row],
    [{ ...row, draft: true }],
    [{ ...row, source: 'another/fork' }],
    [{ ...row, head: world.base }],
    [{ ...row, branch: 'other' }],
    [{ ...row, ref: 'other' }],
  ]) {
    await assert.rejects(
      deliverProject(
        { ...hostFor(rows), execution: () => assert.fail('unexpected execution') },
        target,
      ),
      { code: 'pull_refused' },
    );
  }
  assert.deepEqual(service.advances(), []);
  git(world.work, ['config', '--add', 'remote.origin.url', 'git@github.com:example-org/one.git']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, ['config', '--replace-all', 'remote.origin.url', 'https://github.com/../one']);
  await assert.rejects(project(world.host, world.work, gitPath()), { code: 'checkout_refused' });
  git(world.work, [
    'config',
    '--replace-all',
    'remote.origin.url',
    'git@github.com:' + NAME + '.git',
  ]);
  assert.equal((await project(world.host, world.work, gitPath())).name, NAME);
  const untrusted = join(world.work, 'candidate-tool');
  writeFileSync(untrusted, 'untrusted');
  await assert.rejects(project(world.host, world.work, untrusted), { code: 'checkout_refused' });
});

for (const mode of ['red', 'observing', 'moved'] as const) {
  test('delivery refuses ' + mode + ' without a platform update', async (t) => {
    const { service, target, row, hostFor } = await setup(t, mode);
    let collections = 0;
    const background = () => collections++;
    const attempt = deliverProject({ ...hostFor([row]), background }, target);
    if (mode === 'red') assert.equal(await attempt, EXIT.domainBlocked);
    else
      await assert.rejects(attempt, {
        code: mode === 'observing' ? 'delivery_mode' : 'pull_changed',
      });
    assert.deepEqual(service.advances(), []);
    // The work for a change that is not green yet is kept as well. A refusal keeps nothing.
    assert.equal(collections, mode === 'red' ? 1 : 0);
  });
}

test('delivery refuses missing and checkout Python before testing or updating', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'python');
  const file = join(world.work, 'python');
  writeFileSync(file, 'untrusted', { mode: 0o700 });
  for (const environment of [
    {},
    { TEMRAX_PYTHON: 'python' },
    { TEMRAX_PYTHON: file },
    { VIRTUAL_ENV: world.work },
  ]) {
    await assert.rejects(
      deliverProject(
        {
          ...hostFor([row]),
          environment: {
            ...world.host.environment,
            TEMRAX_PYTHON: undefined,
            VIRTUAL_ENV: undefined,
            ...environment,
          },
          execution: () => assert.fail('untrusted execution'),
        },
        target,
      ),
      { code: 'missing_python' },
    );
  }
  assert.deepEqual(service.advances(), []);
});

test('an activated Python environment keeps its own interpreter path', async (t) => {
  const { world } = await setup(t, 'python');
  const venv = join(world.world.root, 'external');
  const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const program = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(program, 'fixture', { mode: 0o700 });
  const host = { ...world.host, environment: { VIRTUAL_ENV: venv } };
  assert.equal(pythonProgram(host, world.work), program);
  if (process.platform !== 'win32') {
    const link = join(bin, 'linked');
    symlinkSync(program, link);
    assert.throws(
      () => pythonProgram({ ...host, environment: { TEMRAX_PYTHON: link } }, world.work),
      { code: 'missing_python' },
    );
  }
  assert.equal(
    pythonProgram(
      { ...host, environment: { VIRTUAL_ENV: venv, TEMRAX_PYTHON: process.execPath } },
      world.work,
    ),
    process.execPath,
  );
});

test('delivery keeps the original result for identical trees and a test-neutral advance', async (t) => {
  const { world, hostFor, row, service, onRead, listings } = await setup(t, 'counted');
  const { work } = world;
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const evidenceRoot = join(world.world.home, '.temrax', 'state', 'verify', 'evidence');
  const evidence = (key: string) => join(evidenceRoot, key.slice(0, 2), key);
  const greens = () => greenDigests(world.world.home);
  const deliver = async (blockedAt?: number) => {
    const host = hostFor([row]);
    const target = await project(host, work, gitPath());
    const exit = await deliverProject(host, target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    if (blockedAt !== undefined) {
      assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
      assert.ok(line.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'));
      assert.equal(service.advances().length, blockedAt);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.equal(line.outcome, 'merged');
    }
    assert.equal(line.head, row.head);
    assert.equal(line.base, row.base);
    assert.equal(line.tree, git(work, ['merge-tree', '--write-tree', row.base, row.head]));
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
    return line.green;
  };
  const digest = await deliver();
  const initial = starts();
  assert.equal(listings(), 1);
  assert.equal(initial, 'S');
  assert.equal(await deliver(), digest);
  git(work, ['commit', '--allow-empty', '-qm', 'No content change']);
  row.head = git(work, ['rev-parse', 'HEAD']);
  const prior = service.advances().length;
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), 'S');
  assert.deepEqual(
    service
      .advances()
      .slice(prior)
      .map(({ variables }) => [variables.base, variables.head]),
    [[row.base, row.head]],
  );
  row.base = git(work, [
    'commit-tree',
    git(work, ['rev-parse', row.base + '^{tree}']),
    '-p',
    row.base,
    '-m',
    'Base metadata only',
  ]);
  assert.equal(await deliver(), digest);
  row.base = world.commitOn(
    row.base,
    { 'docs/other.md': 'Independent note.\n' },
    'Independent documentation',
  );
  git(work, ['checkout', '--quiet', row.branch]);
  assert.notEqual(
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
    git(work, ['rev-parse', row.head + '^{tree}']),
  );
  assert.equal(await deliver(), digest);
  assert.equal(listings(), 1);
  assert.equal(starts(), initial);
  const { head: landed, base } = service.advances().at(-1)!.variables;
  assert.equal(base, row.base);
  assert.equal(git(work, ['show', '-s', '--format=%P', landed!]), row.base + ' ' + row.head);
  assert.equal(
    git(work, ['rev-parse', landed + '^{tree}']),
    git(work, ['merge-tree', '--write-tree', row.base, row.head]),
  );

  const branchBase = row.base;
  const advances = service.advances().length;
  for (const [path, reason] of [
    ['src/a.ts', 'merge_conflict'],
    ['src/other.ts', 'verify_stale'],
  ] as const) {
    row.base = world.commitOn(world.base, { [path]: 'export const a = 99;\n' }, 'Move the base');
    git(work, ['checkout', '--quiet', row.branch]);
    const host = hostFor([row]);
    const exit = await deliverProject(host, await project(host, work, gitPath()));
    const answer = world.last();
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
    if (reason === 'merge_conflict') {
      assert.equal(answer.merge.refused, reason);
      assert.equal(answer.judgements, 0);
    } else
      assert.ok(
        answer.decision.reasons.some((r: { code: string }) => r.code === reason),
        JSON.stringify(answer),
      );
    assert.equal(service.advances().length, advances);
    assert.equal(starts(), initial);
    assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
    assert.equal(git(work, ['status', '--porcelain']), '');
    assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);
  }
  row.base = branchBase;

  const late = join(work, 'after-lookup');
  onRead(() => writeFileSync(late, 'untracked'));
  const racing = hostFor([row]);
  await assert.rejects(deliverProject(racing, await project(racing, work, gitPath())), {
    code: 'dirty_tree',
  });
  assert.equal(service.advances().length, advances);
  rmSync(late);

  // A supporting record can disappear after discovery, before the fresh platform read.
  assert.deepEqual(greens(), [digest]);
  const green = JSON.parse(readFileSync(evidence(digest), 'utf8'));
  assert.equal(green.binding.head, world.head);
  assert.notEqual(green.binding.head, row.head);
  const receipt = evidence(green.steps[0].record);
  let removed = false;
  onRead(() => {
    if (!removed) {
      rmSync(receipt);
      removed = true;
    }
  });
  const before = service.advances().length;
  let collections = 0;
  const host = { ...hostFor([row]), background: () => collections++ };
  const exit = await deliverProject(host, await project(host, work, gitPath()));
  assert.equal(removed, true);
  // The gate decided, and its decision blocks. That is worth a collection, too.
  assert.equal(collections, 1);
  const blocked = world.last();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(blocked));
  assert.equal(blocked.green, digest);
  assert.ok(
    blocked.decision.reasons.some((r: { code: string }) => r.code === 'verify_stale'),
    JSON.stringify(blocked),
  );
  assert.equal(service.advances().length, before);
  assert.equal(starts(), initial);
  assert.equal(git(work, ['rev-parse', 'HEAD']), row.head);
  assert.equal(git(work, ['status', '--porcelain']), '');
  assert.equal(git(work, ['worktree', 'list', '--porcelain']).split('worktree ').length, 2);

  // A missing receipt before discovery requires fresh work, even for the same tree.
  // A fresh result alone cannot repair an unreadable older journal entry.
  const fresh = await deliver(before);
  assert.notEqual(fresh, digest);
  assert.deepEqual(greens().sort(), [digest, fresh].sort());
  assert.equal(starts(), initial + initial);
  assert.equal(listings(), 2);
});

test('a second clone cannot use the first journal even with the same approvals and evidence', async (t) => {
  const { world, hostFor, row, service, target, listings } = await setup(t, 'counted');
  const { work } = world;
  const host = hostFor([row]);
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8').length;
  assert.equal(await deliverProject(host, target), EXIT.passed);
  const first = world.last().green;
  const count = starts();
  assert.equal(count, 1);
  assert.equal(listings(), 1);
  const foreign = join(work, 'foreign-file');
  writeFileSync(foreign, 'untracked');
  assert.equal(await deliverProject(host, target), EXIT.domainBlocked);
  assert.equal(world.last().reason, 'dirty_tree');
  assert.equal(service.advances().length, 1);
  assert.equal(starts(), count);
  rmSync(foreign);
  const beforeClone = listings();
  const clone = join(world.world.root, 'second');
  git(work, ['clone', '--no-local', '--quiet', work, clone]);
  const ref = 'refs/temrax/approvals';
  git(clone, ['fetch', '--quiet', work, ref + ':' + ref]);
  git(clone, ['remote', 'set-url', 'origin', 'https://github.com/' + NAME + '.git']);
  assert.equal(git(clone, ['rev-parse', 'HEAD']), row.head);
  const next = await deliverProject(host, await project(host, clone, gitPath()));
  assert.equal(next, EXIT.passed, JSON.stringify(world.last()));
  assert.notEqual(world.last().green, first);
  assert.equal(starts(), count * 2);
  assert.equal(listings() - beforeClone, 1);
  assert.equal(service.advances().length, 2);
});

test('a decided delivery starts one collection in the background and does not depend on it', async (t) => {
  const { world, target, row, hostFor } = await setup(t);
  const resolved = (path: string) => {
    try {
      return realpathSync.native(path);
    } catch {
      return resolve(path);
    }
  };
  // Nobody sees an exception of the callback, so it only notes what it got.
  const started: { written: string; command: string }[] = [];
  let environment: Readonly<Record<string, string | undefined>> = {};
  const outside = mkdtempSync(join(world.world.root, 'tools-'));
  const withoutDrive = outside.slice(parse(outside).root.length - 1);
  const temporary = process.platform === 'win32' ? 'TMP' : 'TMPDIR';
  const variables = {
    TEMRAX_OBS_REPOSITORY: 'other',
    TEMRAX_OBS_OBSERVATION_ROOT: 'other',
    // These make a program load code.
    NODE_OPTIONS: `--require=${join(world.work, 'collector.cjs')}`,
    LD_PRELOAD: join(world.work, 'collector.so'),
    GIT_SSH_COMMAND: join(world.work, 'ssh'),
    // A configuration or a home of the project would do the same, by its full path or by a relative
    // one, and also when its name begins like the way out of a folder.
    GH_CONFIG_DIR: join(world.work, '..config', 'gh'),
    SSL_CERT_DIR: 'certificates',
    XDG_CONFIG_HOME: '.config',
    XDG_DATA_HOME: join(world.work, 'data'),
    DBUS_SESSION_BUS_ADDRESS: `unixexec:path=${join(world.work, 'bus')}`,
    [temporary]: withoutDrive,
    HOMEDRIVE: parse(world.work).root.slice(0, 2),
    HOMEPATH: world.work.slice(parse(world.work).root.length - 1),
  };
  // These lead to the user's sign-in and to the network.
  const connection = {
    GH_TOKEN: 'example-token',
    SSH_AUTH_SOCK: join(world.world.root, 'agent'),
    https_proxy: 'http://127.0.0.1:9',
    TEMRAX_OBS_OBSERVATION_VERIFY_RESULTS: join(world.world.root, 'results'),
  };
  const { PATH, Path = PATH, ...plain } = world.host.environment;
  // As `npx` does, a folder of the project comes first.
  const untrusted = [world.work, '.', '', join(world.world.root, 'absent')];
  const path = [...untrusted, withoutDrive, Path].join(delimiter);
  const host = (background: Host['background']): Host => ({
    ...hostFor([row]),
    environment: { ...plain, ...variables, ...connection, PATH: path },
    background,
  });
  const note: Host['background'] = (argv, inherited) => {
    const { outcome } = JSON.parse(world.world.lines.at(-1)!);
    started.push({ written: outcome, command: argv.join(' ') });
    environment = inherited;
  };
  // A refusal is no decision.
  await assert.rejects(deliverProject({ ...hostFor([]), background: note }, target), {
    code: 'pull_refused',
  });
  assert.deepEqual(started, []);
  const exit = await deliverProject(host(note), target);
  const line = JSON.parse(world.world.lines.at(-1)!);
  const { git: program } = target.repo;
  const command = `observe --repository ${world.work} --fetch --github-repository ${NAME} --github-pull-request ${row.number} --git ${program} --gh ${target.gh}`;
  // The decision was written before.
  assert.deepEqual([exit, started], [EXIT.passed, [{ written: 'merged', command }]]);
  // The store the host names belongs to another project, and no folder of this one holds a program.
  const { PATH: inherited, ...rest } = environment;
  const { HOMEDRIVE: _, HOMEPATH: __, ...base } = cliBaseEnvironment(process.platform, plain);
  const checked = ([name, value]: [string, string]) => [
    name,
    isAbsolute(value) ? resolved(value) : value,
  ];
  assert.deepEqual(rest, {
    ...Object.fromEntries(Object.entries(base).map(checked)),
    // Without its drive a path means another folder wherever the program runs.
    [temporary]: resolved(outside),
    ...connection,
    NoDefaultCurrentDirectoryInExePath: '1',
  });
  const [first, second, ...others] = inherited!.split(delimiter);
  assert.deepEqual([first, second], [dirname(program), resolved(outside)]);
  assert.deepEqual(
    others.filter((folder) => untrusted.includes(folder)),
    [],
  );
  const failing = host(() => {
    throw new Error('no process can start');
  });
  assert.equal(await deliverProject(failing, target), EXIT.passed);
  const { outcome, green } = JSON.parse(world.world.lines.at(-1)!);
  assert.deepEqual([outcome, green], ['merged', line.green]);
});

test('the name of the calling session never changes a delivery', async (t) => {
  const { world, row, hostFor } = await setup(t);
  typedIn(t, world.work);
  const { sessionMarks } = placesOf(world.host.home);
  const deliver = async (named: Record<string, string>) => {
    const host = hostFor([row]);
    const environment = { ...host.environment, ...named };
    const exit = await run(['deliver'], { ...host, environment });
    return [exit, JSON.parse(world.world.lines.at(-1)!)];
  };
  // The tests of the first call serve all of them.
  assert.equal((await deliver({}))[0], EXIT.passed);
  const reference = await deliver({});
  assert.ok(!existsSync(sessionMarks));
  const caller = { CLAUDE_CODE_SESSION_ID: '0a1b2c3d-0000-4000-8000-00000000000a' };
  assert.deepEqual(await deliver(caller), reference);
  const [mark, ...others] = readdirSync(sessionMarks);
  assert.deepEqual(others, []);
  assert.equal(JSON.parse(readFileSync(join(sessionMarks, mark!), 'utf8')).head, world.head);
  rmSync(sessionMarks, { recursive: true });
  writeFileSync(sessionMarks, 'A file in place of the folder');
  assert.deepEqual(await deliver(caller), reference);
  assert.equal(readFileSync(sessionMarks, 'utf8'), 'A file in place of the folder');
});

test('the command that starts a collection ends while the collection still runs', async (t) => {
  const { root } = makeHost(t);
  const file = (name: string) => join(root, name);
  // It waits to be released, or until the test's folder is gone.
  const waiting =
    'while (existsSync(process.argv[2]) && !existsSync(process.argv[3])) await new Promise((done) => setTimeout(done, 20));';
  writeFileSync(
    file('collection.mjs'),
    `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], '');
console.log('from the collection');
${waiting}
if (existsSync(process.argv[2])) writeFileSync(process.argv[4], '');`,
  );
  const host = JSON.stringify(new URL('../src/host.ts', import.meta.url).href);
  const names = ['started', 'release', 'ended'].map(file);
  writeFileSync(
    file('command.mjs'),
    `import { startAlone } from ${host};
startAlone(${JSON.stringify(file('collection.mjs'))})(${JSON.stringify(names)}, process.env);
startAlone(${JSON.stringify(file('absent.mjs'))})([], process.env);
console.log('from the command');`,
  );
  const until = async (name: string) => {
    while (!existsSync(file(name))) await delay(20);
  };
  const command = spawn(process.execPath, [file('command.mjs')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  command.stdout.on('data', (part) => (output += part));
  // `close` comes only when nobody holds the output any more.
  assert.deepEqual(await once(command, 'close'), [0, null]);
  await until('started');
  assert.equal(output.trim(), 'from the command');
  assert.equal(existsSync(file('ended')), false);
  writeFileSync(file('release'), '');
  await until('ended');
});
