// Execution of an admitted plan, continued (see execution.test.ts): a hold that cannot be released,
// foreign files, tool files, links, the exclusive window, the runtime limit and ignore files.
// Fixtures: support/execution-cases.ts.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { SlotRefusal } from '@temrax/slots';
import {
  canonicalJson,
  environmentProfileDigest,
  executePlan,
  loadJournal,
  readExecutionRecord,
  readJournal,
  sha256,
} from '../src/index.ts';
import { currentReceipts } from '../src/execution.ts';
import { indexJournals } from '../src/reuse.ts';
import { ends, executionWorld, toyEnvironment } from './support/execution.ts';
import { buildStep, temporaryFolder, toyGroups } from './support/world.ts';
import {
  green,
  allGreen,
  bytes,
  executed,
  result,
  helperFailure,
} from './support/execution-cases.ts';

test('a hold the slot API refuses to release blocks the run and stays locked with its cause', async (t) => {
  const world = await executionWorld(t);
  world.refuseRelease.error = new SlotRefusal(
    'end_unconfirmed',
    helperFailure('helper_start_failed'),
  );
  const run = executed(await executePlan(world.input(allGreen)));
  assert.deepEqual(
    run.obligations.map((entry) => entry.outcome),
    ['passed', 'passed', 'passed'],
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'interrupted');
  assert.deepEqual(run.locked, [world.acquired[0]!.acquisition]);
  assert.deepEqual(run.releases, [
    {
      acquisition: world.acquired[0]!.acquisition,
      code: 'end_unconfirmed',
      helper: helperFailure('helper_start_failed'),
    },
  ]);
  // Twin: the released hold leaves the run green.
  const twin = await executionWorld(t);
  const green = executed(await executePlan(twin.input(allGreen)));
  assert.equal(green.verdict, 'passed');
  assert.deepEqual(green.releases, []);
});

test('a file that is neither tracked nor ignored is foreign: before the start it refuses, from a step it blocks', async (t) => {
  const world = await executionWorld(t);
  writeFileSync(join(world.world.toy.repository, 'toy/test/gamma.test.ts'), '// planted\n');
  assert.deepEqual(await executePlan(world.input(allGreen)), {
    outcome: 'refused',
    reason: 'tree_changed',
  });
  assert.equal(world.witnessed.length, 0);
  // A step that writes outside its outputs and report leaves a changed tree: the run stops.
  const step = await executionWorld(t);
  const run = executed(
    await executePlan(
      step.input({
        ...allGreen,
        build: ends(0, undefined, (root) => writeFileSync(join(root, 'toy/conftest.toy'), 'x\n')),
      }),
    ),
  );
  const build = result(run, step, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  const journal = loadJournal(step.journalRoot, run.run);
  const execution = readExecutionRecord(
    await bytes(step, journal.dispatches[0]!.terminal!.execution),
  );
  assert.equal(execution.tree, 'changed');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
  // Twin: files under the step's own outputs and report are allowed.
  const twin = await executionWorld(t);
  const ok = executed(
    await executePlan(
      twin.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/dist/nested'), { recursive: true });
          writeFileSync(join(root, 'toy/dist/nested/out.js'), 'x\n');
        }),
      }),
    ),
  );
  assert.equal(ok.verdict, 'passed');
});

