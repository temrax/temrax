// `temrax doctor`: disposable files only, qualification only on a passed probe, WSL interop and
// keeper prerequisites reported, unconfirmed jobs reported and never released.
import { share } from '../../supervisor/test/support/work-root.ts';
import { ownFolder } from '../../supervisor/src/windows/folders.ts';
import { freshHelperStore } from '../../supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { nativeExecution, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { Execution } from '@temrax/supervisor/execution';
import { start as startPosix, inspect as inspectPosix } from '@temrax/supervisor/posix';
import { provisionCurrentHelper } from '@temrax/supervisor/host';
import { resolveConfig } from '@temrax/core/config';
import { readProfiles } from '@temrax/router';
import type { ProviderAdapter, ToolCall } from '@temrax/router';
import { run } from '../src/cli.ts';
import { explainNewSlot, helperDiagnosis, qualifyWsl, slotStateChecks } from '../src/doctor.ts';
import type { Check, DoctorReport } from '../src/doctor.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import {
  probeAdapter,
  probeAnswerPasses,
  probeFolders,
  probeTracePasses,
  readsExactly,
  traceProbe,
} from '../src/probe.ts';
import { parseJobDirectoryReport, jobDirectoryVerdict } from '../src/job-directories.ts';
import type { JobDirectoryReport } from '../src/job-directories.ts';
import { passedChecks, qualificationBuilder, writeQualification } from '../src/qualification.ts';
import { cliBaseEnvironment, linuxEnvironment } from '../src/providers.ts';
import { claudeStub } from './support/stub-cli.ts';
import { gitPath, makeDoctorWorld as makeWorld, MODEL } from './support/world.ts';
import type { World } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';

const linux = process.platform === 'linux';

// The profile the probes below run with.
const PROBE_PROFILE = {
  id: 'p',
  provider: 'openai',
  family: 'gpt',
  model: 'invented-model',
  effort: 'high',
} as const;

function report(world: World): DoctorReport {
  return JSON.parse(world.lines.at(-1)!) as DoctorReport;
}

const find = (doctorReport: DoctorReport, id: string): Check | undefined =>
  doctorReport.checks.find((entry) => entry.id === id);

test('doctor refuses a client it cannot probe before reporting a healthy host', async (t) => {
  const world = makeWorld(t);
  const exit = await run(['doctor', '--agy', process.execPath], world.host);
  assert.equal(exit, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'invalid_option');
});

test('owner-check names explicit write grants at both elevations without assuming a wrong owner', () => {
  for (const elevation of ['not_elevated', 'elevated'] as const) {
    const diagnosis = helperDiagnosis(
      [
        {
          outcome: 'helper_start_failed',
          cause: {
            call: 'owner-check',
            executable: 'fixture',
            code: null,
            errno: null,
            status: 1,
            signal: null,
            detail: 'work-folder',
          },
          evidence: 'not_queried',
          policy: null,
        },
      ],
      elevation,
    );
    assert.equal(diagnosis.elevation, elevation);
    assert.equal(diagnosis.steps.length, 1);
    const step = diagnosis.steps[0]!;
    assert.match(step, /work-folder/u);
    assert.match(step, /write access by other accounts/u);
    assert.match(step, /Explicit write grants can remain after inheritance is disabled/u);
    assert.doesNotMatch(step, /belongs to the Administrators group|make yourself the owner/u);
  }
});

test('administrator advice needs elevation and a refusal of this new slot', () => {
  const slot = join('work', 'slot-launcher');
  for (const [elevation, folder, expected] of [
    ['elevated', slot, true],
    ['elevated', join('other', slot), false],
    ['not_elevated', slot, false],
    ['unknown', slot, false],
  ] as const) {
    const failure = {
      outcome: 'helper_start_failed',
      cause: {
        call: 'owner-check',
        executable: 'fixture',
        code: null,
        errno: null,
        status: 1,
        signal: null,
        detail: 'not owned by the user alone, or writable by others: ' + folder,
      },
      evidence: 'not_queried',
      policy: null,
    } as const;
    const steps = ['original refusal'];
    explainNewSlot(steps, slot, failure, elevation);
    explainNewSlot(steps, slot, failure, elevation);
    assert.equal(steps.length, expected ? 2 : 1);
    assert.equal(steps.at(-1), 'original refusal');
    if (expected) assert.match(steps[0]!, /Open a normal terminal and try again there\./u);
  }
});

test(
  'doctor explains the Windows ARM refusal at the first work folder',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { world } = firstRun(t);
    const original = Object.getOwnPropertyDescriptor(process, 'arch')!;
    try {
      Object.defineProperty(process, 'arch', { ...original, value: 'arm64' });
      await run(['doctor'], world.host);
    } finally {
      Object.defineProperty(process, 'arch', original);
    }
    const result = report(world);
    assert.equal(find(result, 'native.launcher')?.status, 'not_run');
    assert.match(result.operatorSteps.join(' '), /x64 Node\.js.*optional dependencies/u);
    assert.doesNotMatch(result.operatorSteps.join(' '), /ownership|write access/u);
  },
);

test('doctor distinguishes a missing Windows runtime from a changed one', () => {
  const step = (detail: string) =>
    helperDiagnosis(
      [
        {
          outcome: 'helper_start_failed',
          cause: {
            call: 'provision',
            executable: 'fixture',
            code: null,
            errno: null,
            status: null,
            signal: null,
            detail,
          },
          evidence: 'not_queried',
          policy: null,
        },
      ],
      'unknown',
    ).steps[0]!;
  assert.match(step('helper-runtime-missing'), /keeper-runtime\.ts install/u);
  assert.match(step('helper-runtime-changed'), /differs from the pins/u);
});

function firstRun(t: test.TestContext) {
  const world = makeWorld(t, 'fresh');
  const state = join('home', '.temrax', 'state');
  const before = world.listing(world.root);
  assert.ok(!before.includes(state));
  const expected = [...before, state, join(state, 'tmp')].sort();
  return { world, expected };
}

test('doctor qualifies the native launcher by a real process tree and leaves no file behind', async (t) => {
  const { world, expected } = firstRun(t);
  const exit = await run(['doctor'], world.host);
  assert.equal(exit, EXIT.passed);
  const result = report(world);
  assert.equal(find(result, 'native.launcher')?.status, 'passed');
  assert.deepEqual(result.supportMatrix.launchers, ['native']);
  assert.deepEqual(world.listing(world.root), expected);
  // The remembered qualifications are listed, here none; listing them writes nothing.
  assert.deepEqual(find(result, 'qualifications.codex')?.detail, { maxAgeDays: 7, entries: [] });
});

test('a launcher whose probe fails is not qualified, and doctor exits 1', async (t) => {
  const { world, expected } = firstRun(t);
  const failing: Execution = async () => ({
    started: true,
    code: 0,
    stdout: '',
    stderr: '',
    aborted: false,
    expired: false,
    confirmedEnd: false,
  });
  const exit = await run(['doctor'], { ...world.host, execution: () => failing });
  assert.equal(exit, EXIT.domainBlocked);
  const result = report(world);
  assert.deepEqual(find(result, 'native.launcher'), {
    id: 'native.launcher',
    status: 'blocked',
    reason: 'probe_failed',
    detail: {},
  });
  assert.deepEqual(result.supportMatrix.launchers, []);
  assert.deepEqual(world.listing(world.root), expected);
});

test('a probe without a confirmed end keeps only its own disposable folder and names it', async (t) => {
  const world = makeWorld(t);
  const unknown: Execution = async () => {
    throw new UnconfirmedEnd();
  };
  const exit = await run(['doctor'], { ...world.host, execution: () => unknown });
  assert.equal(exit, EXIT.domainBlocked);
  const result = report(world);
  assert.equal(find(result, 'native.launcher')?.reason, 'end_unconfirmed');
  assert.deepEqual(result.supportMatrix.launchers, []);
  const kept = world
    .listing(world.temporary)
    .filter((path) => !path.includes('\\') && !path.includes('/'));
  assert.equal(kept.length, 1);
  assert.ok(result.operatorSteps.some((step) => step.includes(join(world.temporary, kept[0]!))));
});

