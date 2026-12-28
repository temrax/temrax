// `temrax route` end to end on the native launcher: a real Git repository, the real supervisor and
// an invented Claude CLI. No network, no listening port; every file below the test's own folder.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseResult } from '@temrax/schema';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { claudeStub } from './support/stub-cli.ts';
import type { StubBehaviour } from './support/stub-cli.ts';
import { CONFIG, gitPath, KEY_NAME, KEY_VALUE, makeWorld, MODEL } from './support/world.ts';
import type { WorldOptions } from './support/world.ts';
import type { World } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

const PROMPT = 'Review the change to example.ts and answer with a verdict line.';

function routeArgs(world: World, executable: string, extra: string[] = []): string[] {
  return [
    'route',
    '--repository',
    world.repository,
    '--base',
    world.base,
    '--candidate',
    world.candidate,
    '--role',
    'reviewer',
    '--prompt-file',
    world.file('prompt.txt', PROMPT),
    '--result',
    join(world.root, 'result.json'),
    '--answer',
    join(world.root, 'answer.txt'),
    '--git',
    gitPath(),
    '--claude',
    executable,
    ...extra,
  ];
}

function setup(t: test.TestContext, behaviour: StubBehaviour, options: WorldOptions = {}) {
  const world = makeWorld(t, options);
  const stub = claudeStub(join(world.root, 'claude'), behaviour);
  return { world, stub };
}

function resultOf(world: World) {
  return parseResult(readFileSync(join(world.root, 'result.json'), 'utf8'));
}

const SUBSCRIPTION = ['--route', 'subscription-only'];
// The bound request carries the prompt; the probe has its own text.
const reviewCalls = <T extends { readonly input: string }>(calls: readonly T[]): T[] =>
  calls.filter((call) => call.input.includes(PROMPT));

test(
  'route end to end on the native launcher: probe, review, result.json and exit 0 for an approval',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'subscription', answer: 'VERDICT: APPROVE' });
    const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), world.host);
    assert.equal(exit, EXIT.passed);
    const result = resultOf(world);
    assert.equal(result.status, 'finished');
    assert.equal(result.operation === 'review' && result.verdictLine, 'VERDICT: APPROVE');
    assert.equal(result.binding?.base, world.base);
    assert.equal(result.binding?.candidate, world.candidate);
    assert.equal(result.attempts[0]?.channel, 'claude-cli');
    assert.equal(result.attempts[0]?.model, MODEL);
    // The probe ran first (status and run), then the review (status and run), each in a checkout.
    const calls = stub.calls();
    assert.equal(calls.length, 4);
    assert.match(calls[1]!.input, /^This is a file-access check/u);
    assert.equal(reviewCalls(calls).length, 1);
    assert.notEqual(reviewCalls(calls)[0]!.cwd, world.repository);
    assert.equal(readFileSync(join(world.root, 'answer.txt'), 'utf8'), 'VERDICT: APPROVE');
    const summary = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
    assert.equal(summary.exit, EXIT.passed);
    assert.equal(summary.verdictLine, 'VERDICT: APPROVE');
    // Without --probe-record the job record is written beside the result.
    assert.equal(summary.probeRecord, join(world.root, 'job-record.json'));
    assert.deepEqual(
      (summary.probes as { channel: string; passed: boolean; failed: string[] }[]).map(
        ({ channel, passed, failed }) => [channel, passed, failed],
      ),
      [['claude-cli', true, []]],
    );
  },
);