test('a tool file changed during the run stops it before the next dispatch', async (t) => {
  const folder = temporaryFolder(t, 'tool');
  const launcher = join(folder, 'toy-launcher.js');
  writeFileSync(launcher, '// toy launcher 1\n');
  const tools = new Map([
    ['node', { executable: process.execPath, args: [launcher] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
  ]);
  const world = await executionWorld(t, {
    profile: environmentProfileDigest(toyEnvironment, tools),
  });
  const run = executed(
    await executePlan(
      world.input(
        {
          ...allGreen,
          build: ends(0, undefined, () => writeFileSync(launcher, '// toy launcher 2\n')),
        },
        { tools },
      ),
    ),
  );
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'stale_plan');
  const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
  assert.ok(blocked?.outcome === 'blocked' && blocked.reason === 'profile_changed');
  assert.equal(world.witnessed.length, 1);
});

test('an output path whose folder an earlier attempt turned into a link is never written through', async (t) => {
  const world = await executionWorld(t, { externalReports: true });
  const obligations = world.obligations((step) =>
    step.class === 'test'
      ? {
          report: {
            path: `.toy-out/sub/${step.command.args.at(-1)!.split('/').at(-1)}.json`,
            stdout: true,
          },
        }
      : {},
  );
  const linking = (_call: unknown, root: string) => {
    mkdirSync(join(root, '.toy-out'), { recursive: true });
    rmSync(join(root, '.toy-out/sub'), { recursive: true, force: true });
    symlinkSync(join(world.world.toy.repository, 'docs'), join(root, '.toy-out/sub'), 'junction');
    return { outcome: 'ended', exitCode: 1, output: 'complete', cancel: null } as const;
  };
  const run = executed(
    await executePlan(world.input({ ...allGreen, beta: linking as never }, { obligations })),
  );
  const beta = result(run, world, 'beta');
  assert.equal(beta.outcome, 'blocked');
  // The tracked folder behind the link keeps its file; no second attempt ran through the link.
  assert.equal(
    readFileSync(join(world.world.toy.repository, 'docs/toy.md'), 'utf8').startsWith('# Toy'),
    true,
  );
  assert.equal(world.witnessed.filter((call) => call.member === 'beta').length, 1);
});

test('a report on standard output is saved at its path before the adapter reads it', async (t) => {
  const world = await executionWorld(t, { externalReports: true });
  const obligations = world.obligations((step) =>
    step.class === 'test'
      ? { report: { path: `.toy-reports/${step.members[0]!.split('/').at(-1)}.out`, stdout: true } }
      : {},
  );
  const stdoutReport = (async (call: { member: string }) => {
    void call;
    return { outcome: 'ended', exitCode: 0, output: 'complete', cancel: null };
  }) as never;
  // The command writes its report to stdout through the slot API's output callback.
  const input = world.input(
    { build: ends(0), alpha: stdoutReport, beta: stdoutReport },
    { obligations },
  );
  const slots = input.slots;
  const run = executed(
    await executePlan({
      ...input,
      slots: {
        ...slots,
        async acquire(request, options) {
          const hold = await slots.acquire(request, options);
          return {
            ...hold,
            async run(command, runOptions) {
              runOptions?.output?.('stdout', Buffer.from(green));
              runOptions?.output?.('stderr', Buffer.from('noise'));
              return hold.run(command, runOptions);
            },
          };
        },
      },
    }),
  );
  assert.equal(run.verdict, 'passed');
  assert.equal(existsSync(join(world.world.toy.repository, '.toy-reports')), false);
  const alpha = world.stepOf('alpha');
  assert.equal(
    readFileSync(
      join(world.reports, `.toy-reports/${alpha.members[0]!.split('/').at(-1)}.out`),
      'utf8',
    ),
    green,
  );
});

test('a step that needs the exclusive window runs under the window, after the load steps', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-alpha'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, needs: { window: true, capture: false } })),
        }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const run = executed(await executePlan(world.input(allGreen)));
  assert.equal(run.verdict, 'passed');
  // The load hold is released before the window is requested; the window step runs last.
  assert.deepEqual(
    world.acquired.map((entry) => entry.request),
    ['load', 'exclusive'],
  );
  assert.deepEqual(
    world.released,
    world.acquired.map((entry) => entry.acquisition),
  );
  assert.equal(world.witnessed.at(-1)!.member, 'alpha');
  assert.equal(world.witnessed.at(-1)!.acquisition, world.acquired[1]!.acquisition);
});

const windowGroups = () =>
  toyGroups().map((group) =>
    group.group === 'toy-alpha'
      ? {
          group: group.group,
          steps: group.steps.map((step) => ({ ...step, needs: { window: true, capture: false } })),
        }
      : group,
  );

