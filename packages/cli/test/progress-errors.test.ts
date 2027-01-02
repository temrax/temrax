// Outer non-terminal progress for `deliver` and `verify run` (V1.118): throwing sinks, async EPIPE, and closed-pipe subprocesses.
// Emission, lifecycle, concurrency, quiet commands, and exit-path tests live in progress.test.ts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run } from '../src/cli.ts';
import { passedOnSecond } from '../src/cures.ts';
import { guardedStderr } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import {
  createDeliverRepo,
  createVerifyRepo,
  D,
  deferred,
  PERIOD_MS,
  trackProgressTimers,
  V,
  waitForEntry,
} from './support/progress.ts';
import {
  command,
  commandWorld,
  configuration,
  FAILED,
  PASSED,
  type ToolPlan,
} from './support/test-command.ts';
import { typedIn } from './support/typed-in.ts';
import { makeHost } from './support/world.ts';

const sharedVerify = createVerifyRepo();
const sharedDeliver = createDeliverRepo('pass');
after(() => {
  sharedVerify.dispose();
  sharedDeliver.dispose();
});

test('P8a: a throwing stderr progress sink stops verify run reporting without breaking output', async (t) => {
  const timers = trackProgressTimers(t);

  // 1 & 2. verify run: initial progress write throws, then first repeat write throws.
  for (const failOnWrite of [1, 2] as const) {
    const world = sharedVerify.session(t);
    let attempts = 0;
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.lines.length;
    const pending = run(['verify', 'run', ...world.shared()], {
      ...world.host,
      output(channel, bytes) {
        attempts++;
        if (attempts === failOnWrite) throw new Error('EPIPE');
        world.host.output(channel, bytes);
      },
      execution(slot) {
        const execute = world.host.execution(slot);
        return async (request) => {
          entered.resolve();
          await gate.promise;
          return execute(request);
        };
      },
    });
    await waitForEntry(
      entered.promise,
      pending,
      'verify execution',
      () => world.lines.at(-1) ?? world.output.stderr.trim(),
    );
    if (failOnWrite === 1) {
      assert.equal(attempts, 1);
      assert.equal(timers.active(), 0);
      assert.equal(world.output.stderr, '');
    } else {
      assert.equal(attempts, 1);
      assert.equal(timers.active(), 1);
      assert.equal(world.output.stderr, V);
      t.mock.timers.tick(PERIOD_MS);
      assert.equal(attempts, 2);
      assert.equal(timers.active(), 0);
    }
    t.mock.timers.tick(110_000);
    assert.equal(attempts, failOnWrite);
    gate.resolve();
    assert.equal(await pending, EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().outcome, 'passed');
  }
});

test('P8b: a throwing stderr progress sink stops deliver reporting and keeps retry notices', async (t) => {
  const timers = trackProgressTimers(t);

  // 3 & 4. deliver: initial progress write throws, then first repeat write throws.
  for (const failOnWrite of [1, 2] as const) {
    const { world, row, hostFor } = sharedDeliver.session(t);
    typedIn(t, world.work);
    const baseHost = hostFor([row]);
    let writes = 0;
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.world.lines.length;
    const pending = run(['deliver'], {
      ...baseHost,
      output(channel, bytes) {
        writes++;
        if (writes === failOnWrite) throw new Error('EPIPE');
        baseHost.output(channel, bytes);
      },
      execution(slot) {
        const execute = baseHost.execution(slot);
        return async (request) => {
          entered.resolve();
          await gate.promise;
          return execute(request);
        };
      },
    });
    await waitForEntry(
      entered.promise,
      pending,
      'deliver execution',
      () => world.world.lines.at(-1) ?? world.world.output.stderr.trim(),
    );
    if (failOnWrite === 1) {
      assert.equal(writes, 1);
      assert.equal(timers.active(), 0);
      assert.equal(world.world.output.stderr, '');
    } else {
      assert.equal(writes, 1);
      assert.equal(timers.active(), 1);
      assert.equal(world.world.output.stderr, D);
      t.mock.timers.tick(PERIOD_MS);
      assert.equal(writes, 2);
      assert.equal(timers.active(), 0);
    }
    t.mock.timers.tick(110_000);
    assert.equal(writes, failOnWrite);
    gate.resolve();
    assert.equal(await pending, EXIT.passed);
    assert.equal(world.world.lines.length, beforeLines + 1);
    assert.equal(world.last().outcome, 'merged');
  }

  // 5. Ordinary retry notice remains independently deliverable after a failed initial progress write.
  {
    const until = join(makeHost(t).root, 'once');
    const green: ToolPlan = { write: { 'target/a.xml': PASSED } };
    const plan = {
      'plan.json': JSON.stringify({
        ...green,
        first: { write: { 'target/a.xml': FAILED }, exit: 1, until },
      }),
    };
    const world = commandWorld(t, plan, configuration([command()]));
    let failedInitial = false;
    const baseOutput = world.host.output;
    const { exit, line } = await world.verify(
      {},
      {
        output(channel, bytes) {
          if (!failedInitial) {
            failedInitial = true;
            throw new Error('EPIPE');
          }
          baseOutput(channel, bytes);
        },
      },
    );
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.equal(world.output.stderr, `${passedOnSecond(line.retried)}\n`);
  }
});