test(
  'the probe record beside result.json names the read profile and each probe; a blocked probe says which checks failed',
  compiledToyOptions(),
  async (t) => {
    for (const leaky of [false, true]) {
      const { world, stub } = setup(t, {
        billing: 'subscription',
        answer: 'VERDICT: APPROVE',
        leaky,
      });
      const file = join(world.root, 'probe.json');
      const exit = await run(
        routeArgs(world, stub.executable, [...SUBSCRIPTION, '--probe-record', file]),
        world.host,
      );
      assert.equal(exit, leaky ? EXIT.jobBlocked : EXIT.passed);
      const text = readFileSync(file, 'utf8');
      assert.equal(JSON.parse(text).schemaVersion, 3);
      const record = parseRouterJobRecord(text);
      assert.equal(record.schemaVersion, 2);
      assert.equal(record.readConfinement, 'strict');
      assert.deepEqual(
        record.probes.map(({ channel, billing, model, passed }) => [
          channel,
          billing,
          model,
          passed,
        ]),
        [['claude-cli', 'subscription', MODEL, !leaky]],
      );
      assert.equal(record.probes[0]!.failed.includes('answer'), leaky);
      // A1c-3: also a job stopped at the gate keeps its probe's model call, with the usage the
      // client reported.
      const read = parseRouterJobRecord(readFileSync(file, 'utf8'));
      assert.deepEqual(read.probes[0]!.call?.usage, { inputTokens: 100, outputTokens: 50 });
      assert.equal(read.probes[0]!.provider, 'anthropic');
      const summary = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
      assert.equal(summary.probeRecord, file);
      assert.deepEqual(summary.probes, record.probes);
      // An existing record file is never replaced: the job is refused before anything starts.
      rmSync(join(world.root, 'result.json'));
      rmSync(join(world.root, 'answer.txt'), { force: true });
      const again = await run(
        routeArgs(world, stub.executable, [...SUBSCRIPTION, '--probe-record', file]),
        world.host,
      );
      assert.equal(again, EXIT.refused);
    }
  },
);

test(
  'output files are checked before the job: two options naming one file, or a missing folder, start nothing',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'subscription', answer: 'VERDICT: APPROVE' });
    for (const [extra, refusal] of [
      [['--probe-record', join(world.root, 'answer.txt')], 'invalid_option'],
      [['--probe-record', join(world.root, 'missing', 'probe.json')], 'output_folder_missing'],
    ] as const) {
      const exit = await run(
        routeArgs(world, stub.executable, [...SUBSCRIPTION, ...extra]),
        world.host,
      );
      assert.equal(exit, EXIT.refused, refusal);
      assert.equal(JSON.parse(world.lines.at(-1)!).refusal, refusal);
      assert.equal(stub.calls().length, 0, refusal);
    }
  },
);

test(
  'a read confinement override needs a version-4 configuration: on an older one nothing starts',
  compiledToyOptions(),
  async (t) => {
    // A version-3 configuration: it holds no data release either.
    const { security: _release, ...older } = CONFIG;
    const { world, stub } = setup(
      t,
      { billing: 'subscription', answer: 'VERDICT: APPROVE' },
      { config: { ...older, schemaVersion: 3 } },
    );
    for (const value of ['strict', 'non-strict']) {
      const exit = await run(
        routeArgs(world, stub.executable, [...SUBSCRIPTION, '--read-confinement', value]),
        world.host,
      );
      assert.equal(exit, EXIT.refused);
      assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'config_refused');
      assert.equal(stub.calls().length, 0);
    }
    assert.equal(
      await run(
        routeArgs(world, stub.executable, [...SUBSCRIPTION, '--read-confinement', 'loose']),
        world.host,
      ),
      EXIT.refused,
    );
  },
);

test(
  'a finished review that requests changes exits 1, apart from a blocked job',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, {
      billing: 'subscription',
      answer: 'VERDICT: REQUEST_CHANGES',
    });
    const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), world.host);
    assert.equal(exit, EXIT.domainBlocked);
    assert.equal(resultOf(world).status, 'finished');
  },
);

test(
  'a failed profile probe blocks the job before the review reaches the CLI (exit 2)',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, {
      billing: 'subscription',
      answer: 'VERDICT: APPROVE',
      leaky: true,
    });
    const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), world.host);
    assert.equal(exit, EXIT.jobBlocked);
    const result = resultOf(world);
    assert.equal(result.status === 'blocked' && result.cause, 'probe_failed');
    assert.equal(reviewCalls(stub.calls()).length, 0);
    assert.equal(JSON.parse(world.lines.at(-1)!).cause, 'probe_failed');
  },
);

test(
  'a prompt that embeds a raw diff has no bound view: nothing starts and the job is blocked',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'subscription', answer: 'VERDICT: APPROVE' });
    const args = routeArgs(world, stub.executable, SUBSCRIPTION);
    const raw =
      'diff --git a/example.ts b/example.ts\n--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n';
    writeFileSync(args[args.indexOf('--prompt-file') + 1]!, `${PROMPT}\n${raw}`);
    const exit = await run(args, world.host);
    assert.equal(exit, EXIT.jobBlocked);
    const result = resultOf(world);
    assert.equal(result.status === 'blocked' && result.cause, 'request_refused');
    assert.equal(result.attempts.length, 0);
    assert.deepEqual(stub.calls(), []);
  },
);

