import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { localEvidenceStore } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { reportedInGreenRun } from '../src/commands/values.ts';
import { EXIT } from '../src/outcome.ts';
import { command, commandWorld, configuration } from './support/test-command.ts';
import { PROJECT, verifyWorld } from './support/verify.ts';
import { makeHost } from './support/world.ts';

const suite = (fail: boolean) => `import test from 'node:test';
test('order', async (t) => {
  await t.test('balance-after=2', () => {});
  await t.test('never=1', {skip:true}, () => {});
  await t.test('wip=1',{todo:true},()=>{throw Error('still to do')});
  ${fail ? "throw Error('later failure');" : ''}
});`;
const balance = { name: 'balance-after', seen: ['2'], withheld: null };
const values = (root: string, green: string) =>
  reportedInGreenRun(localEvidenceStore(join(root, 'verify', 'evidence')), green);

test('interrupting verification removes the proof already written by the command', async (t) => {
  const witness = join(makeHost(t).root, 'started');
  const world = commandWorld(
    t,
    {
      'tool.mjs': `
      import {writeFileSync,renameSync} from 'node:fs';
      const proof=process.env.TEMRAX_PROOF;
      const witness=${JSON.stringify(witness)};
      writeFileSync(proof,'balance-after=2\\n');
      writeFileSync(witness+'.tmp', proof);
      renameSync(witness+'.tmp',witness);
      setInterval(()=>{}, 1000);
    `,
    },
    configuration([command({ args: ['tool.mjs'], reports: 'stdout' })]),
  );
  const before = process.listeners('SIGTERM');
  const running = world.verify();
  const ended = running.then(() => true);
  while (!existsSync(witness)) {
    if (await Promise.race([ended, delay(25, false)]))
      assert.fail('command ended before writing proof');
  }
  const proof = readFileSync(witness, 'utf8');
  const present = existsSync(proof);
  for (const listener of process.listeners('SIGTERM'))
    if (!before.includes(listener)) listener('SIGTERM');
  const { exit, line } = await running;
  assert.ok(present);
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.reason, 'interrupted', JSON.stringify(line));
  assert.equal(existsSync(proof), false);
});

for (const fail of [true, false]) {
  test(`a Node subtest reports a value only when its parent passes (failure ${fail})`, async (t) => {
    const world = verifyWorld(
      t,
      {
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
      },
      { ...PROJECT, 'test/a.test.mjs': suite(fail) },
    );
    const exit = await run(['verify', 'run', ...world.shared()], world.host);
    const line = world.line();
    assert.equal(exit, fail ? EXIT.domainBlocked : EXIT.passed, JSON.stringify(line));
    if (fail) return assert.equal(line.green, null);
    const steps = await values(join(world.home, '.temrax', 'state'), line.green);
    assert.deepEqual(
      steps?.map(({ command, reported }) => ({ command, reported })),
      [{ command: null, reported: { problem: null, names: [balance] } }],
    );
  });
}

test('the Node command index carries only values from the final passing attempt', async (t) => {
  const config = configuration([
    command({ args: ['--test', '--test-reporter=junit', 'order.test.mjs'], reports: 'stdout' }),
  ]);
  const world = commandWorld(
    t,
    {
      'order.test.mjs': `import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import test from 'node:test';
test('order', async (t) => {
  const retry=existsSync('target/ran');
  await t.test('balance-after='+(retry ? 2 : -1), () => {});
  if (!retry) {
    mkdirSync('target',{recursive:true});
    writeFileSync('target/ran','1');
    throw Error('first attempt');
  }
});`,
    },
    config,
  );
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.passed, JSON.stringify(line));
  const steps = await values(join(world.home, '.temrax', 'state'), line.green);
  assert.deepEqual(
    steps?.map(({ command, reported }) => ({ command, reported })),
    [{ command: 'tests', reported: { problem: null, names: [balance] } }],
  );
});
