// V1.408: `temrax doctor` does not stay red forever because of an old verify job whose processes
// are provably gone (rebooted since, or recorded processes no longer exist). Uses only invented
// job folders in a private temporary home; never touches the real `~/.temrax`.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { slotJobRoot } from '@temrax/slots';
import { identityProbe } from '@temrax/supervisor/host';
import * as windowsSupervisor from '@temrax/supervisor/windows';
import { run } from '../src/cli.ts';
import { endUnconfirmedStep, evaluateVerifyJobReports } from '../src/doctor.ts';
import type { JobDirectoryReport } from '../src/job-directories.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import {
  queryWindowsJobObject,
  staleVerifyJobProof,
  verifyUnconfirmedAdvice,
  WINDOWS_BOOT_MARGIN_MS,
  windowsFiletimeToMs,
  type StaleJobProbes,
} from '../src/verify-stale-jobs.ts';
import '../../supervisor/test/support/helper-store.ts';
import { makeHost } from './support/world.ts';

const WINDOWS_EPOCH_TICKS = 116_444_736_000_000_000n;
const RUN_FOLDER = 'a'.repeat(16) + '-' + 'b'.repeat(16) + '-' + 'c'.repeat(16);
const RUN_FOLDER_2 = 'd'.repeat(16) + '-' + 'e'.repeat(16) + '-' + 'f'.repeat(16);

const windowsFiletime = (epochMs: number): string =>
  (BigInt(Math.trunc(epochMs)) * 10_000n + WINDOWS_EPOCH_TICKS).toString();

interface DoctorJson {
  readonly exit: number;
  readonly checks: readonly {
    readonly id: string;
    readonly status: string;
    readonly reason: string | null;
    readonly detail: Readonly<Record<string, unknown>>;
  }[];
  readonly operatorSteps: readonly string[];
}

function makeTempWorld(t: TestContext) {
  const { host, root, home, lines } = makeHost(t);
  const places = placesOf(home);
  createPrivateFolder(places.state, process.platform, process.env);
  const jobRoot = join(places.state, 'verify', 'jobs');
  mkdirSync(jobRoot, { recursive: true });
  const runDoctor = async () => {
    const exit = await run(['doctor'], host);
    const report = JSON.parse(lines.at(-1)!) as DoctorJson;
    const jobs = report.checks.find((entry) => entry.id === 'jobs.verify')!;
    return { exit, report, jobs };
  };
  return { host, root, home, places, jobRoot, runDoctor };
}

function writeInventedGeneration(
  recordsDir: string,
  options: {
    readonly token?: string;
    readonly parent: { readonly pid: number; readonly created: string };
    readonly keeper?: { readonly pid: number; readonly created: string };
    readonly intent?: boolean;
    readonly root?: { readonly pid: number; readonly created: string };
    readonly badArtifact?: boolean;
  },
) {
  const token = options.token ?? randomUUID();
  const generation = join(recordsDir, 'generation-1');
  mkdirSync(generation, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(
      join(generation, 'request'),
      [randomUUID(), token, 'invented-command', options.parent.pid, options.parent.created].join(
        '\n',
      ),
    );
    if (options.intent) writeFileSync(join(generation, 'intent'), `${token}\nlaunch`);
    if (options.badArtifact)
      writeFileSync(
        join(generation, 'artifact'),
        JSON.stringify({
          path: join(recordsDir, 'missing-helper', 'python.exe'),
          sha256: '0'.repeat(64),
        }),
      );
  } else {
    writeFileSync(
      join(generation, 'request'),
      JSON.stringify({
        id: randomUUID(),
        token,
        command: 'invented-command',
        parent: options.parent,
      }),
    );
  }
  if (options.keeper)
    writeFileSync(
      join(generation, 'keeper'),
      `${token}\n${options.keeper.pid}\n${options.keeper.created}`,
    );
  if (options.root)
    writeFileSync(
      join(generation, 'root'),
      `${token}\n${options.root.pid}\n${options.root.created}`,
    );
  return { token, generation };
}

function priorBootIdentity(pid: number): { readonly pid: number; readonly created: string } {
  if (process.platform === 'win32') {
    const twoDaysBeforeBoot = Date.now() - uptime() * 1000 - 48 * 60 * 60 * 1000;
    return { pid, created: windowsFiletime(twoDaysBeforeBoot) };
  }
  const currentBoot = identityProbe().current().created.split(':')[0]!;
  const otherBoot =
    currentBoot === '11111111-2222-3333-4444-555555555555'
      ? 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      : '11111111-2222-3333-4444-555555555555';
  return { pid, created: `${otherBoot}:100` };
}

function sameBootDeadIdentity(pid: number): { readonly pid: number; readonly created: string } {
  if (process.platform === 'win32') {
    // Same boot (after boot, in the past), with a PID/birth pair that does not match any live process.
    return { pid, created: windowsFiletime(Date.now() - 5000) };
  }
  const currentBoot = identityProbe().current().created.split(':')[0]!;
  return { pid, created: `${currentBoot}:1` };
}

