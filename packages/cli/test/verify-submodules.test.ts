// V1.75 Point 4: Submodules (`160000` gitlinks) must be refused early by `verify plan` and
// `verify run` with `unsupported_submodule`, naming all sorted submodule folders and guidance
// (never masked as `unbound_plan`) without starting the stack adapter, while preserving
// config-first precedence.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, commandWorld, configuration, PASSED } from './support/test-command.ts';
import { verifyWorld } from './support/verify.ts';

function makeSubmoduleWorld(t: TestContext) {
  const world = verifyWorld(t);
  let adapterCalls = 0;
  let executions = 0;
  const host = {
    ...world.host,
    execution: (slot: string) => {
      executions += 1;
      if (basename(slot) !== 'adapter') return world.host.execution(slot);
      return (...args: Parameters<typeof adapter>) => {
        adapterCalls += 1;
        return adapter(...args);
      };
    },
  };
  return {
    world,
    host,
    adapterCalls: () => adapterCalls,
    /** Everything that asked for a program to be started, whatever the slot. */
    executions: () => executions,
    resetCalls: () => {
      adapterCalls = 0;
      executions = 0;
    },
  };
}

// As Git and a plain ascending sort order them.
const FOLDERS = ['alpha', 'libs/deep/inner', 'two words', 'zeta-sub'];

function addGitlink(repository: string, targetCommit: string, subPath: string, message: string) {
  git(repository, ['update-index', '--add', '--cacheinfo', `160000,${targetCommit},${subPath}`]);
  mkdirSync(join(repository, ...subPath.split('/')), { recursive: true });
  git(repository, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message]);
}

