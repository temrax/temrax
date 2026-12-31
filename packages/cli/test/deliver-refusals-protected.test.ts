// Protected-main delivery checks. The other delivery refusal cases are in
// deliver-refusals.test.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { branchRules, classicRule } from '../../vcs-github/test/support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a protected main without a merge queue is tested and judged, and the landing is left to GitHub', async (t) => {
  const [at, twin] = [await setup(t, 'counted'), await setup(t)];
  const snake = await setup(t, 'python');
  const { world, service, remote, target, row, hostFor } = at;
  const open = branchRules();
  const closed = branchRules([], classicRule('requiresApprovingReviews'));
  const starts = () => readFileSync(join(world.world.root, 'starts'), 'utf8');
  const handedOver = () => {
    const { outcome, hint, next } = world.last();
    const merge = `gh pr merge 7 --repo ${NAME} --squash --match-head-commit ${row.head}`;
    const change = {
      repository: NAME,
      id: 7,
      target: 'main',
      base: row.base,
      head: row.head,
      merge,
    };
    const asks = [{ name: 'pull_request' }];
    const shape = { commits: 1, hasMerge: false };
    assert.deepEqual(
      [outcome, hint, next.merge],
      ['verified', cures.verified({ ...change, asks, shape, folder: null }), merge],
    );
    assert.deepEqual(service.advances(), []);
  };
  // Main has moved since the branch began, and is protected at the first look.
  row.base = world.commitOn(row.base, { 'docs/other.md': 'Independent note.\n' }, 'Independent');
  git(world.work, ['checkout', '--quiet', row.branch]);
  remote.rules = closed;
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  handedOver();
  assert.equal(starts(), 'S');
  // The change can be verified by hand, against the commit where its branch began.
  const verify = ['verify', 'run', '--repository', world.work, '--base', world.base];
  assert.equal(await run(verify, world.host), EXIT.passed);
  assert.equal(world.last().outcome, 'passed');
  row.base = world.base;

  // A Python project is verified there with the interpreter that the delivery takes.
  snake.remote.rules = closed;
  const folder = join(snake.world.world.root, 'external');
  mkdirSync(folder);
  const interpreter = join(folder, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(interpreter, 'an interpreter that is never started', { mode: 0o700 });
  const started = new Set<string>();
  const host = snake.hostFor([snake.row]);
  const python: Host = {
    ...host,
    environment: { ...world.host.environment, VIRTUAL_ENV: undefined, TEMRAX_PYTHON: interpreter },
    execution: (slot) => {
      const execute = host.execution(slot);
      return async (request) => {
        if (request.executable === host.node) return execute(request);
        started.add(request.executable);
        throw new Error('stopped in the test');
      };
    },
  };
  await assert.rejects(deliverProject(python, snake.target), { message: 'stopped in the test' });
  assert.deepEqual([...started], [interpreter]);
  assert.deepEqual(snake.service.advances(), []);

  // Protected only while the tests ran: the landing asks again and says the same.
  remote.rules = open;
  at.onLanding(() => void (remote.rules = closed));
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.passed);
  handedOver();
  // An open main is delivered as before.
  assert.equal(await deliverProject(twin.hostFor([twin.row]), twin.target), EXIT.passed);
  assert.equal(twin.world.last().outcome, 'merged');
  assert.equal(twin.service.advances().length, 1);
});
