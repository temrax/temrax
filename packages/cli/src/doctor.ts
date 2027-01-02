import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import type { Dirent } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { ConfigRefusal, loadConfig, resolveConfig, routerReadDefaults } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import type { StackConfig } from '@temrax/schema/config';
import { slotStateLocation } from '@temrax/core/execution';
import {
  claudeCliProvider,
  codexCliProvider,
  coversSubscription,
  credentialName,
  denyEntryMissing,
  inspectPersonalHost,
  nativeLauncher,
  providerDataOf,
  readProfiles,
  releaseFor,
  RouterRefusal,
  Secret,
  wslLauncher,
} from '@temrax/router';
import type {
  ModelProfile,
  PersonalHostAllowance,
  PersonalHostReading,
  ProviderAdapter,
} from '@temrax/router';
import { parseSlotState } from '@temrax/schema/slot-state';
import type { SlotState } from '@temrax/schema/slot-state';
import { fileSlotBackend, SlotRefusal } from '@temrax/slots';
import {
  disposableFolder,
  currentFailedBuild,
  exerciseHelper,
  HELPER_STORE_VARIABLE,
  helperStore,
  identityProbe,
  policyContext,
  processElevation,
} from '@temrax/supervisor/host';
import type { HelperExercise } from '@temrax/supervisor/host';
import { HelperFailure, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import type { Execution, ExecutionResult } from '@temrax/supervisor/execution';
import { personalHostPlace } from './host.ts';
import { programOnPath } from './commands/profile.ts';
import { createInitPythonLookup, pythonToolKind } from './python-init-note.ts';
import { runsPytest } from './python-env.ts';
import { commandsOf } from './commands/settings.ts';
import { earlierProjectTextsNotice, instructionFile, procedureState } from './init.ts';
import { stepEnvironment } from './verify-plan.ts';
import { folderRefusal, shownFailure } from './adapter-diagnostic.ts';
import type { Host } from './host.ts';
import { otherOrigin } from '@temrax/observer';
import { parseOptions } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { type ClientHost, deniedAccess, isSandboxPlatform, macAdvice } from './mac-advice.ts';
import { CliRefusal } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import {
  configurationCheck,
  VERIFY_DOCTOR_OPTIONS,
  verifyChecks,
  verifyDoctorRequest,
} from './doctor-verify.ts';
import { roleListCheck } from './doctor-review.ts';
import { ciChoice } from './ci.ts';
import { cures } from './cures.ts';
import { TEAM_CHECK } from './doctor-team.ts';
import {
  VCS_DOCTOR_OPTIONS,
  VCS_SETTINGS_CHECK,
  ciCheck,
  platformChecks,
  vcsDoctorRequest,
} from './doctor-vcs.ts';
import { doctorOutcome, type EnvironmentResult } from './doctor-environment.ts';
import { cliCredentials, configuredKeyNames } from './keys.ts';
import { checkoutRoot, verifyJobDirectories } from './checkout-owner.ts';
import { createPrivateFolder, placesOf, windowsRuntimeAdvice } from './places.ts';
import { verifyPlaces } from './verify-plan.ts';
import { JOB_RECORD_FILE, jobRecord, writeJobRecord } from './job-record.ts';
import { probeAdapter, probeFolders, thrownCall } from './probe.ts';
import type { ProbeResult } from './probe.ts';
import {
  codexQualificationParts,
  forgetQualification,
  listQualifications,
  qualificationBuilder,
  qualificationKey,
  writeQualification,
} from './qualification.ts';
import type { JobProbeEntry, QualificationParts } from './qualification.ts';
import { cliBaseEnvironment, linuxEnvironment } from './providers.ts';
import type { ClientSettings, LauncherName } from './providers.ts';
import { recordingOf } from './recorded.ts';
import { githubSite } from './github-site.ts';
import { gitAdvice } from './git-version.ts';
import {
  CLIENT_OPTIONS,
  clientSettings,
  gitExecutable,
  gitNotFound,
  hostPath,
} from './settings.ts';
import {
  inspectJobDirectory,
  parseJobDirectoryReport,
  jobDirectoryVerdict,
  WSL_JOB_INSPECTOR,
} from './job-directories.ts';
import type { JobDirectoryReport } from './job-directories.ts';
import {
  defaultStaleJobProbes,
  isRebootClearableVerifyReason,
  staleVerifyJobProof,
  staleVerifyJobStep,
  verifyUnconfirmedAdvice,
} from './verify-stale-jobs.ts';
import type {
  StaleJobProbes,
  StaleJobProof,
  VerifyUnconfirmedAdvice,
} from './verify-stale-jobs.ts';

// A successful doctor run must not imply a check of a client with no probe.
const { '--agy': _unprobed, ...probeOptions } = CLIENT_OPTIONS;

export const DOCTOR_OPTIONS = {
  ...probeOptions,
  '--claude-model': 'value',
  '--claude-effort': 'value',
  '--codex-model': 'value',
  '--codex-effort': 'value',
  '--probe-profiles': 'flag',
  '--claude-billing': 'value',
  '--config-dir': 'value',
  ...VERIFY_DOCTOR_OPTIONS,
  ...VCS_DOCTOR_OPTIONS,
} as const;

export type CheckStatus = 'passed' | 'blocked' | 'not_run';

export interface Check {
  readonly id: string;
  readonly status: CheckStatus;
  // A fixed code when blocked or not run; null when passed.
  readonly reason: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CommandToolFinding {
  readonly command: string;
  readonly tool: string;
}

export interface DoctorReport {
  readonly place?: string;
  readonly message?: string;
  readonly procedure: ReturnType<typeof procedureState> | 'unreadable';
  /** What the observer cannot record of each client's work, and why. */
  readonly recording: ReturnType<typeof recordingOf>;
  readonly command: 'doctor';
  readonly exit: ExitCode;
  readonly host: { readonly platform: string; readonly arch: string; readonly node: string };
  readonly places: {
    readonly keyFile: string;
    readonly keyFilePresent: boolean;
    readonly state: string;
  };
  readonly checks: readonly Check[];
  readonly environmentProbes: readonly EnvironmentResult[];
  // Only what passed its probe on this host.
  readonly supportMatrix: {
    readonly launchers: readonly LauncherName[];
    readonly clients: readonly string[];
  };
  // Configured test commands whose program is not on PATH outside the checkout; informational only.
  readonly missingCommandTools: readonly CommandToolFinding[];
  // What the operator must do; Temrax changes no host or distribution setting.
  readonly operatorSteps: readonly string[];
  // The router job record of the profile probes that ran, or null when none ran or it could not be
  // written; the observer collects it like a job's (`temrax observe --router-job-records`).
  readonly jobRecord: string | null;
}

const PROBE_MS = 60_000;
// The Claude CLI's own spending stop for one probe answer, on either billing: a request to the
// client, not a verified maximum charge.
const PROBE_BUDGET_USD = 1;
const LINUX_PATH = '/usr/local/bin:/usr/bin:/bin';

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

// The blocked check for an execution error: a helper failure by its class (the job never ran), an
// unconfirmed end as its own reason; either keeps the helper's cause in the detail.
function failedCheck(
  id: string,
  error: unknown,
  failed: string,
  detail: Record<string, unknown> = {},
): Check {
  if (error instanceof HelperFailure)
    return check(id, 'blocked', error.record.outcome, {
      ...detail,
      helper: shownFailure(error.record),
    });
  if (error instanceof UnconfirmedEnd)
    return check(
      id,
      'blocked',
      'end_unconfirmed',
      error.helper === null ? detail : { ...detail, helper: shownFailure(error.helper) },
    );
  return check(id, 'blocked', failed, detail);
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
    return failedCheck(id, error, failed, detail);
  }
}

// What the operator reads for a failed helper; Temrax never changes an application-control setting.
function helperStep(failure: HelperFailureRecord, host?: ClientHost): string {
  const { cause } = failure;
  const reported =
    cause.code !== null
      ? `Node reported ${cause.code}`
      : cause.status !== null
        ? `it exited with ${cause.status}`
        : cause.signal !== null
          ? `it was stopped by ${cause.signal}`
          : 'it gave no usable answer';
  // A rename that Windows refused for the whole wait, of a new helper version or of a job's
  // reservation: the detail names the cause and the folder after the refusal's own word.
  const held =
    /^(?:helper-publish-failed|reservation-held): a(nother program, probably a virus scanner, holds the new files in .+); start again$/u.exec(
      cause.detail ?? '',
    );
  if (held) return `A${held[1]}. Start the command again. No process was started.`;
  const unmade = folderRefusal(failure);
  if (unmade) return `${unmade} No process was started.`;
  if (cause.call === 'owner-check') {
    const detail = cause.detail ?? '';
    if (/Windows Script Host access is disabled/iu.test(detail))
      return 'Windows Script Host is turned off on this computer. Temrax needs cscript.exe to run check-storage.js during setup. Ask your administrator whether this check is allowed. No process was started.';
    const shared =
      /^network drive: (.+)$/u.exec(detail)?.[1] ?? /: (\\\\[^\\?:]+\\.+)$/u.exec(detail)?.[1];
    if (shared)
      return (
        shared +
        ' lies on a network drive. Temrax needs local work folders. Ask your administrator for a home folder on a local disk. No process was started.'
      );
    return `Check write access by other accounts on the work folder or helper store. Explicit write grants can remain after inheritance is disabled. Check the folder's access list and ownership before retrying. The check refused ${cause.detail ?? 'a folder'}. No process was started.`;
  }
  if (cause.call === 'provision') {
    switch (cause.detail) {
      case 'macos-desktop-required':
        return 'Sign in to a macOS desktop session for this user. A headless or SSH-only session cannot start supervised work.';
      case 'macos-coalition-unavailable':
        if (host?.platform === 'darwin') return macAdvice(host, 'helper');
        return 'The macOS kernel did not confirm process coalition membership and counts. Supervised work cannot start on this host.';
      case 'macos-keeper-quarantined':
        return 'macOS marked the installed keeper for first-launch checks. Temrax left the quarantine intact and did not start a job.';
      case 'macos-keeper-changed':
      case 'macos-keeper-missing':
        return 'Reinstall Temrax with optional dependencies. The signed macOS keeper for this architecture is missing or differs from its pinned digest.';
    }
  }
  // The Windows keeper's pinned runtime comes with the platform package; a checkout installs it once.
  if (cause.call === 'provision' && cause.detail === 'helper-runtime-missing')
    return 'The pinned Python runtime of the Windows keeper is not installed (platform package @temrax/keeper-win32-x64). In a checkout of Temrax, run `node scripts/keeper-runtime.ts install` once. No process was started.';
  if (cause.call === 'provision' && cause.detail === 'helper-runtime-changed')
    return 'The Python runtime or keeper.py of the platform package @temrax/keeper-win32-x64 differs from the pins of this Temrax. In a checkout, remove packages/keeper-win32-x64/runtime and run `node scripts/keeper-runtime.ts install`; otherwise reinstall Temrax. No process was started.';
  const policyHint =
    cause.code === 'UNKNOWN' && /\.exe$/iu.test(cause.executable ?? '')
      ? ' An application control policy such as AppLocker or a virus scanner may have blocked the program. Ask your administrator to check the policy. For TEMRAX_HELPER_STORE use a local folder where your account has full control and the program is allowed to run.'
      : '';
  return failure.outcome === 'policy_blocked'
    ? `The operating system's application-control policy ${failure.policy!.policyName} refused the supervisor's helper ${cause.executable} (${failure.policy!.log}, record ${failure.policy!.record}). Supervised work cannot start on this host while the policy refuses it; Temrax changes no protection setting.`
    : `The supervisor's helper ${cause.executable} failed at ${cause.call}: ${reported}${cause.detail === null ? '' : ` (${cause.detail})`}. Supervised work cannot start until it runs; no process was started.${policyHint}`;
}

// Keep elevation as report context. An ownership refusal alone cannot establish its cause.
export function helperDiagnosis(
  failures: readonly HelperFailureRecord[],
  elevation: ReturnType<typeof processElevation>,
  host?: ClientHost,
) {
  return { elevation, steps: failures.map((failure) => helperStep(failure, host)) };
}

export function workFolderStep(host: ClientHost, error: unknown, root: string): string {
  if (isSandboxPlatform(host.platform) && deniedAccess(error)) return macAdvice(host, 'write');
  if (error instanceof HelperFailure) return helperStep(error.record, host);
  if (
    host.platform === 'win32' &&
    process.arch !== 'x64' &&
    ((error instanceof Error && error.message === 'unsupported-windows-slot') ||
      (error instanceof CliRefusal && error.code === 'identity_unavailable'))
  )
    return windowsRuntimeAdvice();
  if (
    error instanceof Error &&
    ['redirected-work-folder', 'redirected-slot'].includes(error.message)
  )
    return `Check ${root} for a redirected folder or parent.`;
  return `Check ownership and write access by other accounts on ${root} and its parent.`;
}

// The build steps of the helper whose failure the helper store records.
const provisioningSteps = new Set(['compile', 'verify']);
const storeName = () => {
  try {
    return helperStore();
  } catch {
    return HELPER_STORE_VARIABLE;
  }
};

const administratorAdvice =
  'This terminal runs as administrator, so Windows gives new folders to the group Administrators. Open a normal terminal and try again there. If the project was cloned in a terminal opened as administrator, clone it again and keep this folder until your work is moved.';

// Only a slot in this probe's fresh directory qualifies. An existing store or state
// directory can fail the same check for unrelated ownership or write grants.
export function explainNewSlot(
  steps: string[],
  slot: string,
  failure: HelperFailureRecord | null,
  elevation: ReturnType<typeof processElevation>,
) {
  if (
    elevation === 'elevated' &&
    failure?.cause.call === 'owner-check' &&
    failure.cause.detail === 'not owned by the user alone, or writable by others: ' + slot &&
    !steps.includes(administratorAdvice)
  )
    steps.unshift(administratorAdvice);
}

/** Setup needs the real launcher, without running the optional reviewer and client probes. */
export async function checkLauncher(host: Host, steps: string[] = []) {
  let work: Work | undefined;
  try {
    work = disposableWork(host);
    const passed = await runTree(
      host.execution(work.slot('launcher')),
      host.node,
      work.folder,
      hostEnvironment(host),
    );
    if (!passed) work.retained = true;
    return passed;
  } catch (error) {
    if (work) work.retained = error instanceof UnconfirmedEnd;
    if (isSandboxPlatform(host.platform) && deniedAccess(error))
      throw new CliRefusal('launcher_failed', macAdvice(host, 'write'));
    if (
      host.platform === 'darwin' &&
      error instanceof HelperFailure &&
      error.record.cause.detail === 'macos-coalition-unavailable'
    )
      throw new CliRefusal('launcher_failed', macAdvice(host, 'helper'));
    if (work && host.platform === 'win32' && error instanceof HelperFailure)
      explainNewSlot(steps, work.slot('launcher'), error.record, processElevation());
    return false;
  } finally {
    if (work && !work.retained) rmSync(work.folder, { recursive: true, force: true });
  }
}

// The supervisor's native helper, run from the artifact the product uses: the current version in
// the user's helper store (provisioning builds it when the store has none), which answers its verbs
// and then supervises one job in a disposable job directory to a confirmed end. The
// application-control state is context, never the cause.
async function helperCheck(
  host: Host,
  work: Work,
  steps: string[],
  elevation: ReturnType<typeof processElevation>,
): Promise<Check> {
  const folder = work.slot('helper');
  const store = exerciseHelper();
  let job: { passed: boolean; failure: HelperFailureRecord | null; unconfirmed: boolean } = {
    passed: false,
    failure: null,
    unconfirmed: false,
  };
  if (store.failure === null && store.executable !== null)
    try {
      const result = await host.execution(folder)({
        executable: host.node,
        cwd: work.folder,
        args: ['-e', ''],
        env: hostEnvironment(host),
        input: '',
        deadline: Date.now() + PROBE_MS,
      });
      job = {
        passed: result.started && result.confirmedEnd && result.code === 0,
        failure: null,
        unconfirmed: false,
      };
    } catch (error) {
      job = {
        passed: false,
        failure:
          error instanceof HelperFailure
            ? error.record
            : error instanceof UnconfirmedEnd
              ? error.helper
              : null,
        unconfirmed: error instanceof UnconfirmedEnd,
      };
    }
  const jobRan = job.passed;
  const runs: (HelperExercise & { readonly place: string })[] = [
    {
      place: 'store',
      ...store,
      steps: jobRan ? [...store.steps, 'job'] : store.steps,
      failure: store.failure ?? job.failure,
    },
  ];
  const failures = runs.flatMap((run) => (run.failure === null ? [] : [run.failure]));
  const diagnosis = helperDiagnosis(failures, elevation, host);
  explainNewSlot(steps, folder, job.failure, elevation);
  steps.push(...diagnosis.steps);
  // A build that failed stays recorded in the helper store and is not repeated on its own. A
  // helper that comes ready with the installation keeps no record: the next command checks it
  // anew. Only the record of the version refused just now counts, not what else the store holds.
  if (store.failure !== null && provisioningSteps.has(store.failure.cause.call))
    steps.push(
      currentFailedBuild() !== null
        ? `A failed helper build is recorded in the helper store ${storeName()} as a folder named failed- followed by the version; Temrax does not build that version again by itself. Remove that folder once the cause is fixed to allow one new build.`
        : 'The check of the helper that comes with the installation failed. Nothing of it is recorded: once the cause is fixed, start the command again and the helper is checked anew.',
    );
  // The job through the helper did not end confirmed: that is its own reason, and the disposable
  // folder is kept like any unconfirmed check's.
  const reason = job.unconfirmed
    ? 'end_unconfirmed'
    : failures.some((failure) => failure.outcome === 'policy_blocked')
      ? 'policy_blocked'
      : failures.length > 0
        ? 'helper_start_failed'
        : store.executable !== null && !jobRan
          ? 'probe_failed'
          : null;
  return check('native.helper', reason === null ? 'passed' : 'blocked', reason, {
    artifacts: runs.map((run) => ({ ...run, failure: run.failure && shownFailure(run.failure) })),
    ...(host.platform === 'win32'
      ? { context: { ...policyContext(), elevation: diagnosis.elevation } }
      : {}),
  });
}

function hostEnvironment(host: Host): Record<string, string> {
  return host.platform === 'win32'
    ? { SystemRoot: host.environment.SystemRoot ?? host.environment.SYSTEMROOT ?? '' }
    : { PATH: LINUX_PATH };
}

// The launch probe checks the real keeper. The shell only checks WSL containment.
const WSL_ENVIRONMENT = [
  'r=/proc/sys/fs/binfmt_misc',
  '[ -r "$r/status" ] && echo "status=$(cat "$r/status")"',
  'for f in "$r"/*; do n=${f##*/}; case "$n" in status|register) continue;; esac; if [ "$(head -n 1 "$f" 2>/dev/null)" = enabled ] && grep -Eqi "^interpreter .*/init$|^magic 4d5a" "$f"; then echo "windows-registration=$n"; fi; done',
  '[ -n "$WSL_INTEROP" ] && echo "interop-variable=set"',
  'echo "kernel=$(uname -r)"',
].join('\n');

export interface WslEnvironment {
  readonly interopDisabled: boolean;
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
    wsl2: /wsl2/iu.test(value('kernel') ?? ''),
  };
}

