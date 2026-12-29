// Delivery summary counts separate exit-code checks from test cases across fresh and reused runs,
// GitHub merges and direct pushes, skipped tests, and check-free counterparts (V1.338 / L6).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { run } from '../src/cli.ts';
import { commit, deliveries } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { gitHostSetup, makeFakeRemote } from './support/git-host.ts';
import { gitPath } from './support/world.ts';

const AUDIT_OK = "process.stdout.write('found 0 vulnerabilities\\n');\n";

const auditCheck = (): TestCommandConfig => ({
  name: 'audit',
  tool: 'node',
  args: ['-e', 'process.stdout.write("found 0 vulnerabilities\\n")'],
  format: 'exit-code',
  reports: 'stdout',
});

const nodeTests = (): TestCommandConfig => ({
  name: 'tests',
  tool: 'node',
  args: ['--test', '--test-reporter=junit', 'test/a.test.mjs'],
  format: 'junit-xml',
  reports: 'stdout',
});

function commandConfig(commands: readonly TestCommandConfig[]): string {
  return JSON.stringify(
    {
      schemaVersion: 10,
      operation: { mode: 'single-user' },
      evidence: {
        stack: { adapter: 'command', commands },
        verify: { effectLevel: 'required' },
      },
      mergeGovernance: { gate: { effectLevel: 'required' } },
      observation: { collectAfterDelivery: false },
    },
    null,
    2,
  );
}

test('GitHub delivery separates tests and checks on executed runs with skipped tests and on reused runs', async (t) => {
  // Executed run with 2 passing tests, 1 skipped test, and 1 exit-code check.
  const withSkipped = await setup(t, 'pass', false, {
    configText: commandConfig([nodeTests(), auditCheck()]),
    files: {
      '.gitignore': '.temrax/\n',
      'scripts/audit.mjs': AUDIT_OK,
      'test/a.test.mjs': [
        "import test from 'node:test';",
        "test('first', () => {});",
        "test('second', () => {});",
        "test('third', { skip: true }, () => {});",
        '',
      ].join('\n'),
    },
  });
  const skippedHead = commit(withSkipped.world.work, 'Add skipped case beside check');

  // Reused green run with 2 passing tests and 1 exit-code check.
  const reused = await setup(t, 'pass', false, {
    configText: commandConfig([nodeTests(), auditCheck()]),
    files: {
      '.gitignore': '.temrax/\n',
      'test/a.test.mjs': [
        "import { appendFileSync } from 'node:fs';",
        "import test from 'node:test';",
        "appendFileSync(new URL('../../starts', import.meta.url), 'S');",
        "test('first', () => {});",
        "test('second', () => {});",
        '',
      ].join('\n'),
    },
  });
  const reusedHead = commit(reused.world.work, 'Verify before deliver');

  // Counterpart without any exit-code check stays byte-for-byte unchanged.
  const plain = await setup(t, 'pass', false, {
    configText: commandConfig([nodeTests()]),
    files: {
      '.gitignore': '.temrax/\n',
      'test/a.test.mjs': [
        "import test from 'node:test';",
        "test('first', () => {});",
        "test('second', () => {});",
        '',
      ].join('\n'),
    },
  });
  const plainHead = commit(plain.world.work, 'Plain test command without check');

  const [skippedRes, verifyExit, plainRes] = await Promise.all([
    deliveries(withSkipped).deliver(),
    run(
      [
        'verify',
        'run',
        '--repository',
        reused.world.work,
        '--base',
        reused.world.base,
        '--git',
        gitPath(),
      ],
      reused.world.host,
    ),
    deliveries(plain).deliver(),
  ]);

  assert.equal(skippedRes.exit, 0, JSON.stringify(skippedRes.answer));
  assert.equal(
    skippedRes.answer.message,
    `2 tests and 1 check passed (1 skipped) on commit ${skippedHead.slice(0, 7)}. Pull request #${withSkipped.row.number} is merged into main.`,
  );

  assert.equal(verifyExit, 0);
  const startsFile = join(reused.world.world.root, 'starts');
  assert.equal(readFileSync(startsFile, 'utf8'), 'S');
  const reusedRes = await deliveries(reused).deliver();
  assert.equal(reusedRes.exit, 0, JSON.stringify(reusedRes.answer));
  assert.equal(readFileSync(startsFile, 'utf8'), 'S', 'deliver reused the verified green run');
  assert.equal(
    reusedRes.answer.message,
    `All 2 tests and 1 check passed on commit ${reusedHead.slice(0, 7)}. Pull request #${reused.row.number} is merged into main.`,
  );

  assert.equal(plainRes.exit, 0, JSON.stringify(plainRes.answer));
  assert.equal(
    plainRes.answer.message,
    `All 2 tests passed on commit ${plainHead.slice(0, 7)}. Pull request #${plain.row.number} is merged into main.`,
  );
});

