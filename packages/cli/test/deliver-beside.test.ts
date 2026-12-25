// A delivery while another worktree of the same clone verifies. Both write into one journal. What the
// other one finds in its own tree is no reason to stop this one; what it finds in this tree is.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../src/cli.ts';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

/** It waits as long as `hold` lies beside the checkout and fails when `fail` does. */
const TEST = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
const beside = (name) => new URL('../../' + name, import.meta.url);
appendFileSync(beside('starts'), basename(process.cwd()) + '\\n');
test('does as it is told', async () => {
  if (existsSync(beside('hold'))) writeFileSync(beside('held'), '');
  while (existsSync(beside('hold'))) await new Promise((resolve) => setTimeout(resolve, 50));
  if (existsSync(beside('fail'))) throw new Error('told to fail');
});
`;

/** Delivers one change. When its test has ended, `meanwhile` runs before anything judges it. */
async function world(t: TestContext) {
  const { world, hostFor, row, service } = await setup(t);
  const { work, base } = world;
  const { root } = world.world;
  const commit = (folder: string, name: string, text: string) => {
    writeFileSync(join(folder, name), text);
    git(folder, ['add', '--all']);
    git(folder, ['commit', '--quiet', '--message', name]);
    return git(folder, ['rev-parse', 'HEAD']).trim();
  };
  row.head = commit(work, 'test/a.test.mjs', TEST);
  const other = join(root, 'other');
  git(work, ['worktree', 'add', '--quiet', '--detach', other]);
  const lines: string[] = [];
  const verifyIn = async (folder: string) => {
    const argv = ['verify', 'run', '--repository', folder, '--base', base, '--git', gitPath()];
    const exit = await run(argv, { ...world.host, write: (line) => void lines.push(line) });
    const { reason, green } = JSON.parse(lines.at(-1)!);
    return { exit, reason, green };
  };
  const verify = async () => {
    const { exit, reason } = await verifyIn(other);
    return { exit, reason };
  };
  /** The gate by hand, with a green run of this worktree. */
  const gate = async (green: string) => {
    const tools = ['--git', gitPath(), '--gh', gitPath()];
    const pull = ['--repository-name', NAME, '--pull-request', String(PULL), '--green', green];
    const argv = ['gate', '--vcs', 'github', '--repository', work, ...tools, ...pull];
    const exit = await run(argv, hostFor([row]));
    const reasons = world.last().decision?.reasons.map(({ code }: { code: string }) => code);
    return { exit, reasons, landed: service.advances().length };
  };
  const deliver = async (meanwhile: () => Promise<void>) => {
    const host = hostFor([row]);
    let left = true;
    const execution = (slot: string): Execution => {
      const real = host.execution(slot);
      if (basename(slot) !== 'adapter') return real;
      return async (request) => {
        if (left && JSON.parse(request.input).operation === 'evidence') {
          left = false;
          await meanwhile();
        }
        return real(request);
      };
    };
    const exit = await deliverProject({ ...host, execution }, await project(host, work, gitPath()));
    assert.equal(left, false);
    return { exit, answer: world.last(), landed: service.advances().length };
  };
  return { ...{ root, other, commit, verify, deliver, gate }, verifyHere: () => verifyIn(work) };
}

test('a delivery lands beside a red run and beside an unfinished run of another change', async (t) => {
  const w = await world(t);
  w.commit(w.other, 'src/other.mjs', 'export const other = 1;\n');
  const [fail, hold, held] = ['fail', 'hold', 'held'].map((name) => join(w.root, name));
  const red = await w.deliver(async () => {
    writeFileSync(fail!, '');
    assert.deepEqual(await w.verify(), { exit: EXIT.domainBlocked, reason: 'red_evidence' });
    rmSync(fail!);
  });
  assert.deepEqual([red.exit, red.landed], [EXIT.passed, 1], JSON.stringify(red.answer));
  const starts = () => readFileSync(join(w.root, 'starts'), 'utf8').split('\n');
  const here = () => starts().filter((name) => name !== '' && name !== basename(w.other)).length;
  assert.equal(here(), 1);

  let running: ReturnType<typeof w.verify> | undefined;
  const open = await w.deliver(async () => {
    writeFileSync(hold!, '');
    running = w.verify();
    for (const end = Date.now() + 60_000; !existsSync(held!); await delay(50))
      assert.ok(Date.now() < end, 'the other test did not begin');
  });
  assert.deepEqual([open.exit, open.landed], [EXIT.passed, 2], JSON.stringify(open.answer));
  // The newer failure on other files leaves the landing alone and stops the earlier run from being
  // taken over: the test has run once more.
  assert.equal(here(), 2);
  assert.notEqual(open.answer.green, red.answer.green);
  assert.ok(existsSync(hold!));
  rmSync(hold!);
  assert.deepEqual(await running, { exit: EXIT.passed, reason: null });
});

test('a green run lands at the gate until this worktree has a newer failure', async (t) => {
  const w = await world(t);
  const fail = join(w.root, 'fail');
  const { green } = await w.verifyHere();
  const lands = await w.gate(green);
  assert.deepEqual([lands.exit, lands.landed], [EXIT.passed, 1], JSON.stringify(lands));
  writeFileSync(fail, '');
  assert.equal((await w.verifyHere()).reason, 'red_evidence');
  rmSync(fail);
  const stopped = await w.gate(green);
  assert.deepEqual([stopped.exit, stopped.landed], [EXIT.domainBlocked, 1]);
  assert.deepEqual(stopped.reasons, ['verify_stale']);
});

test('a failure of another worktree in the same tree stops the delivery', async (t) => {
  const w = await world(t);
  // Another commit with the same files.
  git(w.other, ['commit', '--allow-empty', '--quiet', '--message', 'Nothing']);
  const fail = join(w.root, 'fail');
  const { exit, answer, landed } = await w.deliver(async () => {
    writeFileSync(fail, '');
    assert.deepEqual(await w.verify(), { exit: EXIT.domainBlocked, reason: 'red_evidence' });
    rmSync(fail);
  });
  assert.deepEqual([exit, landed], [EXIT.domainBlocked, 0], JSON.stringify(answer));
  const reasons = answer.decision.reasons.map(({ code }: { code: string }) => code);
  assert.deepEqual(reasons, ['verify_stale']);

  // Nobody knows yet how a test ends that still runs on the same tree.
  const [hold, held] = [join(w.root, 'hold'), join(w.root, 'held')];
  let running: ReturnType<typeof w.verify> | undefined;
  const open = await w.deliver(async () => {
    writeFileSync(hold, '');
    running = w.verify();
    for (const end = Date.now() + 60_000; !existsSync(held); await delay(50))
      assert.ok(Date.now() < end, 'the other test did not begin');
  });
  assert.deepEqual([open.exit, open.landed], [EXIT.domainBlocked, 0], JSON.stringify(open.answer));
  rmSync(hold);
  assert.deepEqual(await running, { exit: EXIT.passed, reason: null });
});
