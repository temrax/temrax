// Outer non-terminal progress for `deliver` and `verify run` (V1.118): emission, lifecycle, and error handling.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { run, USAGE } from '../src/cli.ts';
import { cures, passedOnSecond } from '../src/cures.ts';
import { guardedStderr, processHost, type Host, type Terminal } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { cloneAt, planWithoutApproval } from './support/gate-queue-plan.ts';
import {
  D,
  D_STILL,
  deferred,
  hideAllGh,
  PERIOD_MS,
  recordingTerminal,
  trackProgressTimers,
  V,
  V_STILL,
  withoutTerminal,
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
import { APPROVE, verifyWorld } from './support/verify.ts';
import { gitPath, makeHost, makeWorld } from './support/world.ts';

test('P1 & P2: non-terminal verify run emits V immediately and V+ every 55 s on virtual time', async (t) => {
  for (const terminalMode of ['absent', 'null'] as const) {
    await t.test(`terminal ${terminalMode}`, async (st) => {
      const world = verifyWorld(st);
      assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
      assert.equal(
        await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
        EXIT.passed,
      );
      const approval = world.line().approval as string;
      assert.equal(world.output.stderr, '');

      const timers = trackProgressTimers(st);
      const entered = deferred(st);
      const gate = deferred(st);
      const baseHost: Host =
        terminalMode === 'absent'
          ? withoutTerminal(world.host)
          : { ...world.host, terminal: () => null };
      const initialLines = world.lines.length;
      const pending = run(['verify', 'run', ...world.shared(), '--approval', approval], {
        ...baseHost,
        execution(slot) {
          const execute = world.host.execution(slot);
          return async (request) => {
            entered.resolve();
            await gate.promise;
            return execute(request);
          };
        },
      });

      assert.equal(world.output.stderr, V);
      assert.equal(world.lines.length, initialLines);
      assert.equal(timers.created(), 1);
      assert.equal(timers.active(), 1);
      assert.equal(timers.allUnref(), true);

      await entered.promise;
      st.mock.timers.tick(54_999);
      assert.equal(world.output.stderr, V);
      st.mock.timers.tick(1);
      assert.equal(world.output.stderr, V + V_STILL);
      st.mock.timers.tick(54_999);
      assert.equal(world.output.stderr, V + V_STILL);
      st.mock.timers.tick(1);
      assert.equal(world.output.stderr, V + V_STILL.repeat(2));
      st.mock.timers.tick(55_000);
      assert.equal(world.output.stderr, V + V_STILL.repeat(3));
      assert.equal(timers.created(), 1);
      assert.equal(world.lines.length, initialLines);

      gate.resolve();
      assert.equal(await pending, EXIT.passed);
      assert.equal(timers.active(), 0);
      assert.equal(world.lines.length, initialLines + 1);
      const answer = world.line();
      assert.equal(answer.command, 'verify');
      assert.equal(answer.operation, 'run');
      assert.equal(answer.outcome, 'passed');

      st.mock.timers.tick(110_000);
      assert.equal(world.output.stderr, V + V_STILL.repeat(3));
      assert.equal(timers.active(), 0);
    });
  }
});

test('P1, P2 & P3: non-terminal deliver owns one timer across nested verification and gate', async (t) => {
  for (const terminalMode of ['absent', 'null'] as const) {
    await t.test(`terminal ${terminalMode}`, async (st) => {
      const { world, service, row, hostFor } = await setup(st);
      typedIn(st, world.work);
      const timers = trackProgressTimers(st);
      const pullGate = deferred(st);
      const pullEntered = deferred(st);
      const execGate = deferred(st);
      const execEntered = deferred(st);
      const landingGate = deferred(st);
      const landingEntered = deferred(st);
      const rawHost = hostFor([row]);
      const baseHost =
        terminalMode === 'absent' ? withoutTerminal(rawHost) : { ...rawHost, terminal: () => null };
      const baseGh = rawHost.github!('');
      let verified = false;
      let landingHeld = false;
      const host: Host = {
        ...baseHost,
        github: () => ({
          run: async (args, input, limit) => {
            if (args[0] === 'api' && args[1] === '--hostname') {
              pullEntered.resolve();
              await pullGate.promise;
            } else if (verified && !landingHeld && args[0] === 'api' && args[1] === 'graphql') {
              landingHeld = true;
              landingEntered.resolve();
              await landingGate.promise;
            }
            return baseGh.run(args, input, limit);
          },
        }),
        execution(slot) {
          const execute = rawHost.execution(slot);
          return async (request) => {
            execEntered.resolve();
            await execGate.promise;
            return execute(request);
          };
        },
      };

      const initialLines = world.world.lines.length;
      const pending = run(['deliver'], host);
      assert.equal(world.world.output.stderr, D);
      assert.equal(world.world.lines.length, initialLines);
      assert.equal(timers.created(), 1);
      assert.equal(timers.active(), 1);
      assert.equal(timers.allUnref(), true);

      // Hold pull lookup for 30 s, then enter real internal verifyMerge.
      await pullEntered.promise;
      st.mock.timers.tick(30_000);
      assert.equal(world.world.output.stderr, D);
      pullGate.resolve();

      await execEntered.promise;
      // Original schedule does not reset on entry into verifyMerge: 24,999 ms later is 54,999 ms.
      st.mock.timers.tick(24_999);
      assert.equal(world.world.output.stderr, D);
      st.mock.timers.tick(1);
      assert.equal(world.world.output.stderr, D + D_STILL);
      st.mock.timers.tick(54_999);
      assert.equal(world.world.output.stderr, D + D_STILL);
      st.mock.timers.tick(1);
      assert.equal(world.world.output.stderr, D + D_STILL.repeat(2));
      assert.equal(timers.created(), 1);
      assert.ok(!world.world.output.stderr.includes('Verifying'));

      verified = true;
      execGate.resolve();
      await landingEntered.promise;
      st.mock.timers.tick(55_000);
      assert.equal(world.world.output.stderr, D + D_STILL.repeat(3));
      landingGate.resolve();

      assert.equal(await pending, EXIT.passed);
      assert.equal(timers.active(), 0);
      assert.equal(world.world.lines.length, initialLines + 1);
      const answer = JSON.parse(world.world.lines.at(-1)!);
      assert.equal(answer.command, 'deliver');
      assert.equal(answer.outcome, 'merged');
      assert.deepEqual(
        service.advances().map((x) => [x.variables.base, x.variables.head]),
        [[world.base, world.head]],
      );

      st.mock.timers.tick(110_000);
      assert.equal(world.world.output.stderr, D + D_STILL.repeat(3));
      assert.equal(timers.active(), 0);
    });
  }
});

test('P4: interactive terminal suppresses progress and processHost follows stdin && stderr TTY only', async (t) => {
  // Interactive deliver and verify run emit zero progress lines, zero terminal writes and zero progress timers.
  const { world: dWorld, row, hostFor } = await setup(t);
  typedIn(t, dWorld.work);
  const timers = trackProgressTimers(t);
  const dTerm = recordingTerminal();
  const dEntered = deferred(t);
  const dGate = deferred(t);
  const baseHost = hostFor([row]);
  const dPending = run(['deliver'], {
    ...baseHost,
    terminal: () => dTerm.terminal,
    execution(slot) {
      const execute = baseHost.execution(slot);
      return async (request) => {
        dEntered.resolve();
        await dGate.promise;
        return execute(request);
      };
    },
  });
  await dEntered.promise;
  t.mock.timers.tick(110_000);
  dGate.resolve();
  assert.equal(await dPending, EXIT.passed);
  assert.equal(dWorld.world.output.stderr, '');
  assert.deepEqual(dTerm.shown, [cures.deliveryStartNotice]);
  assert.deepEqual(dTerm.asked, []);
  assert.equal(timers.created(), 0);

  const vWorld = verifyWorld(t);
  assert.equal(await run(['verify', 'plan', ...vWorld.shared()], vWorld.host), EXIT.passed);
  assert.equal(
    await run(['verify', 'approve', ...vWorld.shared(), ...APPROVE], vWorld.host),
    EXIT.passed,
  );
  const approval = vWorld.line().approval as string;
  const vTerm = recordingTerminal();
  const vEntered = deferred(t);
  const vGate = deferred(t);
  const vPending = run(['verify', 'run', ...vWorld.shared(), '--approval', approval], {
    ...vWorld.host,
    terminal: () => vTerm.terminal,
    execution(slot) {
      const execute = vWorld.host.execution(slot);
      return async (request) => {
        vEntered.resolve();
        await vGate.promise;
        return execute(request);
      };
    },
  });
  await vEntered.promise;
  t.mock.timers.tick(110_000);
  vGate.resolve();
  assert.equal(await vPending, EXIT.passed);
  assert.equal(vWorld.output.stderr, '');
  assert.deepEqual(vTerm.shown, []);
  assert.deepEqual(vTerm.asked, []);
  assert.equal(timers.created(), 0);

  // Process-host boundary: only stdin.isTTY === true && stderr.isTTY === true yields a terminal.
  const origIn = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const origErr = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const origOut = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const setTty = (stream: object, value: boolean | undefined) =>
    Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
  t.after(() => {
    for (const [stream, desc] of [
      [process.stdin, origIn],
      [process.stderr, origErr],
      [process.stdout, origOut],
    ] as const) {
      if (desc) Object.defineProperty(stream, 'isTTY', desc);
      else delete (stream as { isTTY?: unknown }).isTTY;
    }
  });
  const host = processHost();
  for (const stdinTty of [true, false, undefined] as const) {
    for (const stderrTty of [true, false, undefined] as const) {
      for (const stdoutTty of [true, false, undefined] as const) {
        setTty(process.stdin, stdinTty);
        setTty(process.stderr, stderrTty);
        setTty(process.stdout, stdoutTty);
        const terminal = host.terminal!();
        if (stdinTty === true && stderrTty === true) assert.ok(terminal !== null);
        else assert.equal(terminal, null);
      }
    }
  }
});

test('P5: terminal state is checked fresh per call and concurrent runs keep independent timers', async (t) => {
  const timers = trackProgressTimers(t);
  const interactive = recordingTerminal().terminal;
  let current: Terminal | null = null;
  const world = makeHost(t);
  const host: Host = { ...world.host, terminal: () => current };

  // Reused host flips null -> Terminal -> null.
  assert.equal(await run(['verify', 'run', '--bogus'], host), EXIT.refused);
  assert.equal(world.output.stderr, V);
  current = interactive;
  assert.equal(await run(['verify', 'run', '--bogus'], host), EXIT.refused);
  assert.equal(world.output.stderr, V);
  current = null;
  assert.equal(await run(['verify', 'run', '--bogus'], host), EXIT.refused);
  assert.equal(world.output.stderr, V.repeat(2));

  // Two independent concurrent non-terminal calls staggered by 20 s.
  const worldA = verifyWorld(t);
  const worldB = verifyWorld(t);
  for (const w of [worldA, worldB]) {
    assert.equal(await run(['verify', 'plan', ...w.shared()], w.host), EXIT.passed);
    assert.equal(await run(['verify', 'approve', ...w.shared(), ...APPROVE], w.host), EXIT.passed);
  }
  const approvalA = worldA.line().approval as string;
  const approvalB = worldB.line().approval as string;
  const enteredA = deferred(t);
  const gateA = deferred(t);
  const enteredB = deferred(t);
  const gateB = deferred(t);

  const runA = run(['verify', 'run', ...worldA.shared(), '--approval', approvalA], {
    ...worldA.host,
    execution(slot) {
      const execute = worldA.host.execution(slot);
      return async (request) => {
        enteredA.resolve();
        await gateA.promise;
        return execute(request);
      };
    },
  });
  await enteredA.promise;
  assert.equal(worldA.output.stderr, V);

  t.mock.timers.tick(20_000);
  const runB = run(['verify', 'run', ...worldB.shared(), '--approval', approvalB], {
    ...worldB.host,
    execution(slot) {
      const execute = worldB.host.execution(slot);
      return async (request) => {
        enteredB.resolve();
        await gateB.promise;
        return execute(request);
      };
    },
  });
  await enteredB.promise;
  assert.equal(worldB.output.stderr, V);
  assert.equal(timers.active(), 2);

  // Finish A early at t=30 s; B still fires on its own schedule at t=75 s.
  t.mock.timers.tick(10_000);
  gateA.resolve();
  assert.equal(await runA, EXIT.passed);
  assert.equal(timers.active(), 1);
  assert.equal(worldA.output.stderr, V);

  t.mock.timers.tick(45_000);
  assert.equal(worldA.output.stderr, V);
  assert.equal(worldB.output.stderr, V + V_STILL);

  gateB.resolve();
  assert.equal(await runB, EXIT.passed);
  assert.equal(timers.active(), 0);
  t.mock.timers.tick(110_000);
  assert.equal(worldA.output.stderr, V);
  assert.equal(worldB.output.stderr, V + V_STILL);
});

test('P6: help, nested help, version, other commands and all non-run verify operations stay quiet', async (t) => {
  const timers = trackProgressTimers(t);
  const world = verifyWorld(t);
  const manifest = fileURLToPath(import.meta.resolve('../package.json'));
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };

  // Global help, version, empty, unknown.
  for (const argv of [[], ['help'], ['--help'], ['-h']] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.lines.at(-1), USAGE);
    assert.equal(world.output.stderr, '');
  }
  for (const argv of [['--version'], ['-v']] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.lines.at(-1), version);
    assert.equal(world.output.stderr, '');
  }
  {
    const beforeLines = world.lines.length;
    assert.equal(await run(['unknown-command'], world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.deepEqual(world.line().refusal, 'unknown_command');
    assert.equal(world.output.stderr, '');
  }

  // Command help (both spellings) and nested `verify run --help` / `-h`.
  for (const [argv, expectedHelp] of [
    [
      ['deliver', '--help'],
      'temrax deliver\nVerify and gate the ready GitHub pull request from the root of its checkout.',
    ],
    [
      ['deliver', '-h'],
      'temrax deliver\nVerify and gate the ready GitHub pull request from the root of its checkout.',
    ],
    [
      ['verify', '--help'],
      'temrax verify <plan|approve|run> --repository <dir> --base <commit> [options]\nPlan, approve or run verification. Also supports confirm, confirmation, recheck, aggregate, aggregate-status, aggregate-release, queue-run and --ci-shard.',
    ],
    [
      ['verify', '-h'],
      'temrax verify <plan|approve|run> --repository <dir> --base <commit> [options]\nPlan, approve or run verification. Also supports confirm, confirmation, recheck, aggregate, aggregate-status, aggregate-release, queue-run and --ci-shard.',
    ],
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.lines.at(-1), expectedHelp, argv.join(' '));
    assert.equal(world.output.stderr, '');
  }
  for (const [argv, expectedMessage] of [
    [
      ['verify', 'run', '--help'],
      'unknown option --help. This command accepts --approval, --base, --contract, --enforcing, --git, --known-failing, --node, --playwright, --python, --repository.',
    ],
    [['verify', 'run', '-h'], 'positional arguments are not accepted'],
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.deepEqual(world.line(), {
      command: 'verify',
      exit: EXIT.refused,
      refusal: 'invalid_option',
      message: expectedMessage,
    });
    assert.equal(world.output.stderr, '');
  }

  // Every other top-level command in the base command table (including `qa` and `review run`).
  for (const [argv, expectedRefusal] of [
    [['init', '--unknown'], 'invalid_option'],
    [['qa', '--unknown'], 'invalid_option'],
    [['agents', '--unknown'], 'invalid_option'],
    [['route', '--unknown'], 'invalid_option'],
    [['doctor', '--unknown'], 'invalid_option'],
    [['observe', '--unknown'], 'invalid_option'],
    [['ui', '--unknown'], 'invalid_option'],
    [['slot', '--unknown'], 'invalid_option'],
    [['review', 'run', '--unknown'], 'invalid_option'],
    [['gate', '--unknown'], 'invalid_option'],
    [['host', '--unknown'], 'unknown_command'],
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.refused, argv.join(' '));
    assert.equal(world.lines.length, beforeLines + 1);
    const parsed = world.line();
    assert.deepEqual(Object.keys(parsed).sort(), ['command', 'exit', 'message', 'refusal']);
    assert.equal(parsed.command, argv[0]);
    assert.equal(parsed.exit, EXIT.refused);
    assert.equal(parsed.refusal, expectedRefusal, argv.join(' '));
    assert.ok(typeof parsed.message === 'string' && parsed.message.length > 0, argv.join(' '));
    assert.equal(world.output.stderr, '', argv.join(' '));
  }

  // Real `verify plan` and `verify approve`, plus all 9 remaining non-run verify operations.
  {
    const beforeLines = world.lines.length;
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().operation, 'plan');
    assert.equal(world.output.stderr, '');
  }
  {
    const beforeLines = world.lines.length;
    assert.equal(
      await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
      EXIT.passed,
    );
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().outcome, 'approved');
    assert.equal(world.output.stderr, '');
  }
  for (const operation of [
    'queue-run',
    'aggregate',
    'recheck',
    'confirm',
    'confirmation',
    'ci-shard',
    'aggregate-ci',
    'aggregate-status',
    'aggregate-release',
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(['verify', operation, '--unknown'], world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().refusal, 'invalid_option', operation);
    assert.equal(world.output.stderr, '', operation);
  }

  // Exercise `verify queue-run` far enough to reach its internal verification with zero progress.
  {
    const { world: qWorld, group, out: planFolder } = await planWithoutApproval(t);
    const checkout = join(qWorld.root, 'q-checkout');
    cloneAt(qWorld, checkout, group);
    const out = join(qWorld.root, 'q-artifact');
    const beforeLines = qWorld.lines.length;
    const beforeStderr = qWorld.output.stderr;
    assert.equal(
      await run(
        [
          'verify',
          'queue-run',
          '--repository',
          checkout,
          '--plan',
          planFolder,
          '--out',
          out,
          '--attempt',
          '1',
          '--git',
          gitPath(),
        ],
        qWorld.host,
      ),
      EXIT.passed,
      JSON.stringify(qWorld.line()),
    );
    assert.equal(qWorld.lines.length, beforeLines + 2);
    assert.equal(JSON.parse(qWorld.lines.at(-2)!).outcome, 'passed');
    assert.equal(qWorld.line().outcome, 'ran');
    assert.equal(qWorld.output.stderr, beforeStderr);
  }
  assert.equal(timers.created(), 0);

  // Permitted counterparts: genuine `verify run` and `deliver` immediately emit V and D.
  {
    const beforeLines = world.lines.length;
    assert.equal(await run(['verify', 'run', '--unknown'], world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().refusal, 'invalid_option');
    assert.equal(world.output.stderr, V);
    assert.equal(timers.created(), 1);
    assert.equal(timers.active(), 0);
  }
  {
    const beforeLines = world.lines.length;
    assert.equal(await run(['deliver', '--unknown'], world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.line().refusal, 'invalid_option');
    assert.equal(world.output.stderr, V + D);
    assert.equal(timers.created(), 2);
    assert.equal(timers.active(), 0);
  }
});

test('P7: deliver and verify run clear timers with one stdout JSON line on every exit path', async (t) => {
  const timers = trackProgressTimers(t);

  // 1. deliver blocked (red verification, after a tick).
  {
    const { world, service, row, hostFor } = await setup(t, 'red');
    accountHome(t, world.host.home);
    typedIn(t, world.work);
    let collections = 0;
    const baseHost = hostFor([row]);
    let ticked = false;
    const beforeLines = world.world.lines.length;
    const exit = await run(['deliver'], {
      ...baseHost,
      background: () => void collections++,
      execution(slot) {
        const execute = baseHost.execution(slot);
        return async (request) => {
          if (!ticked) {
            ticked = true;
            t.mock.timers.tick(PERIOD_MS);
          }
          return execute(request);
        };
      },
    });
    assert.equal(exit, EXIT.domainBlocked);
    assert.equal(world.world.lines.length, beforeLines + 1);
    const answer = world.last();
    assert.equal(answer.command, 'deliver');
    assert.equal(answer.outcome, 'blocked');
    assert.equal(answer.reason, 'red_evidence');
    assert.deepEqual(service.advances(), []);
    assert.equal(collections, 1);
    assert.equal(timers.active(), 0);
    assert.equal(world.world.output.stderr, D + D_STILL);
    t.mock.timers.tick(110_000);
    assert.equal(world.world.output.stderr, D + D_STILL);
  }

  // 2. deliver refused (invalid_option, plus missing_gh before service interaction).
  {
    const w = makeWorld(t);
    const beforeLines = w.lines.length;
    assert.equal(await run(['deliver', '--bad-flag'], w.host), EXIT.refused);
    assert.equal(w.lines.length, beforeLines + 1);
    assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'invalid_option');
    assert.equal(timers.active(), 0);
    assert.equal(w.output.stderr, D);
    t.mock.timers.tick(110_000);
    assert.equal(w.output.stderr, D);
  }
  {
    const { world, service, row, hostFor } = await setup(t);
    hideAllGh(t, world.work);
    const beforeLines = world.world.lines.length;
    assert.equal(await run(['deliver'], hostFor([row])), EXIT.refused);
    assert.equal(world.world.lines.length, beforeLines + 1);
    assert.equal(world.last().refusal, 'missing_gh');
    assert.deepEqual(service.calls, []);
    assert.equal(timers.active(), 0);
    assert.equal(world.world.output.stderr, D);
    t.mock.timers.tick(110_000);
    assert.equal(world.world.output.stderr, D);
  }

  // 3. deliver unexpected Error thrown after a tick, and permitted counterpart with option removed.
  {
    const { world, row, hostFor } = await setup(t);
    typedIn(t, world.work);
    const baseHost = hostFor([row]);
    const beforeLines = world.world.lines.length;
    const exitFail = await run(['deliver'], {
      ...baseHost,
      execution() {
        t.mock.timers.tick(PERIOD_MS);
        throw new Error('sensitive-boom');
      },
    });
    assert.equal(exitFail, EXIT.failed);
    assert.equal(world.world.lines.length, beforeLines + 1);
    const failAnswer = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(failAnswer.failure, 'Error');
    assert.ok(!world.world.lines.at(-1)!.includes('sensitive-boom'));
    assert.equal(timers.active(), 0);
    const afterFail = world.world.output.stderr;
    assert.equal(afterFail, D + D_STILL);
    t.mock.timers.tick(110_000);
    assert.equal(world.world.output.stderr, afterFail);

    // Same checkout delivers cleanly when execution resolves normally.
    const beforePass = world.world.lines.length;
    assert.equal(await run(['deliver'], baseHost), EXIT.passed);
    assert.equal(world.world.lines.length, beforePass + 1);
    assert.equal(world.last().outcome, 'merged');
    assert.equal(timers.active(), 0);
  }

  // 4. verify run blocked, invalid_option refusal, unexpected Error, and passing counterpart.
  {
    const world = verifyWorld(t, {
      schemaVersion: 4,
      evidence: { verify: { effectLevel: 'required' } },
    });
    const beforeBlocked = world.lines.length;
    assert.equal(
      await run(['verify', 'run', ...world.shared(), '--approval', 'e'.repeat(64)], world.host),
      EXIT.domainBlocked,
    );
    assert.equal(world.lines.length, beforeBlocked + 1);
    assert.equal(world.line().outcome, 'blocked');
    assert.equal(timers.active(), 0);
    assert.equal(world.output.stderr, V);
    t.mock.timers.tick(110_000);
    assert.equal(world.output.stderr, V);

    const beforeInvalid = world.lines.length;
    assert.equal(await run(['verify', 'run', '--bad-flag'], world.host), EXIT.refused);
    assert.equal(world.lines.length, beforeInvalid + 1);
    assert.equal(world.line().refusal, 'invalid_option');
    assert.equal(timers.active(), 0);
    t.mock.timers.tick(110_000);
    assert.equal(world.output.stderr, V.repeat(2));

    const beforeError = world.lines.length;
    const exitFail = await run(['verify', 'run', ...world.shared()], {
      ...world.host,
      execution() {
        t.mock.timers.tick(PERIOD_MS);
        throw new Error('unexpected-verify-error');
      },
    });
    assert.equal(exitFail, EXIT.failed);
    assert.equal(world.lines.length, beforeError + 1);
    assert.equal(world.line().failure, 'Error');
    assert.ok(!world.lines.at(-1)!.includes('unexpected-verify-error'));
    assert.equal(timers.active(), 0);
    const afterFail = world.output.stderr;
    assert.equal(afterFail, V.repeat(3) + V_STILL);
    t.mock.timers.tick(110_000);
    assert.equal(world.output.stderr, afterFail);
  }
});

test('P8a: a throwing stderr progress sink stops verify run reporting without breaking output', async (t) => {
  const timers = trackProgressTimers(t);

  // 1 & 2. verify run: initial progress write throws, then first repeat write throws.
  for (const failOnWrite of [1, 2] as const) {
    const world = verifyWorld(t);
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
    assert.equal(
      await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
      EXIT.passed,
    );
    const approval = world.line().approval as string;
    let attempts = 0;
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.lines.length;
    const pending = run(['verify', 'run', ...world.shared(), '--approval', approval], {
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
    await entered.promise;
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
    const { world, row, hostFor } = await setup(t);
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
    await entered.promise;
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
    const world = verifyWorld(t);
    assert.equal(await run(['verify', 'plan', ...world.shared()], world.host), EXIT.passed);
    assert.equal(
      await run(['verify', 'approve', ...world.shared(), ...APPROVE], world.host),
      EXIT.passed,
    );
    const approval = world.line().approval as string;
    const { sink, received, writes } = makeAsyncEpipeSink(failOnWrite);
    const entered = deferred(t);
    const gate = deferred(t);
    const beforeLines = world.lines.length;
    const pending = run(['verify', 'run', ...world.shared(), '--approval', approval], {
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
    await entered.promise;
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
    const { world, row, hostFor } = await setup(t);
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
    await entered.promise;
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
  const runSubprocess = (args: readonly string[], cwd: string, closeStderr: boolean) =>
    new Promise<{
      readonly code: number | null;
      readonly stdout: string;
      readonly stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [mainPath, ...args], {
        cwd,
        env: { ...process.env, HOME: sandbox, USERPROFILE: sandbox },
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

  // Closed stderr (async EPIPE): both verify run and deliver finish cleanly with one JSON line.
  const verifyClosed = await runSubprocess(
    ['verify', 'run', '--repository', sandbox, '--base', '0'.repeat(40)],
    sandbox,
    true,
  );
  assert.equal(verifyClosed.code, EXIT.refused, verifyClosed.stdout);
  const verifyLines = verifyClosed.stdout.trim().split(/\r?\n/u);
  assert.equal(verifyLines.length, 1);
  const verifyJson = JSON.parse(verifyLines[0]!);
  assert.equal(verifyJson.command, 'verify');
  assert.equal(verifyJson.exit, EXIT.refused);

  const deliverClosed = await runSubprocess(['deliver'], sandbox, true);
  assert.equal(deliverClosed.code, EXIT.refused, deliverClosed.stdout);
  const deliverLines = deliverClosed.stdout.trim().split(/\r?\n/u);
  assert.equal(deliverLines.length, 1);
  const deliverJson = JSON.parse(deliverLines[0]!);
  assert.equal(deliverJson.command, 'deliver');
  assert.equal(deliverJson.exit, EXIT.refused);

  // Valid twin (open stderr): both commands emit their start progress line on stderr and JSON on stdout.
  const verifyOpen = await runSubprocess(
    ['verify', 'run', '--repository', sandbox, '--base', '0'.repeat(40)],
    sandbox,
    false,
  );
  assert.equal(verifyOpen.code, EXIT.refused, verifyOpen.stdout);
  assert.equal(verifyOpen.stderr, V);
  assert.equal(JSON.parse(verifyOpen.stdout.trim()).command, 'verify');

  const deliverOpen = await runSubprocess(['deliver'], sandbox, false);
  assert.equal(deliverOpen.code, EXIT.refused, deliverOpen.stdout);
  assert.equal(deliverOpen.stderr, D);
  assert.equal(JSON.parse(deliverOpen.stdout.trim()).command, 'deliver');
});
