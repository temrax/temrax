// The plain supervisor of the tests against the shipped one: the same answer for a job that ends by
// itself, and no answer at all for a job that has to be stopped.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { nativeExecution, type Execution } from '@temrax/supervisor/execution';
import { testExecution, usePlainSupervisor } from './support/plain-supervisor.ts';
import { makeHost } from './support/world.ts';

const ECHO = `
process.stdin.on('data', (bytes) => process.stdout.write('in ' + bytes));
process.stdin.on('end', () => {
  process.stderr.write(process.cwd() + ' ' + process.env.INVENTED + ' ' + process.argv[1]);
  process.exitCode = 7;
});`;
const WAIT = 'setTimeout(() => {}, 60_000)';

function command(t: TestContext) {
  const { root, home } = makeHost(t);
  const cwd = join(root, 'a folder');
  mkdirSync(cwd);
  const environment = {
    INVENTED: 'välue',
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
  };
  return {
    slot: (name: string) => join(home, '.temrax', 'state', name),
    input: {
      executable: process.execPath,
      cwd,
      args: ['-e', ECHO, 'a "quoted" word'],
      env: environment,
      input: 'text',
    },
  };
}

const told = async (execution: Execution, input: Parameters<Execution>[0]) => {
  const { ticket, terminal, ...answer } = await execution(input);
  assert.ok(ticket);
  assert.ok(terminal?.state === 'confirmed-end');
  const { root, ...end } = terminal;
  assert.ok(root.pid > 0);
  const receipt = existsSync(join(ticket.slot, `generation-${ticket.generation}`, 'receipt'));
  return { answer: { ...answer, end }, receipt };
};

test('the shipped supervisor stays the default, and the plain one tells the same of a job that ends', async (t) => {
  const { slot, input } = command(t);
  const shipped = await told(testExecution(slot('default')), input);
  usePlainSupervisor();
  const plain = await told(testExecution(slot('plain')), input);
  assert.deepEqual([shipped.receipt, plain.receipt], [true, false]);
  assert.deepEqual(plain.answer, shipped.answer);
  assert.equal(plain.answer.code, 7);
  assert.equal(plain.answer.stdout, 'in text');
  assert.equal(plain.answer.stderr, `${input.cwd} välue a "quoted" word`);
});

test('a program that is not there starts under neither', async (t) => {
  const { slot, input } = command(t);
  const missing = { ...input, executable: input.executable + '-missing' };
  for (const execution of [nativeExecution(slot('real')), testExecution(slot('plain'))])
    await assert.rejects(execution(missing), { message: 'end-unconfirmed' });
});

test('a job that has to be stopped gets an answer from the shipped supervisor only', async (t) => {
  const { slot, input } = command(t);
  const endless = { ...input, args: ['-e', WAIT] };
  const soon = () => ({ ...endless, deadline: Date.now() + 3000 });
  const shipped = await nativeExecution(slot('real'))(soon());
  assert.equal(shipped.expired, true);
  await assert.rejects(testExecution(slot('late'))(soon()), Error);
  await assert.rejects(
    testExecution(slot('aborted'))({ ...endless, signal: AbortSignal.timeout(1000) }),
    Error,
  );
});

test('a slot runs its command with the plain supervisor and lets go', async (t) => {
  const { slot, input } = command(t);
  const slots = openSlots({ stateRoot: slot(''), settings: executionDefaults });
  const hold = await slots.acquire({ request: 'load' }, { label: 'plain' });
  let output = '';
  const { env, executable, cwd } = input;
  const outcome = await hold.run(
    {
      executable,
      cwd,
      args: ['-e', 'console.log("out"); process.exitCode = 5'],
      env,
      inherit: false,
    },
    { output: (_channel, bytes) => (output += bytes) },
  );
  assert.deepEqual(outcome, { outcome: 'ended', exitCode: 5, output: 'complete', cancel: null });
  assert.equal(output, 'out\n');
  await hold.release();
  assert.deepEqual((await slots.status()).holds, []);
});

// Whole tests of the commands that run jobs. They keep the shipped supervisor.
const WHOLE = {
  'verify run': ['verify.test.ts', 'claim-7-verify-run.test.ts'],
  deliver: ['deliver.test.ts', 'deliver-exit-code.test.ts'],
  gate: ['gate-green.test.ts', 'gate-github-verify.test.ts'],
  qa: ['qa-review.test.ts', 'qa-provider.test.ts'],
  'review run': ['review-outcomes.test.ts', 'review-delivery.test.ts'],
};
for (const [name, files] of Object.entries(WHOLE))
  test(`${name}: whole tests keep the shipped supervisor`, () => {
    for (const file of files)
      assert.doesNotMatch(
        readFileSync(join(import.meta.dirname, file), 'utf8'),
        /plain-supervisor/,
      );
  });