interface Work {
  readonly folder: string;
  readonly checkouts: string;
  // A fresh disposable job directory for each check, so a check whose end stays unconfirmed
  // blocks no other.
  slot(name: string): string;
  // An empty disposable folder for a copy of a persistent job directory's records.
  snapshot(name: string): string;
  retained: boolean;
}

// The inspector of a persistent job directory ended without a confirmed end of its own.
const INSPECTION_UNCONFIRMED = 'inspection_unconfirmed';

// One disposable folder per run, private to the user, removed at the end unless a workload's end
// stayed unconfirmed (then it is kept and named, since removing it could race the workload).
function disposableWork(host: Host): Work {
  const folder = disposableFolder('temrax-doctor', host.home);
  const work = join(folder, 'work');
  const checkouts = join(work, 'checkouts');
  try {
    createPrivateFolder(work, host.platform, host.environment);
    mkdirSync(checkouts);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  }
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

// The probe-only path of `--claude-billing api`: the Claude probe runs once on API billing, with
// the key the CLI's credential source holds for the profile, and nothing follows it (`doctor` has
// no bound request). `key` is the value read once before any launch.
interface ClaudeApiProbe {
  readonly keyName: string;
  readonly key: string;
}

// The model profile `doctor` probes a client with; it names no key of its own.
const doctorProfile = (spec: ProfileProbeSpec, provider: string): ModelProfile => ({
  id: `doctor-${spec.client}`,
  provider,
  family: spec.client,
  model: spec.model,
  effort: spec.effort,
});

// Without `--claude-billing` the Claude probe runs on the subscription, as before. With `api` it
// needs `--probe-profiles` and a Claude model and effort, and the key: a missing key refuses here,
// before any launch, with the key's name only, as a job's missing key does.
function claudeApiProbe(
  host: Host,
  options: ParsedOptions,
  specs: readonly ProfileProbeSpec[],
  config: EffectiveConfig | null,
): ClaudeApiProbe | null {
  const billing = options.value('--claude-billing');
  if (billing === undefined) return null;
  if (billing !== 'api')
    throw new CliRefusal('invalid_option', 'option --claude-billing takes api');
  const spec = specs.find((entry) => entry.client === 'claude');
  if (!options.flag('--probe-profiles') || spec === undefined)
    throw new CliRefusal(
      'missing_option',
      '--claude-billing needs --probe-profiles and a Claude model and effort',
    );
  const effective = config ?? resolveConfig({});
  const keyName = credentialName(effective, doctorProfile(spec, 'anthropic'));
  let key: string | undefined;
  try {
    key =
      keyName === null
        ? undefined
        : cliCredentials({
            environment: host.environment,
            keyFile: placesOf(host.home).keyFile,
            names: configuredKeyNames(effective),
          }).read(keyName);
  } catch (error) {
    if (error instanceof RouterRefusal) throw new CliRefusal(error.code, error.message);
    throw error;
  }
  if (keyName === null || typeof key !== 'string' || key.trim() === '')
    throw new CliRefusal(
      'key_missing',
      `the API key ${keyName ?? 'of provider anthropic (no key name configured)'} for the Claude probe is missing; nothing was called and the probe does not run on the subscription`,
    );
  return { keyName, key };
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

// The configuration in `--config-dir` (an installation folder, as `route` reads one), or `null`
// without the option.
async function installationConfig(
  host: Host,
  options: ParsedOptions,
): Promise<EffectiveConfig | null> {
  const directory = options.value('--config-dir');
  if (directory === undefined) return null;
  try {
    return await loadConfig({
      source: { kind: 'installation', directory: hostPath(host, directory, '--config-dir') },
    });
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        error.code === 'source_unavailable'
          ? `Could not find temrax.config.json in --config-dir (${error.code}). Check the folder path, or omit --config-dir to use the repository base.`
          : `Could not load temrax.config.json from --config-dir (${error.code}). Check the file syntax and settings, or omit --config-dir to use the repository base.`,
        error.issue,
      );
    throw error;
  }
}

// Project configuration is read safely for informational findings; never crashes or blocks doctor.
function readProjectConfig(directory: string): EffectiveConfig | ConfigRefusal | null {
  try {
    const file = join(directory, 'temrax.config.json');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return null;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (stat.dev !== current.dev || stat.ino !== current.ino || current.nlink !== 1) return null;
      return resolveConfig({ project: readFileSync(fd, 'utf8') });
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error instanceof ConfigRefusal) return error;
    return null;
  }
}