test('what changes while a hold is acquired is checked before the command: tool files and links', async (t) => {
  // A tool file changed during the wait for the window stops the run before the window step.
  const folder = temporaryFolder(t, 'tool');
  const launcher = join(folder, 'toy-launcher.js');
  writeFileSync(launcher, '// toy launcher 1\n');
  const tools = new Map([
    ['node', { executable: process.execPath, args: [launcher] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
  ]);
  const world = await executionWorld(t, {
    groups: windowGroups(),
    profile: environmentProfileDigest(toyEnvironment, tools),
  });
  world.onAcquire.run = (request) => {
    if (request === 'exclusive') writeFileSync(launcher, '// toy launcher 2\n');
  };
  const run = executed(await executePlan(world.input(allGreen, { tools })));
  const alpha = result(run, world, 'alpha');
  assert.ok(alpha.outcome === 'blocked' && alpha.reason === 'profile_changed');
  assert.equal(world.witnessed.filter((call) => call.member === 'alpha').length, 0);
  // A link put on a report's way during the wait is never written or removed through.
  const linked = await executionWorld(t, { groups: windowGroups() });
  const root = linked.world.toy.repository;
  const obligations = linked.obligations();
  linked.onAcquire.run = (request) => {
    if (request !== 'exclusive') return;
    renameSync(join(root, '.toy-reports'), join(root, '.toy-reports-moved'));
    symlinkSync(join(root, 'docs'), join(root, '.toy-reports'), 'junction');
  };
  const blocked = executed(await executePlan(linked.input(allGreen, { obligations })));
  assert.equal(result(blocked, linked, 'alpha').outcome, 'blocked');
  assert.equal(linked.witnessed.filter((call) => call.member === 'alpha').length, 0);
  assert.ok(readFileSync(join(root, 'docs/toy.md'), 'utf8').startsWith('# Toy'));
});

test('journal lines go to the file the run created, never to what its name points to later', async (t) => {
  const world = await executionWorld(t);
  const journalFile = join(world.journalRoot, '0123456789abcdef0123456789abcdef', 'journal');
  const moved = journalFile + '.moved';
  const decoy = 'decoy, not a journal\n';
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        beta: ends(0, green, () => {
          renameSync(journalFile, moved);
          writeFileSync(journalFile, decoy);
        }),
      }),
    ),
  );
  assert.equal(readFileSync(journalFile, 'utf8'), decoy);
  // The original file, under its new name, holds every entry of the run.
  const text = readFileSync(moved, 'utf8');
  const journal = readJournal(text, run.run);
  assert.equal(journal.dispatches.length, 3);
  assert.ok(journal.dispatches.every((entry) => entry.terminal?.entry === 'end'));
});

test('an ignore file a step adds outside its outputs is foreign; a tracked ignore rule is not', async (t) => {
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/hidden'), { recursive: true });
          writeFileSync(join(root, 'toy/hidden/.gitignore'), '*\n');
          writeFileSync(join(root, 'toy/hidden/planted.test.ts'), '// planted\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  // The same with the ignore file's name in another case, which a case-insensitive file system
  // opens as the folder's ignore file.
  const cased = await executionWorld(t);
  const casedRun = executed(
    await executePlan(
      cased.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy/hidden'), { recursive: true });
          writeFileSync(join(root, 'toy/hidden/.GITIGNORE'), '*\n');
          writeFileSync(join(root, 'toy/hidden/planted.test.ts'), '// planted\n');
        }),
      }),
    ),
  );
  const casedBuild = result(casedRun, cased, 'build');
  assert.ok(casedBuild.outcome === 'blocked' && casedBuild.reason === 'tree_changed');
  // Twin: a file the tree's own `.gitignore` ignores is no foreign file.
  const twin = await executionWorld(t);
  const ok = executed(
    await executePlan(
      twin.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy-build-output'), { recursive: true });
          writeFileSync(join(root, 'toy-build-output/cache.bin'), 'x\n');
        }),
      }),
    ),
  );
  assert.equal(ok.verdict, 'passed');
});