test(
  'the key from the key file reaches only the CLI child: no output, result or answer holds it',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, {
      billing: 'api',
      answer: 'VERDICT: APPROVE',
      echoKey: true,
    });
    writeFileSync(placesOf(world.home).keyFile, `${KEY_NAME}=${KEY_VALUE}\n`);
    const exit = await run(routeArgs(world, stub.executable), world.host);
    assert.equal(exit, EXIT.passed);
    // Permitted: the child under API billing gets its one key.
    assert.ok(stub.calls().some((call) => call.key === KEY_VALUE));
    for (const text of [
      world.lines.join('\n'),
      readFileSync(join(world.root, 'result.json'), 'utf8'),
      readFileSync(join(world.root, 'answer.txt'), 'utf8'),
    ])
      assert.ok(!text.includes(KEY_VALUE));
  },
);

test(
  'a key under another name or in another file is never read: the job stops before any start',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    writeFileSync(join(world.repository, 'keys.env'), `${KEY_NAME}=${KEY_VALUE}\n`);
    writeFileSync(join(world.home, '.env'), `${KEY_NAME}=${KEY_VALUE}\n`);
    const host = {
      ...world.host,
      environment: { ...world.host.environment, ANTHROPIC_API_KEY: KEY_VALUE },
    };
    const exit = await run(routeArgs(world, stub.executable), host);
    assert.equal(exit, EXIT.jobBlocked);
    const result = resultOf(world);
    assert.equal(result.status === 'blocked' && result.cause, 'key_missing');
    assert.deepEqual(stub.calls(), []);
    assert.ok(!world.lines.join('\n').includes(KEY_VALUE));
  },
);

test(
  'A2-5: a missing key stops the job before any probe or launch; the output line names the key and the excluded switch; its twin with the key runs',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    const exit = await run(routeArgs(world, stub.executable), world.host);
    assert.equal(exit, EXIT.jobBlocked);
    const result = resultOf(world);
    assert.equal(result.status === 'blocked' && result.cause, 'key_missing');
    // No probe and no launch: the stub was never started.
    assert.deepEqual(stub.calls(), []);
    const line = JSON.parse(world.lines.at(-1)!) as {
      cause: string;
      message?: string;
      probes: unknown[];
    };
    assert.equal(line.cause, 'key_missing');
    assert.deepEqual(line.probes, []);
    assert.match(line.message ?? '', new RegExp(KEY_NAME, 'u'));
    assert.match(line.message ?? '', /does not switch to the subscription/u);
    // Twin: the key in the environment; the job runs, and the line carries no message.
    const twin = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    const host = {
      ...twin.world.host,
      environment: { ...twin.world.host.environment, [KEY_NAME]: KEY_VALUE },
    };
    assert.equal(await run(routeArgs(twin.world, twin.stub.executable), host), EXIT.passed);
    const twinLine = JSON.parse(twin.world.lines.at(-1)!) as { message?: string };
    assert.equal(twinLine.message, undefined);
  },
);

test(
  'the configured key name in the environment is read (twin of the refused places)',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    const host = {
      ...world.host,
      environment: { ...world.host.environment, [KEY_NAME]: KEY_VALUE },
    };
    const exit = await run(routeArgs(world, stub.executable), host);
    assert.equal(exit, EXIT.passed);
    assert.ok(stub.calls().some((call) => call.key === KEY_VALUE));
    assert.ok(!world.lines.join('\n').includes(KEY_VALUE));
  },
);

test(
  'a key file with the key of another project runs, and one with a name of another form is refused without its value',
  compiledToyOptions(),
  async (t) => {
    const shared = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    // A person has connected all three vendors, and this project has a name for one of them.
    for (const [vendor, value] of [
      ['openai', `${KEY_VALUE}-openai`],
      ['anthropic', KEY_VALUE],
      ['google', `${KEY_VALUE}-google`],
    ] as const) {
      const askHidden = async () => value;
      const terminal = () => ({ show: () => {}, ask: async () => null, askHidden });
      const argv = ['keys', 'set', vendor, '--no-check', '--repository', shared.world.repository];
      assert.equal(await run(argv, { ...shared.world.host, terminal }), EXIT.passed);
    }
    const passed = await run(routeArgs(shared.world, shared.stub.executable), shared.world.host);
    assert.equal(passed, EXIT.passed);
    const given = shared.stub.calls().map((call) => call.key);
    assert.ok(given.includes(KEY_VALUE) && given.every((key) => !key || key === KEY_VALUE));

    const { world, stub } = setup(t, { billing: 'api', answer: 'VERDICT: APPROVE' });
    writeFileSync(
      placesOf(world.home).keyFile,
      `${KEY_NAME}=${KEY_VALUE}\nEXAMPLE_OTHER_KEY=${KEY_VALUE}-other\n`,
    );
    const exit = await run(routeArgs(world, stub.executable), world.host);
    assert.equal(exit, EXIT.jobBlocked);
    const text = readFileSync(join(world.root, 'result.json'), 'utf8');
    assert.equal(JSON.parse(text).cause, 'key_file_refused');
    assert.ok(!text.includes(KEY_VALUE) && !world.lines.join('\n').includes(KEY_VALUE));
    assert.deepEqual(stub.calls(), []);
  },
);