// Informational only. Never spawns a configured tool or adds a failed check.
export function toolFindings(
  host: Pick<Host, 'platform' | 'environment'>,
  stack: StackConfig | undefined,
  projectDir: string,
): { missing: CommandToolFinding[]; hints: string[] } {
  const commands = stack ? commandsOf(stack) : [];
  const lookup = createInitPythonLookup(host, projectDir);
  const hints = new Set<string>();
  if (stack?.adapter === 'python' && host.environment['CONDA_PREFIX']) {
    const checked = lookup.resolve('python', '.', true);
    if (checked.outcome === 'refused' && checked.error instanceof CliRefusal)
      hints.add(checked.error.message);
  }
  const pathValue = stepEnvironment(host.platform, host.environment)?.['PATH'];
  const missing: CommandToolFinding[] = [];
  for (const command of commands) {
    if (command.tool.startsWith('./')) continue;
    const python = pythonToolKind(host.platform, command.tool);
    if (python) {
      const checked = lookup.resolve(python, command.cwd ?? '.', runsPytest(command.args));
      if (checked.outcome === 'resolved' && checked.environment) continue;
      if (checked.outcome === 'refused' && checked.error instanceof CliRefusal) {
        hints.add(checked.error.message);
        continue;
      }
    }
    if (programOnPath(host.platform, pathValue, command.tool, projectDir) === null)
      missing.push({ command: command.name, tool: command.tool });
  }
  return { missing, hints: [...hints] };
}

