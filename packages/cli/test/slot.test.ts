// `temrax slot` through the CLI entry (REQ-CORE-005): the operations and their allow-lists, the
// configuration rule, a real command run in a hold through the supervisor, the wait reasons the
// command emits into the observation inbox, cancel, reap and the operator release, and claim 8 at
// the command boundary. Holders, labels and folders are invented; holds of ended processes are
// written as records with invented identities this host proves ended.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { slotStateLocation } from '@temrax/core/execution';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { OPERATOR_LOG } from '../src/slot.ts';
import { makeWorld, type World } from './support/world.ts';

const linux = process.platform !== 'win32';
const node = process.execPath;
const zero = ['00000000', '0000', '0000', '0000', '000000000000'].join('-');

// Each call reads its own output line, so calls may run side by side in one world.
async function slot(world: World, ...argv: string[]) {
  const own: string[] = [];
  const write = (line: string) => {
    own.push(line);
    world.lines.push(line);
  };
  const exit = await run(['slot', ...argv], { ...world.host, write });
  assert.equal(own.length, 1, 'one output line per command');
  return { exit, line: JSON.parse(own[0]!) as Record<string, unknown> };
}
/** A process identity of this platform's form that no living process has. */
const endedHolder = (pid: number) => ({
  pid,
  created: linux
    ? ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':12345'
    : '133000000000000000',
});
/** The other platform's form: this host can never judge it. */
const foreignHolder = (pid: number) => ({
  pid,
  created: linux
    ? '133000000000000000'
    : ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':12345',
});
const acquisition = (n: number) => n.toString(16).padStart(32, 'b');
const holdOf = (n: number, holder: { pid: number; created: string }, job: unknown = null) => ({
  acquisition: acquisition(n),
  holder,
  label: 'toy',
  slots: [n],
  acquiredAt: '2026-01-01T00:00:00.000Z',
  deadline: '2026-01-01T01:00:00.000Z',
  job,
  leases: [],
  cancel: null,
});
function writeState(world: World, load: unknown[], stateDir = 'default') {
  const location = slotStateLocation(placesOf(world.home).state, stateDir);
  mkdirSync(location, { recursive: true });
  const record = { schemaVersion: 1, revision: 1, load, window: null, waiting: [], reaped: [] };
  writeFileSync(join(location, 'state.json'), JSON.stringify(record));
  return location;
}
/** A project folder holding a configuration of its own. */
function project(world: World, config: unknown): string {
  const folder = join(
    world.root,
    `project-${world.lines.length}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(folder);
  writeFileSync(join(folder, 'temrax.config.json'), JSON.stringify(config));
  return realpathSync.native(folder);
}
const V3 = (slots: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  schemaVersion: 3,
  execution: { slots, resources: [] },
  ...extra,
});
const print = (text: string) => [node, '-e', `process.stdout.write(${JSON.stringify(text)})`];
const sleep = (ms: number) => [
  node,
  '-e',
  `setTimeout(() => process.stdout.write('slept'), ${ms})`,
];
/**
 * A command that runs while the file `latch` exists, after at most 120 s. The test creates the
 * file before it starts the command and removes it when the command may end (an event the test
 * decides); a failing test, or the removal of the test's folder, removes it too.
 */
const gated = (latch: string) => [
  node,
  '-e',
  `const { existsSync } = require('node:fs');
   const end = Date.now() + 120000;
   const poll = setInterval(() => {
     if (!existsSync(${JSON.stringify(latch)}) || Date.now() > end) {
       clearInterval(poll);
       process.stdout.write('slept');
     }
   }, 20);`,
];
const until = async (accepts: () => Promise<boolean>, ms = 120_000) => {
  const deadline = Date.now() + ms;
  while (!(await accepts())) {
    if (Date.now() > deadline) throw new Error('test-observation-deadline');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
};

test('slot is a command of this phase; its operations and options are allow-lists', async (t) => {
  const world = makeWorld(t);
  const dir = world.root;
  for (const argv of [
    [],
    ['up'],
    ['status', 'extra'],
    ['status', '--cwd', dir],
    ['status', '--config-dir=x'],
    ['cancel', '--acquisition', 'not-an-acquisition'],
    ['release', '--operator', acquisition(1), '--reason', 'tired'],
    ['run', '--cwd', dir, '--lanes', '0', '--', ...print('x')],
    ['run', '--cwd', dir, '--lanes', 'two', '--', ...print('x')],
    ['run', '--cwd', dir, '--lanes', '1', '--exclusive', '--', ...print('x')],
    ['run', '--cwd', dir, '--label', 'Toy Label', '--', ...print('x')],
    ['run', '--cwd', dir, '--delivery', '../toy', '--', ...print('x')],
    ['run', '--cwd', dir, '--', 'node', '-e', '1'],
    ['run', '--cwd', 'relative/folder', '--', ...print('x')],
    ['run', '--cwd', join(dir, 'absent'), '--', ...print('x')],
    ['run', '--cwd', dir, '--shell', '--', ...print('x')],
  ]) {
    const { exit, line } = await slot(world, ...argv);
    assert.equal(exit, EXIT.refused, JSON.stringify(argv));
    assert.equal(line.refusal, 'invalid_option', JSON.stringify(argv));
  }
  for (const argv of [
    ['run', '--cwd', dir],
    ['run', '--cwd', dir, '--'],
    ['run', '--', ...print('x')],
    ['cancel'],
    ['release', '--operator', acquisition(1)],
  ]) {
    const { exit, line } = await slot(world, ...argv);
    assert.equal(exit, EXIT.refused, JSON.stringify(argv));
    assert.equal(line.refusal, 'missing_option', JSON.stringify(argv));
  }
  // A refusal never repeats an input value.
  await slot(world, 'status', 'TEMRAX_EXAMPLE_SECRET_VALUE');
  assert.ok(!world.lines.join('\n').includes('TEMRAX_EXAMPLE_SECRET_VALUE'));
});

test('configuration: versions 3 and 4 give their execution section, versions 1 and 2 the defaults', async (t) => {
  const world = makeWorld(t);
  const none = await slot(world, 'status');
  assert.deepEqual(none.line.configuration, { version: null, execution: 'defaults' });
  assert.equal(none.line.stateDir, 'default');
  const v1 = await slot(world, 'status', '--config-dir', project(world, { schemaVersion: 1 }));
  assert.deepEqual(v1.line.configuration, { version: 1, execution: 'defaults' });
  const v2 = await slot(world, 'status', '--config-dir', project(world, { schemaVersion: 2 }));
  assert.deepEqual(v2.line.configuration, { version: 2, execution: 'defaults' });
  const v3 = await slot(
    world,
    'status',
    '--config-dir',
    project(world, V3({ load: 1, stateDir: 'toy-pool' })),
  );
  assert.equal(v3.exit, EXIT.passed);
  assert.deepEqual(v3.line.configuration, { version: 3, execution: 'configured' });
  assert.equal(v3.line.stateDir, 'toy-pool');
  const v4 = await slot(
    world,
    'status',
    '--config-dir',
    project(world, { ...V3({ load: 1, stateDir: 'toy-pool-4' }), schemaVersion: 4 }),
  );
  assert.deepEqual(v4.line.configuration, { version: 4, execution: 'configured' });
  assert.equal(v4.line.stateDir, 'toy-pool-4');
  // Claim 8: an invalid example and an unknown version refuse; the valid twin above passes.
  for (const config of [
    V3({ load: 0 }),
    V3({ load: 1, lanes: 2 }),
    V3({ stateDir: '../escape' }),
    { schemaVersion: 13 },
    { schemaVersion: 2, execution: { slots: {} } },
  ]) {
    const refused = await slot(world, 'status', '--config-dir', project(world, config));
    assert.equal(refused.exit, EXIT.refused, JSON.stringify(config));
    assert.equal(refused.line.refusal, 'config_refused', JSON.stringify(config));
  }
  const missing = await slot(world, 'status', '--config-dir', join(world.root, 'nowhere'));
  assert.equal(missing.line.refusal, 'config_refused');
});

test('run: reap, acquire, run the command through the supervisor, release', async (t) => {
  const world = makeWorld(t);
  const ran = await slot(world, 'run', '--cwd', world.root, '--', ...print('toy-output'));
  assert.equal(ran.exit, EXIT.passed);
  assert.equal(world.output.stdout, 'toy-output');
  assert.match(String(ran.line.acquisition), /^[0-9a-f]{32}$/u);
  assert.equal(ran.line.entry, 'load');
  assert.deepEqual(ran.line.slots, [1]);
  assert.deepEqual(ran.line.reaped, { released: 0, kept: 0 });
  assert.equal(ran.line.waited, null);
  assert.deepEqual(ran.line.run, {
    outcome: 'ended',
    exitCode: 0,
    output: 'complete',
    cancel: null,
  });
  assert.equal(ran.line.released, true);
  // The hold is gone; the window and a non-zero exit code.
  assert.deepEqual((await slot(world, 'status')).line.holds, []);
  const window = await slot(world, 'run', '--cwd', world.root, '--exclusive', '--', ...print('w'));
  assert.equal(window.line.entry, 'window');
  assert.deepEqual(window.line.slots, []);
  const failing = await slot(
    world,
    'run',
    '--cwd',
    world.root,
    '--',
    node,
    '-e',
    'process.exit(3)',
  );
  assert.equal(failing.exit, EXIT.domainBlocked);
  assert.equal((failing.line.run as { exitCode: number }).exitCode, 3);
  assert.equal(failing.line.released, true);
  // Arguments reach the command as a vector: no shell reads them.
  const literal = await slot(
    world,
    'run',
    '--cwd',
    world.root,
    '--',
    node,
    '-e',
    'process.stdout.write(process.argv[1])',
    '$(toy) & echo toy | more',
  );
  assert.equal(literal.exit, EXIT.passed);
  assert.ok(world.output.stdout.endsWith('$(toy) & echo toy | more'));
});

test('run: requests outside the configuration refuse before anything is held', async (t) => {
  const world = makeWorld(t);
  const config = project(world, V3({ load: 2, lanes: 1, exclusive: false }));
  for (const argv of [
    ['--config-dir', config, '--lanes', '2'],
    ['--config-dir', config, '--exclusive'],
    ['--resource', 'toy-db'],
  ]) {
    const { exit, line } = await slot(
      world,
      'run',
      '--cwd',
      world.root,
      ...argv,
      '--',
      ...print('x'),
    );
    assert.equal(exit, EXIT.refused, JSON.stringify(argv));
    assert.ok(['invalid_request', 'window_not_offered'].includes(String(line.refusal)));
  }
  assert.deepEqual((await slot(world, 'status', '--config-dir', config)).line.holds, []);
});

test('a run that waits emits the wait reason slot or host into the observation inbox', async (t) => {
  const world = makeWorld(t);
  const root = project(world, V3({ load: 1, acquisitionDeadlineMs: 60000 }));
  const inbox = join(root, '.temrax', 'observation', 'operational', 'inbox');
  const events = () =>
    existsSync(inbox)
      ? readdirSync(inbox)
          .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
          .sort()
          .map((name) => JSON.parse(readFileSync(join(inbox, name), 'utf8')))
      : [];
  let rounds = 0;
  const both = async (first: string[], second: string[], waiterConfig = root) => {
    // The holder holds until the waiter is in the queue (its own record says so), not for a time.
    const latch = join(world.root, `latch-${(rounds += 1)}`);
    writeFileSync(latch, '');
    const holder = slot(
      world,
      'run',
      '--cwd',
      world.root,
      '--config-dir',
      root,
      ...first,
      '--',
      ...gated(latch),
    );
    let waiter: ReturnType<typeof slot> | undefined;
    try {
      await until(
        async () =>
          ((await slot(world, 'status', '--config-dir', root)).line.holds as unknown[]).length ===
          1,
      );
      waiter = slot(
        world,
        'run',
        '--cwd',
        world.root,
        '--config-dir',
        waiterConfig,
        '--delivery',
        'TOY.1',
        ...second,
        '--',
        ...print('after'),
      );
      await until(
        async () =>
          ((await slot(world, 'status', '--config-dir', root)).line.waiting as unknown[]).length ===
          1,
      );
    } finally {
      // Also when an observation failed: the holder is released and every started command is
      // drained before the folder goes; a failure of the test stays the test's own error.
      rmSync(latch, { force: true });
      await Promise.allSettled([holder, waiter]);
    }
    assert.equal((await holder).exit, EXIT.passed);
    return waiter!;
  };
  // Behind a load hold, a load request waits for a slot.
  const load = await both([], []);
  assert.equal(load.exit, EXIT.passed);
  const waited = load.line.waited as { reason: string; ms: number; observation: unknown };
  assert.equal(waited.reason, 'slot');
  assert.ok(waited.ms > 0);
  assert.deepEqual(waited.observation, { start: 'written', end: 'written' });
  // Behind the window, it waits for the host.
  const host = await both(['--exclusive'], []);
  assert.equal((host.line.waited as { reason: string }).reason, 'host');
  writeFileSync(
    join(world.repository, 'temrax.config.json'),
    JSON.stringify(V3({ load: 1, acquisitionDeadlineMs: 60000 })),
  );
  const unobserved = await both([], [], world.repository);
  assert.equal(unobserved.exit, EXIT.passed);
  assert.deepEqual((unobserved.line.waited as { observation: unknown }).observation, {
    start: 'off',
    end: 'off',
  });
  assert.equal(existsSync(join(world.repository, '.temrax')), false);
  const written = events();
  assert.deepEqual(
    written.map((event) => [event.payload.edge, event.payload.waitReason]),
    [
      ['start', 'slot'],
      ['end', 'slot'],
      ['start', 'host'],
      ['end', 'host'],
    ],
  );
  for (const event of written) {
    assert.equal(event.kind, 'time_span');
    assert.equal(event.payload.activity, 'wait');
    assert.equal(event.payload.phase, 'slot');
    assert.deepEqual(event.context, { delivery: 'TOY.1' });
    assert.deepEqual(event.source, {
      adapter: 'temrax-slot',
      adapterVersion: 1,
      formatVersion: '1',
    });
    // No free text and no path: only the acquisition names the span.
    assert.match(event.payload.span, /^slot-[0-9a-f]{32}$/u);
    assert.ok(!JSON.stringify(event).includes(world.root.replaceAll('\\', '\\\\')));
  }
  // Without --root or --config-dir nothing is observed.
  const quiet = await slot(world, 'run', '--cwd', world.root, '--', ...print('q'));
  assert.equal(quiet.line.waited, null);
});

test('cancel ends a protected run through the slot API; the run reports the cancellation', async (t) => {
  const world = makeWorld(t);
  const running = slot(world, 'run', '--cwd', world.root, '--', ...sleep(60000));
  let held = '';
  await until(async () => {
    const holds = (await slot(world, 'status')).line.holds as {
      acquisition: string;
      running: boolean;
    }[];
    held = holds[0]?.running ? holds[0].acquisition : '';
    return held !== '';
  });
  const cancelled = await slot(world, 'cancel', '--acquisition', held);
  assert.equal(cancelled.exit, EXIT.passed);
  assert.equal(cancelled.line.outcome, 'ended');
  const outcome = await running;
  assert.equal(outcome.exit, EXIT.domainBlocked);
  assert.equal((outcome.line.run as { cancel: string }).cancel, 'requested');
  assert.equal(outcome.line.released, true);
  const unknown = await slot(world, 'cancel', '--acquisition', acquisition(9));
  assert.equal(unknown.exit, EXIT.domainBlocked);
  assert.deepEqual([unknown.line.outcome, unknown.line.reason], ['refused', 'not_held']);
});

test('reap releases the holds of ended processes and names what the operator must do', async (t) => {
  const world = makeWorld(t);
  writeState(world, [holdOf(1, endedHolder(4194201)), holdOf(2, foreignHolder(4194202))]);
  const reaped = await slot(world, 'reap');
  assert.equal(reaped.exit, EXIT.domainBlocked);
  assert.deepEqual(
    (reaped.line.released as { acquisition: string }[]).map((entry) => entry.acquisition),
    [acquisition(1)],
  );
  assert.deepEqual(reaped.line.kept, [
    { acquisition: acquisition(2), entry: 'load', reason: 'holder_unknown' },
  ]);
  assert.equal((reaped.line.operatorSteps as string[]).length, 1);
  // A run reaps first, so an ended holder's slot never blocks it.
  const world2 = makeWorld(t);
  writeState(world2, [holdOf(1, endedHolder(4194203)), holdOf(2, endedHolder(4194204))]);
  const config = project(world2, V3({ load: 2, acquisitionDeadlineMs: 120_000 }));
  const ran = await slot(
    world2,
    'run',
    '--cwd',
    world2.root,
    '--config-dir',
    config,
    '--',
    ...print('x'),
  );
  assert.equal(ran.exit, EXIT.passed);
  assert.deepEqual(ran.line.reaped, { released: 2, kept: 0 });
});

test('the operator release: refused for a living holder, logged and released for a stuck hold', async (t) => {
  const world = makeWorld(t);
  const state = placesOf(world.home).state;
  // A reserved start whose not-started marker is gone: reap can never end it.
  const location = writeState(world, [
    holdOf(1, endedHolder(4194205), { generation: 1, token: zero }),
  ]);
  mkdirSync(join(`${location}.jobs`, acquisition(1)), { recursive: true });
  const kept = await slot(world, 'reap');
  assert.deepEqual(kept.line.kept, [
    { acquisition: acquisition(1), entry: 'load', reason: 'run_unconfirmed' },
  ]);
  const released = await slot(
    world,
    'release',
    '--operator',
    acquisition(1),
    '--reason',
    'host-restarted',
  );
  assert.equal(released.exit, EXIT.passed);
  assert.equal(released.line.outcome, 'released');
  assert.equal(released.line.job, 'start_unconfirmed');
  assert.equal(released.line.reason, 'host-restarted');
  const log = readFileSync(join(state, 'execution', OPERATOR_LOG), 'utf8')
    .trim()
    .split('\n');
  assert.equal(log.length, 1);
  const entry = JSON.parse(log[0]!);
  assert.deepEqual(
    [entry.schemaVersion, entry.stateDir, entry.acquisition, entry.job, entry.reason],
    [1, 'default', acquisition(1), 'start_unconfirmed', 'host-restarted'],
  );
  assert.deepEqual((await slot(world, 'status')).line.holds, []);
  // A living holder: this test process holds a load slot while a command runs.
  const latch = join(world.root, 'latch-living');
  writeFileSync(latch, '');
  const running = slot(world, 'run', '--cwd', world.root, '--', ...gated(latch));
  let held = '';
  try {
    await until(async () => {
      const holds = (await slot(world, 'status')).line.holds as { acquisition: string }[];
      held = holds[0]?.acquisition ?? '';
      return held !== '';
    });
    const living = await slot(world, 'release', '--operator', held, '--reason', 'processes-ended');
    assert.equal(living.exit, EXIT.domainBlocked);
    assert.deepEqual([living.line.outcome, living.line.reason], ['refused', 'holder_living']);
  } finally {
    rmSync(latch, { force: true });
    await Promise.allSettled([running]);
  }
  assert.equal((await running).exit, EXIT.passed);
  // Nothing more was logged.
  assert.equal(
    readFileSync(join(state, 'execution', OPERATOR_LOG), 'utf8')
      .trim()
      .split('\n').length,
    1,
  );
});

test('claim 8: a slot state that cannot be read exactly blocks and is never replaced', async (t) => {
  const world = makeWorld(t);
  const location = writeState(world, []);
  const file = join(location, 'state.json');
  for (const bytes of [
    Buffer.from('not json'),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(file)]),
    Buffer.from(
      JSON.stringify({
        schemaVersion: 2,
        revision: 0,
        load: [],
        window: null,
        waiting: [],
        reaped: [],
      }),
    ),
  ]) {
    writeFileSync(file, bytes);
    for (const argv of [['status'], ['reap'], ['run', '--cwd', world.root, '--', ...print('x')]]) {
      const { exit, line } = await slot(world, ...argv);
      assert.equal(exit, EXIT.jobBlocked, JSON.stringify(argv));
      assert.equal(line.blocked, 'state_unreadable');
    }
    assert.deepEqual(readFileSync(file), bytes);
  }
  // The valid twin is read.
  writeState(world, []);
  assert.equal((await slot(world, 'status')).exit, EXIT.passed);
});

test('a refusal never repeats an unknown option, in slot and in doctor', async (t) => {
  const world = makeWorld(t);
  const marker = 'TEMRAX_EXAMPLE_SECRET_VALUE';
  for (const argv of [
    ['slot', 'status', `--${marker}`],
    ['slot', 'status', `--config-dir=${marker}`],
    ['slot', 'run', '--cwd', world.root, `--${marker}`, '--', node],
    ['doctor', `--${marker}`],
    ['doctor', `--git=${marker}`],
  ]) {
    assert.equal(await run(argv, world.host), EXIT.refused, JSON.stringify(argv));
    assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'invalid_option');
  }
  assert.ok(!world.lines.join('\n').includes(marker));
});

test('run releases its hold on every path after the acquisition, an unexpected failure included', async (t) => {
  const world = makeWorld(t);
  const location = writeState(world, []);
  // A file where the job directories of protected runs belong: the run cannot prepare its job.
  writeFileSync(`${location}.jobs`, 'toy');
  const { exit, line } = await slot(world, 'run', '--cwd', world.root, '--', ...print('x'));
  // Linux acquires and fails before the launch (an unexpected failure, exit 4); Windows builds its
  // identity helper below that folder and refuses before any hold (exit 2).
  assert.ok(exit === EXIT.failed || exit === EXIT.jobBlocked, JSON.stringify(line));
  const record = JSON.parse(readFileSync(join(location, 'state.json'), 'utf8'));
  assert.deepEqual([record.load, record.window], [[], null]);
});

test('an interrupted slot run cancels through the API and restores both listeners', async (t) => {
  const world = makeWorld(t);
  const latch = join(world.root, 'waiting');
  const started = join(world.root, 'started');
  writeFileSync(latch, '');
  const signals = ['SIGINT', 'SIGTERM'] as const;
  const listeners = () => signals.map((signal) => process.listeners(signal));
  const before = listeners();
  const running = slot(
    world,
    'run',
    '--cwd',
    world.root,
    '--',
    node,
    '-e',
    "require('node:fs').writeFileSync(" + JSON.stringify(started) + ", '');" + gated(latch)[2],
  );
  try {
    await until(async () => existsSync(started));
    // Only notify the client. The test runner also listens for process signals on Linux.
    for (const [i, signal] of signals.entries()) {
      const added = process.listeners(signal).filter((listener) => !before[i]!.includes(listener));
      assert.equal(added.length, 1);
      added[0]!(signal);
    }
    const outcome = await running;
    assert.equal(outcome.exit, EXIT.domainBlocked);
    assert.equal((outcome.line.run as { cancel: string }).cancel, 'requested');
    assert.equal(outcome.line.released, true);
    assert.deepEqual((await slot(world, 'status')).line.holds, []);
  } finally {
    rmSync(latch, { force: true });
    await running;
  }
  assert.deepEqual(listeners(), before);
  const next = await slot(world, 'run', '--cwd', world.root, '--', ...print('ready'));
  assert.equal(next.exit, EXIT.passed);
  assert.deepEqual(listeners(), before);
});

test('slot recovery selects the verification state and leaves the shared state alone', async (t) => {
  const world = makeWorld(t);
  const name = 'example-verify';
  const folder = project(world, {
    schemaVersion: 4,
    execution: { slots: { stateDir: 'reviews' } },
    evidence: { verify: { stateDir: name } },
  });
  const reviews = join(
    writeState(world, [holdOf(1, endedHolder(4194201))], 'reviews'),
    'state.json',
  );
  const before = readFileSync(reviews);
  const target = writeState(
    world,
    [
      holdOf(2, endedHolder(4194202)),
      holdOf(3, endedHolder(4194203), { generation: 1, token: zero }),
    ],
    name,
  );
  mkdirSync(join(target + '.jobs', acquisition(3)), { recursive: true });
  const selected = async (op: string, ...args: string[]) => {
    const result = await slot(world, op, '--state-dir', name, '--config-dir', folder, ...args);
    assert.equal(result.line.stateDir, name);
    assert.deepEqual(readFileSync(reviews), before);
    return result.line;
  };
  const status = await selected('status');
  assert.deepEqual(
    (status.holds as { acquisition: string }[]).map((h) => h.acquisition),
    [acquisition(2), acquisition(3)],
  );
  assert.equal((await selected('cancel', '--acquisition', acquisition(1))).reason, 'not_held');
  const reaped = await selected('reap');
  assert.deepEqual(
    (reaped.released as { acquisition: string }[]).map((h) => h.acquisition),
    [acquisition(2)],
  );
  assert.ok(
    (reaped.operatorSteps as string[]).some((s) =>
      s.includes('temrax slot release --state-dir ' + name + ' --operator'),
    ),
  );
  assert.equal(
    (await selected('release', '--operator', acquisition(3), '--reason', 'host-restarted')).outcome,
    'released',
  );
  assert.deepEqual((await selected('status')).holds, []);
  assert.equal(
    JSON.parse(readFileSync(join(placesOf(world.home).state, 'execution', OPERATOR_LOG), 'utf8'))
      .stateDir,
    name,
  );
});

test('slot refuses invalid state names, run overrides and checkout inboxes before starting', async (t) => {
  const w = makeWorld(t);
  const state = placesOf(w.home).state;
  const snapshot = () => (existsSync(state) ? w.listing(state) : null);
  const before = snapshot();
  for (const name of ['../example', 'example/verify', 'nul', 'Example']) {
    for (const args of [
      ['reap'],
      ['status'],
      ['cancel', '--acquisition', acquisition(1)],
      ['release', '--operator', acquisition(1), '--reason', 'host-restarted'],
    ]) {
      const result = await slot(w, ...args, '--state-dir', name);
      assert.equal(result.exit, EXIT.refused);
      assert.equal(result.line.refusal, 'invalid_option');
      assert.deepEqual(snapshot(), before);
    }
  }
  const marker = join(w.root, 'started');
  const attempt = (...args: string[]) =>
    slot(
      w,
      'run',
      '--cwd',
      w.root,
      ...args,
      '--',
      node,
      '-e',
      "require('node:fs').writeFileSync(" + JSON.stringify(marker) + ",'started')",
    );
  assert.equal((await attempt('--state-dir', 'other')).exit, EXIT.refused);
  const refused = await attempt('--root', w.repository);
  assert.equal(refused.exit, EXIT.refused);
  assert.equal(refused.line.refusal, 'root_inside_checkout');
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(join(placesOf(w.home).state, 'execution')), false);
});
