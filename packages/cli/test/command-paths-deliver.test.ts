import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import test from 'node:test';
import { stackRequestDigest } from '@temrax/schema/stack-protocol';
import { commandMember, commandTool } from '@temrax/verify';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { gitPath } from './support/world.ts';

const reason = 'No changed path matched this command.';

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