test('a job that ends at its runtime limit is a stop even when the slot API names no reason', async (t) => {
  const world = await executionWorld(t);
  world.onAcquire.deadline = Date.now() - 1;
  const run = executed(await executePlan(world.input(allGreen)));
  assert.equal(run.verdict, 'blocked');
  assert.equal(run.reason, 'interrupted');
  const journal = loadJournal(world.journalRoot, run.run);
  assert.equal(journal.dispatches.length, 1);
  assert.equal(journal.dispatches[0]!.terminal?.entry, 'interrupted');
  const execution = readExecutionRecord(
    await bytes(world, journal.dispatches[0]!.terminal!.execution),
  );
  assert.equal(execution.cancel, 'runtime_limit');
  assert.equal(world.witnessed.length, 1);
});

test('an ignore file a step writes as its own declared output is foreign too', async (t) => {
  const groups = toyGroups().map((group) =>
    group.group === 'toy-build'
      ? { group: group.group, steps: [buildStep({ outputs: ['toy/.gitignore'] })] }
      : group,
  );
  const world = await executionWorld(t, { groups });
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          writeFileSync(join(root, 'toy/.gitignore'), 'conftest.toy\n');
          writeFileSync(join(root, 'toy/conftest.toy'), 'planted\n');
        }),
      }),
    ),
  );
  const build = result(run, world, 'build');
  assert.ok(build.outcome === 'blocked' && build.reason === 'tree_changed');
  assert.ok(run.obligations.slice(1).every((entry) => entry.outcome === 'not_run'));
});

test("a new folder that the tree's own rules ignore whole may hold an ignore file of its own", async (t) => {
  // As a test runner's cache folder with its own ignore file, in a folder the tree ignores.
  const world = await executionWorld(t);
  const run = executed(
    await executePlan(
      world.input({
        ...allGreen,
        build: ends(0, undefined, (root) => {
          mkdirSync(join(root, 'toy-build-output/cache'), { recursive: true });
          writeFileSync(join(root, 'toy-build-output/.gitignore'), '*\n');
          writeFileSync(join(root, 'toy-build-output/cache/entry'), 'x\n');
        }),
      }),
    ),
  );
  assert.equal(run.verdict, 'passed');
});