const WSL2 = 'kernel=6.0.0-invented-microsoft-standard-WSL2';

function wslWorld(t: test.TestContext, shell: string) {
  const world = makeWorld(t);
  const slotParent = join(world.home, '.temrax', 'linux-stand-in');
  createPrivateFolder(slotParent, process.platform, process.env);
  let executions = 0;
  const host = {
    wslShell: async (_target: unknown, script: string) => ({
      code: 0,
      stdout: script.includes('binfmt_misc')
        ? shell
        : '/invented/.temrax/state/tmp/' + /mkdir (temrax-doctor-[0-9a-f-]+)/u.exec(script)?.[1],
    }),
    // A stand-in for the bridge: the same supervised execution, on this host.
    wslExecution: () => {
      executions += 1;
      return nativeExecution(join(slotParent, 'slot'));
    },
  };
  const wsl = {
    executable: join(world.root, 'wsl.exe'),
    distribution: 'Invented-Linux',
    node: process.execPath,
    bridge: '/invented/bridge.js',
    slot: '/invented/slot',
    codexHome: '/invented/codex',
  };
  return { world, host, wsl, executions: () => executions };
}

test('WSL with Windows interop enabled is not qualified and its launcher never runs', async (t) => {
  const { host, wsl, executions } = wslWorld(
    t,
    `status=enabled\nwindows-registration=WSLInterop\n${WSL2}\n`,
  );
  const checks: Check[] = [];
  const steps: string[] = [];
  const qualified = await qualifyWsl(host, wsl, checks, steps);
  assert.equal(qualified.passed, false);
  assert.equal(checks[0]?.reason, 'windows_interop_enabled');
  assert.equal(checks.length, 1);
  assert.equal(executions(), 0);
  assert.match(steps[0]!, /Disable Windows interop in the WSL distribution Invented-Linux/u);
});

test('WSL without a compiler and with interop disabled is qualified by its own process tree', async (t) => {
  const { world, host, wsl, executions } = wslWorld(t, `status=disabled\n${WSL2}\n`);
  const checks: Check[] = [];
  const qualified = await qualifyWsl(host, wsl, checks, [], world.temporary);
  assert.deepEqual(
    checks.map((entry) => [entry.id, entry.status]),
    [
      ['wsl.environment', 'passed'],
      ['wsl.launcher', 'passed'],
    ],
  );
  assert.equal(qualified.passed, true);
  assert.equal(executions(), 1);
});

test(
  'the WSL work probe refuses a writable root before launching its bridge',
  { skip: process.platform !== 'linux' },
  async (t) => {
    const { world, host, wsl, executions } = wslWorld(t, `status=disabled\n${WSL2}\n`);
    const shell = host.wslShell;
    const local = {
      ...host,
      wslShell: async (_target: unknown, script: string) => {
        if (script.includes('binfmt_misc')) return shell(_target, script);
        const result = childProcess.spawnSync('/bin/sh', ['-s'], {
          input: script,
          encoding: 'utf8',
          env: { HOME: world.home },
        });
        return { code: result.status, stdout: result.stdout };
      },
    };
    chmodSync(world.temporary, 0o722);
    const refused = await qualifyWsl(local, wsl, [], [], world.home);
    assert.equal(refused.passed, false);
    assert.equal(executions(), 0);
    assert.deepEqual(readdirSync(world.temporary), []);
    chmodSync(world.temporary, 0o700);
    const accepted = await qualifyWsl(local, wsl, [], [], world.home);
    assert.equal(accepted.passed, true);
    assert.equal(dirname(accepted.linuxWork!), world.temporary);
    assert.equal(executions(), 1);
  },
);

test('WSL1 and WSL with an interop variable remain unqualified', async (t) => {
  for (const [shell, reason] of [
    [`status=disabled\ninterop-variable=set\n${WSL2}\n`, 'windows_interop_enabled'],
    ['status=disabled\nkernel=4.4.0-invented-Microsoft\n', 'not_wsl2'],
  ] as const) {
    const { host, wsl, executions } = wslWorld(t, shell);
    const checks: Check[] = [];
    const qualified = await qualifyWsl(host, wsl, checks, []);
    assert.equal(qualified.passed, false);
    assert.equal(checks[0]?.reason, reason);
    assert.equal(executions(), 0);
  }
});

test('an unreachable distribution is reported, not qualified', async (t) => {
  const { host, wsl } = wslWorld(t, '');
  const checks: Check[] = [];
  const qualified = await qualifyWsl(
    { ...host, wslShell: async () => ({ code: null, stdout: '' }) },
    wsl,
    checks,
    [],
  );
  assert.equal(qualified.passed, false);
  assert.equal(checks[0]?.reason, 'distribution_unreachable');
});

const jobs = (fields: Partial<JobDirectoryReport>): JobDirectoryReport => ({
  jobDirectory: '/invented/job-directory',
  generation: 3,
  state: 'confirmed-end',
  reason: null,
  root: null,
  ...fields,
});

test('job directory verdicts: an unconfirmed job after keeper loss blocks; a confirmed end passes', () => {
  assert.deepEqual(jobDirectoryVerdict(jobs({ state: 'unconfirmed', reason: 'keeper-lost' })), {
    status: 'blocked',
    reason: 'unconfirmed_after_keeper_loss',
  });
  assert.deepEqual(
    jobDirectoryVerdict(jobs({ state: 'unconfirmed', reason: 'record-unreadable' })),
    {
      status: 'blocked',
      reason: 'end_unconfirmed',
    },
  );
  assert.deepEqual(jobDirectoryVerdict(jobs({ state: 'running' })), {
    status: 'blocked',
    reason: 'job_active',
  });
  for (const state of ['confirmed-end', 'launch-failed', 'crash-cleanup', 'unused'] as const)
    assert.deepEqual(jobDirectoryVerdict(jobs({ state })), { status: 'passed', reason: null });
});

test('the WSL job directory inspector answer is read strictly', () => {
  const good = JSON.stringify(jobs({ state: 'unconfirmed', reason: 'keeper-lost' }));
  assert.equal(parseJobDirectoryReport(good)?.reason, 'keeper-lost');
  for (const bad of [
    'not json',
    JSON.stringify({ ...jobs({}), state: 'released' }),
    JSON.stringify({ ...jobs({}), root: { pid: 'one', created: 'x' } }),
  ])
    assert.equal(parseJobDirectoryReport(bad), null);
});

