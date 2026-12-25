import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { command, commandWorld, configuration, FAILED, PASSED } from './support/test-command.ts';

const backend = command({
  name: 'backend',
  paths: ['backend/', 'shared/'],
  args: ['tool.mjs', 'backend.json', '{reports}'],
});
const web = command({
  name: 'web',
  paths: ['shared/', 'web/'],
  args: ['tool.mjs', 'web.json', '{reports}'],
});
const docs = command({
  name: 'docs',
  paths: ['docs/'],
  args: ['tool.mjs', 'docs.json', '{reports}'],
});
const commands = [backend, web, docs];
const all = ['backend', 'docs', 'web'];
const reason = 'No changed path matched this command.';

const fixture = (xml: string) =>
  JSON.stringify({ write: { 'target/result.xml': xml }, witness: '../starts' });
const files = {
  'src/value.txt': 'changed\n', // Neutralize the helper's default edit.
  'backend/a': 'old',
  'backend/other': 'untouched',
  'backend.json': fixture(PASSED),
  'web.json': fixture(PASSED),
  'docs.json': fixture(PASSED),
};

test('an empty change refuses before any scoped command starts', async (t) => {
  const world = commandWorld(t, files, configuration(commands), {});
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.equal(line.reason, 'no_change');
  assert.ok(!existsSync(join(world.root, 'starts')));
});

for (const [path, expected] of [
  ['mixed', all],
  ['rename', ['backend', 'web']],
  ['rename-out', all],
  ['temrax.config.json', all],
] as const) {
  test('verify runs the declared commands for ' + path, async (t) => {
    const change: Record<string, string> =
      path === 'temrax.config.json'
        ? { [path]: JSON.stringify(configuration([web])) }
        : path === 'mixed'
          ? { 'web/a': 'new', README: 'unowned' }
          : {};
    const world = commandWorld(t, files, configuration(commands), change);
    if (path.startsWith('rename')) {
      if (path === 'rename') mkdirSync(join(world.repository, 'web'), { recursive: true });
      git(world.repository, ['mv', 'backend/a', path === 'rename' ? 'web/a' : 'outside']);
      git(world.repository, ['commit', '-qm', 'Rename out of backend']);
    }
    const { exit, line } = await world.verify();
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    const starts = readFileSync(join(world.root, 'starts'), 'utf8')
      .trim()
      .split('\n')
      .map((row) => JSON.parse(row)[0])
      .sort();
    assert.deepEqual(
      starts,
      expected.map((name) => name + '.json'),
    );
    assert.deepEqual(line.commands.map((c: { name: string }) => c.name).sort(), expected);
    assert.deepEqual(line.plan.groups.map((g: { group: string }) => g.group).sort(), expected);
    const storedPlan = JSON.parse(
      git(world.repository, ['show', `refs/temrax/approvals:${line.plan.basePlan}`]),
    );
    assert.equal(storedPlan.schemaVersion, 1);
    assert.deepEqual(storedPlan.groups.map((g: { group: string }) => g.group).sort(), expected);
    assert.deepEqual(
      line.skippedCommands ?? [],
      commands
        .filter((c) => !expected.some((n) => n === c.name))
        .map(({ name }) => ({ name, reason })),
    );
  });
}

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
  const run = (path: string) =>
    commandWorld(t, { ...files, 'backend.json': fixture(FAILED) }, configuration(commands), {
      [path]: 'new',
    }).verify();
  assert.equal((await run('shared/a')).line.reason, 'red_evidence');
  assert.equal((await run('web/a')).exit, EXIT.passed);
});