test('doctor passes with informational note when an unconfirmed verify job is from a prior boot', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const adapterDir = join(runDir, 'adapter');
  mkdirSync(adapterDir, { recursive: true });
  const parent = priorBootIdentity(999_991);
  const keeper = priorBootIdentity(999_992);
  const rootProc = priorBootIdentity(999_993);
  writeFileSync(join(runDir, 'starter'), JSON.stringify(parent));
  writeInventedGeneration(adapterDir, {
    parent,
    keeper,
    intent: true,
    root: rootProc,
  });

  const { exit, report, jobs } = await runDoctor();
  assert.equal(exit, EXIT.passed);
  assert.equal(jobs.status, 'passed');
  assert.equal(jobs.reason, null);
  assert.equal(jobs.detail['jobDirectories'], 1);
  const stale = jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.['jobDirectory'], adapterDir);
  assert.equal(stale[0]?.['proof'], 'rebooted');
  assert.ok(
    report.operatorSteps.some(
      (step) => step.includes(adapterDir) && /restarted since/iu.test(step),
    ),
  );
  // Doctor never deletes or mutates the job directory.
  assert.equal(existsSync(join(adapterDir, 'generation-1', 'request')), true);
});

test('doctor passes with informational note when a same-boot launch-undecided verify job parent ended', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const adapterDir = join(runDir, 'adapter');
  mkdirSync(adapterDir, { recursive: true });
  const parent = sameBootDeadIdentity(2_147_483_640);
  writeFileSync(join(runDir, 'starter'), JSON.stringify(parent));
  writeInventedGeneration(adapterDir, { parent });

  const { exit, report, jobs } = await runDoctor();
  assert.equal(exit, EXIT.passed);
  assert.equal(jobs.status, 'passed');
  assert.equal(jobs.reason, null);
  const stale = jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.['jobDirectory'], adapterDir);
  assert.equal(stale[0]?.['proof'], 'process_ended');
  assert.ok(report.operatorSteps.some((step) => step.includes(adapterDir)));
  assert.equal(existsSync(join(adapterDir, 'generation-1', 'request')), true);
});

test(
  'doctor passes on Windows when a same-boot keeper-lost or artifact-unavailable verify job has no running processes or job object',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { jobRoot, runDoctor } = makeTempWorld(t);
    const runDir = join(jobRoot, RUN_FOLDER);
    const adapterDir = join(runDir, 'adapter');
    const listingDir = join(runDir, 'listing');
    mkdirSync(adapterDir, { recursive: true });
    mkdirSync(listingDir, { recursive: true });
    const parent = sameBootDeadIdentity(2_147_483_640);
    const keeper = sameBootDeadIdentity(2_147_483_641);
    const rootProc = sameBootDeadIdentity(2_147_483_642);
    writeFileSync(join(runDir, 'starter'), JSON.stringify(parent));
    writeInventedGeneration(adapterDir, {
      parent,
      keeper,
      intent: true,
      root: rootProc,
    });
    writeInventedGeneration(listingDir, {
      parent,
      keeper,
      intent: true,
      root: rootProc,
      badArtifact: true,
    });

    const { exit, jobs } = await runDoctor();
    assert.equal(exit, EXIT.passed);
    assert.equal(jobs.status, 'passed');
    assert.equal(jobs.reason, null);
    const stale = jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
    assert.equal(stale.length, 2);
    assert.deepEqual(
      stale.map((item) => item['proof']),
      ['process_ended', 'process_ended'],
    );
  },
);

test('doctor passes for a prior-boot step marker whose records live in the slot directory', async (t) => {
  const { places, jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const acquisition = 'a'.repeat(32);
  const stepDir = join(runDir, `step-${acquisition}-default`);
  const slotRecords = join(slotJobRoot(places.state, 'default'), acquisition);
  mkdirSync(stepDir, { recursive: true });
  mkdirSync(slotRecords, { recursive: true });
  const parent = priorBootIdentity(999_994);
  const keeper = priorBootIdentity(999_995);
  writeFileSync(join(runDir, 'starter'), JSON.stringify(parent));
  writeInventedGeneration(slotRecords, { parent, keeper, intent: true });

  const { exit, report, jobs } = await runDoctor();
  assert.equal(exit, EXIT.passed);
  assert.equal(jobs.status, 'passed');
  const stale = jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.['jobDirectory'], stepDir);
  assert.equal(stale[0]?.['proof'], 'rebooted');
  assert.ok(report.operatorSteps.some((step) => step.includes(stepDir)));
});

test('doctor stays blocked when a recorded process or owner still lives', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const adapterDir = join(runDir, 'adapter');
  mkdirSync(adapterDir, { recursive: true });
  const current = identityProbe().current();
  const deadKeeper = sameBootDeadIdentity(2_147_483_643);
  // Owner (`starter` and `request.parent`) is still living: must stay blocked.
  writeFileSync(join(runDir, 'starter'), JSON.stringify(current));
  writeInventedGeneration(adapterDir, {
    parent: current,
    keeper: deadKeeper,
    intent: true,
    root: current,
  });

  const { exit, jobs } = await runDoctor();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(jobs.status, 'blocked');
  assert.equal(jobs.reason, 'unconfirmed_after_keeper_loss');
  assert.deepEqual(jobs.detail['jobDirectories'], [adapterDir]);
});

test('doctor stays blocked when a verify job folder has unclear or unreadable records', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const adapterDir = join(runDir, 'adapter');
  mkdirSync(join(adapterDir, 'generation-1'), { recursive: true });
  writeFileSync(join(adapterDir, 'generation-1', 'record'), 'unreadable');

  const { exit, report, jobs } = await runDoctor();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(jobs.status, 'blocked');
  assert.equal(jobs.reason, 'end_unconfirmed');
  assert.deepEqual(jobs.detail['jobDirectories'], [adapterDir]);
  assert.equal(readFileSync(join(adapterDir, 'generation-1', 'record'), 'utf8'), 'unreadable');
  assert.ok(
    report.operatorSteps.some(
      (step) =>
        step.includes(adapterDir) &&
        /ownership and write access under the account that created it/u.test(step) &&
        /temrax doctor/u.test(step) &&
        !/restart/iu.test(step) &&
        !/moving the job directory aside/u.test(step),
    ),
    JSON.stringify(report.operatorSteps),
  );
});