test(
  'a CLI child gets only the allow-listed variables of a full environment',
  compiledToyOptions(),
  async (t) => {
    const { world, stub } = setup(t, { billing: 'subscription', answer: 'VERDICT: APPROVE' });
    // A real environment holds names the supervisor refuses and account variables of other tools.
    const host = {
      ...world.host,
      environment: {
        ...world.host.environment,
        'ProgramFiles(x86)': world.root,
        'CommonProgramFiles(x86)': world.root,
        OPENAI_API_KEY: KEY_VALUE,
        ANTHROPIC_BASE_URL: 'https://endpoint.example.invalid',
        EXAMPLE_TOOL_TOKEN: KEY_VALUE,
      },
    };
    const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), host);
    assert.equal(exit, EXIT.passed);
    // The run passing shows that no name the supervisor refuses, such as `ProgramFiles(x86)`, was
    // handed on; no account or key variable of another tool reaches the child.
    const refused = ['OPENAI_API_KEY', 'ANTHROPIC_BASE_URL', 'EXAMPLE_TOOL_TOKEN'];
    for (const call of stub.calls()) {
      const names = call.names.map((name) => name.toUpperCase());
      for (const name of refused) assert.ok(!names.includes(name), name);
      // On Linux the child's environment is exactly what the supervisor was given; on Windows the
      // test's starter program adds the system's own variables, so only the refused names are checked.
      // macOS itself adds one name to every process that uses its text functions.
      const own = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
      const temporary = ['TEMP', 'TMP', 'TMPDIR'];
      if (process.platform !== 'win32')
        for (const name of names)
          assert.ok(['PATH', 'CODEX_HOME', ...temporary, ...own].includes(name), name);
      assert.deepEqual(
        temporary.filter((name) => !names.includes(name)),
        [],
      );
    }
  },
);

test(
  'A1c-5 and A1c-6: the job record is written beside the result without an option; an unwritable record or kept copy leaves the result and the exit as they are; a job writes nothing to the observation namespace',
  compiledToyOptions(),
  async (t) => {
    for (const unwritable of [false, true]) {
      const { world, stub } = setup(t, { billing: 'subscription', answer: 'VERDICT: APPROVE' });
      const record = join(world.root, 'job-record.json');
      const { state, routerResults } = placesOf(world.home);
      if (unwritable) {
        // A folder at the record's place and a file at the folder of the kept copies: neither the
        // record nor the copy can be written there.
        mkdirSync(record);
        mkdirSync(state, { recursive: true, mode: 0o700 });
        writeFileSync(join(state, 'router'), 'A file in place of the folder');
      }
      const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), world.host);
      assert.equal(exit, EXIT.passed, String(unwritable));
      const summary = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
      assert.equal(summary.exit, EXIT.passed);
      assert.equal(summary.verdictLine, 'VERDICT: APPROVE');
      const resultFile = join(world.root, 'result.json');
      assert.equal(parseResult(readFileSync(resultFile, 'utf8')).status, 'finished');
      assert.equal(summary.probeRecord, unwritable ? null : record);
      const kept = join(routerResults, resultOf(world).job);
      assert.deepEqual(
        summary.warnings,
        unwritable ? [{ code: 'result_not_kept', folder: kept }] : undefined,
      );
      if (!unwritable) {
        const read = parseRouterJobRecord(readFileSync(record, 'utf8'));
        assert.equal(
          read.result,
          createHash('sha256').update(readFileSync(resultFile)).digest('hex'),
        );
        assert.deepEqual(read.probes[0]!.call?.usage, { inputTokens: 100, outputTokens: 50 });
      }
      // The router never writes to the observer: no file of the job lies in an observation folder.
      for (const folder of [world.root, world.home])
        assert.ok(
          world.listing(folder).every((path) => !path.split(/[\\/]/u).includes('observation')),
          folder,
        );
      assert.equal(existsSync(join(world.repository, '.temrax')), false);
    }
  },
);

