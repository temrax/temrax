import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { selectCommands } from '@temrax/verify';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { command, commandWorld, configuration, PASSED } from './support/test-command.ts';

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

test('an unscoped check cannot hide an unowned file or a wrapper', () => {
  const stack = {
    adapter: 'command',
    commands: [
      { ...backend, tool: './mvnw', wrapper: ['mvnw', 'web/wrapper/'] },
      { ...web, paths: ['shared/', 'temrax.config.json', 'web/'] },
      docs,
      command({ name: 'lint' }),
    ],
  };
  const run = (paths: readonly string[] | null) =>
    selectCommands(stack, paths).run.map((c) => c.name);
  for (const paths of [
    null,
    [],
    ['web-old/a'],
    ['WEB/a'],
    ['web./a'],
    ['web/a', 'README'],
    ['temrax.config.json'],
    ['TEMRAX.CONFIG.JSON'],
    ['web/wrapper/a'],
    ['MVNW'],
  ])
    assert.deepEqual(run(paths), ['backend', 'web', 'docs', 'lint']);
  for (const path of ['web/a', 'web']) assert.deepEqual(run([path]), ['web', 'lint']);
  assert.deepEqual(run(['shared/a']), ['backend', 'web', 'lint']);
  // `"paths": "repository"` means "always run me", never "I own this path".
  const repoLint = { ...web, name: 'repo-lint', paths: 'repository' as const };
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [backend, repoLint] }, [
      'pnpm-lock.yaml',
    ]).run.map((c) => c.name),
    ['backend', 'repo-lint'],
  );
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [backend, docs, repoLint] }, ['docs/a']).run.map(
      (c) => c.name,
    ),
    ['docs', 'repo-lint'],
  );
});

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
  });
}
