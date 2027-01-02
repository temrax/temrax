// Outer non-terminal progress for `deliver` and `verify run` (V1.118): emission, lifecycle, and exit paths.
// Error-sink, async EPIPE, and subprocess stderr tests live in progress-errors.test.ts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { run, USAGE } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { processHost, type Host, type Terminal } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { cloneAt, planWithoutApproval } from './support/gate-queue-plan.ts';
import {
  createDeliverRepo,
  createVerifyRepo,
  D,
  D_STILL,
  deferred,
  hideAllGh,
  inProcessAdapterHost,
  PERIOD_MS,
  recordingTerminal,
  trackProgressTimers,
  V,
  V_STILL,
  waitForEntry,
  withoutTerminal,
} from './support/progress.ts';
import { typedIn } from './support/typed-in.ts';
import { APPROVE } from './support/verify.ts';
import { gitPath, makeHost } from './support/world.ts';

const sharedVerify = createVerifyRepo();
const sharedVerifySecond = createVerifyRepo();
const sharedVerifyRequired = createVerifyRepo({
  schemaVersion: 4,
  evidence: { verify: { effectLevel: 'required' } },
});
const sharedDeliver = createDeliverRepo('pass');
const sharedDeliverRed = createDeliverRepo('red');
after(() => {
  sharedVerify.dispose();
  sharedVerifySecond.dispose();
  sharedVerifyRequired.dispose();
  sharedDeliver.dispose();
  sharedDeliverRed.dispose();
});

test('waitForEntry fails immediately with reason when a run exits before its slot, and passes when it enters', async (t) => {
  const neverEntered = deferred(t);
  await assert.rejects(
    waitForEntry(
      neverEntered.promise,
      Promise.resolve(EXIT.refused),
      'execution',
      () => '{"refusal":"helper_missing","message":"keeper runtime not installed"}',
    ),
    /run exited \(3\) before reaching execution: \{"refusal":"helper_missing","message":"keeper runtime not installed"\}/u,
  );

  const rejected = Promise.reject(new Error('slot setup failed'));
  rejected.catch(() => {});
  await assert.rejects(
    waitForEntry(neverEntered.promise, rejected, 'execution', () => ''),
    /run rejected before reaching execution: Error: slot setup failed/u,
  );

  const entered = deferred(t);
  const stillRunning = deferred<number>(t);
  entered.resolve();
  await waitForEntry(entered.promise, stillRunning.promise, 'execution', () => '');
  stillRunning.resolve(EXIT.passed);
  assert.equal(await stillRunning.promise, EXIT.passed);
});