test(
  'claim 9: a probe that outlives the job deadline ends confirmed and leaves no process; the job ends with deadline and starts nothing bound',
  compiledToyOptions(),
  async (t) => {
    for (const slow of [true, false]) {
      // A job time limit from the configuration of the base commit: four seconds, or twenty on
      // Windows, for the deliberate expiry case; the passing twin needs no short limit.
      const world = makeWorld(t, {
        config: {
          ...CONFIG,
          router: {
            ...CONFIG.router,
            timeoutMs: slow ? (process.platform === 'win32' ? 20_000 : 4000) : 120_000,
          },
        },
      });
      const pidFile = join(world.root, 'during.pid');
      const expiredFile = join(world.root, 'during.expired');
      const winKeeperRoot = fileURLToPath(new URL('../../keeper-win32-x64', import.meta.url));
      const winPython = join(winKeeperRoot, 'runtime', 'python.exe');
      const winKeeper = join(winKeeperRoot, 'keeper.py');
      const useWinBirth = slow && process.platform === 'win32' && existsSync(winPython);
      // During each model call the client waits for a helper of its own that records its process
      // id (and Windows creation time so the post-check distinguishes PID reuse or a dead handle)
      // and sleeps far beyond the job's limit (writing a marker if its own guard ever fires); the
      // twin's helper returns at once.
      const helper = world.file(
        'slow-helper.cjs',
        [
          "const fs = require('node:fs');",
          "const cp = require('node:child_process');",
          "const birth = process.argv[4] ? cp.execFileSync(process.argv[4], ['-I', '-S', '-B', process.argv[5], 'birth', String(process.pid)], { encoding: 'utf8', windowsHide: true }).trim() : '';",
          'const content = birth ? `${process.pid}\\n${birth}` : String(process.pid);',
          "fs.writeFileSync(process.argv[2] + '.tmp', content);",
          "fs.renameSync(process.argv[2] + '.tmp', process.argv[2]);",
          slow
            ? "setTimeout(() => fs.writeFileSync(process.argv[3], 'expired'), 120_000);"
            : 'setTimeout(() => {}, 0);',
        ].join('\n'),
      );
      const stub = claudeStub(join(world.root, 'claude'), {
        billing: 'subscription',
        answer: 'VERDICT: APPROVE',
        during: {
          script: helper,
          args: useWinBirth ? [pidFile, expiredFile, winPython, winKeeper] : [pidFile, expiredFile],
        },
      });
      const exit = await run(routeArgs(world, stub.executable, SUBSCRIPTION), world.host);
      const result = resultOf(world);
      const reviews = reviewCalls(stub.calls());
      if (slow) {
        assert.equal(exit, EXIT.jobBlocked);
        // The router's `deadline` halt, as the result schema names it.
        assert.equal(result.status === 'blocked' ? result.cause : null, 'time_limit_exceeded');
        assert.equal(reviews.length, 0);
        // The probe's run was started, and its whole tree ended with the job's limit.
        assert.ok(existsSync(pidFile));
        const [rawPid, birth] = readFileSync(pidFile, 'utf8').trim().split('\n');
        const pid = Number(rawPid);
        let gone = false;
        try {
          process.kill(pid, 0);
        } catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
          gone = true;
        }
        // On Windows, OpenProcess/uv_kill(pid, 0) still succeeds after termination if the PID was
        // recycled or an OS handle still references the exited EPROCESS. Verify the exact identity
        // (PID + creation time + signaled exit) with the keeper instead of sleeping blindly.
        if (!gone && useWinBirth && birth) {
          const identity = spawnSync(
            winPython,
            ['-I', '-S', '-B', winKeeper, 'identity', String(pid), birth],
            { windowsHide: true, timeout: 120_000 },
          );
          assert.equal(identity.status, 3);
          gone = true;
        }
        assert.equal(gone, true, `helper process ${pid} still alive`);
        assert.equal(existsSync(expiredFile), false, 'helper must end before its own guard');
      } else {
        assert.equal(exit, EXIT.passed);
        assert.equal(result.status, 'finished');
        assert.equal(reviews.length, 1);
      }
    }
  },
);
