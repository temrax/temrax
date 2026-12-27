import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { command, commandWorld, configuration, FAILED } from './support/test-command.ts';
import { backend, web, docs, commands, reason, fixture, files } from './support/command-paths.ts';

test('verify blocks an empty diff with no_change before selecting scoped commands', async (t) => {
  const world = commandWorld(t, files, configuration(commands), {});
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.equal(line.outcome, 'blocked', JSON.stringify(line));
  assert.equal(line.stage, 'plan', JSON.stringify(line));
  assert.equal(line.reason, 'no_change', JSON.stringify(line));
  assert.throws(() => readFileSync(join(world.root, 'starts'), 'utf8'));
});

test('unscoped projects omit skippedCommands and a command that fails to start is not listed as skipped', async (t) => {
  const unscoped = commandWorld(
    t,
    files,
    configuration([command({ name: 'web', args: ['tool.mjs', 'web.json', '{reports}'] })]),
    { 'web/a': 'new' },
  );
  const ok = await unscoped.verify();
  assert.equal(ok.exit, EXIT.passed, JSON.stringify(ok.line));
  assert.equal('skippedCommands' in ok.line, false);

  const missingTool = commandWorld(
    t,
    files,
    configuration([backend, { ...web, tool: 'definitely-missing-temrax-tool' }, docs]),
    { 'web/a': 'new' },
  );
  const blocked = await missingTool.verify();
  assert.notEqual(blocked.exit, EXIT.passed, JSON.stringify(blocked.line));
  assert.equal(blocked.line.outcome, 'blocked');
  assert.equal(
    (blocked.line.skippedCommands ?? []).some((entry: { name: string }) => entry.name === 'web'),
    false,
    JSON.stringify(blocked.line),
  );
});

test('a failing backend blocks shared changes but is not started for a web edit', async (t) => {
  const run = (path: string, overrides: Record<string, string> = {}) =>
    commandWorld(
      t,
      { ...files, 'backend.json': fixture(FAILED), ...overrides },
      configuration(commands),
      { [path]: 'new' },
    );
  const shared = await run('shared/a').verify();
  assert.equal(shared.line.reason, 'red_evidence');
  const webOk = await run('web/a').verify();
  assert.equal(webOk.exit, EXIT.passed);
  // A red scoped run still names omitted commands and never starts them.
  const redWorld = run('web/a', { 'web.json': fixture(FAILED) });
  const webRed = await redWorld.verify();
  assert.equal(webRed.exit, EXIT.domainBlocked, JSON.stringify(webRed.line));
  assert.equal(webRed.line.outcome, 'failed', JSON.stringify(webRed.line));
  assert.deepEqual(webRed.line.skippedCommands, [
    { name: 'backend', reason },
    { name: 'docs', reason },
  ]);
  const starts = readFileSync(join(redWorld.root, 'starts'), 'utf8')
    .trim()
    .split('\n')
    .map((row) => JSON.parse(row)[0]);
  assert.ok(
    starts.every((name) => name === 'web.json'),
    JSON.stringify(starts),
  );
});

test('a wrapper-only change runs all scoped commands, and wrapper plus code still refuses', async (t) => {
  const win = process.platform === 'win32';
  const scriptName = win ? 'mvnw.cmd' : 'mvnw';
  const scriptText = win
    ? `@"${process.execPath}" tool.mjs backend.json %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" tool.mjs backend.json "$@"\n`;
  const wrappedBackend = command({
    name: 'backend',
    tool: './mvnw',
    wrapper: ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'],
    paths: ['backend/'],
    args: ['{reports}'],
  });
  const baseFiles = {
    ...files,
    [scriptName]: scriptText,
    '.mvn/wrapper/maven-wrapper.properties': 'v=1\n',
  };
  // Wrapper-only change (even under wrapper folder) must keep ALL commands, not narrow to backend.
  const wrapperOnly = commandWorld(t, baseFiles, configuration([wrappedBackend, web]), {
    '.mvn/wrapper/maven-wrapper.properties': 'v=2\n',
  });
  const full = await wrapperOnly.verify();
  assert.equal(full.exit, EXIT.passed, JSON.stringify(full.line));
  assert.deepEqual(full.line.commands.map((c: { name: string }) => c.name).sort(), [
    'backend',
    'web',
  ]);
  assert.equal('skippedCommands' in full.line, false);

  // Wrapper plus another file is still refused with wrapper_changed before starting any command.
  const mixed = commandWorld(t, baseFiles, configuration([wrappedBackend, web]), {
    '.mvn/wrapper/maven-wrapper.properties': 'v=2\n',
    'web/a': 'new',
  });
  const refused = await mixed.verify();
  assert.equal(refused.exit, EXIT.domainBlocked, JSON.stringify(refused.line));
  assert.equal(refused.line.reason, 'wrapper_changed', JSON.stringify(refused.line));
});
