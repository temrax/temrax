// A wait that sees its job running still notices what has to stop it: it asks for the cancellation
// instead of looking again. The supervisor is scripted, so the job is seen running without an end.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { executionWith } from '../src/execution.ts';
import type { Command, State } from '../src/windows/index.ts';
import { temporary } from './support/temporary.ts';

const terminal: State = {
  state: 'confirmed-end',
  root: { pid: 17, created: 'fixture-birth' },
  exitCode: 1,
  output: 'complete',
  lostBytes: 0,
};

/** Runs one command whose job is seen running until it is cancelled; `look` follows each look. */
async function run(
  t: TestContext,
  stops: { readonly signal?: AbortSignal; readonly deadline?: number },
  look: (looks: number, output: (bytes: Buffer) => void) => void = () => {},
) {
  let looks = 0;
  let cancels = 0;
  let capture: NonNullable<Command['capture']> | undefined;
  const slot = mkdtempSync(join(temporary(), 'temrax-stop-'));
  t.after(() => rmSync(slot, { recursive: true, force: true }));
  const execute = executionWith(
    {
      async start(folder, command) {
        capture = command.capture;
        return { slot: folder, generation: 1, token: randomUUID() };
      },
      seenRunning() {
        assert.equal(cancels, 0, 'a stopped job is not looked at again');
        look(++looks, (bytes) => capture!.output('stdout', bytes));
        return true;
      },
      inspect: () => assert.fail('a job seen running is not inspected'),
      cancel() {
        cancels++;
        capture!.closed();
        return terminal;
      },
    },
    slot,
  );
  const command = { executable: process.execPath, cwd: slot, args: [], env: {}, input: '' };
  const outcome = execute({ ...command, ...stops });
  return { outcome, counts: () => ({ looks, cancels }) };
}

test('an abort stops a job that is seen running', async (t) => {
  const abort = new AbortController();
  const { outcome, counts } = await run(t, { signal: abort.signal }, (looks) => {
    if (looks === 3) abort.abort();
  });
  const { aborted, expired, confirmedEnd } = await outcome;
  assert.deepEqual([aborted, expired, confirmedEnd], [true, false, true]);
  assert.deepEqual(counts(), { looks: 3, cancels: 1 });
});

test('a deadline stops a job that is seen running', async (t) => {
  const deadline = Date.now() + 200;
  const { outcome, counts } = await run(t, { deadline });
  const { aborted, expired, confirmedEnd } = await outcome;
  assert.ok(Date.now() >= deadline);
  assert.deepEqual([aborted, expired, confirmedEnd], [false, true, true]);
  assert.ok(counts().looks > 0);
  assert.equal(counts().cancels, 1);
});

test('more output than is kept stops a job that is seen running; the full amount does not', async (t) => {
  const most = Buffer.alloc(32 * 1024 * 1024);
  const { outcome, counts } = await run(t, {}, (looks, output) => {
    if (looks === 1) output(most);
    if (looks === 4) output(Buffer.from('x'));
  });
  await assert.rejects(outcome, /output-incomplete/u);
  assert.deepEqual(counts(), { looks: 4, cancels: 1 });
});