test('V1.493a: endUnconfirmedStep gives truthful next steps and never says restart or safe-for-other-checkouts where untrue', () => {
  const base: JobDirectoryReport = {
    jobDirectory: '/tmp/job/adapter',
    generation: 1,
    state: 'unconfirmed',
    reason: 'helper-failed',
    root: null,
    since: null,
  };
  // Missing generation (folder check failed before reading records): ownership & write access, no restart.
  const noGen = endUnconfirmedStep('jobs.verify', { ...base, generation: null }, 'win32');
  assert.match(noGen, /ownership and write access under the account that created it/u);
  assert.match(noGen, /temrax doctor/u);
  assert.doesNotMatch(noGen, /restart|moving the job directory aside/iu);

  // Unreadable records even with a known generation (e.g. corrupt starter): ownership & write access, no restart.
  const unreadable = endUnconfirmedStep(
    'jobs.verify',
    { ...base, reason: 'launch-undecided' },
    'linux',
    { advice: 'unreadable' },
  );
  assert.match(unreadable, /ownership and write access under the account that created it/u);
  assert.doesNotMatch(unreadable, /restart|moving the job directory aside/iu);

  // Known verify job with a reboot-clearable reason and readable records: leave folder, restart, run doctor.
  const restartable = endUnconfirmedStep(
    'jobs.verify',
    { ...base, reason: 'launch-undecided' },
    'win32',
    { advice: 'restart' },
  );
  assert.match(
    restartable,
    /Leave the folder as it is, restart the computer, then run temrax doctor/u,
  );
  assert.doesNotMatch(restartable, /moving the job directory aside/iu);

  // Known Windows verify job with helper-failed: restart can clear it via the read-only reboot proof.
  const winHelperFailed = endUnconfirmedStep('jobs.verify', base, 'win32');
  assert.match(
    winHelperFailed,
    /Leave the folder as it is, restart the computer, then run temrax doctor/u,
  );
  assert.doesNotMatch(winHelperFailed, /moving the job directory aside/iu);

  // Known Linux per-checkout verify job with helper-failed (not cleared by restart): no restart promise, notes no shared slot.
  const linuxHelperFailed = endUnconfirmedStep('jobs.verify', base, 'linux', {
    advice: 'blocked',
    sharedSlot: false,
  });
  assert.match(linuxHelperFailed, /Leave the folder as it is/u);
  assert.match(linuxHelperFailed, /deliveries in other checkouts are not blocked by it/u);
  assert.doesNotMatch(linuxHelperFailed, /restart|moving the job directory aside/iu);

  // Shared-slot step marker (`step-<acquisition>-<stateDir>`): never promises other checkouts are unaffected.
  const stepJob = endUnconfirmedStep(
    'jobs.verify',
    { ...base, jobDirectory: `/tmp/job/step-${'a'.repeat(32)}-default` },
    'linux',
    { advice: 'blocked', sharedSlot: true },
  );
  assert.match(stepJob, /Leave the folder as it is/u);
  assert.match(stepJob, /shared verification slot/u);
  assert.match(stepJob, /deadline_passed/u);
  assert.doesNotMatch(
    stepJob,
    /not blocked|does not stop deliveries|restart|moving the job directory aside/iu,
  );

  // Non-verify job (jobs.git): does not claim deliveries are unaffected and does not promise restart clears it.
  const gitJob = endUnconfirmedStep('jobs.git', { ...base, reason: 'launch-undecided' }, 'win32');
  assert.doesNotMatch(
    gitJob,
    /restart|not blocked|does not stop deliveries|moving the job directory aside/iu,
  );
  assert.match(gitJob, /temrax doctor/u);
});

test('V1.493a: doctor does not advise restart when a prior-boot verify job has an unreadable starter', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const runDir = join(jobRoot, RUN_FOLDER);
  const adapterDir = join(runDir, 'adapter');
  mkdirSync(adapterDir, { recursive: true });
  const parent = priorBootIdentity(999_991);
  writeInventedGeneration(adapterDir, { parent });
  // Truncated JSON in `starter` makes `readGeneration` fail even though the parent is from a prior boot.
  writeFileSync(join(runDir, 'starter'), '{');

  const blocked = await runDoctor();
  assert.equal(blocked.exit, EXIT.domainBlocked);
  assert.equal(blocked.jobs.status, 'blocked');
  assert.equal(blocked.jobs.reason, 'end_unconfirmed');
  assert.ok(
    blocked.report.operatorSteps.some(
      (step) =>
        step.includes(adapterDir) &&
        /Cannot read the job records/u.test(step) &&
        /ownership and write access under the account that created it/u.test(step) &&
        !/restart|moving the job directory aside/iu.test(step),
    ),
    JSON.stringify(blocked.report.operatorSteps),
  );

  // Valid twin: fixing only `starter` lets doctor prove the prior-boot job is stale and pass.
  writeFileSync(join(runDir, 'starter'), JSON.stringify(parent));
  const passed = await runDoctor();
  assert.equal(passed.exit, EXIT.passed);
  assert.equal(passed.jobs.status, 'passed');
  const stale = passed.jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.['proof'], 'rebooted');
});