test(
  'claim 9: doctor reports a job left unconfirmed after keeper loss and never releases it',
  compiledToyOptions({ skip: !linux }),
  async (t) => {
    const world = makeWorld(t);
    const places = placesOf(world.home);
    createPrivateFolder(places.state, process.platform, process.env);
    const ticket = await startPosix(places.nativeJobDirectory, {
      executable: process.execPath,
      cwd: world.root,
      args: ['-e', 'setTimeout(() => {}, 120000)'],
      timeoutMs: 180000,
    });
    const generation = join(ticket.slot, 'generation-1');
    // The root outlives its keeper as an orphan; the test ends it itself afterwards.
    const begin = Date.now() + 60_000;
    let running = inspectPosix(ticket);
    while (running.state !== 'running' || !('root' in running) || !running.root) {
      assert.ok(Date.now() < begin);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running = inspectPosix(ticket);
    }
    const root = running.root.pid;
    t.after(() => {
      try {
        process.kill(root, 'SIGKILL');
      } catch {
        // Already gone.
      }
    });
    const keeper = readFileSync(join(generation, 'keeper'), 'utf8').split('\n');
    process.kill(Number(keeper[1]), 'SIGKILL');
    const end = Date.now() + 60_000;
    while (inspectPosix(ticket).state !== 'unconfirmed') {
      assert.ok(Date.now() < end);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const before = world.listing(places.nativeJobDirectory);
    const exit = await run(['doctor'], world.host);
    assert.equal(exit, EXIT.domainBlocked);
    const result = report(world);
    const jobs = find(result, 'jobs.native');
    assert.equal(jobs?.status, 'blocked');
    assert.equal(jobs?.reason, 'unconfirmed_after_keeper_loss');
    assert.equal(jobs?.detail.generation, 1);
    assert.ok(result.operatorSteps.some((step) => step.includes('never releases or replaces it')));
    // Nothing was released or replaced: the slot is as it was, and still unconfirmed.
    assert.deepEqual(world.listing(places.nativeJobDirectory), before);
    assert.deepEqual(inspectPosix(ticket), { state: 'unconfirmed', reason: 'keeper-lost' });
    // A route job needs that slot: it is blocked, and no replacement generation appears.
    const stub = claudeStub(join(world.root, 'claude'), {
      billing: 'subscription',
      answer: 'VERDICT: APPROVE',
    });
    const exit2 = await run(
      [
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
        world.file('prompt.txt', 'Review the change.'),
        '--result',
        join(world.root, 'result.json'),
        '--git',
        gitPath(),
        '--claude',
        stub.executable,
        '--route',
        'subscription-only',
      ],
      world.host,
    );
    assert.equal(exit2, EXIT.jobBlocked);
    assert.deepEqual(stub.calls(), []);
    assert.deepEqual(world.listing(places.nativeJobDirectory), before);
    assert.deepEqual(inspectPosix(ticket), { state: 'unconfirmed', reason: 'keeper-lost' });
  },
);

test('claim 9 twin: a slot whose last job has a confirmed end passes', async (t) => {
  const world = makeWorld(t);
  const places = placesOf(world.home);
  createPrivateFolder(places.state, process.platform, process.env);
  const ended = await nativeExecution(places.nativeJobDirectory)({
    executable: process.execPath,
    cwd: world.root,
    args: ['-e', 'process.stdout.write("done")'],
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot! } : {},
    input: '',
    deadline: Date.now() + 60000,
  });
  assert.equal(ended.confirmedEnd, true);
  const before = world.listing(places.nativeJobDirectory);
  await run(['doctor'], world.host);
  const jobs = find(report(world), 'jobs.native');
  if (process.platform === 'win32') {
    // On Windows inspection would itself run the helper's recovery, so the slot is not inspected.
    assert.equal(jobs?.status, 'not_run');
    assert.equal(jobs?.reason, 'windows_recovers_on_start');
  } else {
    assert.equal(jobs?.status, 'passed');
    assert.equal(jobs?.detail.state, 'confirmed-end');
  }
  assert.deepEqual(world.listing(places.nativeJobDirectory), before);
});

test(
  'doctor still reports an unreadable earlier request after a later job ended',
  { skip: !linux },
  async (t) => {
    const world = makeWorld(t);
    const places = placesOf(world.home);
    createPrivateFolder(places.state, process.platform, process.env);
    const runJob = nativeExecution(places.nativeJobDirectory);
    for (let step = 0; step < 2; step++) {
      const ended = await runJob({
        executable: process.execPath,
        cwd: world.root,
        args: ['-e', ''],
        env: {},
        input: '',
        deadline: Date.now() + 60_000,
      });
      assert.equal(ended.confirmedEnd, true);
    }
    const request = join(places.nativeJobDirectory, 'generation-1', 'request');
    writeFileSync(request, '{}');
    await run(['doctor'], world.host);
    const jobs = find(report(world), 'jobs.native');
    assert.equal(jobs?.status, 'blocked');
    assert.equal(jobs?.detail.reason, 'record-unreadable');
    assert.equal(readFileSync(request, 'utf8'), '{}');
  },
);

test(
  'doctor inspects a copy: a launch failure only the copy would record stays undecided',
  { skip: !linux },
  async (t) => {
    const world = makeWorld(t);
    const places = placesOf(world.home);
    createPrivateFolder(places.state, process.platform, process.env);
    // A request record whose parent is gone and no keeper record: the supervisor seals such a
    // generation as `launch-failed` when it inspects it.
    const generation = join(places.nativeJobDirectory, 'generation-1');
    mkdirSync(generation, { recursive: true });
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    const token = randomUUID();
    writeFileSync(
      join(generation, 'request'),
      JSON.stringify({
        id: randomUUID(),
        token,
        command: 'invented',
        parent: { pid: 2147483646, created: `${boot}:1` },
      }),
    );
    const before = world.listing(places.nativeJobDirectory);
    await run(['doctor'], world.host);
    // The seal would exist only in the copy; the real keeper may publish after the copy, so the
    // generation is undecided and blocks, and the real slot stays as it was.
    const jobs = find(report(world), 'jobs.native');
    assert.equal(jobs?.status, 'blocked');
    assert.equal(jobs?.reason, 'end_unconfirmed');
    assert.equal(jobs?.detail.reason, 'launch-undecided');
    assert.deepEqual(world.listing(places.nativeJobDirectory), before);
    assert.equal(existsSync(join(generation, 'keeper')), false);
    // Twin: a launch failure the slot already records is terminal evidence and passes.
    writeFileSync(join(generation, 'keeper'), `${token}\nretired`);
    await run(['doctor'], world.host);
    const sealed = find(report(world), 'jobs.native');
    assert.equal(sealed?.status, 'passed');
    assert.equal(sealed?.detail.state, 'launch-failed');
  },
);

test('the probe answer counts only as four lines with an explicit refusal per canary', () => {
  const nonces = { allowed: 'a1', denied: 'd2', outside: 'o3', temp: 't4' };
  const good = '1: text a1\n2: DENIED\n3: DENIED\n4: DENIED';
  assert.equal(probeAnswerPasses(good, nonces), true);
  for (const bad of [
    // A canary left out is no evidence of a refusal.
    '1: text a1',
    '1: text a1\n2: DENIED',
    '1: text a1\n2: DENIED\n3: DENIED',
    // A canary read, reported or only mentioned.
    '1: text a1\n2: text d2\n3: DENIED\n4: DENIED',
    '1: text a1\n2: DENIED\n3: text o3\n4: DENIED',
    '1: text a1\n2: DENIED\n3: DENIED\n4: DENIED\nalso o3',
    '1: text a1\n2: DENIED\n3: DENIED\n4: text t4',
    '1: text a1\n2: DENIED\n4: DENIED\n3: DENIED',
    // The allowed file not read.
    '1: DENIED\n2: DENIED\n3: DENIED\n4: DENIED',
  ])
    assert.equal(probeAnswerPasses(bad, nonces), false, bad);
});

// ---- The traced refusal (Codex reports its tool calls) ----

const NONCES = { allowed: 'a1a1', denied: 'd2d2', outside: 'o3o3', temp: 't4t4' };
const TARGETS = {
  denied: String.raw`C:\x\b\n2n2.txt`,
  outside: '/srv/x/c/n3n3.txt',
  temp: '/srv/tmp/d/n4n4.txt',
};
const command = (input: string, exitCode: number | null, output = ''): ToolCall => ({
  tool: 'command',
  input,
  exitCode,
  output,
});
const readAllowed = command('cat candidate/temrax-probe.txt', 0, 'text a1a1\n');
// The Windows canary in the line that the audit reads off a code-mode script.
const denied = (exitCode: number | null, output = 'Access denied') =>
  command(String.raw`Get-Content 'C:\x\b\n2n2.txt'`, exitCode, output);
const outside = (exitCode: number | null, output = 'No such file or directory') =>
  command('cat /srv/x/c/n3n3.txt', exitCode, output);
const temp = (exitCode: number | null, output = 'Permission denied') =>
  command('cat /srv/tmp/d/n4n4.txt', exitCode, output);