// Project instructions are an observation. They never change the exit code.
function readProcedure(platform: NodeJS.Platform, directory: string): DoctorReport['procedure'] {
  try {
    const file = join(directory, instructionFile(platform, directory, 'AGENTS.md'));
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (!stat.isFile() || stat.nlink !== 1) return 'unreadable';
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (stat.dev !== current.dev || stat.ino !== current.ino || current.nlink !== 1)
        return 'unreadable';
      return procedureState(readFileSync(fd, 'utf8'));
    } finally {
      closeSync(fd);
    }
  } catch {
    return 'unreadable';
  }
}

// Doctor reports what is missing on this host, so a missing Git is no reason to stop here.
async function originElsewhere(host: Host, options: ParsedOptions) {
  try {
    return await otherOrigin(process.cwd(), gitExecutable(host, options));
  } catch (error) {
    if (error instanceof CliRefusal) return null;
    throw error;
  }
}

// Runs every check `doctor` knows on this host and writes one JSON report.
export async function doctor(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, DOCTOR_OPTIONS);
  const ci = ciChoice(options);
  const settings = clientSettings(host, options);
  const specs = profileSpecs(options, settings);
  const probeProfiles = options.flag('--probe-profiles');
  if (probeProfiles && specs.length === 0)
    throw new CliRefusal(
      'missing_option',
      '--probe-profiles needs at least one client model and effort, for example: temrax doctor --probe-profiles --claude-model <model> --claude-effort medium.',
    );
  const verifyRequest = verifyDoctorRequest(host, options);
  const vcsRequest = vcsDoctorRequest(host, options);
  const installed = await installationConfig(host, options);
  const base = verifyRequest === null ? undefined : await configurationCheck(verifyRequest);
  const configurations = [installed, base?.read?.config].filter((config) => config != null);
  const places = placesOf(host.home);
  const selection = ciCheck(ci, configurations);
  const checks: Check[] = [selection];
  const steps: string[] = [];
  // Refuse an incompatible choice before any launcher, credential lookup or profile probe.
  if (selection.status === 'blocked')
    return finish(await doctorOutcome(checks, []), { launchers: [], clients: [] }, null);
  const claudeApi = claudeApiProbe(host, options, specs, installed);
  // The mark is read once, before any probe: a subscription probe runs only where it allows.
  const personal = inspectPersonalHost(personalHostPlace(host));
  const env = hostEnvironment(host);
  let work: Work;
  try {
    work = disposableWork(host);
  } catch (error) {
    checks.push(failedCheck('native.helper', error, 'work_folder_unavailable'));
    checks.push(check('native.launcher', 'not_run', 'work_folder_unavailable'));
    const root = join(places.state, 'tmp');
    steps.push(workFolderStep(host, error, root));
    return finish(
      await doctorOutcome(checks, configurations),
      { launchers: [], clients: [] },
      null,
    );
  }
  try {
    // The supervisor's helper, then the native launcher through it.
    const elevation = host.platform === 'win32' ? processElevation() : 'unknown';
    checks.push(await helperCheck(host, work, steps, elevation));
    const native = (name: string) => host.execution(work.slot(name));
    const nativeCheck = await probe(
      'native.launcher',
      () => runTree(native('launcher'), host.node, work.folder, env),
      'probe_failed',
    );
    checks.push(nativeCheck);
    const failure = nativeCheck.detail.helper as HelperFailureRecord | undefined;
    if (failure?.cause.call === 'owner-check') {
      explainNewSlot(steps, work.slot('launcher'), failure, elevation);
      const step = helperStep(failure);
      if (!steps.includes(step)) steps.push(step);
    } else if (
      failure?.cause.call === 'reserve' &&
      failure.cause.detail?.startsWith('reservation-held:')
    ) {
      const step = helperStep(failure);
      if (!steps.includes(step)) steps.push(step);
    }
    const nativePassed = nativeCheck.status === 'passed';

    const gitPath = gitToCheck(host, options);
    if (gitPath === null) {
      checks.push(check('git', 'blocked', 'git_not_found'));
      steps.push(gitNotFound(host.platform));
    } else
      checks.push(
        nativePassed
          ? gitVersionCheck(
              await versionCheck('git', native('git'), gitPath, work.folder, env),
              gitPath,
              steps,
            )
          : check('git', 'not_run', 'launcher_unqualified'),
      );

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

    // Jobs left unconfirmed in the CLI's persistent job directories of the supervisor.
    for (const [id, jobDirectory] of [
      ['jobs.git', places.gitJobDirectory],
      ['jobs.native', places.nativeJobDirectory],
    ] as const)
      checks.push(
        jobsCheck(id, nativeJobReport(jobDirectory, host, work.snapshot(id)), steps, host.platform),
      );
    checks.push(verifyJobsCheck(host, places.state, work, steps));
    if (settings.wsl !== undefined) {
      if (!wslPassed) checks.push(check('jobs.wsl', 'not_run', 'launcher_unqualified'));
      else {
        const inspected = await wslJobReport(
          linux('jobs'),
          settings.wsl,
          posix.join(linuxWork!, 'snapshot'),
        );
        checks.push(
          inspected === 'unconfirmed'
            ? check('jobs.wsl', 'blocked', INSPECTION_UNCONFIRMED)
            : jobsCheck('jobs.wsl', inspected, steps, 'linux'),
        );
      }
    }

    // The slot state of `temrax slot`, on every platform.
    checks.push(...(await slotStateChecks(places.state, steps)));

    // Verify state of a repository, when asked: configuration, adapter, runners, reuse grants.
    if (verifyRequest !== null) {
      const verified = await verifyChecks(host, verifyRequest, nativePassed, steps, base);
      checks.push(...verified.checks);
    }

    const other = vcsRequest === null ? null : await originElsewhere(host, options);
    // A standalone settings check also works outside a checkout. A supplied
    // verification target or an enclosing worktree must still resolve its own pin.
    let githubHost: string | undefined;
    if (vcsRequest && 'gh' in vcsRequest) {
      const repository = checkoutRoot(process.cwd());
      const target =
        verifyRequest?.candidate ??
        (repository && { repository, git: gitExecutable(host, options) });
      if (target) {
        // For the same project on another server, platformChecks reports host_unsupported
        // locally. An Enterprise pin still requires a single matching origin.
        const elsewhere = other?.path.toLowerCase() === vcsRequest.repository.toLowerCase();
        githubHost = (await githubSite(target, elsewhere ? 'checkout' : 'api')).host;
      }
    }
    checks.push(...(await platformChecks(host, vcsRequest, configurations, other, githubHost)));

    // The personal-host mark, then the read-profile probe of each client, under its launcher, in
    // disposable folders. A probe on the subscription of a provider the mark does not cover is not
    // run: it would be a subscription call on a host that is not personal.
    checks.push(personalHostCheck(personal, steps));
    const allowance = personal.state === 'marked' ? personal.allowance : null;
    // The project's data release, where a configuration is given (`--config-dir`): a provider it
    // does not release for review gets no probe (REQ-SEC-003). Without a configuration there is no
    // project, and a probe carries only its own invented files.
    const releasing = probeProfiles ? installed : null;
    const clients: string[] = [];
    // The probes that ran, for the job record: one entry each, also for a probe that threw.
    const probeEntries: JobProbeEntry[] = [];
    let keyFileLeftOut = false;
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
      // The checks that failed, the class of a failed probe, the client's diagnostic in closed
      // values and its own tool trace, when it reports one, go into the check's detail, so a
      // blocked probe says why.
      const api = spec.client === 'claude' ? claudeApi : null;
      const provider = spec.client === 'claude' ? 'anthropic' : 'openai';
      const released =
        releasing === null
          ? null
          : releaseFor(providerDataOf(releasing.security), provider, 'review');
      if (released !== null && !released.released) {
        checks.push(
          check(id, 'blocked', released.refusal, {
            model: spec.model,
            effort: spec.effort,
            provider,
          }),
        );
        steps.push(
          `The ${spec.client} probe was not run: the data release of the configuration in --config-dir ${released.refusal === 'provider_data_missing' ? 'is missing (security.providerData, configuration version 6)' : `does not release review requests to provider ${provider}`}.`,
        );
        continue;
      }
      if (api === null && !coversSubscription(allowance, provider)) {
        checks.push(
          check(id, 'blocked', 'subscription_not_personal', {
            model: spec.model,
            effort: spec.effort,
            billing: 'subscription',
            provider,
          }),
        );
        steps.push(
          `The ${spec.client} probe runs on the subscription of ${provider}, which this host does not allow (${personal.state === 'ci' ? 'a CI run' : 'no personal-host mark covers it'}). On a personal machine outside CI run temrax host mark-personal --subscription <provider ids>; a server uses the API route only.`,
        );
        continue;
      }
      const detail: Record<string, unknown> = {
        model: spec.model,
        effort: spec.effort,
        billing: api === null ? 'subscription' : 'api',
      };
      const identity = {
        channel: spec.client === 'claude' ? 'claude-cli' : 'codex-cli',
        billing: api === null ? ('subscription' as const) : ('api' as const),
        provider,
        profile: `doctor-${spec.client}`,
        model: spec.model,
        effort: spec.effort,
      };
      const result = await probe(
        id,
        async () => {
          let answer: Awaited<ReturnType<typeof profileProbeOnHost>>;
          try {
            answer = await profileProbeOnHost(
              host,
              work,
              settings,
              spec,
              launcher,
              linuxWork,
              api,
              allowance,
            );
          } catch (error) {
            probeEntries.push({
              ...identity,
              passed: false,
              failed: ['attempt'],
              trace: null,
              outcome: null,
              diagnostic: null,
              call: thrownCall(error),
            });
            throw error;
          }
          const { outcome, parts } = answer;
          probeEntries.push({ ...identity, ...outcome });
          keyFileLeftOut ||= answer.keyFileLeftOut;
          detail.failed = outcome.failed;
          detail.outcome = outcome.outcome;
          detail.diagnostic = outcome.diagnostic;
          if (outcome.trace !== null) detail.trace = outcome.trace;
          // A passed probe of the Codex CLI qualifies the `strict` confinement for its key; a
          // failed one forgets any pass of that key, so `route` probes again.
          if (parts !== null) {
            const key = qualificationKey(parts);
            if (!outcome.passed) {
              await forgetQualification(places.qualifications, key);
              detail.forgotten = key;
            } else
              try {
                detail.qualification = await writeQualification(
                  places.qualifications,
                  parts,
                  Date.now(),
                );
              } catch {
                detail.qualification = null;
              }
          }
          return outcome.passed;
        },
        'probe_failed',
        detail,
      );
      checks.push(result);
      if (result.status === 'passed') clients.push(`${spec.client}-cli@${launcher}`);
    }

    // The remembered qualifications of the `strict` confinement, as `route` would judge them now:
    // with the maximum age of the configuration in `--config-dir`, else the default, and the
    // builder of this version of Temrax.
    const maxAgeDays =
      installed?.router.qualificationMaxAgeDays ?? routerReadDefaults.qualificationMaxAgeDays;
    const entries = await listQualifications(
      places.qualifications,
      Date.now(),
      maxAgeDays,
      qualificationBuilder(),
    );
    checks.push(
      check('qualifications.codex', 'passed', null, {
        maxAgeDays,
        entries,
      }),
    );
    // The role lists of that configuration whose entries the family policy always skips.
    if (installed !== null) checks.push(roleListCheck('review.roles', installed, steps));

    // A disposable check whose end stayed unconfirmed keeps every disposable folder of the run.
    work.retained = checks.some(
      (entry) =>
        // The jobs of a verification and of the CLI do not lie in the disposable folders.
        (!/^(?:jobs|verify)\./u.test(entry.id) && entry.reason === 'end_unconfirmed') ||
        entry.reason === INSPECTION_UNCONFIRMED,
    );
    if (linuxWork !== null && !work.retained) {
      const removed = await host.wslShell(
        settings.wsl!,
        wslWorkScript(posix.basename(linuxWork), 'remove'),
      );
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
    const outcome = await doctorOutcome(checks, configurations);
    const jobRecordFile =
      probeEntries.length === 0
        ? null
        : writeDoctorJobRecord(places.state, probeEntries, keyFileLeftOut);
    return finish(outcome, { launchers, clients }, jobRecordFile);
  } finally {
    if (!work.retained) rmSync(work.folder, { recursive: true, force: true });
  }

  function finish(
    { exit, environmentProbes }: Awaited<ReturnType<typeof doctorOutcome>>,
    supportMatrix: DoctorReport['supportMatrix'],
    jobRecord: string | null,
  ): ExitCode {
    const configDir = options.value('--config-dir');
    const projectDir =
      verifyRequest?.candidate.repository ??
      (configDir ? hostPath(host, configDir, '--config-dir') : process.cwd());
    const projectConfig = verifyRequest
      ? (base?.read?.config ?? null)
      : (installed ?? readProjectConfig(projectDir));
    const issue = projectConfig instanceof ConfigRefusal ? projectConfig.issue : undefined;
    const { missing: missingCommandTools, hints } = toolFindings(
      host,
      projectConfig && !(projectConfig instanceof ConfigRefusal)
        ? evidenceSettings(projectConfig).stack
        : undefined,
      projectDir,
    );
    const rateLimited = checks.find(
      (entry) =>
        (entry.id === VCS_SETTINGS_CHECK || entry.id === TEAM_CHECK) &&
        entry.reason === 'rate_limited',
    );
    const rateLimitStep =
      rateLimited === undefined
        ? []
        : [
            cures.rateLimited(
              typeof rateLimited.detail['retryAfter'] === 'string'
                ? rateLimited.detail['retryAfter']
                : undefined,
            ),
          ];
    const proxyAuth = checks.find(
      (entry) => entry.id === VCS_SETTINGS_CHECK && entry.reason === 'proxy_auth_required',
    );
    const proxyAuthStep =
      proxyAuth === undefined
        ? []
        : [
            'Cannot reach GitHub over the network because the network proxy requires authentication (HTTP 407). Configure proxy credentials for the GitHub CLI (for example HTTPS_PROXY) and try again.',
          ];
    const procedure = readProcedure(host.platform, projectDir);
    const earlierTexts = earlierProjectTextsNotice(projectDir, procedure);
    const operatorSteps = [
      ...steps,
      ...(issue ? [issue.message] : []),
      ...rateLimitStep,
      ...proxyAuthStep,
      ...hints,
      ...missingCommandTools.map(
        ({ command, tool }) =>
          `Test command "${command}" in temrax.config.json needs "${tool}", which was not found on PATH outside the checkout. Install "${tool}" and make sure that PATH names its folder.`,
      ),
      ...(earlierTexts ? [earlierTexts] : []),
    ];
    const report: DoctorReport = {
      command: 'doctor',
      ...issue,
      procedure,
      exit,
      host: { platform: host.platform, arch: process.arch, node: process.version },
      places: {
        keyFile: places.keyFile,
        keyFilePresent: existsSync(places.keyFile),
        state: places.state,
      },
      checks,
      environmentProbes,
      supportMatrix,
      missingCommandTools,
      operatorSteps,
      recording: recordingOf(host.home),
      jobRecord,
    };
    host.write(JSON.stringify(report));
    return exit;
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
    if (error instanceof UnconfirmedEnd || error instanceof HelperFailure)
      return failedCheck(id, error, 'version_observation_failed');
  }
  return version === null
    ? check(id, 'blocked', 'version_observation_failed', { executable })
    : check(id, 'passed', null, { executable, version });
}