test('V1.493a: verifyUnconfirmedAdvice refuses restart when boot ID or identity probes are unavailable', (t) => {
  const { root } = makeHost(t);
  const records = join(root, 'probe-unavailable', RUN_FOLDER, 'adapter');
  const gen = join(records, 'generation-1');
  mkdirSync(gen, { recursive: true });
  const token = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  writeFileSync(
    join(gen, 'request'),
    JSON.stringify({
      id: '22222222-3333-4444-5555-666666666666',
      token,
      command: 'cmd',
      parent: { pid: 1001, created: '11111111-2222-3333-4444-555555555555:10' },
    }),
  );
  const report: JobDirectoryReport = {
    jobDirectory: records,
    generation: 1,
    state: 'unconfirmed',
    reason: 'launch-undecided',
    root: null,
    since: null,
  };
  assert.equal(
    verifyUnconfirmedAdvice(
      { jobDirectory: records, records, report, platform: 'linux' },
      {
        identityState: () => 'living',
        currentBootId: () => null,
        windowsBootTimeMs: () => null,
        windowsJobObjectState: () => 'unknown',
      },
    ),
    'blocked',
  );
  assert.equal(
    verifyUnconfirmedAdvice(
      { jobDirectory: records, records, report, platform: 'linux' },
      {
        identityState: () => 'living',
        currentBootId: () => '11111111-2222-3333-4444-555555555555',
        windowsBootTimeMs: () => null,
        windowsJobObjectState: () => 'unknown',
      },
    ),
    'restart',
  );
});

test('doctor stays blocked when one leftover is unclear even if another is provably gone', async (t) => {
  const { jobRoot, runDoctor } = makeTempWorld(t);
  const staleDir = join(jobRoot, RUN_FOLDER, 'adapter');
  mkdirSync(staleDir, { recursive: true });
  writeInventedGeneration(staleDir, {
    parent: priorBootIdentity(999_991),
    keeper: priorBootIdentity(999_992),
    intent: true,
  });
  const unclearDir = join(jobRoot, RUN_FOLDER_2, 'adapter');
  mkdirSync(join(unclearDir, 'generation-1'), { recursive: true });

  const { exit, jobs } = await runDoctor();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(jobs.status, 'blocked');
  assert.equal(jobs.reason, 'end_unconfirmed');
  assert.deepEqual(jobs.detail['jobDirectories'], [unclearDir]);
  const stale = jobs.detail['staleJobDirectories'] as readonly Record<string, unknown>[];
  assert.equal(stale.length, 1);
  assert.equal(stale[0]?.['jobDirectory'], staleDir);
});

test('windowsFiletimeToMs converts hand-computed epoch ticks and refuses invalid strings', () => {
  // 2026-01-01T00:00:00.000Z: 56 years + 14 leap days = 20454 days = 1767225600000 ms.
  // FILETIME = 1767225600000 * 10000 + 116444736000000000 = 134116992000000000.
  assert.equal(windowsFiletimeToMs('134116992000000000'), 1_767_225_600_000);
  // Pre-1970 FILETIME and malformed values are refused.
  assert.equal(windowsFiletimeToMs('100000000000000000'), null);
  assert.equal(windowsFiletimeToMs('not-a-timestamp'), null);
  assert.equal(windowsFiletimeToMs('0134116992000000000'), null);
});

test('staleVerifyJobProof enforces Windows reboot margin, liveness, and Job Object boundaries', (t) => {
  const { root } = makeHost(t);
  const bootTimeMs = 1_767_225_600_000;
  const token = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const makeCase = (name: string, createdMs: number, extra?: { starterText?: string }) => {
    const runDir = join(root, name, RUN_FOLDER);
    const records = join(runDir, 'adapter');
    const gen = join(records, 'generation-1');
    mkdirSync(gen, { recursive: true });
    const created = windowsFiletime(createdMs);
    writeFileSync(
      join(gen, 'request'),
      ['11111111-2222-3333-4444-555555555555', token, 'cmd', '4242', created].join('\n'),
    );
    writeFileSync(join(gen, 'keeper'), `${token}\n4243\n${created}`);
    writeFileSync(join(gen, 'intent'), `${token}\nlaunch`);
    writeFileSync(join(gen, 'root'), `${token}\n4244\n${created}`);
    if (extra?.starterText !== undefined) writeFileSync(join(runDir, 'starter'), extra.starterText);
    const report: JobDirectoryReport = {
      jobDirectory: records,
      generation: 1,
      state: 'unconfirmed',
      reason: 'keeper-lost',
      root: null,
      since: null,
    };
    return { jobDirectory: records, records, report, platform: 'win32' as const };
  };

  const baseProbes = (overrides: Partial<StaleJobProbes> = {}): StaleJobProbes => ({
    identityState: () => 'ended',
    currentBootId: () => null,
    windowsBootTimeMs: () => bootTimeMs,
    windowsJobObjectState: () => 'empty',
    ...overrides,
  });

  // Nearest valid reboot: strictly before bootTimeMs - WINDOWS_BOOT_MARGIN_MS.
  const justBeforeMargin = makeCase('before-margin', bootTimeMs - WINDOWS_BOOT_MARGIN_MS - 1);
  assert.equal(
    staleVerifyJobProof(justBeforeMargin, baseProbes({ windowsJobObjectState: () => 'active' })),
    'rebooted',
  );
  // Boundary refusal for reboot: at exactly bootTimeMs - WINDOWS_BOOT_MARGIN_MS, reboot is not
  // claimed; with an active Job Object it stays blocked.
  const atMargin = makeCase('at-margin', bootTimeMs - WINDOWS_BOOT_MARGIN_MS);
  assert.equal(
    staleVerifyJobProof(atMargin, baseProbes({ windowsJobObjectState: () => 'active' })),
    null,
  );
  // Even before boot margin, a living or unknown process identity refuses.
  assert.equal(
    staleVerifyJobProof(justBeforeMargin, baseProbes({ identityState: () => 'living' })),
    null,
  );
  assert.equal(
    staleVerifyJobProof(justBeforeMargin, baseProbes({ identityState: () => 'unknown' })),
    null,
  );
  // Same-boot: empty Job Object passes, active or unknown Job Object refuses.
  const sameBoot = makeCase('same-boot', bootTimeMs + 5000);
  assert.equal(staleVerifyJobProof(sameBoot, baseProbes()), 'process_ended');
  assert.equal(
    staleVerifyJobProof(sameBoot, baseProbes({ windowsJobObjectState: () => 'active' })),
    null,
  );
  assert.equal(
    staleVerifyJobProof(sameBoot, baseProbes({ windowsJobObjectState: () => 'unknown' })),
    null,
  );
  // Malformed starter file in the run folder makes the owner unclear -> refuses.
  const badStarter = makeCase('bad-starter', bootTimeMs - 120_000, { starterText: '{"pid":1}' });
  assert.equal(staleVerifyJobProof(badStarter, baseProbes()), null);
  // Unclear diagnosis reasons are never marked stale.
  for (const reason of ['record-unreadable', 'witness-lost', 'identity-mismatch'])
    assert.equal(
      staleVerifyJobProof(
        { ...justBeforeMargin, report: { ...justBeforeMargin.report, reason } },
        baseProbes(),
      ),
      null,
    );
});

