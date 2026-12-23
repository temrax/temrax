import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { selectCommands } from '@temrax/verify';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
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
  'web/existing': 'untouched',
  'backend.json': fixture(PASSED),
  'web.json': fixture(PASSED),
  'docs.json': fixture(PASSED),
};
for (const [path, expected] of [
  ['web/a', ['web']],
  ['shared/a', ['backend', 'web']],
  ['README', all],
  ['rename', ['backend', 'web']],
  ['rename-out', all],
  ['temrax.config.json', all],
  ['empty', all],
] as const) {
  test('verify runs the declared commands for ' + path, async (t) => {
    const change =
      path === 'temrax.config.json'
        ? { [path]: JSON.stringify(configuration([web])) }
        : path.startsWith('rename') || path === 'empty'
          ? {}
          : { [path]: 'new' };
    const world = commandWorld(t, files, configuration(commands), change);
    if (path.startsWith('rename')) {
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
    assert.deepEqual(
      line.skippedCommands ?? [],
      commands
        .filter((c) => !expected.some((n) => n === c.name))
        .map(({ name }) => ({ name, reason })),
    );
  });
}

test('a failing backend blocks shared changes but is not started for a web edit', async (t) => {
  const run = (path: string) =>
    commandWorld(t, { ...files, 'backend.json': fixture(FAILED) }, configuration(commands), {
      [path]: 'new',
    }).verify();
  assert.equal((await run('shared/a')).line.reason, 'red_evidence');
  assert.equal((await run('web/a')).exit, EXIT.passed);
});

test('deliver explains omissions on a fresh run and when the original still holds', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'scoped');
  const deliver = async () => {
    const exit = await deliverProject(hostFor([row]), target);
    const line = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(line.skippedCommands, [{ name: 'node-2', reason }]);
    return line.green;
  };
  assert.equal(await deliver(), await deliver());
  assert.equal(readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length, 1);
});

test('the gate refuses a green plan and genuine receipts from an adapter that dropped one required command', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'shared');
  const host = hostFor([row]);
  const exit = await deliverProject(
    {
      ...host,
      execution: (slot) =>
        basename(slot) === 'adapter'
          ? (request) =>
              adapter({
                ...request,
                args: request.args.map((arg) =>
                  arg.startsWith('--commands=') ? arg.split(',')[0]! : arg,
                ),
              })
          : host.execution(slot),
    },
    target,
  );
  const line = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
  assert.match(line.green, /^[0-9a-f]{64}$/u);
  assert.equal(line.outcome, 'blocked');
  assert.deepEqual(service.advances(), []);
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
});