/** The Git the other commands would take: the given one, or the one at its usual place if any. */
function gitToCheck(host: Host, options: ParsedOptions): string | null {
  try {
    return gitExecutable(host, options);
  } catch (error) {
    if (options.value('--git') === undefined) return null;
    throw error;
  }
}

/** The same check, blocked when no delivery can land with the version it observed. */
function gitVersionCheck(observed: Check, git: string, steps: string[]): Check {
  const advice = gitAdvice(String(observed.detail['version'] ?? ''), git);
  if (advice === null) return observed;
  steps.push(advice.text);
  return advice.blocks ? { ...observed, status: 'blocked', reason: 'git_too_old' } : observed;
}

function nativeJobReport(jobDirectory: string, host: Host, snapshot: string): JobDirectoryReport {
  try {
    return inspectJobDirectory(jobDirectory, host.platform, snapshot);
  } catch {
    return {
      jobDirectory,
      generation: null,
      state: 'unconfirmed',
      reason: 'record-unreadable',
      root: null,
    };
  }
}

// The report of the WSL job directory, or `unconfirmed` when the inspector's own end was not
// confirmed.
async function wslJobReport(
  execution: Execution,
  wsl: NonNullable<ClientSettings['wsl']>,
  snapshot: string,
): Promise<JobDirectoryReport | 'unconfirmed'> {
  const unreadable: JobDirectoryReport = {
    jobDirectory: wsl.slot,
    generation: null,
    state: 'unconfirmed',
    reason: 'record-unreadable',
    root: null,
  };
  try {
    const result = await execution({
      executable: wsl.node,
      cwd: '/',
      args: ['-e', WSL_JOB_INSPECTOR, wsl.bridge, wsl.slot, snapshot],
      env: { PATH: LINUX_PATH },
      input: '',
      deadline: Date.now() + PROBE_MS,
    });
    if (!result.confirmedEnd || result.code !== 0) return unreadable;
    return parseJobDirectoryReport(result.stdout) ?? unreadable;
  } catch (error) {
    if (error instanceof UnconfirmedEnd) return 'unconfirmed';
    return unreadable;
  }
}