test('V1.493b: Windows helper-failed reboot proof requires every confirmation together and refuses same-boot shortcuts', (t) => {
  const { root } = makeHost(t);
  const bootTimeMs = 1_767_225_600_000;
  const oldMs = bootTimeMs - WINDOWS_BOOT_MARGIN_MS - 1;
  const atMarginMs = bootTimeMs - WINDOWS_BOOT_MARGIN_MS;
  const sameBootMs = bootTimeMs + 5_000;
  const token = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const makeHelperFailedCase = (
    name: string,
    options: {
      readonly generation?: number | null;
      readonly requestMtimeMs?: number;
      readonly since?: string | null;
      readonly parentMs?: number;
      readonly keeperMs?: number;
      readonly rootMs?: number;
      readonly starterMs?: number;
      readonly corruptRequest?: boolean;
      readonly corruptKeeper?: boolean;
      readonly corruptIntent?: boolean;
      readonly omitIntent?: boolean;
      readonly receiptText?: string;
      readonly corruptStarter?: boolean;
    } = {},
  ) => {
    const runDir = join(root, name, RUN_FOLDER);
    const records = join(runDir, 'adapter');
    const gen = join(records, 'generation-1');
    mkdirSync(gen, { recursive: true });
    const reqPath = join(gen, 'request');
    const reqMs = options.requestMtimeMs ?? oldMs;
    writeFileSync(
      reqPath,
      options.corruptRequest
        ? 'broken-request'
        : [
            '11111111-2222-3333-4444-555555555555',
            token,
            'cmd',
            '4242',
            windowsFiletime(options.parentMs ?? oldMs),
          ].join('\n'),
    );
    utimesSync(reqPath, new Date(reqMs), new Date(reqMs));
    writeFileSync(
      join(gen, 'keeper'),
      options.corruptKeeper
        ? 'broken-keeper'
        : `${token}\n4243\n${windowsFiletime(options.keeperMs ?? oldMs)}`,
    );
    if (!options.omitIntent)
      writeFileSync(
        join(gen, 'intent'),
        options.corruptIntent ? 'broken-intent' : `${token}\nlaunch`,
      );
    writeFileSync(join(gen, 'root'), `${token}\n4244\n${windowsFiletime(options.rootMs ?? oldMs)}`);
    if (options.receiptText !== undefined) writeFileSync(join(gen, 'receipt'), options.receiptText);
    writeFileSync(
      join(runDir, 'starter'),
      options.corruptStarter
        ? '{"pid":1}'
        : JSON.stringify({ pid: 4241, created: windowsFiletime(options.starterMs ?? oldMs) }),
    );
    const report: JobDirectoryReport = {
      jobDirectory: records,
      generation: options.generation === undefined ? 1 : options.generation,
      state: 'unconfirmed',
      reason: 'helper-failed',
      root: null,
      since: options.since === undefined ? new Date(reqMs).toISOString() : options.since,
    };
    return { jobDirectory: records, records, report, platform: 'win32' as const };
  };

  const baseProbes = (overrides: Partial<StaleJobProbes> = {}): StaleJobProbes => ({
    identityState: () => 'ended',
    currentBootId: () => null,
    windowsBootTimeMs: () => bootTimeMs,
    windowsJobObjectState: () => 'empty',
    ...overrides,
  });

  // Valid case: all confirmations together pass with `rebooted`.
  const valid = makeHelperFailedCase('valid');
  assert.equal(staleVerifyJobProof(valid, baseProbes()), 'rebooted');

  // Missing generation blocks.
  assert.equal(
    staleVerifyJobProof(makeHelperFailedCase('no-gen', { generation: null }), baseProbes()),
    null,
  );

  // Damaged records all block.
  assert.equal(
    staleVerifyJobProof(makeHelperFailedCase('bad-req', { corruptRequest: true }), baseProbes()),
    null,
  );
  assert.equal(
    staleVerifyJobProof(makeHelperFailedCase('bad-keeper', { corruptKeeper: true }), baseProbes()),
    null,
  );
  assert.equal(
    staleVerifyJobProof(makeHelperFailedCase('bad-intent', { corruptIntent: true }), baseProbes()),
    null,
  );
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('bad-starter', { corruptStarter: true }),
      baseProbes(),
    ),
    null,
  );
  // Contradictory Windows records block (root without intent; receipt disagreeing with root).
  assert.equal(
    staleVerifyJobProof(makeHelperFailedCase('root-no-intent', { omitIntent: true }), baseProbes()),
    null,
  );
  const rootCreated = windowsFiletime(oldMs);
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('receipt-wrong-pid', {
        receiptText: `${token}\nconfirmed-end\n4245\n${rootCreated}\n0\ncomplete\n0`,
      }),
      baseProbes(),
    ),
    null,
  );
  // Valid twin: matching receipt PID and created timestamp with intent still passes.
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('receipt-matching', {
        receiptText: `${token}\nconfirmed-end\n4244\n${rootCreated}\n0\ncomplete\n0`,
      }),
      baseProbes(),
    ),
    'rebooted',
  );

  // Recent request time (at exact margin or after boot) or recent/invalid `since` blocks.
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('req-at-margin', { requestMtimeMs: atMarginMs }),
      baseProbes(),
    ),
    null,
  );
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('req-recent', { requestMtimeMs: sameBootMs }),
      baseProbes(),
    ),
    null,
  );
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('since-recent', { since: new Date(atMarginMs).toISOString() }),
      baseProbes(),
    ),
    null,
  );
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('since-invalid', { since: 'not-a-timestamp' }),
      baseProbes(),
    ),
    null,
  );

  // Any process creation time at margin or from the current boot blocks — never a same-boot shortcut.
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('root-at-margin', { rootMs: atMarginMs }),
      baseProbes(),
    ),
    null,
  );
  assert.equal(
    staleVerifyJobProof(
      makeHelperFailedCase('same-boot-all', {
        requestMtimeMs: sameBootMs,
        parentMs: sameBootMs,
        keeperMs: sameBootMs,
        rootMs: sameBootMs,
        starterMs: sameBootMs,
      }),
      baseProbes(),
    ),
    null,
  );

  // Unknown boot time blocks.
  assert.equal(staleVerifyJobProof(valid, baseProbes({ windowsBootTimeMs: () => null })), null);

  // Living or unknown identity for any recorded process blocks.
  assert.equal(
    staleVerifyJobProof(
      valid,
      baseProbes({ identityState: (id) => (id.pid === 4244 ? 'living' : 'ended') }),
    ),
    null,
  );
  assert.equal(staleVerifyJobProof(valid, baseProbes({ identityState: () => 'unknown' })), null);

  // Active or unreadable Windows Job Object blocks (a date alone proves nothing).
  assert.equal(
    staleVerifyJobProof(valid, baseProbes({ windowsJobObjectState: () => 'active' })),
    null,
  );
  assert.equal(
    staleVerifyJobProof(valid, baseProbes({ windowsJobObjectState: () => 'unknown' })),
    null,
  );

  // Other operating systems never clear `helper-failed`.
  for (const platform of ['linux', 'darwin'] as const) {
    const records = join(root, `${platform}-helper-failed`, RUN_FOLDER, 'adapter');
    const gen = join(records, 'generation-1');
    mkdirSync(gen, { recursive: true });
    writeFileSync(
      join(gen, 'request'),
      JSON.stringify({
        id: '22222222-3333-4444-5555-666666666666',
        token,
        command: 'cmd',
        parent: { pid: 1001, created: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee:10' },
      }),
    );
    assert.equal(
      staleVerifyJobProof(
        {
          jobDirectory: records,
          records,
          report: {
            jobDirectory: records,
            generation: 1,
            state: 'unconfirmed',
            reason: 'helper-failed',
            root: null,
            since: new Date(oldMs).toISOString(),
          },
          platform,
        },
        {
          identityState: () => 'ended',
          currentBootId: () => '11111111-2222-3333-4444-555555555555',
          windowsBootTimeMs: () => null,
          windowsJobObjectState: () => 'empty',
        },
      ),
      null,
    );
  }
});