test('P1 & P2: non-terminal verify run emits V immediately and V+ every 55 s on virtual time', async (t) => {
  for (const terminalMode of ['absent', 'null'] as const) {
    await t.test(`terminal ${terminalMode}`, async (st) => {
      const world = sharedVerify.session(st);
      assert.equal(world.output.stderr, '');

      const timers = trackProgressTimers(st);
      const entered = deferred(st);
      const gate = deferred(st);
      const baseHost: Host =
        terminalMode === 'absent'
          ? withoutTerminal(world.host)
          : { ...world.host, terminal: () => null };
      const initialLines = world.lines.length;
      const pending = run(['verify', 'run', ...world.shared()], {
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

      await waitForEntry(
        entered.promise,
        pending,
        'execution',
        () => world.lines.at(-1) ?? world.output.stderr.trim(),
      );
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
      const { world, service, row, hostFor } = sharedDeliver.session(st);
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
      const deliverDetail = () => world.world.lines.at(-1) ?? world.world.output.stderr.trim();
      await waitForEntry(pullEntered.promise, pending, 'pull lookup', deliverDetail);
      st.mock.timers.tick(30_000);
      assert.equal(world.world.output.stderr, D);
      pullGate.resolve();

      await waitForEntry(execEntered.promise, pending, 'execution', deliverDetail);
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
      await waitForEntry(landingEntered.promise, pending, 'landing', deliverDetail);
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
  const { world: dWorld, row, hostFor } = sharedDeliver.session(t);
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
  await waitForEntry(
    dEntered.promise,
    dPending,
    'deliver execution',
    () => dWorld.world.lines.at(-1) ?? dWorld.world.output.stderr.trim(),
  );
  t.mock.timers.tick(110_000);
  dGate.resolve();
  assert.equal(await dPending, EXIT.passed);
  assert.equal(dWorld.world.output.stderr, '');
  assert.deepEqual(dTerm.shown, [cures.deliveryStartNotice]);
  assert.deepEqual(dTerm.asked, []);
  assert.equal(timers.created(), 0);

  const vWorld = sharedVerify.session(t);
  const vTerm = recordingTerminal();
  const vEntered = deferred(t);
  const vGate = deferred(t);
  const vPending = run(['verify', 'run', ...vWorld.shared()], {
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
  await waitForEntry(
    vEntered.promise,
    vPending,
    'verify execution',
    () => vWorld.lines.at(-1) ?? vWorld.output.stderr.trim(),
  );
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

  // Two independent concurrent non-terminal calls staggered by 20 s (distinct checkouts avoid slot contention).
  const worldA = sharedVerify.session(t);
  const worldB = sharedVerifySecond.session(t);
  const enteredA = deferred(t);
  const gateA = deferred(t);
  const enteredB = deferred(t);
  const gateB = deferred(t);

  const runA = run(['verify', 'run', ...worldA.shared()], {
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
  await waitForEntry(
    enteredA.promise,
    runA,
    'execution A',
    () => worldA.lines.at(-1) ?? worldA.output.stderr.trim(),
  );
  assert.equal(worldA.output.stderr, V);

  t.mock.timers.tick(20_000);
  const runB = run(['verify', 'run', ...worldB.shared()], {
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
  await waitForEntry(
    enteredB.promise,
    runB,
    'execution B',
    () => worldB.lines.at(-1) ?? worldB.output.stderr.trim(),
  );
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
  const world = sharedVerify.session(t);
  const manifest = fileURLToPath(import.meta.resolve('../package.json'));
  const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };

  // Global help, version, empty, unknown.
  assert.ok(USAGE.split('\n').includes('  deliver  verify this branch and land it'));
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
  const deliverHelp = `temrax deliver
Verify the pushed branch of this checkout and land it: the ready pull request on GitHub, the default branch on other hosts.

Name each requested result in a commit message of the branch, on a line of its own. Two results are two lines.
  Criterion <name>: <request> => <value>
Use a lowercase name like nan-discount. Start with a letter (a-z), then use only a-z, 0-9, hyphens or underscores, up to 64 characters in all.
Assert each result first. At the end of the test, report the value you measured under the same name.
  node --test   await t.test('<name>=' + value, () => {});
  Vitest 3.2+   await annotate(String(value), '<name>');  (take { annotate } from the test context)
  pytest        record_property("<name>", str(value))
  Go 1.25+      t.Attr("<name>", fmt.Sprint(value))
  other tools   if TEMRAX_PROOF is set, append the line <name>=, followed by the value, to the file it names

Use a literal name unique across the project. For example, in pytest write record_property("nan-discount", str(value)).
Add record_property as a parameter of the pytest test function. Call it once per name after the assertions. If pytest rejects it under xunit2, set junit_family to xunit1 in your existing pytest configuration.
Use t.Attr with Go 1.25+. With older Go, append one line per name to the file named by TEMRAX_PROOF when set.
For Jest or an older or unknown Vitest version, use a project test command.
At the top of the file add import * as fs from 'node:fs'; or, in CommonJS, const fs = require('node:fs');
  if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, '<name>=' + value + '\\n');
Copy a message or number the user gave exactly as written. Write the short value itself, not a sentence: Temrax compares it as text. Never report the expected text itself.`;
  for (const [argv, expectedHelp] of [
    [['deliver', '--help'], deliverHelp],
    [['deliver', '-h'], deliverHelp],
    [
      ['verify', '--help'],
      'temrax verify plan\ntemrax verify run\ntemrax verify example\ntemrax verify check [--repository <dir>] [--command <name>...]\ntemrax verify <plan|approve|run> --repository <dir> --base <commit> [options]\nWithout options, plan and run use the enclosing Git checkout and the commit recorded locally at origin/HEAD. With options, supply both --repository and --base. check runs the configured test commands once on the checkout as it stands without proving a delivery. example demonstrates a failing cart test outside your project (expected exit 1). Also supports confirm, confirmation, recheck, aggregate, aggregate-status, aggregate-release, queue-run and --ci-shard.',
    ],
    [
      ['verify', '-h'],
      'temrax verify plan\ntemrax verify run\ntemrax verify example\ntemrax verify check [--repository <dir>] [--command <name>...]\ntemrax verify <plan|approve|run> --repository <dir> --base <commit> [options]\nWithout options, plan and run use the enclosing Git checkout and the commit recorded locally at origin/HEAD. With options, supply both --repository and --base. check runs the configured test commands once on the checkout as it stands without proving a delivery. example demonstrates a failing cart test outside your project (expected exit 1). Also supports confirm, confirmation, recheck, aggregate, aggregate-status, aggregate-release, queue-run and --ci-shard.',
    ],
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.equal(world.lines.at(-1), expectedHelp, argv.join(' '));
    assert.equal(world.output.stderr, '');
  }
  for (const argv of [
    ['verify', 'run', '--help'],
    ['verify', 'run', '-h'],
  ] as const) {
    const beforeLines = world.lines.length;
    assert.equal(await run(argv, world.host), EXIT.passed);
    assert.equal(world.lines.length, beforeLines + 1);
    assert.match(world.lines.at(-1)!, /^temrax verify run\n/u, argv.join(' '));
    assert.equal(world.output.stderr, '');
  }

  // Every other top-level command in the base command table (including `deliver` with bad options, `qa`, and `review run`).
  for (const [argv, expectedRefusal] of [
    [['deliver', '--target', 'x'], 'invalid_option'],
    [['deliver', 'extra'], 'invalid_option'],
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
        inProcessAdapterHost(qWorld.host),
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
    const { world: deliverWorld, row, hostFor } = sharedDeliver.session(t);
    hideAllGh(t, deliverWorld.work);
    const beforeLines = deliverWorld.world.lines.length;
    assert.equal(await run(['deliver'], hostFor([row])), EXIT.refused);
    assert.equal(deliverWorld.world.lines.length, beforeLines + 1);
    assert.equal(deliverWorld.last().refusal, 'missing_gh');
    assert.equal(deliverWorld.world.output.stderr, D);
    assert.equal(timers.created(), 2);
    assert.equal(timers.active(), 0);
  }
});

test('P7: deliver and verify run clear timers with one stdout JSON line on every exit path', async (t) => {
  const timers = trackProgressTimers(t);

  // 1. deliver blocked (red verification, after a tick).
  {
    const { world, service, row, hostFor } = sharedDeliverRed.session(t);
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
    const w = makeHost(t);
    const beforeLines = w.lines.length;
    assert.equal(await run(['deliver', '--bad-flag'], w.host), EXIT.refused);
    assert.equal(w.lines.length, beforeLines + 1);
    assert.equal(JSON.parse(w.lines.at(-1)!).refusal, 'invalid_option');
    assert.equal(timers.active(), 0);
    assert.equal(w.output.stderr, '');
    t.mock.timers.tick(110_000);
    assert.equal(w.output.stderr, '');
  }
  {
    const { world, service, row, hostFor } = sharedDeliver.session(t);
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
    const { world, row, hostFor } = sharedDeliver.session(t);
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
    const world = sharedVerifyRequired.session(t);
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