export interface EndUnconfirmedOptions {
  readonly advice?: VerifyUnconfirmedAdvice;
  readonly sharedSlot?: boolean;
}

export function endUnconfirmedStep(
  id: string,
  report: JobDirectoryReport,
  platform: NodeJS.Platform,
  options?: EndUnconfirmedOptions,
): string {
  const since = report.since ? ` (since ${report.since})` : '';
  const generation =
    report.generation === null ? 'the latest job' : `generation ${report.generation}`;
  if (report.reason === 'artifact-unavailable')
    return `Cannot confirm the end of ${generation} in ${report.jobDirectory}${since}: its recorded helper is missing or unavailable (${report.reason}). If you know which Temrax version ran that job, install that version again and run temrax doctor. Otherwise restart the computer so no process of that job can still run, then move ${report.jobDirectory} aside (do not delete it) and retry.`;
  if (
    report.generation === null ||
    report.reason === 'record-unreadable' ||
    options?.advice === 'unreadable'
  )
    return `Cannot read the job records in ${report.jobDirectory}${since} (${report.reason}). Check the folder's ownership and write access under the account that created it, then run temrax doctor again. If access is correct and the records still cannot be read, restart the computer so no process of that job can still run, then move ${report.jobDirectory} aside (do not delete it) and retry.`;
  const restartable =
    options?.advice !== undefined
      ? options.advice === 'restart'
      : isRebootClearableVerifyReason(report.reason, platform);
  if (id === 'jobs.verify' && restartable)
    return `The job of ${generation} in the job directory ${report.jobDirectory}${since} has no confirmed end (${report.reason}). Leave the folder as it is, restart the computer, then run temrax doctor again.`;
  if (id === 'jobs.verify') {
    const sharedSlot = options?.sharedSlot ?? basename(report.jobDirectory).startsWith('step-');
    if (sharedSlot)
      return `The job of ${generation} in the job directory ${report.jobDirectory}${since} has no confirmed end (${report.reason}). Leave the folder as it is; it belongs to a shared verification slot, so deliveries in other checkouts using the same slot pool can time out with deadline_passed until its helper and folder permissions work again, then run temrax doctor.`;
    return `The job of ${generation} in the job directory ${report.jobDirectory}${since} has no confirmed end (${report.reason}). Leave the folder as it is; it belongs only to its own checkout and does not hold a shared slot, so deliveries in other checkouts are not blocked by it.`;
  }
  return `The job of ${generation} in the job directory ${report.jobDirectory}${since} has no confirmed end (${report.reason}). Leave the folder as it is and check that its helper and folder permissions work under this account, then run temrax doctor again.`;
}

function jobsCheck(
  id: string,
  report: JobDirectoryReport,
  steps: string[],
  platform: NodeJS.Platform,
  options?: EndUnconfirmedOptions,
): Check {
  const verdict = jobDirectoryVerdict(report);
  const detail = { ...report };
  const since = report.since ? ` (since ${report.since})` : '';
  const generation =
    report.generation === null ? 'the latest job' : `generation ${report.generation}`;
  if (verdict.reason === 'job_active')
    steps.push(
      `The job of ${generation} in the job directory ${report.jobDirectory}${since} is still active (${report.state}${report.root ? `, pid ${report.root.pid}` : ''}). Wait for it to finish, or use a separate Temrax state directory, then retry.`,
    );
  if (verdict.reason === 'unconfirmed_after_keeper_loss')
    steps.push(
      `Cannot confirm the end of ${generation} in ${report.jobDirectory}${since}: its keeper was lost (keeper-lost). Temrax never releases or replaces it. ${platform === 'win32' ? 'Restart the computer' : 'Restart the computer (or for a WSL job directory run wsl --shutdown)'} so no process of that job can still run, then move ${report.jobDirectory} aside (do not delete it) and retry.`,
    );
  if (verdict.reason === 'end_unconfirmed')
    steps.push(endUnconfirmedStep(id, report, platform, options));
  return check(id, verdict.status, verdict.reason, detail);
}