test('direct push separates tests and checks on both executed and reused green runs', async (t) => {
  const testSource = [
    "import { appendFileSync } from 'node:fs';",
    "import test from 'node:test';",
    "appendFileSync(new URL('../../starts', import.meta.url), 'S');",
    "test('first', () => {});",
    "test('second', () => {});",
    '',
  ].join('\n');

  // Executed direct push with 2 passing tests + 1 check.
  const executed = await gitHostSetup(t, {
    configVersion: 10,
    testFile: testSource,
    extraConfig: {
      evidence: {
        stack: { adapter: 'command', commands: [nodeTests(), auditCheck()] },
        verify: { effectLevel: 'required' },
      },
      observation: { collectAfterDelivery: false },
    },
  });
  const execState = {
    defaultBranch: 'main',
    targetTip: executed.world.base,
    branchName: executed.branch,
    branchTip: executed.world.head,
  };
  const execRemote = makeFakeRemote(execState);
  const execRes = await executed.invoke({
    ...executed.world.host,
    gitPush: () => execRemote.runner,
  });
  assert.equal(execRes.exit, 0, JSON.stringify(execRes.answer));
  assert.ok(
    execRes.answer.message.startsWith(
      `All 2 tests and 1 check passed on commit ${executed.world.head.slice(0, 7)}. Pushed ${executed.world.head.slice(0, 7)} to main on gitlab.example`,
    ),
    execRes.answer.message,
  );

  // Reused direct push with 2 passing tests + 1 check.
  const reused = await gitHostSetup(t, {
    configVersion: 10,
    testFile: testSource,
    extraConfig: {
      evidence: {
        stack: { adapter: 'command', commands: [nodeTests(), auditCheck()] },
        verify: { effectLevel: 'required' },
      },
      observation: { collectAfterDelivery: false },
    },
  });
  const verifyExit = await run(
    [
      'verify',
      'run',
      '--repository',
      reused.world.work,
      '--base',
      reused.world.base,
      '--git',
      gitPath(),
    ],
    reused.world.host,
  );
  assert.equal(verifyExit, 0);
  const startsFile = join(reused.world.world.root, 'starts');
  assert.equal(readFileSync(startsFile, 'utf8'), 'S');
  const reusedState = {
    defaultBranch: 'main',
    targetTip: reused.world.base,
    branchName: reused.branch,
    branchTip: reused.world.head,
  };
  const reusedRemote = makeFakeRemote(reusedState);
  const reusedRes = await reused.invoke({
    ...reused.world.host,
    gitPush: () => reusedRemote.runner,
  });
  assert.equal(reusedRes.exit, 0, JSON.stringify(reusedRes.answer));
  assert.equal(readFileSync(startsFile, 'utf8'), 'S', 'direct push reused the verified green run');
  assert.ok(
    reusedRes.answer.message.startsWith(
      `All 2 tests and 1 check passed on commit ${reused.world.head.slice(0, 7)}. Pushed ${reused.world.head.slice(0, 7)} to main on gitlab.example`,
    ),
    reusedRes.answer.message,
  );
});
