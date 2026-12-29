// End-to-end CLI visibility while waiting for a slot: both `temrax verify run` and `temrax slot run`
// print one reassuring stderr line naming the holder and timestamp after the wait delay, while
// keeping stdout strictly one JSON line.
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executionDefaults } from '@temrax/core/execution';
import { openSlots } from '@temrax/slots';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { APPROVE, SHARED, config, stateWorld } from './support/verify-state-dir.ts';
import { makeWorld } from './support/world.ts';

async function until(
  ready: () => Promise<boolean> | boolean,
  running: Promise<unknown>,
  message: string,
) {
  let ended = false;
  const finish = () => {
    ended = true;
  };
  void running.then(finish, finish);
  while (!ended) {
    if (await ready()) return;
    if (!ended) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await running;
  assert.ok(await ready(), message);
}

const gated = (latch: string) => [
  process.execPath,
  '-e',
  `const { existsSync } = require('node:fs');
   const end = Date.now() + 120000;
   const poll = setInterval(() => {
     if (!existsSync(${JSON.stringify(latch)}) || Date.now() > end) {
       clearInterval(poll);
       process.stdout.write('done');
     }
   }, 20);`,
];

test('temrax verify run prints one reassuring stderr line while waiting behind an active slot hold', async (t) => {
  const world = stateWorld(t, config());
  const slots = openSlots({
    stateRoot: world.state,
    settings: { ...executionDefaults, slots: { ...executionDefaults.slots, ...SHARED } },
  });
  const held = await slots.acquire({ request: 'load' }, { label: 'review' });
  assert.equal(await world.verify('approve', ...APPROVE), EXIT.passed);

  const running = world.verify('run', '--approval', world.line().approval);
  try {
    await until(
      () => world.output.stderr.includes('Waiting for a free slot'),
      running,
      'verify run did not print the slot-wait notice while queued',
    );
    const notices = world.output.stderr
      .trim()
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('Waiting for '));
    assert.equal(notices.length, 1);
    assert.match(
      notices[0]!,
      new RegExp(
        `^Waiting for a free slot \\(held by review pid ${process.pid} since \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC\\)\\. Nothing is wrong\\. This run starts automatically when a slot is free\\.$`,
        'u',
      ),
    );
  } finally {
    await held.release();
    await running;
  }

  assert.equal(await running, EXIT.passed);
  assert.equal(world.line().outcome, 'passed');
  const noticesAfter = world.output.stderr
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.startsWith('Waiting for '));
  assert.equal(noticesAfter.length, 1);
});

test('temrax slot run prints one reassuring stderr line while waiting and stays quiet when uncontested', async (t) => {
  const world = makeWorld(t);
  const configDir = join(world.root, 'slot-config');
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, 'temrax.config.json'),
    JSON.stringify({
      schemaVersion: 3,
      execution: { slots: { load: 1, acquisitionDeadlineMs: 60_000 }, resources: [] },
    }),
  );
  const resolvedConfig = realpathSync.native(configDir);

  // Uncontested run emits no slot-wait line.
  const quietStderr: string[] = [];
  const quietStdout: string[] = [];
  const quietExit = await run(
    [
      'slot',
      'run',
      '--cwd',
      world.root,
      '--config-dir',
      resolvedConfig,
      '--label',
      'quick',
      '--',
      process.execPath,
      '-e',
      'process.stdout.write("ok")',
    ],
    {
      ...world.host,
      write: (line) => quietStdout.push(line),
      output: (channel, bytes) => {
        if (channel === 'stderr') quietStderr.push(Buffer.from(bytes).toString('utf8'));
      },
    },
  );
  assert.equal(quietExit, EXIT.passed);
  assert.equal(quietStdout.length, 1);
  assert.equal(quietStderr.join(''), '');

  // Contended run emits one stderr wait line naming the active holder, then completes cleanly.
  const latch = join(world.root, 'latch');
  writeFileSync(latch, '');
  const holderStdout: string[] = [];
  const waiterStdout: string[] = [];
  let waiterStderr = '';
  const slots = openSlots({
    stateRoot: placesOf(world.home).state,
    settings: {
      ...executionDefaults,
      slots: { ...executionDefaults.slots, load: 1, acquisitionDeadlineMs: 60_000 },
    },
  });

  const holder = run(
    [
      'slot',
      'run',
      '--cwd',
      world.root,
      '--config-dir',
      resolvedConfig,
      '--label',
      'review',
      '--',
      ...gated(latch),
    ],
    {
      ...world.host,
      write: (line) => holderStdout.push(line),
    },
  );
  let waiter: Promise<number> | undefined;
  try {
    await until(
      async () => (await slots.status()).holds.length === 1,
      holder,
      'slot holder did not acquire the slot',
    );
    waiter = run(
      [
        'slot',
        'run',
        '--cwd',
        world.root,
        '--config-dir',
        resolvedConfig,
        '--label',
        'build',
        '--',
        process.execPath,
        '-e',
        'process.stdout.write("after")',
      ],
      {
        ...world.host,
        write: (line) => waiterStdout.push(line),
        output: (channel, bytes) => {
          if (channel === 'stderr') waiterStderr += Buffer.from(bytes).toString('utf8');
        },
      },
    );
    await until(
      () => waiterStderr.includes('Waiting for a free slot'),
      waiter,
      'slot run did not print the slot-wait notice while queued',
    );
    const notices = waiterStderr
      .trim()
      .split(/\r?\n/u)
      .filter((line) => line.startsWith('Waiting for '));
    assert.equal(notices.length, 1);
    assert.match(
      notices[0]!,
      new RegExp(
        `^Waiting for a free slot \\(held by review pid ${process.pid} since \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} UTC\\)\\. Nothing is wrong\\. This run starts automatically when a slot is free\\.$`,
        'u',
      ),
    );
  } finally {
    rmSync(latch, { force: true });
    await Promise.allSettled([holder, waiter]);
  }

  assert.equal(await holder, EXIT.passed);
  assert.equal(await waiter!, EXIT.passed);
  assert.equal(holderStdout.length, 1);
  assert.equal(waiterStdout.length, 1);
  const waiterAnswer = JSON.parse(waiterStdout[0]!) as { waited: { reason: string } | null };
  assert.equal(waiterAnswer.waited?.reason, 'slot');
});