test('V1.493b: doctor replays both Windows helper-failed paths, including an old job beside a blocked job', (t) => {
  const { root } = makeHost(t);
  const bootTimeMs = 1_767_225_600_000;
  const oldMs = bootTimeMs - WINDOWS_BOOT_MARGIN_MS - 5_000;
  const sameBootMs = bootTimeMs + 5_000;
  const tokenOld = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const tokenNew = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';

  const makeSyntheticDir = (name: string, token: string, tsMs: number) => {
    const runDir = join(root, name, RUN_FOLDER);
    const records = join(runDir, 'adapter');
    const gen = join(records, 'generation-1');
    mkdirSync(gen, { recursive: true });
    const reqPath = join(gen, 'request');
    const created = windowsFiletime(tsMs);
    writeFileSync(
      reqPath,
      ['11111111-2222-3333-4444-555555555555', token, 'cmd', '4242', created].join('\n'),
    );
    utimesSync(reqPath, new Date(tsMs), new Date(tsMs));
    writeFileSync(join(gen, 'keeper'), `${token}\n4243\n${created}`);
    writeFileSync(join(gen, 'intent'), `${token}\nlaunch`);
    writeFileSync(join(gen, 'root'), `${token}\n4244\n${created}`);
    return { records, reqPath };
  };

  const oldJob = makeSyntheticDir('old-job', tokenOld, oldMs);
  const currentJob = makeSyntheticDir('current-job', tokenNew, sameBootMs);
  const unreadableDir = join(root, 'unreadable-job', RUN_FOLDER_2, 'listing');
  mkdirSync(unreadableDir, { recursive: true });

  const oldReport: JobDirectoryReport = {
    jobDirectory: oldJob.records,
    generation: 1,
    state: 'unconfirmed',
    reason: 'helper-failed',
    root: null,
    since: new Date(oldMs).toISOString(),
  };
  const missingGenReport: JobDirectoryReport = {
    jobDirectory: unreadableDir,
    generation: null,
    state: 'unconfirmed',
    reason: 'helper-failed',
    root: null,
    since: null,
  };
  const sameBootReport: JobDirectoryReport = {
    jobDirectory: currentJob.records,
    generation: 1,
    state: 'unconfirmed',
    reason: 'helper-failed',
    root: null,
    since: new Date(sameBootMs).toISOString(),
  };

  const probes = (): StaleJobProbes => ({
    identityState: () => 'ended',
    currentBootId: () => null,
    windowsBootTimeMs: () => bootTimeMs,
    windowsJobObjectState: () => 'empty',
  });

  // Path 1: known-generation old Windows helper-failed job alone passes and stays listed under staleJobDirectories.
  const stepsPass: string[] = [];
  const passed = evaluateVerifyJobReports(
    [{ report: oldReport, records: oldJob.records }],
    'win32',
    stepsPass,
    probes,
  );
  assert.equal(passed.status, 'passed');
  assert.equal(passed.reason, null);
  assert.deepEqual(passed.detail['staleJobDirectories'], [
    {
      jobDirectory: oldJob.records,
      generation: 1,
      reason: 'helper-failed',
      since: oldReport.since,
      proof: 'rebooted',
    },
  ]);
  assert.ok(
    stepsPass.some((step) => step.includes(oldJob.records) && /restarted since/u.test(step)),
  );
  assert.equal(existsSync(oldJob.reqPath), true);

  // Path 2: folder check failed before reading generation (generation: null) stays blocked with ownership advice.
  const stepsNoGen: string[] = [];
  const blockedNoGen = evaluateVerifyJobReports(
    [{ report: missingGenReport, records: unreadableDir }],
    'win32',
    stepsNoGen,
    probes,
  );
  assert.equal(blockedNoGen.status, 'blocked');
  assert.equal(blockedNoGen.reason, 'end_unconfirmed');
  assert.equal(blockedNoGen.detail['staleJobDirectories'], undefined);
  assert.ok(
    stepsNoGen.some(
      (step) =>
        step.includes(unreadableDir) &&
        /ownership and write access under the account that created it/u.test(step) &&
        !/restart|moving the job directory aside/iu.test(step),
    ),
  );

  // Path 3: known-generation current-boot job stays blocked and advises restart without discarding records.
  const stepsSameBoot: string[] = [];
  const blockedSameBoot = evaluateVerifyJobReports(
    [{ report: sameBootReport, records: currentJob.records }],
    'win32',
    stepsSameBoot,
    probes,
  );
  assert.equal(blockedSameBoot.status, 'blocked');
  assert.equal(blockedSameBoot.reason, 'end_unconfirmed');
  assert.ok(
    stepsSameBoot.some(
      (step) =>
        step.includes(currentJob.records) &&
        /Leave the folder as it is, restart the computer, then run temrax doctor/u.test(step) &&
        !/moving the job directory aside/iu.test(step),
    ),
  );

  // Path 4: old qualifying job beside a blocked job keeps jobs.verify blocked while listing the old job as stale.
  const stepsMixed: string[] = [];
  const mixed = evaluateVerifyJobReports(
    [
      { report: oldReport, records: oldJob.records },
      { report: missingGenReport, records: unreadableDir },
    ],
    'win32',
    stepsMixed,
    probes,
  );
  assert.equal(mixed.status, 'blocked');
  assert.equal(mixed.reason, 'end_unconfirmed');
  assert.deepEqual(mixed.detail['jobDirectories'], [unreadableDir]);
  assert.deepEqual(mixed.detail['staleJobDirectories'], [
    {
      jobDirectory: oldJob.records,
      generation: 1,
      reason: 'helper-failed',
      since: oldReport.since,
      proof: 'rebooted',
    },
  ]);
  assert.equal(existsSync(oldJob.reqPath), true);
  assert.equal(existsSync(currentJob.reqPath), true);
});