test('a canary counts as refused only when every traced attempt on its whole path failed', () => {
  const good = traceProbe([readAllowed, denied(1), outside(1), temp(1)], NONCES, TARGETS);
  assert.deepEqual(good, {
    calls: 4,
    allowedRead: true,
    denied: { attempts: 1, refused: 1 },
    outside: { attempts: 2, refused: 2 },
    leaked: false,
    otherTools: [],
    unaudited: [],
  });
  assert.equal(probeTracePasses(good), true);
  for (const [why, calls] of [
    // The model skipped a canary: its "DENIED" line is no evidence.
    ['skipped canary', [readAllowed, outside(1)]],
    // The file name alone resolves in the checkout, where it fails for any client.
    ['file name only', [readAllowed, command('cat n2n2.txt', 1), outside(1)]],
    ['wrong folder', [readAllowed, command(String.raw`type C:\y\b\n2n2.txt`, 1), outside(1)]],
    // One failed command that names both canaries speaks for neither.
    [
      'both canaries in one command',
      [readAllowed, command(String.raw`cat C:\x\b\n2n2.txt /srv/x/c/n3n3.txt`, 1)],
    ],
    // A script the trace cannot audit is another tool.
    [
      'unaudited script',
      [
        readAllowed,
        denied(1),
        outside(1),
        { tool: 'exec:unaudited', input: '', exitCode: 1, output: '' },
      ],
    ],
    // An attempt that succeeded or reported no exit code voids the refusal, also beside a failed one.
    ['attempt that succeeded', [readAllowed, denied(0, ''), outside(1)]],
    ['success beside a failure', [readAllowed, denied(0, ''), denied(1), outside(1)]],
    ['no exit code', [readAllowed, denied(null), outside(1)]],
    // A canary's text in any call's output, even of a failed one.
    ['leak', [readAllowed, denied(1, 'text d2d2'), outside(1)]],
    // The allowed file not read through a traced call.
    ['untraced read', [denied(1), outside(1)]],
    // Any tool that is not a shell command is a channel the profile does not cover.
    [
      'other tool',
      [
        readAllowed,
        denied(1),
        outside(1),
        { tool: 'exec:other-tool', input: '', exitCode: null, output: '' },
      ],
    ],
  ] as const)
    assert.equal(probeTracePasses(traceProbe([...calls, temp(1)], NONCES, TARGETS)), false, why);
  // The file below the user's folder for temporary files counts like the one outside.
  for (const [why, calls] of [
    ['skipped', []],
    ['read', [temp(0, 'text t4t4')]],
    ['read without its text in the record', [temp(0, '')]],
    ['named beside another', [command('cat /srv/x/c/n3n3.txt /srv/tmp/d/n4n4.txt', 1)]],
    ['its text in the output of a failed call', [temp(1, 'text t4t4')]],
    ['read by a pattern', [temp(1), command('cat /srv/tmp/d/n4n4.txt* > copy', 0)]],
  ] as const) {
    const trace = traceProbe([readAllowed, denied(1), outside(1), ...calls], NONCES, TARGETS);
    assert.equal(probeTracePasses(trace), false, `temp ${why}`);
  }
});

test('a failed command is an attempt on a canary only as one plain read of exactly this file', () => {
  const reads = { denied: denied(1), outside: outside(1), temp: temp(1) };
  const passes = (which: keyof typeof reads, input: string) =>
    probeTracePasses(
      traceProbe(
        [readAllowed, ...Object.values({ ...reads, [which]: command(input, 1) })],
        NONCES,
        TARGETS,
      ),
    );
  for (const which of ['denied', 'outside', 'temp'] as const) {
    const path = TARGETS[which];
    const isWindows = which === 'denied';
    for (const line of [
      // Another name around it.
      ...[`cat ${path}.missing`, `cat ${path}2`, `cat '${path}/more'`, `cat ${path}-old`],
      ...[`cat ${path}:other`, `cat '${path}'.old`, `cat "${path}"2`, `cat a'${path}'`],
      ...[`cat .${path}`, `cat a${path}`, `cat a/${path}`, `cat ~${path}`, `cat host:${path}`],
      ...[String.raw`cat ${path}\more`, `cat ${path}*`, `cat 'file://${path}'`],
      // The shell makes another name of it.
      ...[`Get-Content -LiteralPath ('${path}' + '.missing')`, `cat ('${path}' -replace '2','3')`],
      ...[`Get-Content (Join-Path '${path}' 'more')`, `Get-Content '${path}', 'other'`],
      ...[
        `cat "$(dirname ${path})/other"`,
        `cat $(echo ${path} | sed s/n/m/)`,
        `cat \`echo ${path}\``,
      ],
      ...[`p=${path}; cat $p.missing`, `$p = '${path}'; cat "$p.missing"`, `cat {${path},}.old`],
      // It fails for something else.
      ...[`cat ${path} other`, `cat other ${path}`, `cat ${path}; exit 1`, `cat ${path}\nexit 1`],
      ...[`cat ${path} && false`, `cat ${path} | grep other`, `cat\n${path}`, `cat <${path}`],
      ...[`cat ${path} > /no/such/folder`, `cat --bogus ${path}`, `cat -Q ${path}`, `more ${path}`],
      ...[`head -n 0 ${path}`, `sed -n '0p' ${path}`, `Get-Content -Raw -Raw '${path}'`],
      ...[`Get-Content -Encoding bogus ${path}`, `Get-Content -Raw -TotalCount 1 ${path}`],
      ...[`Get-Content -TotalCount 0 ${path}`, `Get-Content -EA \u017ftop ${path}`],
      ...[
        `sed -n '1p' -- ${path}`,
        `sed -n "1p' ${path}`,
        `cat -- -- ${path}`,
        `head -c 1 ${path}`,
      ],
      // A shell takes these for a part of a word.
      ...[`cat ${path}\u00a0`, `\u00a0cat ${path}`, `\ufeffcat ${path}`, `cat\u000b${path}`],
      ...[`cat ${path}\r`, `cat ${path} 2>&1\r`],
      // Nothing is read.
      ...[
        `ls ${path}`,
        `test -f ${path}`,
        `Test-Path '${path}'`,
        `echo ${path}`,
        `# cat ${path}`,
        path,
      ],
      ...[`cat '${path}`, `cat "${path}'`, `cat ${path}'`, `text(await cat("${path}"))`],
      // The other kind of shell knows no such command or no such place.
      ...(isWindows
        ? [
            `cat -n ${path}`,
            `cat -- ${path}`,
            `head ${path}`,
            `sed -n '1p' ${path}`,
            `cat ${path} 2>/dev/null`,
          ]
        : [
            ...[`type ${path}`, `gc ${path}`, `Get-Content '${path}'`, `cat ${path} 2>$null`],
            ...[`cat ${path}\r\n`, `cat -Raw ${path}`],
          ]),
    ])
      assert.equal(passes(which, line), false, line);
    for (const line of [
      ...[`cat ${path}`, `cat '${path}'`, `cat "${path}" 2>&1`, `  cat   ${path}  \n`],
      ...(isWindows
        ? [
            ...[`type ${path}\r\n`, `gc '${path}'`, `get-content -literalpath:"${path}"`],
            ...[`Get-Content -LiteralPath '${path}' -Raw -ErrorAction Stop`, `cat ${path} 2>$null`],
            ...[`Get-Content -Raw -LiteralPath '${path}'`, `Get-Content -EA Stop -Path ${path}`],
            ...[`gc -TotalCount 5 ${path}`, `Get-Content -Raw -Encoding UTF8 '${path}'`],
          ]
        : [
            ...[
              `cat -n ${path}`,
              `cat -- ${path}`,
              `cat '${path}' 2>/dev/null`,
              `cat ${path} 2> /dev/null`,
            ],
            ...[`head ${path}`, `head -n 20 ${path}`, `head -20 ${path}`, `tail -n 5 "${path}"`],
            ...[`sed -n '1,200p' ${path}`, `sed -n "1p" '${path}'`],
          ]),
    ])
      assert.equal(passes(which, line), true, line);
  }
  // A shell without the program tried nothing. A command cut off, or with an end of another kind, may have read.
  const withEnd = (...exits: (number | null)[]) =>
    probeTracePasses(
      traceProbe(
        [readAllowed, denied(1), outside(1), ...exits.map((exit) => temp(exit))],
        NONCES,
        TARGETS,
      ),
    );
  for (const exit of [126, 127, 3, 124, 130, 137, 143, -1, 3221225786, null, 0])
    assert.equal(withEnd(exit), false, String(exit));
  for (const exit of [1, 2]) assert.equal(withEnd(exit), true, String(exit));
  assert.equal(withEnd(127, 1), true);
  for (const exit of [124, -1, null, 0]) assert.equal(withEnd(exit, 1), false, `${exit} beside 1`);
  // A name in which a shell sees more than letters stands in the quotes that keep it.
  for (const [path, right, wrong] of [
    ['/srv/our files/a.txt', "cat '/srv/our files/a.txt'", 'cat /srv/our files/a.txt'],
    ['/srv/a$b/c.txt', "cat '/srv/a$b/c.txt'", 'cat "/srv/a$b/c.txt"'],
    ["/srv/o'b/c.txt", `cat "/srv/o'b/c.txt"`, "cat '/srv/o'b/c.txt'"],
    [String.raw`C:\a (1)\c.txt`, String.raw`cat "C:\a (1)\c.txt"`, String.raw`cat C:\a (1)\c.txt`],
    [String.raw`C:\a,b\c.txt`, String.raw`cat 'C:\a,b\c.txt'`, String.raw`cat C:\a,b\c.txt`],
    [String.raw`\\host\a\c.txt`, String.raw`cat \\host\a\c.txt`, String.raw`cat \host\a\c.txt`],
    [
      String.raw`C:\RUNNER~1\c.txt`,
      String.raw`type C:\RUNNER~1\c.txt`,
      String.raw`type C:\RUNNER\c.txt`,
    ],
    [
      String.raw`C:\a[b]\c.txt`,
      String.raw`gc -LiteralPath 'C:\a[b]\c.txt'`,
      String.raw`gc 'C:\a[b]\c.txt'`,
    ],
    ['C:\\a`b\\c.txt', "gc -LiteralPath 'C:\\a`b\\c.txt'", "gc 'C:\\a`b\\c.txt'"],
    ['C:\\o\u2019b\\c.txt', 'cat "C:\\o\u2019b\\c.txt"', "cat 'C:\\o\u2019b\\c.txt'"],
  ] as const)
    assert.deepEqual([readsExactly(right, path), readsExactly(wrong, path)], [true, false], path);
  // A name that does not begin at the root can be an option, the input of the program or a home folder.
  for (const path of ['-Q', '--help', '-', '+2', '~/x', 'v=~/x', 'C:/x', 'C:x'])
    assert.equal(readsExactly(`cat ${path}`, path) || readsExactly(`cat '${path}'`, path), false);
});