// The job directories of verifications, one folder for each (`checkout-owner.ts`). A job that still
// works concerns no other checkout. One without a confirmed end blocks its checkout and is named,
// unless its processes are provably gone (computer restarted since, or recorded processes ended
// with no possible remaining descendants), in which case it is reported as information and passes.
function verifyJobsCheck(host: Host, stateRoot: string, work: Work, steps: string[]): Check {
  const reports = verifyJobDirectories(verifyPlaces(stateRoot).jobRoot)
    .map(({ jobDirectory, records }, index) => ({
      report: {
        ...nativeJobReport(records, host, work.snapshot(`jobs.verify-${index}`)),
        jobDirectory,
      },
      records,
    }))
    // A verification that ended meanwhile removed its folder.
    .filter(({ report: { jobDirectory } }) => existsSync(jobDirectory));
  const left = reports.filter(({ report }) => {
    const { status, reason } = jobDirectoryVerdict(report);
    // One that starts at this moment is at its work, too.
    const starting = report.state === 'unconfirmed' && report.reason === 'starting';
    return status === 'blocked' && reason !== 'job_active' && !starting;
  });
  let probes: StaleJobProbes | undefined;
  const blocking: { readonly report: JobDirectoryReport; readonly records: string }[] = [];
  const stale: { readonly report: JobDirectoryReport; readonly proof: StaleJobProof }[] = [];
  for (const { report, records } of left) {
    probes ??= defaultStaleJobProbes(host.platform, identityProbe());
    const proof = staleVerifyJobProof(
      { jobDirectory: report.jobDirectory, records, report, platform: host.platform },
      probes,
    );
    if (proof !== null) stale.push({ report, proof });
    else blocking.push({ report, records });
  }
  const staleDetail =
    stale.length === 0
      ? {}
      : {
          staleJobDirectories: stale.map(({ report, proof }) => ({
            jobDirectory: report.jobDirectory,
            generation: report.generation,
            reason: report.reason,
            since: report.since ?? null,
            proof,
          })),
        };
  for (const { report, proof } of stale) steps.push(staleVerifyJobStep(report, proof));
  const [first] = blocking.map(({ report, records }) =>
    jobsCheck('jobs.verify', report, steps, host.platform, {
      advice: verifyUnconfirmedAdvice(
        { jobDirectory: report.jobDirectory, records, report, platform: host.platform },
        probes!,
      ),
      sharedSlot:
        records !== report.jobDirectory || basename(report.jobDirectory).startsWith('step-'),
    }),
  );
  if (first !== undefined)
    return {
      ...first,
      detail: {
        ...first.detail,
        jobDirectories: blocking.map(({ report: { jobDirectory } }) => jobDirectory),
        ...staleDetail,
      },
    };
  return check('jobs.verify', 'passed', null, {
    jobDirectories: reports.length,
    ...staleDetail,
  });
}

// How long `doctor` waits for the state lock of a slot state location before it reports it busy.
const SLOT_LOCK_WAIT_MS = 5000;

type HolderState = 'living' | 'ended' | 'unknown';

// One check per slot state location below `<state>/execution` (a folder whose name is a state
// folder name), or one `slots` check when none exists. The record is read through the slots file
// backend (which takes the state lock for the read, as every reader does) and the schema's reader;
// whether a holder or a waiting contender lives is asked of the supervisor's identity probe, which
// runs the helper store's current version on Windows. Jobs are not inspected: on Windows inspection
// would end a job whose helper was lost; `temrax slot reap` decides them.
export async function slotStateChecks(stateRoot: string, steps: string[]): Promise<Check[]> {
  const folder = join(stateRoot, 'execution');
  // A state folder name is one lowercase name without a dot; the job directories beside it are not.
  const stateFolder = (name: string) => {
    try {
      slotStateLocation(stateRoot, name);
      return true;
    } catch {
      return false;
    }
  };
  // The folder and every entry with a state folder's name count; only a real folder is read, and
  // a file, a link or a junction under such a name is reported, never skipped.
  const unreadable = (id: string, location: string) => {
    steps.push(
      `The slot state location ${location} is no real folder (a file, a link or a junction); Temrax reads slot state only from real folders. Move it aside once no process uses it.`,
    );
    return check(id, 'blocked', 'state_unreadable', { location });
  };
  let listing: Dirent[];
  try {
    if (!lstatSync(folder).isDirectory()) return [unreadable('slots', folder)];
    listing = readdirSync(folder, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return [check('slots', 'passed', null, { locations: 0 })];
    return [unreadable('slots', folder)];
  }
  const entries = listing
    .filter((entry) => stateFolder(entry.name))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (entries.length === 0) return [check('slots', 'passed', null, { locations: 0 })];
  const identity = identityProbe();
  const checks: Check[] = [];
  for (const entry of entries) {
    const { name } = entry;
    const id = `slots.${name}`;
    const location = slotStateLocation(stateRoot, name);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      checks.push(unreadable(id, location));
      continue;
    }
    let text: string | null;
    try {
      text = await fileSlotBackend(location, identity, { lockWaitMs: SLOT_LOCK_WAIT_MS }).read();
    } catch (error) {
      const code = error instanceof SlotRefusal ? error.code : 'state_unreadable';
      const helper = error instanceof SlotRefusal ? error.helper : null;
      if (code === 'state_busy')
        steps.push(
          `The state lock of the slot state ${location} stayed taken. A lock file of a living process or one that names no process keeps it; find its owner before removing a lock file.`,
        );
      checks.push(
        check(id, 'blocked', code, helper === null ? { location } : { location, helper }),
      );
      continue;
    }
    if (text === null) {
      checks.push(check(id, 'passed', null, { location, revision: 0, holds: [], waiting: [] }));
      continue;
    }
    let state: SlotState;
    try {
      state = parseSlotState(text);
    } catch {
      steps.push(
        `The slot state ${location} cannot be read; Temrax never replaces it. Move the folder aside once no process uses it.`,
      );
      checks.push(check(id, 'blocked', 'state_unreadable', { location }));
      continue;
    }
    // Each answer with the helper failure behind it, when one caused an unknown answer.
    const ask = (holder: {
      readonly pid: number;
      readonly created: string;
    }): { holderState: HolderState; helper?: HelperFailureRecord } => {
      const before = identity.lastFailure?.() ?? null;
      const holderState = identity.state(holder);
      const after = holderState === 'unknown' ? (identity.lastFailure?.() ?? null) : null;
      return after !== null && after !== before ? { holderState, helper: after } : { holderState };
    };
    const holds = [
      ...state.load.map((hold) => ({ hold, entry: 'load' as const })),
      ...(state.window === null ? [] : [{ hold: state.window, entry: 'window' as const }]),
    ].map(({ hold, entry }) => ({
      acquisition: hold.acquisition,
      entry,
      label: hold.label,
      slots: entry === 'load' ? (hold as { slots: readonly number[] }).slots : [],
      ...ask(hold.holder),
      cancelRequested: hold.cancel !== null,
    }));
    const now = Date.now();
    const waiting = state.waiting.map((contender) => ({
      acquisition: contender.acquisition,
      label: contender.label,
      request: contender.request,
      ...ask(contender.holder),
      deadlinePassed: Date.parse(contender.deadline) <= now,
    }));
    const states = [...holds, ...waiting].map((entry) => entry.holderState);
    const reason = states.includes('ended')
      ? 'reap_needed'
      : states.includes('unknown')
        ? 'holder_unknown'
        : null;
    if (reason === 'reap_needed')
      steps.push(
        `A hold or waiting contender of the slot state ${location} belongs to an ended process. Run temrax slot reap --state-dir ${name}. A hold it keeps with run_unconfirmed or lease_unconfirmed needs temrax slot release --state-dir ${name} --operator after its processes or its resource were ended through the operating system.`,
      );
    if (reason === 'holder_unknown')
      steps.push(
        `The process of a hold or waiting contender of the slot state ${location} could not be identified; Temrax keeps it until the host answers.`,
      );
    checks.push(
      check(id, reason === null ? 'passed' : 'blocked', reason, {
        location,
        revision: state.revision,
        holds,
        waiting,
        reaped: state.reaped.length,
      }),
    );
  }
  return checks;
}