test('a bound auxiliary tool file changed, removed or replaced by a symlink stops the run', async (t) => {
  const probe = temporaryFolder(t, 'aux-symlink-probe');
  const probeTarget = join(probe, 'target');
  writeFileSync(probeTarget, 'probe\n');
  let canSymlink = true;
  try {
    symlinkSync(probeTarget, join(probe, 'link'), 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') canSymlink = false;
    else throw error;
  }

  const mutations = canSymlink
    ? (['edit', 'remove', 'replace-symlink'] as const)
    : (['edit', 'remove'] as const);
  for (const mutation of mutations) {
    const folder = temporaryFolder(t, 'tool-file-' + mutation);
    const config = join(folder, 'pyvenv.cfg');
    const decoy = join(folder, 'decoy.cfg');
    writeFileSync(config, 'home = /usr/bin\n');
    writeFileSync(decoy, 'home = /usr/bin\n');
    const tools = new Map([
      ['node', { executable: process.execPath, args: [], files: [config] }],
      ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ]);
    const world = await executionWorld(t, {
      profile: environmentProfileDigest(toyEnvironment, tools),
    });
    const run = executed(
      await executePlan(
        world.input(
          {
            ...allGreen,
            build: ends(0, undefined, () => {
              if (mutation === 'edit') writeFileSync(config, 'home = /opt/other\n');
              else if (mutation === 'remove') rmSync(config);
              else {
                rmSync(config);
                symlinkSync(decoy, config, 'file');
              }
            }),
          },
          { tools },
        ),
      ),
    );
    assert.equal(run.verdict, 'blocked', mutation);
    assert.equal(run.reason, 'stale_plan', mutation);
    const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
    assert.ok(blocked?.outcome === 'blocked' && blocked.reason === 'profile_changed', mutation);
    assert.equal(world.witnessed.length, 1, mutation);
  }

  // A bound auxiliary file changed before start refuses with profile_mismatch and zero dispatches.
  const preFolder = temporaryFolder(t, 'tool-file-pre');
  const preConfig = join(preFolder, 'pyvenv.cfg');
  writeFileSync(preConfig, 'home = /usr/bin\n');
  const preTools = new Map([
    ['node', { executable: process.execPath, args: [], files: [preConfig] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
  ]);
  const preWorld = await executionWorld(t, {
    profile: environmentProfileDigest(toyEnvironment, preTools),
  });
  writeFileSync(preConfig, 'home = /opt/changed\n');
  assert.deepEqual(await executePlan(preWorld.input(allGreen, { tools: preTools })), {
    outcome: 'refused',
    reason: 'profile_mismatch',
  });
  assert.equal(preWorld.witnessed.length, 0);
});

test('a linked tool executable retargeted, edited or replaced during the run stops before the next dispatch', async (t) => {
  const probe = temporaryFolder(t, 'symlink-probe');
  const probeTarget = join(probe, 'target');
  writeFileSync(probeTarget, 'probe\n');
  try {
    symlinkSync(probeTarget, join(probe, 'link'), 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }

  // P6 golden digest measured directly on base commit 81ca03bb/55169c8a for a regular-file tool without files.
  const fixedNode = join(probe, 'fixed-node');
  writeFileSync(fixedNode, 'fixed-node-bytes\n');
  assert.equal(
    environmentProfileDigest(
      { LANG: 'C.UTF-8', PATH: '/usr/bin' },
      new Map([['node', { executable: fixedNode, args: ['--test', 'suite.js'] }]]),
    ),
    '2c999c106120fe070961a91f3cadd356b307da7a1740b68f793a49693e252f23',
  );

  // Linked non-Python tools (`node`, `playwright`, `toy-compiler`) throw while regular files pass;
  // auxiliary `files` entries that are folders or symlinks also throw.
  for (const nonPython of ['node', 'playwright', 'toy-compiler'] as const) {
    assert.throws(
      () =>
        environmentProfileDigest(
          toyEnvironment,
          new Map([[nonPython, { executable: join(probe, 'link'), args: [] }]]),
        ),
      TypeError,
      `linked ${nonPython} must throw`,
    );
    assert.doesNotThrow(
      () =>
        environmentProfileDigest(
          toyEnvironment,
          new Map([[nonPython, { executable: probeTarget, args: [] }]]),
        ),
      `regular-file ${nonPython} must pass`,
    );
  }
  const filesDir = join(probe, 'aux-dir');
  mkdirSync(filesDir, { recursive: true });
  assert.throws(
    () =>
      environmentProfileDigest(
        toyEnvironment,
        new Map([['python', { executable: probeTarget, args: [], files: [filesDir] }]]),
      ),
    TypeError,
  );
  assert.throws(
    () =>
      environmentProfileDigest(
        toyEnvironment,
        new Map([['python', { executable: probeTarget, args: [], files: [join(probe, 'link')] }]]),
      ),
    TypeError,
  );

  // P7 pre-start check: linked python retargeted BEFORE executePlan starts refuses with profile_mismatch and zero dispatches.
  const preLinkDir = temporaryFolder(t, 'tool-link-pre');
  const preBinA = join(preLinkDir, 'bin-a');
  const preBinB = join(preLinkDir, 'bin-b');
  writeFileSync(preBinA, 'same-bytes\n');
  writeFileSync(preBinB, 'same-bytes\n');
  const preLinkedPython = join(preLinkDir, 'venv-python');
  symlinkSync(preBinA, preLinkedPython, 'file');
  const preLinkTools = new Map([
    ['node', { executable: process.execPath, args: [] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ['python', { executable: preLinkedPython, args: [] }],
  ]);
  const preLinkWorld = await executionWorld(t, {
    profile: environmentProfileDigest(toyEnvironment, preLinkTools),
  });
  rmSync(preLinkedPython);
  symlinkSync(preBinB, preLinkedPython, 'file');
  assert.deepEqual(await executePlan(preLinkWorld.input(allGreen, { tools: preLinkTools })), {
    outcome: 'refused',
    reason: 'profile_mismatch',
  });
  assert.equal(preLinkWorld.witnessed.length, 0);

  for (const mutation of [
    'retarget',
    'edit-target',
    'replace-regular',
    'retarget-dir-link',
  ] as const) {
    const folder = temporaryFolder(t, 'tool-link-' + mutation);
    const dirOne = join(folder, 'dir-one');
    const dirTwo = join(folder, 'dir-two');
    mkdirSync(dirOne, { recursive: true });
    mkdirSync(dirTwo, { recursive: true });
    const targetOne = join(dirOne, 'base-one');
    const targetTwo = join(dirTwo, 'base-one');
    const dirAlias = join(folder, 'dir-alias');
    symlinkSync(dirOne, dirAlias, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = join(folder, 'linked-python');
    writeFileSync(targetOne, 'binary-one\n');
    writeFileSync(targetTwo, mutation === 'retarget-dir-link' ? 'binary-one\n' : 'binary-two\n');
    symlinkSync(
      mutation === 'retarget-dir-link' ? join(dirAlias, 'base-one') : targetOne,
      linked,
      'file',
    );
    const tools = new Map([
      ['node', { executable: process.execPath, args: [] }],
      ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
      ['python', { executable: linked, args: [] }],
    ]);
    const world = await executionWorld(t, {
      profile: environmentProfileDigest(toyEnvironment, tools),
    });
    const run = executed(
      await executePlan(
        world.input(
          {
            ...allGreen,
            build: ends(0, undefined, () => {
              if (mutation === 'retarget') {
                rmSync(linked);
                symlinkSync(targetTwo, linked, 'file');
              } else if (mutation === 'edit-target') {
                writeFileSync(targetOne, 'binary-tampered\n');
              } else if (mutation === 'retarget-dir-link') {
                // Intermediate directory symlink changes resolved real path while raw link target and binary bytes stay identical.
                rmSync(dirAlias, { recursive: true, force: true });
                symlinkSync(dirTwo, dirAlias, process.platform === 'win32' ? 'junction' : 'dir');
              } else {
                rmSync(linked);
                writeFileSync(linked, 'binary-one\n');
              }
            }),
          },
          { tools },
        ),
      ),
    );
    assert.equal(run.verdict, 'blocked', mutation);
    assert.equal(run.reason, 'stale_plan', mutation);
    const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
    assert.ok(blocked?.outcome === 'blocked' && blocked.reason === 'profile_changed', mutation);
    assert.equal(world.witnessed.length, 1, mutation);
  }

  // currentReceipts returns true before mutation and false after pyvenv.cfg or linked executable mutates.
  const reuseFolder = temporaryFolder(t, 'tool-reuse');
  const reuseDirOne = join(reuseFolder, 'r1');
  const reuseDirTwo = join(reuseFolder, 'r2');
  mkdirSync(reuseDirOne, { recursive: true });
  mkdirSync(reuseDirTwo, { recursive: true });
  const reuseBinOne = join(reuseDirOne, 'python');
  const reuseBinTwo = join(reuseDirTwo, 'python');
  writeFileSync(reuseBinOne, 'reuse-bin\n');
  writeFileSync(reuseBinTwo, 'reuse-bin\n');
  const reuseAlias = join(reuseFolder, 'alias');
  symlinkSync(reuseDirOne, reuseAlias, process.platform === 'win32' ? 'junction' : 'dir');
  const reuseLink = join(reuseFolder, 'venv-python');
  symlinkSync(join(reuseAlias, 'python'), reuseLink, 'file');
  const reuseCfg = join(reuseFolder, 'pyvenv.cfg');
  writeFileSync(reuseCfg, 'home = /usr/bin\n');
  const reuseTools = new Map([
    ['node', { executable: process.execPath, args: [] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ['python', { executable: reuseLink, args: [], files: [reuseCfg] }],
  ]);
  const pythonGroups = toyGroups().map((group) => ({
    ...group,
    steps: group.steps.map((step) =>
      step.class === 'test' && step.members[0]?.includes('alpha')
        ? { ...step, command: { ...step.command, tool: 'python' } }
        : step,
    ),
  }));
  const reuseWorld = await executionWorld(t, {
    externalReports: true,
    groups: pythonGroups,
    profile: environmentProfileDigest(toyEnvironment, reuseTools),
  });
  const reuseInput = reuseWorld.input(allGreen, { tools: reuseTools });
  const reuseRun = executed(await executePlan(reuseInput));
  assert.equal(reuseRun.verdict, 'passed');
  const originals = reuseRun.obligations.map((entry) => ({
    step: entry.step,
    record: entry.outcome === 'passed' ? entry.attempts.at(-1)!.record! : '',
  }));
  const index = (await indexJournals(
    reuseInput.journal,
    '',
    reuseInput.store,
    reuseWorld.world.store,
  ))!;
  assert.ok(index);
  assert.equal(await currentReceipts(reuseInput, reuseInput.admission, originals, index), true);
  // Retargeting intermediate directory symlink invalidates currentReceipts (even if binding.profile were recomputed).
  rmSync(reuseAlias, { recursive: true, force: true });
  symlinkSync(reuseDirTwo, reuseAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await currentReceipts(reuseInput, reuseInput.admission, originals, index), false);
  assert.equal(
    await currentReceipts(
      reuseInput,
      {
        ...reuseInput.admission,
        binding: {
          ...reuseInput.admission.binding,
          profile: environmentProfileDigest(toyEnvironment, reuseTools),
        },
      },
      originals,
      index,
    ),
    false,
  );
  // Restoring directory symlink restores reuse; editing pyvenv.cfg invalidates it again.
  rmSync(reuseAlias, { recursive: true, force: true });
  symlinkSync(reuseDirOne, reuseAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await currentReceipts(reuseInput, reuseInput.admission, originals, index), true);
  writeFileSync(reuseCfg, 'home = /opt/other\n');
  assert.equal(await currentReceipts(reuseInput, reuseInput.admission, originals, index), false);
});

test('EX-2: linked executable under python: name is accepted in profile digest but refused at step dispatch and receipt check', async (t) => {
  const folder = temporaryFolder(t, 'ex2-python-colon');
  const bin = join(folder, 'python-real');
  const linked = join(folder, 'python-link');
  writeFileSync(bin, 'ex2-python-bytes\n');
  try {
    symlinkSync(bin, linked, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }

  // Profile digest accepts symlink for both `python` and `python:unit`, and refuses `node` and `playwright`.
  assert.doesNotThrow(() =>
    environmentProfileDigest(
      toyEnvironment,
      new Map([['python', { executable: linked, args: [] }]]),
    ),
  );
  assert.doesNotThrow(() =>
    environmentProfileDigest(
      toyEnvironment,
      new Map([['python:unit', { executable: linked, args: [] }]]),
    ),
  );
  for (const denied of ['node', 'playwright'] as const) {
    assert.throws(
      () =>
        environmentProfileDigest(
          toyEnvironment,
          new Map([[denied, { executable: linked, args: [] }]]),
        ),
      TypeError,
      denied,
    );
  }

  const withTool = (toolName: string) =>
    toyGroups().map((group) => ({
      ...group,
      steps: group.steps.map((step) =>
        step.class === 'test' && step.members[0]?.includes('alpha')
          ? { ...step, command: { ...step.command, tool: toolName } }
          : step,
      ),
    }));

  const plainTools = new Map([
    ['node', { executable: process.execPath, args: [] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ['python', { executable: linked, args: [] }],
  ]);
  const qualifiedTools = new Map([
    ['node', { executable: process.execPath, args: [] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ['python:unit', { executable: linked, args: [] }],
  ]);
  const regularQualifiedTools = new Map([
    ['node', { executable: process.execPath, args: [] }],
    ['toy-compiler', { executable: process.execPath, args: ['--toy-compile'] }],
    ['python:unit', { executable: bin, args: [] }],
  ]);

  // Base-plan schema rejects qualified `python:` tool identifiers directly.
  await assert.rejects(
    () =>
      executionWorld(t, {
        externalReports: true,
        groups: withTool('python:unit'),
        profile: environmentProfileDigest(toyEnvironment, qualifiedTools),
      }),
    { code: 'invalid_plan' },
  );

  // Twin: plain `python` with linked executable passes dispatch (1 witness) and currentReceipts (true).
  const plainWorld = await executionWorld(t, {
    externalReports: true,
    groups: withTool('python'),
    profile: environmentProfileDigest(toyEnvironment, plainTools),
  });
  const plainInput = plainWorld.input(allGreen, { tools: plainTools });
  const plainRun = executed(await executePlan(plainInput));
  assert.equal(plainRun.verdict, 'passed');
  assert.equal(plainWorld.witnessed.length, 3);
  assert.equal(plainWorld.witnessed.filter((call) => call.command.executable === linked).length, 1);
  const plainOriginals = plainRun.obligations.map((entry) => ({
    step: entry.step,
    record: entry.outcome === 'passed' ? entry.attempts.at(-1)!.record! : '',
  }));
  const plainIndex = (await indexJournals(
    plainInput.journal,
    '',
    plainInput.store,
    plainWorld.world.store,
  ))!;
  assert.equal(
    await currentReceipts(plainInput, plainInput.admission, plainOriginals, plainIndex),
    true,
  );

  const qualifyInput = (
    baseInput: typeof plainInput,
    tools: typeof qualifiedTools,
  ): typeof plainInput => {
    const rename = <T extends { readonly command: { readonly tool: string } }>(step: T): T =>
      step.command.tool === 'python'
        ? { ...step, command: { ...step.command, tool: 'python:unit' } }
        : step;
    const steps = baseInput.admission.steps.map(rename);
    const obligations = baseInput.obligations.map((entry) => ({
      ...entry,
      step: rename(entry.step),
    }));
    const profile = environmentProfileDigest(toyEnvironment, tools);
    return {
      ...baseInput,
      tools,
      obligations,
      admission: {
        ...baseInput.admission,
        steps,
        binding: { ...baseInput.admission.binding, profile },
      },
    };
  };

  // Direct step dispatch: even when profile digest accepts linked `python:unit`, dispatchOnce refuses with 0 launches.
  const dispatchWorld = await executionWorld(t, {
    externalReports: true,
    groups: withTool('python'),
    profile: environmentProfileDigest(toyEnvironment, plainTools),
  });
  const qualifiedDispatchInput = qualifyInput(
    dispatchWorld.input(allGreen, { tools: plainTools }),
    qualifiedTools,
  );
  await assert.rejects(() => executePlan(qualifiedDispatchInput), TypeError);
  assert.equal(
    dispatchWorld.witnessed.filter((call) => call.command.executable === linked).length,
    0,
  );

  // Receipt check: a recorded regular-file `python:unit` receipt passes on the regular binary and rejects against the linked binary.
  const receiptWorld = await executionWorld(t, {
    externalReports: true,
    groups: withTool('python'),
    profile: environmentProfileDigest(toyEnvironment, plainTools),
  });
  const regularReceiptInput = qualifyInput(
    receiptWorld.input(allGreen, { tools: plainTools }),
    regularQualifiedTools,
  );
  const receiptRun = executed(await executePlan(regularReceiptInput));
  assert.equal(receiptRun.verdict, 'passed');
  const receiptOriginals = receiptRun.obligations.map((entry) => ({
    step: entry.step,
    record: entry.outcome === 'passed' ? entry.attempts.at(-1)!.record! : '',
  }));
  const rawReceiptIndex = (await indexJournals(
    regularReceiptInput.journal,
    '',
    regularReceiptInput.store,
    receiptWorld.world.store,
  ))!;
  const receiptIndex = rawReceiptIndex.map((entry) =>
    entry.step?.command.tool === 'python'
      ? {
          ...entry,
          step: { ...entry.step, command: { ...entry.step.command, tool: 'python:unit' } },
        }
      : entry,
  );
  assert.equal(
    await currentReceipts(
      regularReceiptInput,
      regularReceiptInput.admission,
      receiptOriginals,
      receiptIndex,
    ),
    true,
  );
  const linkedReceiptInput = qualifyInput(regularReceiptInput, qualifiedTools);
  await assert.rejects(
    () =>
      currentReceipts(
        linkedReceiptInput,
        linkedReceiptInput.admission,
        receiptOriginals,
        receiptIndex,
      ),
    TypeError,
  );
});