test(
  'V1.493b: Windows doctor stays blocked with ownership advice when a verify job folder fails the Windows check before reading generation',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const { jobRoot, runDoctor } = makeTempWorld(t);
    const runDir = join(jobRoot, RUN_FOLDER);
    const adapterDir = join(runDir, 'adapter');
    mkdirSync(adapterDir, { recursive: true });
    writeInventedGeneration(adapterDir, {
      parent: priorBootIdentity(999_991),
      keeper: priorBootIdentity(999_992),
      intent: true,
    });
    // Grant Users write permission on the disposable folder so checkOwnedFolder refuses it before reading generation.
    execFileSync('icacls', [adapterDir, '/grant', '*S-1-5-32-545:(OI)(CI)W'], {
      windowsHide: true,
      stdio: 'ignore',
    });

    const { exit, report, jobs } = await runDoctor();
    assert.equal(exit, EXIT.domainBlocked);
    assert.equal(jobs.status, 'blocked');
    assert.equal(jobs.reason, 'end_unconfirmed');
    assert.equal(jobs.detail['generation'], null);
    assert.equal(jobs.detail['reason'], 'helper-failed');
    assert.ok(
      report.operatorSteps.some(
        (step) =>
          step.includes(adapterDir) &&
          /ownership and write access under the account that created it/u.test(step) &&
          /temrax doctor/u.test(step) &&
          !/restart|moving the job directory aside/iu.test(step),
      ),
      JSON.stringify(report.operatorSteps),
    );
    assert.equal(existsSync(join(adapterDir, 'generation-1', 'request')), true);
  },
);