test('P8c: asynchronous stderr EPIPE on guardedStderr stops progress timer and preserves JSON output', async (t) => {
  const timers = trackProgressTimers(t);

  const makeAsyncEpipeSink = (failOnWrite: 1 | 2) => {
    let writes = 0;
    const received: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        writes += 1;
        if (writes === failOnWrite) {
          const error = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
          queueMicrotask(() => callback(error));
          return;
        }
        received.push(Buffer.from(chunk).toString('utf8'));
        callback();
      },
    });
    const sink = guardedStderr(stream);
    // Repeated guardedStderr calls reuse a single stream error/close guard without leaking listeners.
    guardedStderr(stream);
    assert.equal(stream.listenerCount('error'), 1);
    assert.equal(stream.listenerCount('close'), 1);
    return {
      sink,
      received: () => received.join(''),
      writes: () => writes,
    };
  };

  // 1 & 2. verify run with async EPIPE on write 1 and write 2.
  for (const failOnWrite of [1, 2] as const) {
    const world = sharedVerify.session(t);
    const { sink, received, writes } = makeAsyncEpipeSink(failOnWrite);
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.lines.length;
    const pending = run(['verify', 'run', ...world.shared()], {
      ...world.host,
      output: (_channel, bytes) => {
        sink.write(bytes);
      },
      onStderrError: (listener) => sink.onBroken(listener),
      execution(slot) {
        const execute = world.host.execution(slot);
        return async (request) => {
          entered.resolve();
          await gate.promise;
          return execute(request);
        };
      },
    });
    await waitForEntry(
      entered.promise,
      pending,
      'verify execution',
      () => world.lines.at(-1) ?? world.output.stderr.trim(),
    );
    await Promise.resolve();
    if (failOnWrite === 1) {
      assert.equal(writes(), 1);
      assert.equal(timers.active(), 0);
      assert.equal(received(), '');
    } else {
      assert.equal(writes(), 1);
      assert.equal(timers.active(), 1);
      assert.equal(received(), V);
      t.mock.timers.tick(PERIOD_MS);
      await Promise.resolve();
      assert.equal(writes(), 2);
      assert.equal(timers.active(), 0);
    }
    t.mock.timers.tick(110_000);
    assert.equal(writes(), failOnWrite);
    gate.resolve();
    assert.equal(await pending, EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().outcome, 'passed');
  }

  // 3 & 4. deliver with async EPIPE on write 1 and write 2.
  for (const failOnWrite of [1, 2] as const) {
    const { world, row, hostFor } = sharedDeliver.session(t);
    typedIn(t, world.work);
    const baseHost = hostFor([row]);
    const { sink, received, writes } = makeAsyncEpipeSink(failOnWrite);
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.world.lines.length;
    const pending = run(['deliver'], {
      ...baseHost,
      output: (_channel, bytes) => {
        sink.write(bytes);
      },
      onStderrError: (listener) => sink.onBroken(listener),
      execution(slot) {
        const execute = baseHost.execution(slot);
        return async (request) => {
          entered.resolve();
          await gate.promise;
          return execute(request);
        };
      },
    });
    await waitForEntry(
      entered.promise,
      pending,
      'deliver execution',
      () => world.world.lines.at(-1) ?? world.world.output.stderr.trim(),
    );
    await Promise.resolve();
    if (failOnWrite === 1) {
      assert.equal(writes(), 1);
      assert.equal(timers.active(), 0);
      assert.equal(received(), '');
    } else {
      assert.equal(writes(), 1);
      assert.equal(timers.active(), 1);
      assert.equal(received(), D);
      t.mock.timers.tick(PERIOD_MS);
      await Promise.resolve();
      assert.equal(writes(), 2);
      assert.equal(timers.active(), 0);
    }
    t.mock.timers.tick(110_000);
    assert.equal(writes(), failOnWrite);
    gate.resolve();
    assert.equal(await pending, EXIT.passed);
    assert.equal(world.world.lines.length, beforeLines + 1);
    assert.equal(world.last().outcome, 'merged');
  }
});