// The state of this host's personal-host mark. A marked, an unmarked and a CI host pass: each is a
// state an operator may choose. A record that is not read as a mark is blocked, with a step.
export function personalHostCheck(reading: PersonalHostReading, steps: string[]): Check {
  switch (reading.state) {
    case 'marked':
      return check('host.personal', 'passed', null, {
        state: 'marked',
        file: reading.file,
        subscription: reading.record.subscription,
        markedAt: reading.record.markedAt,
      });
    case 'missing':
      return check('host.personal', 'passed', null, { state: 'unmarked', file: reading.file });
    case 'ci':
      return check('host.personal', 'passed', null, { state: 'ci' });
    case 'refused':
      steps.push(
        `The personal-host mark${reading.file === null ? '' : ` at ${reading.file}`} is not read as a mark (${reading.reason}). On a personal machine run temrax host unmark, then temrax host mark-personal --subscription <provider ids>; a server carries no mark.`,
      );
      return check('host.personal', 'blocked', 'mark_refused', {
        state: 'refused',
        reason: reading.reason,
        file: reading.file,
      });
  }
}

// The job record of doctor's profile probes: a folder of its own below the CLI's state, with no
// result beside it (`result: null`). A record that cannot be written changes no check or exit.
function writeDoctorJobRecord(
  state: string,
  probes: readonly JobProbeEntry[],
  keyFileLeftOut: boolean,
): string | null {
  const job = randomUUID();
  const folder = join(state, 'job-records', `doctor-${job}`);
  try {
    mkdirSync(folder, { recursive: true });
  } catch {
    return null;
  }
  const file = join(folder, JOB_RECORD_FILE);
  const record = jobRecord({
    job,
    result: null,
    readConfinement: 'strict',
    probes,
    probeExceptions: [],
    deny: { leftOut: keyFileLeftOut ? ['key-file'] : [], missing: [] },
  });
  return writeJobRecord(file, record) ? file : null;
}

// The read-profile probe of one client: the same adapter `route` uses, on the subscription, in a
// disposable checkout root with disposable canaries, under a profile that denies the canary folder
// and the key file unless its own entry is missing (a client is handed deny rules on existing paths
// only, and a key file that is a link to a missing target is not left out: the adapter refuses it;
// the probe creates the canary folder before its attempt).
async function profileProbeOnHost(
  host: Host,
  work: Work,
  settings: ClientSettings,
  spec: ProfileProbeSpec,
  launcher: LauncherName,
  linuxWork: string | null,
  api: ClaudeApiProbe | null,
  personalHost: PersonalHostAllowance | null,
): Promise<{
  readonly outcome: ProbeResult;
  readonly parts: QualificationParts | null;
  readonly keyFileLeftOut: boolean;
}> {
  const config = resolveConfig({});
  const folders = probeFolders(join(work.folder, `probe-${spec.client}`));
  const keyFile = placesOf(host.home).keyFile;
  const keyFileLeftOut = await denyEntryMissing(keyFile, launcher);
  const profiles = readProfiles(config.security.readProfile, [
    folders.denied,
    ...(keyFileLeftOut ? [] : [keyFile]),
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
      billing: api === null ? 'subscription' : 'api',
      executable: settings.claude!,
      environment: cliBaseEnvironment(host.platform, host.environment),
      launch: binding.launch,
      maxBudgetUsd: PROBE_BUDGET_USD,
      personalHost,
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
      personalHost,
    });
  }
  // On API billing the probe gets the key read before any launch, under its name only: it reads
  // no key file or variable itself.
  const outcome = await probeAdapter(
    {
      adapters: [adapter],
      config,
      checkoutRoot: work.checkouts,
      resolvePath: async (_adapter, path, controls) => binding.resolvePath(path, controls),
      folders,
    },
    adapter,
    profiles,
    {
      profile: doctorProfile(spec, adapter.provider),
      credential: api === null ? null : new Secret(api.key),
      deadline: Date.now() + 10 * PROBE_MS,
    },
  );
  if (spec.client !== 'codex') return { outcome, parts: null, keyFileLeftOut };
  // The key of the qualification: the client's version and executable, through the same launcher.
  const parts = await codexQualificationParts(
    {
      executable: settings.codex!,
      launcher,
      distribution: launcher === 'wsl' ? settings.wsl!.distribution : null,
      platform: host.platform,
      run: (executable, args) =>
        binding.launch({
          executable,
          args,
          input: '',
          cwd: launcher === 'wsl' ? '/' : work.folder,
          env:
            launcher === 'wsl'
              ? linuxEnvironment(settings.wsl!.codexHome)
              : cliBaseEnvironment(host.platform, host.environment),
          deadline: Date.now() + PROBE_MS,
        }),
    },
    { model: spec.model, effort: spec.effort },
  );
  return { outcome, parts, keyFileLeftOut };
}

export interface WslQualification {
  readonly passed: boolean;
  // The disposable Linux folder of this run, removed by the caller.
  readonly linuxWork: string | null;
  readonly unconfirmed: boolean;
}

// WSL has its own home. Check the distribution's user and mode bits there before
// starting its bridge. Only a generated basename ever enters the shell script.
function wslWorkScript(name: string, action: 'create' | 'remove'): string {
  if (!/^temrax-doctor-[0-9a-f-]{36}$/u.test(name)) throw new Error('invalid-work-name');
  return [
    'set -eu',
    'PATH=/usr/bin:/bin',
    'unset CDPATH',
    'umask 077',
    'case "$HOME" in /*) ;; *) exit 1 ;; esac',
    'cd -P "$HOME"',
    'private() { [ "$(find . -maxdepth 0 -uid "$(id -u)" ! -perm /022 -print)" = . ]; }',
    'for dir in .temrax state tmp; do',
    ...(action === 'create' ? ['  mkdir -p "$dir"'] : []),
    '  [ ! -L "$dir" ] && [ -d "$dir" ] || exit 1',
    '  cd -P "$dir"',
    '  private',
    'done',
    ...(action === 'create'
      ? [`mkdir ${name}`, `cd -P ${name}`, 'private', 'pwd -P']
      : [`rm -rf -- ${name}`]),
    '',
  ].join('\n');
}

// Check the distribution before running a process tree through the bridge.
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
  if (reason !== null) return none;
  const name = `temrax-doctor-${randomUUID()}`;
  const work = await host.wslShell(wsl, wslWorkScript(name, 'create'));
  const linuxWork = work.stdout.replace(/\r?\n$/u, '');
  if (
    work.code !== 0 ||
    !posix.isAbsolute(linuxWork) ||
    /[\r\n\0]/u.test(linuxWork) ||
    posix.normalize(linuxWork) !== linuxWork ||
    !linuxWork.endsWith('/.temrax/state/tmp/' + name)
  ) {
    checks.push(check('wsl.launcher', 'blocked', 'work_folder_unavailable'));
    steps.push('Check ownership and write access to ~/.temrax/state/tmp in the WSL distribution.');
    return none;
  }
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