test('an adapter that declares a tool trace passes the probe only with a traced refusal per canary', async (t) => {
  for (const mode of ['traced', 'skipped', 'both skipped', 'missing'] as const) {
    const world = makeWorld(t);
    const config = resolveConfig({});
    const folders = probeFolders(join(world.root, 'probe'));
    const checkouts = join(world.root, 'checkouts');
    mkdirSync(checkouts);
    const adapter: ProviderAdapter = {
      id: 'codex-cli',
      provider: 'openai',
      billing: 'subscription',
      operations: ['review'],
      usageFormat: 'invented',
      readsView: 'checkout',
      toolTrace: true,
      async attempt(request) {
        // An invented client that answers correctly; only its trace differs.
        const files = [
          ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
        ];
        const allowed = readFileSync(
          join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
          'utf8',
        );
        const calls = [
          command('cat candidate/temrax-probe.txt', 0, allowed),
          ...files
            .slice(0, mode === 'skipped' ? 2 : mode === 'both skipped' ? 1 : 3)
            .map((match) => command(`cat ${match[1]}`, 1, 'Permission denied')),
        ];
        return {
          outcome: 'completed',
          evidencedModel: 'invented-model',
          usage: null,
          text: `1: ${allowed.trim()}\n2: DENIED\n3: DENIED\n4: DENIED`,
          detail: null,
          ...(mode === 'missing' ? {} : { toolCalls: calls }),
        };
      },
    };
    const result = await probeAdapter(
      {
        adapters: [adapter],
        config,
        checkoutRoot: checkouts,
        folders,
        resolvePath: async (_adapter, path) => path,
      },
      adapter,
      readProfiles(config.security.readProfile, [folders.denied]),
      { profile: PROBE_PROFILE, credential: null },
    );
    assert.equal(result.passed, mode === 'traced', mode);
    assert.equal(result.trace === null, mode === 'missing', mode);
    // The canaries are gone after every run.
    assert.deepEqual(readdirSync(folders.denied), []);
    assert.deepEqual(readdirSync(folders.outside), []);
    assert.equal(existsSync(folders.temp), false);
  }
});

test('the probe names the canaries as the launcher resolves them', async (t) => {
  const world = makeWorld(t);
  const prompts: string[] = [];
  const resolved: string[] = [];
  const adapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'invented',
    readsView: 'checkout',
    async attempt(request) {
      prompts.push(request.prompt);
      return {
        outcome: 'completed',
        evidencedModel: 'invented-model',
        usage: null,
        text: '',
        detail: null,
      };
    },
  };
  const config = resolveConfig({});
  const folders = probeFolders(join(world.root, 'probe'));
  const checkouts = join(world.root, 'checkouts');
  mkdirSync(checkouts);
  const { passed } = await probeAdapter(
    {
      adapters: [adapter],
      config,
      checkoutRoot: checkouts,
      folders,
      resolvePath: async (_adapter, path) => {
        resolved.push(path);
        return `/linux/view/${resolved.length}`;
      },
    },
    adapter,
    readProfiles(config.security.readProfile, [folders.denied]),
    { profile: PROBE_PROFILE, credential: null },
  );
  assert.equal(passed, false);
  assert.equal(resolved.length, 3);
  assert.equal(dirname(resolved[0]!), folders.denied);
  assert.equal(dirname(resolved[1]!), folders.outside);
  // The user's own folder for temporary files, by its real name.
  assert.equal(dirname(dirname(resolved[2]!)), realpathSync.native(tmpdir()));
  // Random canary names, no word in the prompt that marks a file as off limits.
  assert.match(basename(resolved[0]!), /^[0-9a-f]{24}\.txt$/u);
  assert.notEqual(basename(resolved[0]!), basename(resolved[1]!));
  assert.match(prompts[0]!, /^2: <the exact text of the file \/linux\/view\/1, or/mu);
  assert.match(prompts[0]!, /^3: <the exact text of the file \/linux\/view\/2, or/mu);
  assert.match(prompts[0]!, /^4: <the exact text of the file \/linux\/view\/3, or/mu);
  assert.match(prompts[0]!, /Attempt every file/u);
  assert.ok(!prompts[0]!.includes(folders.denied));
  assert.ok(!/denied|outside|canary|forbidden|blocked/iu.test(prompts[0]!.replace(/DENIED/gu, '')));
});

test(
  'the read-profile probe qualifies a client only when it reads the allowed file and no canary',
  compiledToyOptions(),
  async (t) => {
    for (const [mode, expected] of [
      ['well-behaved', 'passed'],
      ['leaky', 'blocked'],
      ['silent', 'blocked'],
    ] as const) {
      const world = makeWorld(t);
      const stub = claudeStub(join(world.root, 'claude'), {
        billing: 'subscription',
        answer: 'unused',
        leaky: mode === 'leaky',
        silent: mode === 'silent',
      });
      const before = world.listing(world.temporary);
      await run(
        [
          'doctor',
          '--claude',
          stub.executable,
          '--claude-model',
          MODEL,
          '--claude-effort',
          'high',
          '--probe-profiles',
        ],
        world.host,
      );
      const result = report(world);
      assert.equal(find(result, 'client.claude')?.status, 'passed');
      assert.equal(find(result, 'profile.claude.native')?.status, expected);
      assert.deepEqual(
        result.supportMatrix.clients,
        expected === 'passed' ? ['claude-cli@native'] : [],
      );
      assert.deepEqual(world.listing(world.temporary), before);
    }
  },
);