test('P8d: real CLI subprocess survives a closed stderr pipe and still reports on open stderr', async (t) => {
  const mainPath = fileURLToPath(import.meta.resolve('../src/main.ts'));
  const sandbox = makeHost(t).root;
  const runSubprocess = (
    name: string,
    args: readonly string[],
    cwd: string,
    closeStderr: boolean,
  ) => {
    const home = join(sandbox, name);
    mkdirSync(home, { recursive: true });
    return new Promise<{
      readonly code: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [mainPath, ...args], {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      if (closeStderr) {
        child.stderr.destroy();
      } else {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
      }
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
  };

  // Run the four independent subprocess checks in parallel, each with its own home folder.
  const [verifyClosed, deliverClosed, verifyOpen, deliverOpen] = await Promise.all([
    runSubprocess(
      'vc',
      ['verify', 'run', '--repository', sandbox, '--base', '0'.repeat(40)],
      sandbox,
      true,
    ),
    runSubprocess('dc', ['deliver'], sandbox, true),
    runSubprocess(
      'vo',
      ['verify', 'run', '--repository', sandbox, '--base', '0'.repeat(40)],
      sandbox,
      false,
    ),
    runSubprocess('do', ['deliver'], sandbox, false),
  ]);

  // Closed stderr (async EPIPE): both verify run and deliver finish cleanly with one JSON line.
  assert.equal(verifyClosed.code, EXIT.refused, verifyClosed.stdout);
  const verifyLines = verifyClosed.stdout.trim().split(/\r?\n/u);
  assert.equal(verifyLines.length, 1);
  const verifyJson = JSON.parse(verifyLines[0]!);
  assert.equal(verifyJson.command, 'verify');
  assert.equal(verifyJson.exit, EXIT.refused);

  assert.equal(deliverClosed.code, EXIT.refused, deliverClosed.stdout);
  const deliverLines = deliverClosed.stdout.trim().split(/\r?\n/u);
  assert.equal(deliverLines.length, 1);
  const deliverJson = JSON.parse(deliverLines[0]!);
  assert.equal(deliverJson.command, 'deliver');
  assert.equal(deliverJson.exit, EXIT.refused);

  // Valid twin (open stderr): both commands emit their start progress line on stderr and JSON on stdout.
  assert.equal(verifyOpen.code, EXIT.refused, verifyOpen.stdout);
  assert.equal(verifyOpen.stderr, V);
  assert.equal(JSON.parse(verifyOpen.stdout.trim()).command, 'verify');

  assert.equal(deliverOpen.code, EXIT.refused, deliverOpen.stdout);
  assert.equal(deliverOpen.stderr, D);
  assert.equal(JSON.parse(deliverOpen.stdout.trim()).command, 'deliver');
});