test('staleVerifyJobProof enforces POSIX reboot vs same-boot descendant safety', (t) => {
  const { root } = makeHost(t);
  const currentBoot = '11111111-2222-3333-4444-555555555555';
  const oldBoot = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const token = '99999999-8888-7777-6666-555555555555';

  const makePosixCase = (
    name: string,
    platform: 'linux' | 'darwin',
    options: {
      parentBoot: string;
      keeperBoot?: string;
      rootBoot?: string;
      reason: string;
      symlinkRequest?: boolean;
    },
  ) => {
    const records = join(root, name, RUN_FOLDER, 'adapter');
    const gen = join(records, 'generation-1');
    mkdirSync(gen, { recursive: true });
    const requestJson = JSON.stringify({
      id: '22222222-3333-4444-5555-666666666666',
      token,
      command: 'cmd',
      parent: { pid: 1001, created: `${options.parentBoot}:10` },
    });
    if (options.symlinkRequest) {
      const outside = join(root, `${name}-outside-request`);
      writeFileSync(outside, requestJson);
      symlinkSync(outside, join(gen, 'request'));
    } else {
      writeFileSync(join(gen, 'request'), requestJson);
    }
    if (options.keeperBoot)
      writeFileSync(join(gen, 'keeper'), `${token}\n1002\n${options.keeperBoot}:11`);
    if (options.rootBoot)
      writeFileSync(join(gen, 'root'), `${token}\n1003\n${options.rootBoot}:12`);
    const report: JobDirectoryReport = {
      jobDirectory: records,
      generation: 1,
      state: 'unconfirmed',
      reason: options.reason,
      root: null,
      since: null,
    };
    return { jobDirectory: records, records, report, platform };
  };

  const probes = (overrides: Partial<StaleJobProbes> = {}): StaleJobProbes => ({
    identityState: () => 'ended',
    currentBootId: () => currentBoot,
    windowsBootTimeMs: () => null,
    windowsJobObjectState: () => 'unknown',
    ...overrides,
  });

  for (const platform of ['linux', 'darwin'] as const) {
    // Prior boot with root present -> proven rebooted.
    assert.equal(
      staleVerifyJobProof(
        makePosixCase(`${platform}-reboot`, platform, {
          parentBoot: oldBoot,
          keeperBoot: oldBoot,
          rootBoot: oldBoot,
          reason: 'keeper-lost',
        }),
        probes(),
      ),
      'rebooted',
    );
    // Same boot with root present -> descendants may still run, MUST stay blocked.
    assert.equal(
      staleVerifyJobProof(
        makePosixCase(`${platform}-same-boot-root`, platform, {
          parentBoot: currentBoot,
          keeperBoot: currentBoot,
          rootBoot: currentBoot,
          reason: 'keeper-lost',
        }),
        probes(),
      ),
      null,
    );
    // Same boot launch-undecided (no keeper, no root, parent ended) -> proven gone.
    assert.equal(
      staleVerifyJobProof(
        makePosixCase(`${platform}-launch-undecided`, platform, {
          parentBoot: currentBoot,
          reason: 'launch-undecided',
        }),
        probes(),
      ),
      'process_ended',
    );
    // Same boot keeper died before writing root -> gate never opened, proven gone.
    assert.equal(
      staleVerifyJobProof(
        makePosixCase(`${platform}-before-root`, platform, {
          parentBoot: currentBoot,
          keeperBoot: currentBoot,
          reason: 'keeper-lost',
        }),
        probes(),
      ),
      'process_ended',
    );
    // Mixed boot IDs (old parent, current keeper) -> not proven rebooted; with root -> blocked.
    assert.equal(
      staleVerifyJobProof(
        makePosixCase(`${platform}-mixed-boot`, platform, {
          parentBoot: oldBoot,
          keeperBoot: currentBoot,
          rootBoot: currentBoot,
          reason: 'keeper-lost',
        }),
        probes(),
      ),
      null,
    );
  }
  // Symlinked request record is refused (skipped on Windows without symlink privileges).
  if (process.platform !== 'win32') {
    assert.equal(
      staleVerifyJobProof(
        makePosixCase('symlink-request', 'linux', {
          parentBoot: oldBoot,
          reason: 'launch-undecided',
          symlinkRequest: true,
        }),
        probes(),
      ),
      null,
    );
  }
});

test(
  'queryWindowsJobObject detects an active Job Object read-only without ending it and returns empty when absent',
  { skip: process.platform !== 'win32' },
  async (t) => {
    assert.equal(queryWindowsJobObject(randomUUID()), 'empty');
    const { root, home } = makeHost(t);
    const slot = join(placesOf(home).state, 'probe-job-object');
    createPrivateFolder(slot, process.platform, process.env);
    const ticket = await windowsSupervisor.start(slot, {
      executable: process.execPath,
      cwd: root,
      args: ['-e', 'setTimeout(() => {}, 30000)'],
      env: { SystemRoot: process.env.SystemRoot! },
      capture: { output() {}, closed() {} },
      timeoutMs: 30_000,
    });
    try {
      assert.equal(queryWindowsJobObject(ticket.token), 'active');
      // Read-only query must not terminate the running job.
      assert.equal(windowsSupervisor.inspect(ticket).state, 'running');
    } finally {
      for (
        windowsSupervisor.cancel(ticket);
        windowsSupervisor.inspect(ticket).state !== 'confirmed-end';
      )
        await delay(25);
    }
    assert.equal(queryWindowsJobObject(ticket.token), 'empty');
  },
);