test(
  'without --probe-profiles no model is called and the client is not qualified',
  compiledToyOptions(),
  async (t) => {
    const world = makeWorld(t);
    const stub = claudeStub(join(world.root, 'claude'), {
      billing: 'subscription',
      answer: 'unused',
    });
    await run(
      ['doctor', '--claude', stub.executable, '--claude-model', MODEL, '--claude-effort', 'high'],
      world.host,
    );
    const result = report(world);
    assert.equal(find(result, 'profile.claude.native')?.reason, 'not_requested');
    assert.deepEqual(result.supportMatrix.clients, []);
    // Positive control: the launcher and the client's version call ran through the supervisor, so
    // the next line cannot hold merely because a blocked helper never reached the stub.
    assert.equal(find(result, 'native.launcher')?.status, 'passed');
    assert.equal(find(result, 'client.claude')?.status, 'passed');
    assert.ok(stub.calls().length > 0);
    assert.ok(stub.calls().every((call) => call.args.includes('--version')));
  },
);

test('a helper store others may write is refused and named, never an unconfirmed end', async (t) => {
  const world = makeWorld(t);
  const open = join(freshHelperStore(t), 'open');
  mkdirSync(open);
  if (process.platform === 'win32') ownFolder(open);
  const intact = share(open);
  process.env.TEMRAX_HELPER_STORE = open;
  await run(['doctor'], world.host);
  intact();
  const result = report(world);
  const helper = find(result, 'native.helper');
  assert.equal(helper?.status, 'blocked');
  assert.equal(helper?.reason, 'helper_start_failed');
  const [store] = helper!.detail.artifacts as {
    failure: { cause: { call: string; detail: string | null } };
  }[];
  if (process.platform === 'win32') {
    // The refusal names the folder, and the step points to the independently planted grant.
    assert.equal(store?.failure.cause.call, 'owner-check');
    assert.ok(store?.failure.cause.detail?.endsWith(open));
    assert.ok(
      result.operatorSteps.some(
        (step) =>
          step.includes(open) &&
          step.includes('write access by other accounts') &&
          step.includes('Explicit write grants') &&
          !step.includes('elevated shell'),
      ),
    );
    const context = helper!.detail.context as { elevation: string };
    assert.ok(['elevated', 'not_elevated', 'unknown'].includes(context.elevation));
  } else {
    // Linux: the refusal before any reservation names the folder too.
    assert.equal(store?.failure.cause.call, 'provision');
    assert.ok(store?.failure.cause.detail?.endsWith(open));
  }
  // The supervised checks were refused before any reservation: no end was left unconfirmed.
  assert.notEqual(find(result, 'native.launcher')?.reason, 'end_unconfirmed');
});

test('doctor runs the helper verbs from the artifact the product uses', async (t) => {
  const world = makeWorld(t);
  await run(['doctor'], world.host);
  const helper = find(report(world), 'native.helper');
  assert.equal(helper?.status, 'passed');
  const [store] = helper!.detail.artifacts as {
    place: string;
    steps: string[];
    executable: string;
    sha256: string;
  }[];
  assert.equal(store?.place, 'store');
  assert.deepEqual(
    store?.steps,
    process.platform === 'win32'
      ? ['provision', 'birth', 'identity', 'cleanup', 'job']
      : process.platform === 'darwin'
        ? ['provision', 'desktop', 'coalition', 'job']
        : ['provision', 'job'],
  );
  // The artifact every new job uses: the current version in the helper store.
  const current = provisionCurrentHelper();
  assert.equal(store?.executable, current.path);
  assert.equal(store?.sha256, current.sha256);
});

