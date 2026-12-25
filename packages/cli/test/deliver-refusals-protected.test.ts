// Protected-main delivery refusal checks. The other delivery refusal cases are in
// deliver-refusals.test.ts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { type CliRefusal, EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { landingAnswer } from '../../vcs-github/test/support/world.ts';

test('a protected main without a merge queue is named before the tests, with what to do', async (t) => {
  const [{ world, service, target, row, hostFor }, twin] = [await setup(t), await setup(t)];
  const snake = await setup(t, 'python');
  const open = '"branchProtectionRule":null';
  const closed = '"branchProtectionRule":{"id":"rule"}';
  /** GitHub with a main that is protected at the first look or right before the landing. */
  const github = (first: string, landing: string, at = { hostFor, row }): Host => {
    const host = at.hostFor([at.row]);
    const runner = host.github!(target.gh);
    const main = landingAnswer(at.row.base, at.row.head).data.repository.defaultBranchRef;
    const repository = { viewerPermission: 'ADMIN', mergeQueue: null, defaultBranchRef: main };
    const look = JSON.stringify({ data: { repository } });
    return {
      ...host,
      github: () => ({
        async run(...call) {
          if (call[0].some((word) => word.includes('viewerPermission')))
            return { exit: 0, stdout: Buffer.from(look.replace(open, first)) };
          const { exit, stdout } = await runner.run(...call);
          return {
            exit,
            stdout: Buffer.from(Buffer.from(stdout).toString().replace(open, landing)),
          };
        },
      }),
    };
  };
  // Main has moved since the branch began.
  row.base = world.commitOn(row.base, { 'docs/other.md': 'Independent note.\n' }, 'Independent');
  git(world.work, ['checkout', '--quiet', row.branch]);
  const early = { ...github(closed, open), execution: () => assert.fail('started a test') };
  let message = '';
  await assert.rejects(deliverProject(early, target), (error: CliRefusal) => {
    message = error.message;
    return error.code === 'queue_required';
  });
  assert.ok(message.startsWith(cures.queueRequired), message);
  // The command it gives does what it says.
  const [, repository, base] =
    /temrax verify run --repository "(.+)" --base ([0-9a-f]{40})$/u.exec(message) ?? [];
  assert.equal(base, world.base);
  const verify = ['verify', 'run', '--repository', repository!, '--base', base!];
  assert.equal(await run(verify, world.host), EXIT.passed);
  assert.equal(world.last().outcome, 'passed');
  row.base = world.base;

  // A Python project is verified with the interpreter that the delivery would take.
  const environment = { ...world.host.environment, TEMRAX_PYTHON: process.execPath };
  await assert.rejects(
    deliverProject({ ...github(closed, open, snake), environment }, snake.target),
    ({ code, message }: CliRefusal) =>
      code === 'queue_required' && message.endsWith(` --python "${process.execPath}"`),
  );

  // Protected only while the tests ran: the landing asks again and says the same.
  assert.equal(await deliverProject(github(open, closed), target), EXIT.jobBlocked);
  const late = world.last();
  assert.deepEqual([late.merge.refused, late.hint], ['queue_required', cures.queueRequired]);
  assert.deepEqual(service.advances(), []);
  // An open main is delivered as before.
  assert.equal(await deliverProject(github(open, open, twin), twin.target), EXIT.passed);
  assert.equal(twin.service.advances().length, 1);
});
