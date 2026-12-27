import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { environmentProfileDigest, executePlan } from '../src/index.ts';
import { currentReceipts } from '../src/execution.ts';
import { indexJournals } from '../src/reuse.ts';
import { ends, executionWorld, toyEnvironment } from './support/execution.ts';
import { temporaryFolder, toyGroups } from './support/world.ts';
import { allGreen, executed } from './support/execution-cases.ts';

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