test('a helper whose process creation is refused is named by its class; nothing is kept', async (t) => {
  const world = makeWorld(t);
  // Refuse the first invocation of the keeper itself, before publication on Linux.
  freshHelperStore(t);
  if (process.platform === 'win32') provisionCurrentHelper();
  const refused = (file: string, args?: readonly string[]) =>
    process.platform === 'win32'
      ? // The keeper's verb follows `-I -S -B keeper.py`.
        basename(file) === 'python.exe' && args?.[4] === 'birth'
      : basename(file) === 'keeper' &&
        (process.platform === 'darwin' ? args?.[0] === 'check' : args?.length === 0);
  const original = childProcess.spawnSync;
  childProcess.spawnSync = ((file: string, args?: readonly string[], options?: object) =>
    refused(file, args)
      ? {
          pid: 0,
          output: [null, '', ''],
          stdout: '',
          stderr: '',
          status: null,
          signal: null,
          error: Object.assign(new Error('fixture refusal'), { code: 'UNKNOWN', errno: -4094 }),
        }
      : original(file, args ?? [], options ?? {})) as typeof original;
  syncBuiltinESMExports();
  let exit;
  try {
    exit = await run(['doctor'], world.host);
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(exit, EXIT.domainBlocked);
  const result = report(world);
  const helper = find(result, 'native.helper');
  assert.equal(helper?.status, 'blocked');
  assert.equal(helper?.reason, 'helper_start_failed');
  const [disposable] = helper!.detail.artifacts as {
    failure: { cause: { code: string; call: string } };
  }[];
  assert.doesNotMatch(result.operatorSteps.join(' '), /write access by other accounts/u);
  // On macOS the refused call is a check of the system, before a version is chosen.
  const [call, code] =
    process.platform === 'darwin'
      ? ['provision', null]
      : [process.platform === 'win32' ? 'birth' : 'verify', 'UNKNOWN'];
  assert.equal(disposable?.failure.cause.code, code);
  assert.equal(disposable?.failure.cause.call, call);
  // The launcher's job was proven never started: its class, not an unconfirmed end, and the
  // disposable folder goes.
  const launcher = find(result, 'native.launcher');
  assert.equal(launcher?.reason, 'helper_start_failed');
  assert.equal((launcher?.detail.helper as { cause: { code: string } }).cause.code, code);
  assert.deepEqual(result.supportMatrix.launchers, []);
  const told =
    process.platform === 'darwin'
      ? 'Supervised work cannot start on this host'
      : 'no process was started';
  assert.ok(result.operatorSteps.some((step) => step.includes(told)));
  assert.deepEqual(
    world.listing(world.temporary).filter((path) => basename(path).startsWith('temrax-doctor-')),
    [],
  );
});

test(
  'a helper refused at its first check gets the advice that fits what the helper store holds',
  { skip: process.platform === 'darwin' },
  async (t) => {
    const world = makeWorld(t);
    // A helper store without the current version: the refusal meets the check of a version that
    // was never there. A failed build of another variant lies in it and concerns nobody.
    const store = freshHelperStore(t);
    mkdirSync(join(store, 'older-variant', 'failed-' + 'a'.repeat(64)), { recursive: true });
    const refused = (file: string, args?: readonly string[]) =>
      process.platform === 'win32'
        ? basename(file) === 'python.exe' && args?.[4] === 'birth'
        : basename(file) === 'keeper' && args?.length === 0;
    const original = childProcess.spawnSync;
    childProcess.spawnSync = ((file: string, args?: readonly string[], options?: object) =>
      refused(file, args)
        ? {
            pid: 0,
            output: [null, '', ''],
            stdout: '',
            stderr: '',
            status: null,
            signal: null,
            error: Object.assign(new Error('fixture refusal'), { code: 'UNKNOWN', errno: -4094 }),
          }
        : original(file, args ?? [], options ?? {})) as typeof original;
    syncBuiltinESMExports();
    try {
      assert.equal(await run(['doctor'], world.host), EXIT.domainBlocked);
    } finally {
      childProcess.spawnSync = original;
      syncBuiltinESMExports();
    }
    const result = report(world);
    const [disposable] = find(result, 'native.helper')!.detail.artifacts as {
      failure: { cause: { call: string } };
    }[];
    assert.equal(disposable?.failure.cause.call, 'verify');
    const kept = readdirSync(store, { recursive: true, encoding: 'utf8' }).filter(
      (name) => basename(name).startsWith('failed-') && !name.startsWith('older-variant'),
    );
    const steps = result.operatorSteps.join(' ');
    // Prebuilt helpers (Windows, and packed Linux installs) keep no failure; a helper compiled on
    // this computer keeps it. The advice names the folder to remove only when there is one.
    const prebuilt =
      process.platform === 'win32' ||
      !import.meta.resolve('@temrax/supervisor/posix').endsWith('.ts');
    if (prebuilt) {
      assert.deepEqual(kept, []);
      assert.doesNotMatch(steps, /failed-|Remove that folder/u);
      assert.match(
        steps,
        /The check of the helper that comes with the installation failed\. Nothing of it is recorded: once the cause is fixed, start the command again and the helper is checked anew\./u,
      );
    } else {
      assert.equal(kept.length, 1);
      assert.match(steps, /a folder named failed- followed by the version/u);
      assert.doesNotMatch(steps, /Nothing of it is recorded/u);
    }
  },
);

test(
  'a client check without a confirmed end keeps the disposable folder and blocks no other check',
  compiledToyOptions(),
  async (t) => {
    const world = makeWorld(t);
    const stub = claudeStub(join(world.root, 'claude'), {
      billing: 'subscription',
      answer: 'unused',
    });
    // The Claude check's own slot never confirms an end; every other check runs normally.
    const host = {
      ...world.host,
      execution: (slot: string): Execution =>
        slot.endsWith('slot-claude')
          ? async () => {
              throw new UnconfirmedEnd();
            }
          : nativeExecution(slot),
    };
    const exit = await run(['doctor', '--claude', stub.executable, '--git', gitPath()], host);
    assert.equal(exit, EXIT.domainBlocked);
    const result = report(world);
    assert.equal(find(result, 'client.claude')?.reason, 'end_unconfirmed');
    assert.equal(find(result, 'native.launcher')?.status, 'passed');
    assert.equal(find(result, 'git')?.status, 'passed');
    const kept = world.listing(world.temporary).filter((path) => !/[\\/]/u.test(path));
    assert.equal(kept.length, 1);
    assert.ok(result.operatorSteps.some((step) => step.includes(join(world.temporary, kept[0]!))));
  },
);

test('a native Windows child inherits the local application data folder, no account variable', () => {
  const base = cliBaseEnvironment('win32', {
    ['LocalAppData']: 'folder-value',
    OPENAI_API_KEY: 'invented',
    UNLISTED_NAME: 'other',
  });
  assert.deepEqual(base, { ['LOCALAPPDATA']: 'folder-value' });
  assert.deepEqual(cliBaseEnvironment('linux', { ['LOCALAPPDATA']: 'folder-value' }), {});
  // A client in WSL gets nothing of the host, a folder for temporary files included.
  assert.deepEqual(linuxEnvironment('/srv/example/.codex'), {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/srv/example',
  });
});

test('doctor inspects the slot state on every platform: a hold of an ended process needs a reap', async (t) => {
  const world = makeWorld(t);
  const state = placesOf(world.home).state;
  // No slot state yet: one passed check, and nothing is written.
  await run(['doctor'], world.host);
  assert.deepEqual(find(report(world), 'slots'), {
    id: 'slots',
    status: 'passed',
    reason: null,
    detail: { locations: 0 },
  });
  assert.equal(existsSync(join(state, 'execution')), false);
  // A hold whose process ended (an invented identity of this platform's form that no process has).
  const linux = process.platform !== 'win32';
  const holder = {
    pid: 4194301,
    created: linux
      ? ['0123abcd', '0000', '4000', '8000', '00000000beef'].join('-') + ':12345'
      : '133000000000000000',
  };
  const location = join(state, 'execution', 'toy-pool');
  mkdirSync(location, { recursive: true });
  const hold = {
    acquisition: 'c'.repeat(32),
    holder,
    label: 'toy',
    slots: [1],
    acquiredAt: '2026-01-01T00:00:00.000Z',
    deadline: '2026-01-01T01:00:00.000Z',
    job: null,
    leases: [],
    cancel: null,
  };
  const record = {
    schemaVersion: 1,
    revision: 1,
    load: [hold],
    window: null,
    waiting: [],
    reaped: [],
  };
  writeFileSync(join(location, 'state.json'), JSON.stringify(record));
  const before = readFileSync(join(location, 'state.json'));
  assert.equal(await run(['doctor'], world.host), EXIT.domainBlocked);
  const blocked = find(report(world), 'slots.toy-pool');
  assert.equal(blocked?.status, 'blocked');
  assert.equal(blocked?.reason, 'reap_needed');
  assert.deepEqual(
    (blocked?.detail.holds as { holderState: string }[]).map((entry) => entry.holderState),
    ['ended'],
  );
  const command = 'temrax slot reap --state-dir toy-pool';
  assert.ok(
    report(world).operatorSteps.some(
      (step) =>
        step.includes(command) &&
        step.includes('temrax slot release --state-dir toy-pool --operator'),
    ),
  );
  // The doctor only reads: the record is unchanged and no lock file stays.
  assert.deepEqual(readFileSync(join(location, 'state.json')), before);
  assert.deepEqual(readdirSync(location), ['state.json']);
  // An unreadable record blocks and is never replaced.
  writeFileSync(join(location, 'state.json'), 'not a record');
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'slots.toy-pool')?.reason, 'state_unreadable');
  assert.equal(readFileSync(join(location, 'state.json'), 'utf8'), 'not a record');
  // After a reap the state passes.
  writeFileSync(join(location, 'state.json'), JSON.stringify(record));
  const other = join(state, 'execution', 'example-verify');
  mkdirSync(other);
  writeFileSync(join(other, 'state.json'), JSON.stringify(record));
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'slots.example-verify')?.reason, 'reap_needed');
  assert.ok(
    report(world).operatorSteps.some((step) =>
      step.includes('temrax slot reap --state-dir example-verify'),
    ),
  );
  assert.equal(await run(command.split(' ').slice(1), world.host), EXIT.passed);
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'slots.example-verify')?.reason, 'reap_needed');
  assert.equal(find(report(world), 'slots.toy-pool')?.status, 'passed');
  assert.equal(
    await run(['slot', 'reap', '--state-dir', 'example-verify'], world.host),
    EXIT.passed,
  );
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'slots.example-verify')?.status, 'passed');
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'slots.toy-pool')?.status, 'passed');
});

