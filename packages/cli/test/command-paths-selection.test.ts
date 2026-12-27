import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { commandWorld, configuration } from './support/test-command.ts';
import { commands, all, reason, commandFiles as files } from './support/command-paths.ts';

for (const [path, expected] of [
  ['web/a', ['web']],
  ['shared/a', ['backend', 'web']],
  ['README', all],
  ['WEB/a', all],
  ['web-old/a', all],
] as const) {
  test('verify runs the declared commands for ' + path, async (t) => {
    const world = commandWorld(t, files, configuration(commands), { [path]: 'new' });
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
    if (path === 'web/a' || path === 'README') {
      const planned = await world.verify({}, {}, 'plan');
      assert.equal(planned.exit, EXIT.passed, JSON.stringify(planned.line));
      assert.deepEqual(
        planned.line.skippedCommands ?? [],
        commands
          .filter((c) => !expected.some((n) => n === c.name))
          .map(({ name }) => ({ name, reason })),
      );
      if (path === 'README') assert.equal('skippedCommands' in planned.line, false);
    }
  });
}
