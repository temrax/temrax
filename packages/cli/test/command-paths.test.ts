import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { stackRequestDigest } from '@temrax/schema/stack-protocol';
import { commandMember, commandTool, selectCommands } from '@temrax/verify';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, commandWorld, configuration, FAILED, PASSED } from './support/test-command.ts';
import { gitPath } from './support/world.ts';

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
  ['WEB/a', all],
  ['web-old/a', all],
  ['mixed', all],
  ['rename', ['backend', 'web']],
  ['rename-out', all],
  ['temrax.config.json', all],
  ['empty', all],
] as const) {
  test('verify runs the declared commands for ' + path, async (t) => {
    const change: Record<string, string> =
      path === 'temrax.config.json'
        ? { [path]: JSON.stringify(configuration([web])) }
        : path === 'mixed'
          ? { 'web/a': 'new', README: 'unowned' }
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

for (const [label, mode, rewrite] of [
  ['missing required command', 'shared', (arg: string) => arg.split(',')[0]!],
  ['substituted command of the same count', 'scoped', () => '--commands=node-2:junit-xml'],
  ['extra unrequired command', 'scoped', () => '--commands=node:junit-xml,node-2:junit-xml'],
] as const) {
  test('the gate refuses a green plan and genuine receipts with a ' + label, async (t) => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    const host = hostFor([row]);
    const exit = await deliverProject(
      {
        ...host,
        execution: (slot) =>
          basename(slot) === 'adapter'
            ? async (request) => {
                const body = JSON.parse(request.input);
                if (
                  mode === 'scoped' &&
                  body.operation === 'evidence' &&
                  body.input.step.label === 'node-2'
                ) {
                  return {
                    started: true,
                    confirmedEnd: true,
                    aborted: false,
                    expired: false,
                    code: 0,
                    stdout: JSON.stringify({
                      protocol: 'temrax-stack',
                      version: body.version,
                      operation: body.operation,
                      request: stackRequestDigest(request.input),
                      outcome: 'answered',
                      output: {
                        ...(body.input.reportDigest === undefined
                          ? {}
                          : { reportDigest: body.input.reportDigest }),
                        step: body.input.step.id,
                        cases: { total: 1, passed: 1, failed: 0, skipped: 0 },
                        files: [
                          {
                            path: commandMember('node-2'),
                            testKind: 'project',
                            cases: 1,
                            failed: 0,
                            ...(body.input.reportDigest === undefined ? {} : { detail: null }),
                          },
                        ],
                        images: [],
                        fingerprint: null,
                      },
                    }),
                    stderr: '',
                  };
                }
                const result = await adapter({
                  ...request,
                  args: request.args.map((arg) =>
                    arg.startsWith('--commands=') ? rewrite(arg) : arg,
                  ),
                });
                if (mode === 'scoped' && body.operation === 'steps') {
                  const reply = JSON.parse(result.stdout);
                  for (const entry of reply.output.steps) {
                    if (entry.group === 'node-2') entry.step.command.tool = commandTool('node');
                  }
                  return { ...result, stdout: JSON.stringify(reply) };
                }
                return result;
              }
            : host.execution(slot),
      },
      target,
    );
    const line = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.domainBlocked, JSON.stringify(line));
    assert.match(line.green, /^[0-9a-f]{64}$/u, JSON.stringify(line));
    assert.equal(line.outcome, 'blocked');
    assert.ok(
      line.decision.reasons.some((entry: { code: string }) => entry.code === 'verify_stale'),
      JSON.stringify(line.decision.reasons),
    );
    assert.deepEqual(service.advances(), []);
    assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  });
}

test('scoped delivery does not reuse a green record after main moves', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'scoped');
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  const firstAdvances = service.advances().length;
  const starts = () =>
    readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length;
  const initialStarts = starts();
  row.base = world.commitOn(world.base, { 'docs-moved.md': 'upstream move\n' }, 'Move the base');
  git(world.work, ['checkout', '--quiet', row.branch]);
  const blockedExit = await deliverProject(hostFor([row]), target);
  const blockedLine = JSON.parse(world.world.lines.at(-1)!);
  assert.equal(blockedExit, EXIT.domainBlocked, JSON.stringify(blockedLine));
  assert.ok(
    blockedLine.decision.reasons.some((entry: { code: string }) => entry.code === 'verify_stale'),
    JSON.stringify(blockedLine),
  );
  assert.equal(service.advances().length, firstAdvances);
  assert.equal(starts(), initialStarts);
  git(world.work, ['merge', '--no-edit', row.base]);
  row.head = git(world.work, ['rev-parse', 'HEAD']);
  const afterMerge = hostFor([row]);
  const afterExit = await deliverProject(
    afterMerge,
    await project(afterMerge, world.work, gitPath()),
  );
  assert.equal(afterExit, EXIT.passed, world.world.lines.at(-1));
});