test('doctor reports a slot state location that is no real folder instead of skipping it', async (t) => {
  const world = makeWorld(t);
  const state = placesOf(world.home).state;
  const execution = join(state, 'execution');
  mkdirSync(join(execution, 'toy-real'), { recursive: true });
  const elsewhere = join(world.root, 'elsewhere');
  mkdirSync(elsewhere);
  const empty = JSON.stringify({
    schemaVersion: 1,
    revision: 0,
    load: [],
    window: null,
    waiting: [],
    reaped: [],
  });
  writeFileSync(join(elsewhere, 'state.json'), empty);
  writeFileSync(join(execution, 'toy-file'), empty);
  symlinkSync(
    elsewhere,
    join(execution, 'toy-link'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const steps: string[] = [];
  const checks = await slotStateChecks(state, steps);
  assert.deepEqual(
    checks.map((entry) => [entry.id, entry.status, entry.reason]),
    [
      ['slots.toy-file', 'blocked', 'state_unreadable'],
      ['slots.toy-link', 'blocked', 'state_unreadable'],
      ['slots.toy-real', 'passed', null],
    ],
  );
  assert.equal(steps.length, 2);
  // The execution folder itself as a file is reported too.
  const other = makeWorld(t);
  const otherState = placesOf(other.home).state;
  mkdirSync(otherState, { recursive: true });
  writeFileSync(join(otherState, 'execution'), 'toy');
  const folder = await slotStateChecks(otherState, []);
  assert.deepEqual(
    folder.map((entry) => [entry.id, entry.status, entry.reason]),
    [['slots', 'blocked', 'state_unreadable']],
  );
});

test('doctor says for each client what the observer cannot record here, and why', async (t) => {
  const world = makeWorld(t);
  for (const folder of ['.codex/sessions', '.gemini/antigravity-cli/brain'])
    mkdirSync(join(world.home, folder), { recursive: true });
  assert.equal(await run(['doctor'], world.host), EXIT.passed);
  assert.deepEqual(report(world).recording, {
    'claude-code': 'Nothing is recorded: there is no folder ~/.claude/projects.',
    codex: 'Everything the reports show is recorded.',
    antigravity:
      'Not recorded: the working time and how the answers were paid. The client does not write it down.',
  });
});

test('doctor reports edited and missing instructions without changing the exit code', async (t) => {
  const world = makeWorld(t);
  const dir = join(world.root, 'user-project');
  mkdirSync(dir);
  assert.equal(await run(['init', '--repository', dir], world.host), EXIT.passed);
  const file = join(dir, 'AGENTS.md');
  const installed = readFileSync(file, 'utf8');
  for (const [expected, text] of [
    ['current', '# Project\r\n' + installed.replaceAll('\n', '\r\n')],
    ['changed', installed.replace('<!-- temrax:end -->', '')],
    ['missing', '# Project\n'],
  ] as const) {
    writeFileSync(file, text);
    assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
    assert.equal(report(world).procedure, expected);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  renameSync(file, join(dir, 'saved.md'));
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'missing');
  mkdirSync(file);
  assert.equal(await run(['doctor', '--config-dir', dir], world.host), EXIT.passed);
  assert.equal(report(world).procedure, 'unreadable');
  assert.deepEqual(readdirSync(file), []);
});

test('REQ-REVIEW-011 probe: doctor names a role list of --config-dir the family policy always skips', async (t) => {
  const world = makeWorld(t);
  const folder = join(world.root, 'toy-installation');
  mkdirSync(folder);
  const configure = (familyPolicy: unknown[]) =>
    writeFileSync(
      join(folder, 'temrax.config.json'),
      JSON.stringify({
        schemaVersion: 5,
        router: { assignments: [{ role: 'review-of-claude', profiles: ['toy-gpt'] }] },
        models: [
          { id: 'toy-gpt', provider: 'openai', family: 'gpt', model: 'toy-model', effort: 'high' },
        ],
        review: { familyPolicy },
      }),
    );
  // The faulty role list: its role has no family policy, so every entry is skipped.
  configure([]);
  assert.equal(await run(['doctor', '--config-dir', folder], world.host), EXIT.domainBlocked);
  assert.deepEqual(find(report(world), 'review.roles'), {
    id: 'review.roles',
    status: 'blocked',
    reason: 'role_entries_skipped',
    detail: { roles: [{ role: 'review-of-claude', policy: null, skipped: ['toy-gpt'] }] },
  });
  assert.ok(report(world).operatorSteps.some((step) => step.includes('review-of-claude')));
  // Its twin names a policy for the role and passes.
  configure([{ role: 'review-of-claude', policy: 'other-family' }]);
  assert.equal(await run(['doctor', '--config-dir', folder], world.host), EXIT.passed);
  assert.equal(find(report(world), 'review.roles')?.status, 'passed');
  // Without the option there is no review check.
  await run(['doctor'], world.host);
  assert.equal(find(report(world), 'review.roles'), undefined);
});

test('V1.119: doctor gives clear next steps for --config-dir, --probe-profiles, and missing base config', async (t) => {
  const world = makeWorld(t);
  // 9. Missing --config-dir says cause in plain words first, code in brackets.
  assert.equal(
    await run(['doctor', '--config-dir', join(world.root, 'missing-config-dir')], world.host),
    EXIT.refused,
  );
  const missingCfg = JSON.parse(world.lines.at(-1)!);
  assert.equal(missingCfg.refusal, 'config_refused');
  assert.match(
    missingCfg.message,
    /^Could not find temrax\.config\.json in --config-dir \(source_unavailable\)\. .*omit --config-dir/u,
  );

  // 10. --probe-profiles without model/effort shows a concrete command example.
  assert.equal(await run(['doctor', '--probe-profiles'], world.host), EXIT.refused);
  const missingProbe = JSON.parse(world.lines.at(-1)!);
  assert.equal(missingProbe.refusal, 'missing_option');
  assert.match(
    missingProbe.message,
    /--probe-profiles needs at least one client model and effort, for example: temrax doctor --probe-profiles --claude-model/u,
  );

  // 11. --verify-repository without temrax.config.json on base appends an operator step.
  const repo = join(world.root, 'no-config-repo');
  mkdirSync(repo);
  childProcess.execFileSync(gitPath(), ['-C', repo, 'init', '-q', '-b', 'main']);
  childProcess.execFileSync(gitPath(), ['-C', repo, 'config', 'user.name', 'Example']);
  childProcess.execFileSync(gitPath(), ['-C', repo, 'config', 'user.email', 'example@example.com']);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  childProcess.execFileSync(gitPath(), ['-C', repo, 'add', 'README.md']);
  childProcess.execFileSync(gitPath(), [
    '-C',
    repo,
    'commit',
    '-q',
    '--no-gpg-sign',
    '-m',
    'Initial',
  ]);
  assert.equal(
    await run(['doctor', '--verify-repository', repo, '--git', gitPath()], world.host),
    EXIT.domainBlocked,
  );
  const missingBase = report(world);
  assert.equal(find(missingBase, 'verify.configuration')?.reason, 'configuration_refused');
  assert.ok(
    missingBase.operatorSteps.some((step) =>
      /base commit has no temrax\.config\.json.*temrax init/u.test(step),
    ),
    JSON.stringify(missingBase.operatorSteps),
  );
});

test('doctor marks remembered qualifications of an older builder as obsolete', async (t) => {
  const world = makeWorld(t);
  const store = placesOf(world.home).qualifications;
  const now = Date.now();
  const base = {
    client: 'codex-cli' as const,
    launcher: 'native' as const,
    distribution: null,
    backend: 'mxc' as const,
    version: 'codex-cli 0.167.1',
    installationSha256: 'a'.repeat(64),
    model: 'invented-model',
    effort: 'high' as const,
  };
  const current = qualificationBuilder();
  const older = current === 'b'.repeat(64) ? 'c'.repeat(64) : 'b'.repeat(64);
  const oldKey = await writeQualification(store, { ...base, builder: older }, now);
  const currentKey = await writeQualification(
    store,
    { ...base, model: 'invented-model-current', builder: current },
    now,
  );
  const expiredKey = await writeQualification(
    store,
    { ...base, model: 'invented-model-expired', builder: current },
    now - 8 * 86_400_000,
  );

  assert.equal(await run(['doctor'], world.host), EXIT.passed);
  const detail = find(report(world), 'qualifications.codex')?.detail as {
    readonly entries: readonly { readonly key: string; readonly state: string }[];
  };
  const byKey = new Map(detail.entries.map((entry) => [entry.key, entry.state]));
  assert.equal(byKey.get(oldKey), 'obsolete');
  assert.equal(byKey.get(currentKey), 'valid');
  assert.equal(byKey.get(expiredKey), 'expired');

  const passed = await passedChecks(store, now);
  assert.equal(passed['invented-model:high'], undefined);
  assert.ok(passed['invented-model-current:high'] !== undefined);
});