test('verify plan and verify run refuse unsorted gitlinks without running the stack adapter (S1, S3, S4)', async (t) => {
  const { world, host, adapterCalls, executions, resetCalls } = makeSubmoduleWorld(t);
  // S1: gitlinks added in unsorted order without .gitmodules.
  addGitlink(world.repository, world.base, 'zeta-sub', 'Add zeta submodule');
  addGitlink(world.repository, world.base, 'libs/deep/inner', 'Add nested submodule');
  addGitlink(world.repository, world.base, 'two words', 'Add submodule with a blank');
  addGitlink(world.repository, world.base, 'alpha', 'Add alpha submodule');

  // S1 (verify plan) and S3 (verify run without --approval).
  for (const op of ['plan', 'run'] as const) {
    resetCalls();
    const exit = await run(['verify', op, ...world.shared()], host);
    assert.equal(exit, EXIT.domainBlocked, op);
    assert.equal(adapterCalls(), 0, `${op} must not invoke the stack adapter`);
    assert.equal(executions(), 0, op);
    const answer = world.line();
    assert.equal(answer.outcome, 'blocked', op);
    assert.equal(answer.stage, 'plan', op);
    assert.equal(answer.reason, 'unsupported_submodule', op);
    assert.deepEqual(answer.detail.submodules, FOLDERS, op);
    assert.equal(typeof answer.detail.hint, 'string', op);
    assert.ok(answer.detail.hint.length > 0, op);
  }

  // S4: unsafe_git_configuration (core.pager) takes precedence over unsupported_submodule, still zero adapter calls.
  resetCalls();
  git(world.repository, ['config', 'core.pager', 'cat']);
  const cfgExit = await run(['verify', 'plan', ...world.shared()], host);
  assert.equal(cfgExit, EXIT.domainBlocked);
  assert.equal(adapterCalls(), 0, 'config refusal must not invoke the stack adapter');
  const cfgAnswer = world.line();
  assert.equal(cfgAnswer.stage, 'plan');
  assert.equal(cfgAnswer.reason, 'unsafe_git_configuration');
  assert.doesNotMatch(JSON.stringify(cfgAnswer), /unsupported_submodule/u);
  assert.deepEqual(cfgAnswer.detail.keys, ['core.pager']);
  // `verify run` ends there as a refused call.
  assert.equal(await run(['verify', 'run', ...world.shared()], host), EXIT.refused);
  assert.equal(adapterCalls(), 0);
  const runAnswer = world.line();
  assert.equal(runAnswer.refusal, 'unsafe_git_configuration');
  assert.ok(runAnswer.message.includes('core.pager'), runAnswer.message);
  assert.doesNotMatch(JSON.stringify(runAnswer), /unsupported_submodule/u);
  git(world.repository, ['config', '--unset', 'core.pager']);

  // The same answer again, then with a `.gitmodules` that names one of the four, then all four in
  // another order.
  const refusesAll = async (what: string) => {
    for (const op of ['plan', 'run'] as const) {
      resetCalls();
      const exit = await run(['verify', op, ...world.shared()], host);
      assert.equal(exit, EXIT.domainBlocked, `${op} ${what}`);
      const again = world.line();
      assert.deepEqual(
        [again.outcome, again.stage, again.reason],
        ['blocked', 'plan', 'unsupported_submodule'],
      );
      assert.deepEqual(again.detail.submodules, FOLDERS, what);
      assert.ok(again.detail.hint.length > 0, `${op} ${what}`);
      assert.deepEqual([adapterCalls(), executions()], [0, 0], `${op} ${what}`);
    }
  };
  await refusesAll('without the key');
  for (const names of [['libs/deep/inner'], [...FOLDERS].reverse()]) {
    const sections = names.map(
      (path) =>
        `[submodule "${path}"]\n\tpath = ${path}\n\turl = https://example.invalid/sub.git\n`,
    );
    writeFileSync(join(world.repository, '.gitmodules'), sections.join(''));
    git(world.repository, ['add', '.gitmodules']);
    const quiet = ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Name them'];
    git(world.repository, quiet);
    await refusesAll(`with ${names.length} in .gitmodules`);
    git(world.repository, ['config', 'core.pager', 'cat']);
    resetCalls();
    assert.equal(await run(['verify', 'plan', ...world.shared()], host), EXIT.domainBlocked);
    const unsafe = world.line();
    assert.equal(unsafe.reason, 'unsafe_git_configuration');
    assert.deepEqual(unsafe.detail.keys, ['core.pager']);
    assert.equal(await run(['verify', 'run', ...world.shared()], host), EXIT.refused);
    const refused = world.line();
    assert.equal(refused.refusal, 'unsafe_git_configuration');
    assert.match(refused.message, /reads: "core\.pager"\. Remove/u);
    assert.deepEqual([adapterCalls(), executions()], [0, 0]);
    git(world.repository, ['config', '--unset', 'core.pager']);
  }
});

test('verify plan refuses a gitlink when .gitmodules is also present without starting the adapter (S2)', async (t) => {
  const { world, host, adapterCalls } = makeSubmoduleWorld(t);
  writeFileSync(
    join(world.repository, '.gitmodules'),
    '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n',
  );
  git(world.repository, ['add', '.gitmodules']);
  git(world.repository, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'Add gitmodules',
  ]);
  addGitlink(world.repository, world.base, 'vendor/lib', 'Add vendor/lib submodule');

  for (const op of ['plan', 'run'] as const) {
    const exit = await run(['verify', op, ...world.shared()], host);
    assert.equal(exit, EXIT.domainBlocked, op);
    assert.equal(adapterCalls(), 0, op);
    const answer = world.line();
    assert.equal(answer.outcome, 'blocked', op);
    assert.equal(answer.stage, 'plan', op);
    assert.equal(answer.reason, 'unsupported_submodule', op);
    assert.deepEqual(answer.detail.submodules, ['vendor/lib'], op);
    assert.equal(typeof answer.detail.hint, 'string', op);
    assert.ok(answer.detail.hint.length > 0, op);
  }
});

