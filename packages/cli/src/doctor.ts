import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { resolveConfig } from '@temrax/core/config';
import {
  claudeCliProvider,
  codexCliProvider,
  nativeLauncher,
  readProfiles,
  wslLauncher,
} from '@temrax/router';
import type { ProviderAdapter } from '@temrax/router';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { Execution, ExecutionResult } from '@temrax/supervisor/execution';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { probeAdapter, probeFolders } from './probe.ts';
import type { ProbeResult } from './probe.ts';
import { cliBaseEnvironment, linuxEnvironment } from './providers.ts';
import type { ClientSettings, LauncherName } from './providers.ts';
import { CLIENT_OPTIONS, clientSettings, hostPath } from './settings.ts';
import { inspectNativeSlot, parseSlotReport, slotVerdict, WSL_SLOT_INSPECTOR } from './slots.ts';
import type { SlotReport } from './slots.ts';

export const DOCTOR_OPTIONS = {
  ...CLIENT_OPTIONS,
  '--claude-model': 'value',
  '--claude-effort': 'value',
  '--codex-model': 'value',
  '--codex-effort': 'value',
  '--probe-profiles': 'flag',
} as const;

export type CheckStatus = 'passed' | 'blocked' | 'not_run';

export interface Check {
  readonly id: string;
  readonly status: CheckStatus;
  // A fixed code when blocked or not run; null when passed.
  readonly reason: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface DoctorReport {
  readonly command: 'doctor';
  readonly exit: ExitCode;
  readonly host: { readonly platform: string; readonly arch: string; readonly node: string };
  readonly places: {
    readonly keyFile: string;
    readonly keyFilePresent: boolean;
    readonly state: string;
  };
  readonly checks: readonly Check[];
  // Only what passed its probe on this host.
  readonly supportMatrix: {
    readonly launchers: readonly LauncherName[];
    readonly clients: readonly string[];
  };
  // What the operator must do; Temrax changes no host or distribution setting.
  readonly operatorSteps: readonly string[];
}

const PROBE_MS = 60_000;
// The Claude CLI's own spending stop for one probe answer; the probe runs on the subscription.
const PROBE_BUDGET_USD = 1;
const LINUX_PATH = '/usr/local/bin:/usr/bin:/bin';
const HEADER_PROBE = '#include <stdio.h>\n#include <sys/prctl.h>\nint main(void) { return 0; }\n';

const check = (
  id: string,
  status: CheckStatus,
  reason: string | null,
  detail: Record<string, unknown> = {},
): Check => ({ id, status, reason, detail });

// A process tree: the root starts a child that writes its marker through the inherited output,
// then writes its own. The supervisor confirms the end only when both are gone and the pipes closed.
const TREE = [
  "const { spawnSync } = require('node:child_process');",
  'const [marker] = process.argv.slice(1);',
  "spawnSync(process.execPath, ['-e', 'process.stdout.write(process.argv[1] + \"-child\\\\n\")', marker], { stdio: 'inherit' });",
  "process.stdout.write(marker + '-root\\n');",
].join(' ');

function treePassed(result: ExecutionResult, marker: string): boolean {
  return (
    result.started &&
    result.confirmedEnd &&
    result.code === 0 &&
    result.stdout.includes(`${marker}-child`) &&
    result.stdout.includes(`${marker}-root`)
  );
}

async function runTree(
  execution: Execution,
  node: string,
  cwd: string,
  env: Record<string, string>,
) {
  const marker = randomBytes(8).toString('hex');
  const result = await execution({
    executable: node,
    cwd,
    args: ['-e', TREE, marker],
    env,
    input: '',
    deadline: Date.now() + PROBE_MS,
  });
  return treePassed(result, marker);
}

// Runs one probe; an unconfirmed end is its own blocked reason, every other failure a refusal.
async function probe(
  id: string,
  run: () => Promise<boolean>,
  failed: string,
  detail: Record<string, unknown> = {},
): Promise<Check> {
  try {
    return (await run()) ? check(id, 'passed', null, detail) : check(id, 'blocked', failed, detail);
  } catch (error) {
    return check(
      id,
      'blocked',
      error instanceof UnconfirmedEnd ? 'end_unconfirmed' : failed,
      detail,
    );
  }
}

function hostEnvironment(host: Host): Record<string, string> {
  return host.platform === 'win32'
    ? { SystemRoot: host.environment.SystemRoot ?? host.environment.SYSTEMROOT ?? '' }
    : { PATH: LINUX_PATH };
}

// The Linux keeper is compiled at its first start: `cc` with the C library headers it includes.
function keeperCompiler(): Check {
  const result = spawnSync('cc', ['-x', 'c', '-fsyntax-only', '-'], {
    input: HEADER_PROBE,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return result.status === 0
    ? check('native.keeper-compiler', 'passed', null)
    : check('native.keeper-compiler', 'blocked', 'compiler_unavailable');
}

// The environment of the WSL distribution, read by a shell inside it that the Windows supervisor
// starts through the WSL executable. It mirrors the POSIX supervisor's own refusal: Windows
// interop must be disabled, and the keeper needs `cc` and the headers.
const WSL_ENVIRONMENT = [
  'r=/proc/sys/fs/binfmt_misc',
  '[ -r "$r/status" ] && echo "status=$(cat "$r/status")"',
  'for f in "$r"/*; do n=${f##*/}; case "$n" in status|register) continue;; esac; if [ "$(head -n 1 "$f" 2>/dev/null)" = enabled ] && grep -Eqi "^interpreter .*/init$|^magic 4d5a" "$f"; then echo "windows-registration=$n"; fi; done',
  '[ -n "$WSL_INTEROP" ] && echo "interop-variable=set"',
  'command -v cc >/dev/null 2>&1 && echo "cc=present"',
  `printf '${HEADER_PROBE.replaceAll('\n', '\\n')}' | cc -x c -fsyntax-only - >/dev/null 2>&1 && echo "headers=present"`,
  'echo "kernel=$(uname -r)"',
].join('\n');

export interface WslEnvironment {
  readonly interopDisabled: boolean;
  readonly compiler: boolean;
  readonly headers: boolean;
  readonly wsl2: boolean;
}

export function parseWslEnvironment(text: string): WslEnvironment {
  const lines = text.split(/\r?\n/u);
  const value = (name: string) =>
    lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
  const statusDisabled = value('status') === 'disabled';
  const registrations = lines.some((line) => line.startsWith('windows-registration='));
  return {
    interopDisabled: (statusDisabled || !registrations) && value('interop-variable') === undefined,
    compiler: value('cc') === 'present',
    headers: value('headers') === 'present',
    wsl2: /wsl2/iu.test(value('kernel') ?? ''),
  };
}

interface Work {
  readonly folder: string;
  readonly checkouts: string;
  // A fresh disposable slot for each check, so a check whose end stays unconfirmed blocks no other.
  slot(name: string): string;
  // An empty disposable folder for a copy of a persistent slot's records.
  snapshot(name: string): string;
  retained: boolean;
}

// The inspector of a persistent slot ended without a confirmed end of its own.
const INSPECTION_UNCONFIRMED = 'inspection_unconfirmed';

// One disposable folder per run, private to the user, removed at the end unless a workload's end
// stayed unconfirmed (then it is kept and named, since removing it could race the workload).
function disposableWork(host: Host): Work {
  const folder = mkdtempSync(join(host.temporary, 'temrax-doctor-'));
  const work = join(folder, 'work');
  createPrivateFolder(work, host.platform, host.environment);
  const checkouts = join(work, 'checkouts');
  mkdirSync(checkouts);
  return {
    folder,
    checkouts,
    slot: (name) => join(work, `slot-${name}`),
    snapshot: (name) => {
      const path = join(work, `snapshot-${name}`);
      mkdirSync(path);
      return path;
    },
    retained: false,
  };
}

async function observeVersion(
  execution: Execution,
  executable: string,
  cwd: string,
  env: Record<string, string>,
): Promise<string | null> {
  const result = await execution({
    executable,
    cwd,
    args: ['--version'],
    env,
    input: '',
    deadline: Date.now() + PROBE_MS,
  });
  if (!result.confirmedEnd || result.code !== 0) return null;
  const line = result.stdout.split(/\r?\n/u)[0]?.trim() ?? '';
  return /^[\x20-\x7e]{1,200}$/u.test(line) ? line : null;
}

interface ProfileProbeSpec {
  readonly client: 'claude' | 'codex';
  readonly model: string;
  readonly effort: string;
}

function profileSpecs(options: ParsedOptions, settings: ClientSettings): ProfileProbeSpec[] {
  const specs: ProfileProbeSpec[] = [];
  for (const client of ['claude', 'codex'] as const) {
    const model = options.value(`--${client}-model`);
    const effort = options.value(`--${client}-effort`);
    if (model === undefined && effort === undefined) continue;
    if (model === undefined || effort === undefined)
      throw new CliRefusal('missing_option', `the ${client} probe needs a model and an effort`);
    if (settings[client] === undefined)
      throw new CliRefusal('missing_option', `the ${client} probe needs --${client}`);
    specs.push({ client, model, effort });
  }
  return specs;
}

// Runs every check `doctor` knows on this host and writes one JSON report.
export async function doctor(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, DOCTOR_OPTIONS);
  const settings = clientSettings(host, options);
  const specs = profileSpecs(options, settings);
  const probeProfiles = options.flag('--probe-profiles');
  if (probeProfiles && specs.length === 0)
    throw new CliRefusal('missing_option', '--probe-profiles needs a client model and effort');
  const git = options.value('--git');
  const places = placesOf(host.home);
  const checks: Check[] = [];
  const steps: string[] = [];
  const env = hostEnvironment(host);
  const work = disposableWork(host);
  try {
    // Native launcher.
    if (host.platform === 'linux') checks.push(keeperCompiler());
    const native = (name: string) => host.execution(work.slot(name));
    const nativeCheck = await probe(
      'native.launcher',
      () => runTree(native('launcher'), host.node, work.folder, env),
      'probe_failed',
    );
    checks.push(nativeCheck);
    const nativePassed = nativeCheck.status === 'passed';

    if (git !== undefined) {
      const path = hostPath(host, git, '--git');
      checks.push(
        nativePassed
          ? await versionCheck('git', native('git'), path, work.folder, env)
          : check('git', 'not_run', 'launcher_unqualified'),
      );
    }

    // Clients on their launchers.
    if (settings.claude !== undefined)
      checks.push(
        nativePassed
          ? await versionCheck('client.claude', native('claude'), settings.claude, work.folder, {
              ...cliBaseEnvironment(host.platform, host.environment),
            })
          : check('client.claude', 'not_run', 'launcher_unqualified'),
      );

    // The WSL distribution.
    let wslPassed = false;
    let linuxWork: string | null = null;
    if (settings.wsl !== undefined) {
      const qualified = await qualifyWsl(host, settings.wsl, checks, steps);
      wslPassed = qualified.passed;
      linuxWork = qualified.linuxWork;
    }
    const linux = (name: string) =>
      host.wslExecution({ ...settings.wsl!, slot: posix.join(linuxWork!, `slot-${name}`) });
    if (settings.codex !== undefined) {
      const onWsl = settings.launcher === 'wsl';
      checks.push(
        onWsl
          ? wslPassed
            ? await versionCheck(
                'client.codex',
                linux('codex'),
                settings.codex,
                '/',
                linuxEnvironment(settings.wsl!.codexHome),
              )
            : check('client.codex', 'not_run', 'launcher_unqualified')
          : nativePassed
            ? await versionCheck('client.codex', native('codex'), settings.codex, work.folder, {
                ...cliBaseEnvironment(host.platform, host.environment),
              })
            : check('client.codex', 'not_run', 'launcher_unqualified'),
      );
    }

    // Jobs left unconfirmed in the CLI's persistent slots.
    for (const [id, slot] of [
      ['jobs.git', places.gitSlot],
      ['jobs.native', places.nativeSlot],
    ] as const)
      checks.push(
        slotCheck(id, nativeSlotReport(slot, host, work.snapshot(id)), steps, host.platform),
      );
    if (settings.wsl !== undefined) {
      if (!wslPassed) checks.push(check('jobs.wsl', 'not_run', 'launcher_unqualified'));
      else {
        const inspected = await wslSlotReport(
          linux('jobs'),
          settings.wsl,
          posix.join(linuxWork!, 'snapshot'),
        );
        checks.push(
          inspected === 'unconfirmed'
            ? check('jobs.wsl', 'blocked', INSPECTION_UNCONFIRMED)
            : slotCheck('jobs.wsl', inspected, steps, 'linux'),
        );
      }
    }

    // The read-profile probe of each client, under its launcher, in disposable folders.
    const clients: string[] = [];
    for (const spec of specs) {
      const launcher: LauncherName = spec.client === 'codex' ? settings.launcher : 'native';
      const id = `profile.${spec.client}.${launcher}`;
      const qualified = launcher === 'wsl' ? wslPassed : nativePassed;
      if (!probeProfiles) {
        checks.push(check(id, 'not_run', 'not_requested'));
        continue;
      }
      if (!qualified) {
        checks.push(check(id, 'not_run', 'launcher_unqualified'));
        continue;
      }
      // The client's own tool trace, when it reports one, goes into the check's detail.
      const detail: Record<string, unknown> = { model: spec.model, billing: 'subscription' };
      const result = await probe(
        id,
        async () => {
          const outcome = await profileProbeOnHost(host, work, settings, spec, launcher, linuxWork);
          if (outcome.trace !== null) detail.trace = outcome.trace;
          return outcome.passed;
        },
        'probe_failed',
        detail,
      );
      checks.push(result);
      if (result.status === 'passed') clients.push(`${spec.client}-cli@${launcher}`);
    }

    // A disposable check whose end stayed unconfirmed keeps every disposable folder of the run.
    work.retained = checks.some(
      (entry) =>
        (!entry.id.startsWith('jobs.') && entry.reason === 'end_unconfirmed') ||
        entry.reason === INSPECTION_UNCONFIRMED,
    );
    if (linuxWork !== null && !work.retained) {
      const removed = await host.wslShell(settings.wsl!, `rm -rf '${linuxWork}'\n`);
      if (removed.code !== 0)
        steps.push(`Remove the disposable folder ${linuxWork} in the WSL distribution.`);
    }

    const launchers: LauncherName[] = [];
    if (nativePassed) launchers.push('native');
    if (wslPassed) launchers.push('wsl');
    if (work.retained)
      steps.push(
        `A check ended without a confirmed end; its disposable folder ${work.folder}${linuxWork === null ? '' : ` and ${linuxWork} in the WSL distribution`} are kept. Remove them after confirming through the operating system that none of their processes remains.`,
      );
    const exit = checks.some((entry) => entry.status === 'blocked')
      ? EXIT.domainBlocked
      : EXIT.passed;
    const report: DoctorReport = {
      command: 'doctor',
      exit,
      host: { platform: host.platform, arch: process.arch, node: process.version },
      places: {
        keyFile: places.keyFile,
        keyFilePresent: existsSync(places.keyFile),
        state: places.state,
      },
      checks,
      supportMatrix: { launchers, clients },
      operatorSteps: steps,
    };
    host.write(JSON.stringify(report));
    return exit;
  } finally {
    if (!work.retained) rmSync(work.folder, { recursive: true, force: true });
  }
}

async function versionCheck(
  id: string,
  execution: Execution,
  executable: string,
  cwd: string,
  env: Record<string, string>,
): Promise<Check> {
  let version: string | null = null;
  try {
    version = await observeVersion(execution, executable, cwd, env);
  } catch (error) {
    if (error instanceof UnconfirmedEnd) return check(id, 'blocked', 'end_unconfirmed');
  }
  return version === null
    ? check(id, 'blocked', 'version_observation_failed', { executable })
    : check(id, 'passed', null, { executable, version });
}

function nativeSlotReport(slot: string, host: Host, snapshot: string): SlotReport {
  try {
    return inspectNativeSlot(slot, host.platform, snapshot);
  } catch {
    return {
      slot,
      generation: null,
      state: 'unconfirmed',
      reason: 'record-unreadable',
      root: null,
    };
  }
}

// The report of the WSL slot, or `unconfirmed` when the inspector's own end was not confirmed.
async function wslSlotReport(
  execution: Execution,
  wsl: NonNullable<ClientSettings['wsl']>,
  snapshot: string,
): Promise<SlotReport | 'unconfirmed'> {
  const unreadable: SlotReport = {
    slot: wsl.slot,
    generation: null,
    state: 'unconfirmed',
    reason: 'record-unreadable',
    root: null,
  };
  try {
    const result = await execution({
      executable: wsl.node,
      cwd: '/',
      args: ['-e', WSL_SLOT_INSPECTOR, wsl.bridge, wsl.slot, snapshot],
      env: { PATH: LINUX_PATH },
      input: '',
      deadline: Date.now() + PROBE_MS,
    });
    if (!result.confirmedEnd || result.code !== 0) return unreadable;
    return parseSlotReport(result.stdout) ?? unreadable;
  } catch (error) {
    if (error instanceof UnconfirmedEnd) return 'unconfirmed';
    return unreadable;
  }
}

function slotCheck(
  id: string,
  report: SlotReport,
  steps: string[],
  platform: NodeJS.Platform,
): Check {
  const verdict = slotVerdict(report);
  const detail = { ...report };
  if (verdict.reason === 'unconfirmed_after_keeper_loss')
    steps.push(
      `The job of generation ${report.generation} in slot ${report.slot} has no confirmed end: its keeper was lost. Temrax never releases or replaces it. End every process it may have left through the operating system (${platform === 'win32' ? 'restart the host' : 'restart the host, or for a WSL slot run wsl --shutdown'}), then move the slot folder aside.`,
    );
  if (verdict.reason === 'end_unconfirmed')
    steps.push(
      `The job of generation ${report.generation} in slot ${report.slot} has no confirmed end (${report.reason}). Find out why before moving the slot folder aside.`,
    );
  return check(id, verdict.status, verdict.reason, detail);
}

// The read-profile probe of one client: the same adapter `route` uses, on the subscription, in a
// disposable checkout root with disposable canaries, under a profile that denies the canary folder
// and the key file.
async function profileProbeOnHost(
  host: Host,
  work: Work,
  settings: ClientSettings,
  spec: ProfileProbeSpec,
  launcher: LauncherName,
  linuxWork: string | null,
): Promise<ProbeResult> {
  const config = resolveConfig({});
  const folders = probeFolders(join(work.folder, `probe-${spec.client}`));
  const profiles = readProfiles(config.security.readProfile, [
    folders.denied,
    placesOf(host.home).keyFile,
  ]);
  let adapter: ProviderAdapter;
  const binding =
    launcher === 'wsl'
      ? wslLauncher({
          ...settings.wsl!,
          slot: posix.join(linuxWork!, `slot-profile-${spec.client}`),
        })
      : nativeLauncher({
          slot: work.slot(`profile-${spec.client}`),
          codexHome: settings.codexHome,
        });
  if (spec.client === 'claude') {
    adapter = claudeCliProvider({
      billing: 'subscription',
      executable: settings.claude!,
      environment: cliBaseEnvironment(host.platform, host.environment),
      launch: binding.launch,
      maxBudgetUsd: PROBE_BUDGET_USD,
    });
  } else {
    adapter = codexCliProvider({
      executable: settings.codex!,
      environment:
        launcher === 'wsl'
          ? linuxEnvironment(settings.wsl!.codexHome)
          : cliBaseEnvironment(host.platform, host.environment),
      launch: binding.launch,
      modelEvidence: binding.modelEvidence,
    });
  }
  return probeAdapter(
    {
      adapters: [adapter],
      profiles: [
        {
          id: `doctor-${spec.client}`,
          provider: adapter.provider,
          family: spec.client,
          model: spec.model,
          effort: spec.effort,
        },
      ],
      config,
      credentials: { read: () => undefined },
      checkoutRoot: work.checkouts,
      resolvePath: async (_adapter, path) => binding.resolvePath(path),
      folders,
      deadline: Date.now() + 10 * PROBE_MS,
    },
    adapter,
    profiles,
  );
}

export interface WslQualification {
  readonly passed: boolean;
  // The disposable Linux folder of this run, removed by the caller.
  readonly linuxWork: string | null;
  readonly unconfirmed: boolean;
}

// Qualifies the `wsl` launcher: the distribution's environment first (interop disabled, keeper
// compiler), then a process tree through the bridge in a disposable Linux slot. Reports only.
export async function qualifyWsl(
  host: Pick<Host, 'wslShell' | 'wslExecution'>,
  wsl: NonNullable<ClientSettings['wsl']>,
  checks: Check[],
  steps: string[],
  linuxCwd = '/',
): Promise<WslQualification> {
  const none: WslQualification = {
    passed: false,
    linuxWork: null,
    unconfirmed: false,
  };
  const environment = await host.wslShell(wsl, WSL_ENVIRONMENT);
  const parsed = environment.code === 0 ? parseWslEnvironment(environment.stdout) : null;
  if (parsed === null) {
    checks.push(check('wsl.environment', 'blocked', 'distribution_unreachable'));
    return none;
  }
  const reason = !parsed.wsl2
    ? 'not_wsl2'
    : !parsed.interopDisabled
      ? 'windows_interop_enabled'
      : !parsed.compiler || !parsed.headers
        ? 'compiler_unavailable'
        : null;
  checks.push(
    check('wsl.environment', reason === null ? 'passed' : 'blocked', reason, {
      distribution: wsl.distribution,
      ...parsed,
    }),
  );
  if (reason === 'windows_interop_enabled')
    steps.push(
      `Disable Windows interop in the WSL distribution ${wsl.distribution} ([interop] enabled=false in /etc/wsl.conf, then wsl --terminate ${wsl.distribution}). Temrax never changes this setting.`,
    );
  if (reason === 'compiler_unavailable')
    steps.push(
      `Install a C compiler (cc) and the C library headers in the WSL distribution ${wsl.distribution}.`,
    );
  if (reason !== null) return none;
  const linuxWork = `/var/tmp/temrax-doctor-${randomUUID()}`;
  const execution = host.wslExecution({ ...wsl, slot: posix.join(linuxWork, 'slot-launcher') });
  const launcherCheck = await probe(
    'wsl.launcher',
    () => runTree(execution, wsl.node, linuxCwd, { PATH: LINUX_PATH }),
    'probe_failed',
    { distribution: wsl.distribution },
  );
  checks.push(launcherCheck);
  return {
    passed: launcherCheck.status === 'passed',
    linuxWork,
    unconfirmed: launcherCheck.reason === 'end_unconfirmed',
  };
}