test('verify plan accepts a candidate that removes a base gitlink and keeps .gitmodules, invoking the adapter (S5)', async (t) => {
  const { world, host, adapterCalls, resetCalls } = makeSubmoduleWorld(t);
  writeFileSync(
    join(world.repository, '.gitmodules'),
    '[submodule "old"]\n\tpath = old-sub\n\turl = https://example.invalid/old.git\n',
  );
  git(world.repository, ['add', '.gitmodules']);
  git(world.repository, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'Add gitmodules',
  ]);
  addGitlink(world.repository, world.base, 'old-sub', 'Add base gitlink');
  const subBase = git(world.repository, ['rev-parse', 'HEAD']);

  // Twin refusal while gitlink is still present in candidate.
  const stillPresent = await run(
    [
      'verify',
      'plan',
      '--repository',
      world.repository,
      '--base',
      subBase,
      '--contract',
      world.contract,
      '--git',
      world.shared()[world.shared().indexOf('--git') + 1]!,
    ],
    host,
  );
  assert.equal(stillPresent, EXIT.domainBlocked);
  assert.equal(world.line().reason, 'unsupported_submodule');
  assert.equal(adapterCalls(), 0);

  // S5: remove gitlink while keeping regular .gitmodules -> plans cleanly and invokes adapter.
  resetCalls();
  git(world.repository, ['rm', '--cached', '--quiet', 'old-sub']);
  git(world.repository, [
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    'Remove base gitlink',
  ]);
  assert.equal(git(world.repository, ['ls-files', '.gitmodules']), '.gitmodules');
  const removedExit = await run(
    [
      'verify',
      'plan',
      '--repository',
      world.repository,
      '--base',
      subBase,
      '--contract',
      world.contract,
      '--git',
      world.shared()[world.shared().indexOf('--git') + 1]!,
    ],
    host,
  );
  assert.equal(removedExit, EXIT.passed, JSON.stringify(world.line()));
  assert.equal(world.line().outcome, 'planned');
  assert.ok(adapterCalls() > 0, 'planned twin must exercise the stack adapter');
});

test('a fault of a test command itself is answered before the submodule (S1)', async (t) => {
  const plan = { 'plan.json': JSON.stringify({ write: { 'target/a.xml': PASSED } }) };
  const start = '#!/bin/sh\nexec node "$(dirname "$0")/tool.mjs" "$@"\n';
  const files = {
    ...plan,
    'reports/a.xml': PASSED,
    mvnw: start,
    'mvnw.cmd': '@node "%~dp0tool.mjs" %*\r\n',
  };
  const wrapper = { tool: './mvnw', wrapper: ['mvnw', 'mvnw.cmd'], args: ['plan.json'] };
  // The change of the invented project holds a file of the wrapper and another one.
  const mixed = { mvnw: `${start}# more\n` };
  for (const [change, reason, detail] of [
    [{ cwd: 'libs/module/tests' }, 'folder_missing', { folder: 'libs/module/tests' }],
    [{ tool: 'invented-tool' }, 'tool_missing', { tool: 'invented-tool' }],
    [{ reports: [{ files: 'reports/*.xml' }] }, 'report_tracked', { path: 'reports/a.xml' }],
    [wrapper, 'wrapper_changed', { wrapper: ['mvnw'] }],
    // The twin: the same project with a command that can run.
    [{}, 'unsupported_submodule', { submodules: ['libs/module'] }],
  ] as const) {
    const world = commandWorld(t, files, configuration([command(change)]), mixed);
    addGitlink(world.repository, world.base, 'libs/module', 'Add a submodule');
    for (const operation of ['plan', 'run'] as const) {
      const started: string[] = [];
      const execution = (slot: string) => {
        started.push(slot);
        return world.host.execution(slot);
      };
      const { exit, line } = await world.verify({}, { execution }, operation);
      const label = `${operation} ${reason}`;
      assert.deepEqual(
        [exit, line.stage, line.reason],
        [EXIT.domainBlocked, 'plan', reason],
        label,
      );
      assert.partialDeepStrictEqual(line.detail, detail, label);
      assert.deepEqual(started, [], label);
    }
  }
});
