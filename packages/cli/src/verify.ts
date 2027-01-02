// `temrax verify`: plan, approve and run a verification of a checkout through `@temrax/verify`, and
// the aggregate run of a window (REQ-CORE-005 verify part; the recheck and the marker operations are
// in `verify-marker.ts`). Operations and options are allow-lists; every rule comes from the
// base's configuration read from Git (claim 11), the stack adapter runs from this installation
// through the supervisor, and every step runs in a slot hold. Command-line arguments and the
// contract file are the external boundary; calls between Temrax modules are trusted.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { ghCommand } from '@temrax/core';
import { githubSite, singleUserOnly } from './github-site.ts';
import { checkoutOf } from '@temrax/core/project-files';
import { diagnoseMissingOrigin, missingOriginNextStep, originDefault } from './origin-default.ts';
import { temraxCommand } from './cli-name.ts';
import { githubAggregate } from './aggregate-github.ts';
import { actingAccount, isVcsAccount } from '@temrax/core/vcs';
import { approvalAccount, VCS_OPTIONS, vcsChoice, type VcsChoice } from './pull-vcs.ts';
import { ConfigRefusal, mergeGovernanceSettings, operationSettings } from '@temrax/core/config';
import { verifyExecutionSettings } from '@temrax/core/execution';
import { verifyWithSlots, withVerificationSlots } from './verify-slots.ts';
import { openSlots, slotJobRoot } from '@temrax/slots';
import { VerifyRecordRefusal, parseVerifyRecord } from '@temrax/schema/verify';
import type {
  ContractHead,
  PlanApproval,
  PlanApprovalV1,
  PlanScaffold,
} from '@temrax/schema/verify';
import { hostSupervisor, jobArtifact, policyContext } from '@temrax/supervisor/host';
import {
  aggregateHistory,
  approveFailures,
  proposeFailures,
  type FailureCheck,
  approvedAggregatePlan,
  approvalAccountAllowed,
  canonicalJson,
  checkGreenRecord,
  countCases,
  environmentProfileDigest,
  deliveryGreen,
  gitEnvironment,
  gitSettings,
  isWorkingTreeClean,
  localAggregateRefusal,
  localEvidenceStore,
  mandatoryGroups,
  readApproval,
  readGreenRecord,
  requiresAllCommands,
  mixedChangeGuard,
  planBinding,
  planScaffold,
  recordDigest,
  repositoryHead,
  resolveCommit,
  runTeamAggregate,
  runVerificationPart,
  type VerificationInput,
  storeApproval,
  storeFullSelection,
  treePaths,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type AggregateToken,
  type ApprovalStore,
  type CaseCount,
  type ExecutionHost,
  type GitRepository,
  type ToolCommand,
  type PredictedMerge,
  type Verification,
  baseConfiguration,
  mergeTree,
  storedConfirmations,
} from '@temrax/verify';
import { checkCi, ciChoice } from './ci.ts';
import { notedSlots, ownCheckout, runningStep } from './checkout-owner.ts';
import { verifyEnforcing } from './enforcing.ts';
import { watchCommands, type CommandWatch } from './commands/answer.ts';
import { commandProfile } from './commands/profile.ts';
import { commandsOf } from './commands/settings.ts';
import {
  baseCure,
  cures,
  passedOnSecond,
  redTestHint,
  runCure,
  staleBaseHint,
  untrackedCure,
  withLeftRunning,
} from './cures.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { reportArguments, verificationReports } from './verify-reports.ts';
import { partReportArguments } from './queue-parts.ts';
import { vitestFilesTracker } from './vitest-files.ts';
import { collectImages } from './commands/image-reports.ts';
import { imageStore } from './commands/image-state.ts';
import { jobSecurity } from './job-run.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { placesOf } from './places.ts';
import { pythonFolders, pythonPath } from './python-checkout.ts';
import {
  checkedPythonEnvironment,
  resolveOptionalPythonEnvironment,
  resolvePythonEnvironment,
  usesConda,
} from './python-env.ts';
import { gitCure, refusedBy } from './git-version.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { withSlotWaitNotice } from './slot-wait.ts';
import {
  greenCaseCounts,
  redSteps,
  retriedSteps,
  timeWasUp,
  unmatchedPytestCase,
  type VerifiedCases,
} from './red-steps.ts';
import { stackAdapterProgram } from './stacks.ts';
import {
  finishWindow,
  hostPseudonym,
  isMarkerOperation,
  journalFolder,
  knownFailingFolder,
  MARKER_OPERATIONS,
  startWindow,
  verifyMarker,
} from './verify-marker.ts';
import { CI_SHARD, CI_SHARD_OPTIONS, ciShard } from './verify-ci-shard.ts';
import { confirm } from './verify-confirm.ts';
import { verifyQueueRun } from './verify-queue-run.ts';
import { VERIFY_CHECK_OPTIONS, verifyCheck } from './verify-check.ts';
import {
  boundLaunchers,
  type BoundLaunchers,
  checkedBase,
  installedAdapter,
  countInventory,
  obligationsOf,
  planCandidate,
  PlanStopped,
  readBase,
  knownEnvironment,
  stepEnvironment,
  type PlannedChange,
  type Profile,
  type OwnedPlaces,
  type VerifyPlaces,
} from './verify-plan.ts';

const SHARED: OptionSpec = {
  '--repository': 'value',
  '--base': 'value',
  '--contract': 'value',
  '--git': 'value',
  '--node': 'value',
  '--python': 'value',
  '--playwright': 'value',
};

const APPROVING: OptionSpec = {
  ...SHARED,
  ...VCS_OPTIONS,
  '--approver-profile': 'value',
  '--evidence': 'list',
  '--exclude': 'list',
};

/** The read-only operation that answers whether a confirmation is stored. */
export const CONFIRMATION = 'confirmation';

/** A run attempt: a positive whole number. */
function attemptOf(value: string): number {
  if (!/^[1-9][0-9]{0,8}$/u.test(value))
    throw new CliRefusal('invalid_option', 'option --attempt takes a positive whole number');
  return Number(value);
}

/** Job V of the queue run (stage 1b, row M7.6a). */
export const QUEUE_RUN = 'queue-run';

/** The operations of `temrax verify` and the options each takes. */
export const VERIFY_OPERATIONS: Readonly<Record<string, OptionSpec>> = {
  plan: { ...SHARED, '--enforcing': 'list' },
  approve: { ...APPROVING, '--enforcing': 'list' },
  // The architect's confirmation of the merge predicted for a pull request's head (stage 1b).
  confirm: { ...APPROVING, '--head': 'value', '--enforcing': 'list' },
  // Whether such a confirmation is stored: the question for the gate launcher before the enqueue.
  [CONFIRMATION]: {
    '--repository': 'value',
    '--base': 'value',
    '--head': 'value',
    '--contract': 'value',
    '--git': 'value',
  },
  run: { ...SHARED, '--known-failing': 'value', '--approval': 'value', '--enforcing': 'list' },
  check: VERIFY_CHECK_OPTIONS,
  'aggregate-ci': {
    '--repository': 'value',
    '--approval': 'value',
    '--contract': 'value',
    '--enforcing': 'list',
    '--python': 'value',
    '--playwright': 'value',
  },
  // Job V of the queue run: P's plan artifact in, V's artifact out (stage 1b).
  [QUEUE_RUN]: {
    '--repository': 'value',
    '--plan': 'value',
    '--part': 'value',
    '--parts': 'value',
    '--plan-digest': 'value',
    '--part-tool': 'list',
    '--out': 'value',
    '--attempt': 'value',
    '--enforcing': 'list',
    '--git': 'value',
    '--node': 'value',
  },
  // The aggregate run of the window `--base`..HEAD, on the owner's assignment of exactly that window.
  aggregate: {
    ...SHARED,
    '--known-failing': 'value',
    '--refresh-known-failing': 'flag',
    '--vcs': 'value',
    '--gh': 'value',
    '--approval': 'value',
    '--assign-candidate': 'value',
    '--enforcing': 'list',
  },
  ...MARKER_OPERATIONS,
  // The shard job of a dispatched CI run, as the CI workflow template runs it.
  [CI_SHARD]: CI_SHARD_OPTIONS,
};
type Operation = 'plan' | 'approve' | 'confirm' | 'run' | 'aggregate';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const LINE = /^[1-9][0-9]{0,9}$/u;
const MAXIMUM_LINE = 2147483647;
/** The contract head file: a regular file of at most this many bytes of UTF-8. */
export const MAXIMUM_CONTRACT_BYTES = 64 * 1024;

interface Approving {
  readonly adapter: VcsChoice;
  readonly profile: string;
  readonly evidence: readonly { readonly path: string; readonly line: number }[];
  readonly exclude: readonly string[];
}
interface VerifyRequest {
  /** A delivery may need observations not collected by an older green run. */
  readonly reusable?: ((digest: string) => Promise<boolean>) | undefined;
  readonly teamCommit?: string;
  readonly allowedEnvironment?: readonly string[];
  readonly moduleSource?: string | undefined;
  /** The places of a caller that owns the checkout already. */
  readonly places?: OwnedPlaces;
  readonly queueRepository?: string;
  readonly operation: Operation;
  readonly known: string | null;
  readonly refresh: VcsChoice | null;
  readonly enforcing: readonly string[];
  readonly repository: string;
  readonly git: string;
  readonly base: string;
  readonly contract: ContractHead;
  readonly tools: ReadonlyMap<string, ToolCommand>;
  readonly approving: Approving | null;
  readonly approval: string | null;
  readonly fullSelection?: true;
  /** The candidate of the owner's assignment of an aggregate run; `null` for other operations. */
  readonly assigned: string | null;
  /** The pull request head a confirmation names; `null` for other operations. */
  readonly head: string | null;
}

function matching(options: ParsedOptions, name: string, pattern: RegExp, what: string) {
  const value = options.value(name);
  if (value !== undefined && !pattern.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes ${what}`);
  return value ?? null;
}

/** Reads the contract head file exactly: a regular file, bounded, UTF-8, the record reader. */
export function readContract(path: string): ContractHead {
  let descriptor: number;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a file');
    descriptor = openSync(path, 'r');
  } catch {
    throw new CliRefusal('contract_unreadable', 'the contract file cannot be read');
  }
  let bytes: Buffer;
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile() || stats.size > MAXIMUM_CONTRACT_BYTES)
      throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    // One byte more than the bound tells a file that grew after the check.
    bytes = Buffer.alloc(MAXIMUM_CONTRACT_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > MAXIMUM_CONTRACT_BYTES)
        throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    }
    bytes = bytes.subarray(0, length);
  } finally {
    closeSync(descriptor);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return parseVerifyRecord(text, 'contract-head');
  } catch (error) {
    if (error instanceof VerifyRecordRefusal || error instanceof TypeError)
      throw new CliRefusal('contract_refused', 'the contract file is no contract head');
    throw error;
  }
}

function toolPath(host: Host, options: ParsedOptions, name: string): string | null {
  const given = options.value(name);
  if (given === undefined) return null;
  const path = hostPath(host, given, name);
  let regular = false;
  try {
    regular = lstatSync(path).isFile() || lstatSync(path).isSymbolicLink();
  } catch {
    regular = false;
  }
  if (!regular) throw new CliRefusal('invalid_option', `option ${name} names no file`);
  return path;
}

function evidenceOf(values: readonly string[]): { path: string; line: number }[] {
  return values.map((value) => {
    const split = value.lastIndexOf(':');
    const line = value.slice(split + 1);
    if (split <= 0 || !LINE.test(line) || Number(line) > MAXIMUM_LINE)
      throw new CliRefusal('invalid_option', 'option --evidence takes <path>:<line>');
    return { path: value.slice(0, split), line: Number(line) };
  });
}

/** Every refusal of the command line and the contract file, before anything runs or is written. */
function verifyRequest(
  host: Host,
  operation: Operation,
  options: ParsedOptions,
  enforcing: readonly string[],
  windowStart?: string,
): VerifyRequest {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const base = windowStart ?? requiredValue(options, '--base');
  if (!OBJECT_ID.test(base))
    throw new CliRefusal(
      'invalid_option',
      'Option --base needs a full commit SHA (40 or 64 hex characters), not a branch name. Resolve the tip of your default branch (for example with "git rev-parse origin/<default-branch>") and pass that commit to --base.',
    );
  const git = gitExecutable(host, options);
  const tools = new Map<string, ToolCommand>();
  tools.set('node', { executable: toolPath(host, options, '--node') ?? host.node, args: [] });
  const pythonGiven = options.value('--python');
  if (pythonGiven !== undefined) {
    const path = hostPath(host, pythonGiven, '--python');
    let checked;
    try {
      checked = checkedPythonEnvironment(repository, path, host.platform);
    } catch (error) {
      if (error instanceof CliRefusal)
        throw new CliRefusal(
          'invalid_option',
          'option --python names no trusted external Python virtual environment (made with python3 -m venv, or on Windows py -3 -m venv or python -m venv) or regular interpreter',
        );
      throw error;
    }
    tools.set('python', {
      executable: checked.executable,
      args: [],
      ...(checked.files.length > 0 ? { files: checked.files } : {}),
    });
  }
  const playwright = toolPath(host, options, '--playwright');
  if (playwright !== null) tools.set('playwright', { executable: playwright, args: [] });
  let approving: Approving | null = null;
  if (operation === 'approve' || operation === 'confirm') {
    const profile = requiredValue(options, '--approver-profile');
    if (!IDENTIFIER.test(profile))
      throw new CliRefusal('invalid_option', 'option --approver-profile takes an identifier');
    const evidence = evidenceOf(options.values('--evidence'));
    if (evidence.length === 0)
      throw new CliRefusal('missing_option', 'option --evidence is required');
    const exclude = options.values('--exclude');
    if (
      exclude.some((group) => !IDENTIFIER.test(group)) ||
      new Set(exclude).size !== exclude.length
    )
      throw new CliRefusal('invalid_option', 'option --exclude takes distinct group names');
    approving = {
      adapter: vcsChoice(host, options),
      profile,
      evidence,
      exclude,
    };
  }
  const approval = matching(options, '--approval', DIGEST, 'an approval digest');
  // A known-failing list can omit cases. Only a separately approved plan permits that.
  if (operation === 'aggregate' || options.value('--known-failing') !== undefined)
    requiredValue(options, '--approval');
  const assigned = operation === 'aggregate' ? requiredValue(options, '--assign-candidate') : null;
  if (assigned !== null && !OBJECT_ID.test(assigned))
    throw new CliRefusal('invalid_option', 'option --assign-candidate takes a full object ID');
  const head = operation === 'confirm' ? requiredValue(options, '--head') : null;
  if (head !== null && !OBJECT_ID.test(head))
    throw new CliRefusal('invalid_option', 'option --head takes a full object ID');
  const contract =
    options.value('--contract') === undefined &&
    operation !== 'confirm' &&
    operation !== 'aggregate'
      ? repositoryHead()
      : readContract(hostPath(host, requiredValue(options, '--contract'), '--contract'));
  return {
    operation,
    known: matching(options, '--known-failing', DIGEST, 'an approved list digest'),
    refresh:
      operation === 'aggregate' && options.flag('--refresh-known-failing')
        ? vcsChoice(host, options)
        : null,
    enforcing,
    repository,
    git,
    base,
    contract,
    tools,
    approving,
    approval,
    assigned,
    head,
  };
}

/** The scaffold of a counted plan at the checkout's head, as an approval binds it. */
function scaffoldOf(
  planned: PlannedChange,
  request: VerifyRequest,
  profileDigest: string,
  count: Extract<CaseCount, { outcome: 'counted' }>,
): PlanScaffold {
  const binding = planBinding({
    head: planned.head,
    tree: planned.tree,
    base: planned.base,
    contract: request.contract,
    profile: profileDigest,
    basePlan: planned.basePlan,
  });
  return planScaffold({ binding, basePlan: planned.basePlan, inventory: count.inventory });
}

function requiredGroups(planned: PlannedChange, contract: ContractHead) {
  const required = new Map<string, string>(mandatoryGroups(planned.basePlan, contract));
  const { config, settings } = planned.configuration;
  if (operationSettings(config).mode === 'team' && requiresAllCommands(settings.stack))
    for (const { group } of planned.basePlan.groups)
      if (!required.has(group)) required.set(group, 'paths');
  return required;
}

function planView(planned: PlannedChange, contract: ContractHead) {
  const mandatory = requiredGroups(planned, contract);
  return {
    adapter: planned.basePlan.adapter,
    checks: planned.checks,
    head: planned.head,
    base: planned.base,
    basePlan: recordDigest(planned.basePlan),
    selection: planned.basePlan.selection,
    unknown: planned.selection.unknown,
    groups: planned.basePlan.groups.map((group) => ({
      group: group.group,
      steps: group.steps.length,
      mandatory: mandatory.get(group.group) ?? null,
    })),
  };
}

function approvalStore(planned: PlannedChange): ApprovalStore {
  return { ...planned.candidate, ref: planned.configuration.settings.git.approvalRef };
}

/** Only a confirmation binds the selection to a predicted merge. */
async function approvalOf(
  host: Host,
  planned: PlannedChange,
  request: VerifyRequest,
  scaffold: PlanScaffold,
  merge: PredictedMerge | null,
): Promise<PlanApproval> {
  const approving = request.approving!;
  const mandatory = requiredGroups(planned, request.contract);
  const groups = new Set(scaffold.groups.map((group) => group.group));
  if (approving.exclude.some((group) => !groups.has(group)))
    throw new CliRefusal('invalid_option', 'option --exclude names a group the plan does not have');
  if (approving.exclude.some((group) => mandatory.has(group)))
    throw new CliRefusal('invalid_option', 'option --exclude names a mandatory group');
  const digest = recordDigest(scaffold);
  const approver = { role: 'architect', profile: approving.profile } as const;
  const decisions: PlanApprovalV1['decisions'] = scaffold.groups.map((group) => {
    const excluded = approving.exclude.includes(group.group);
    const reason = mandatory.get(group.group);
    const selected = { group: group.group, evidence: [...approving.evidence] };
    if (excluded) return { ...selected, decision: 'exclude', reason: 'unaffected' };
    return {
      ...selected,
      decision: 'run',
      reason:
        reason === 'fixed'
          ? 'fixed'
          : reason === 'risk'
            ? 'risk'
            : reason === 'unknown'
              ? 'broad'
              : 'affected',
    };
  });
  const common = {
    kind: 'plan-approval' as const,
    binding: scaffold.binding,
    scaffold: digest,
    decisions,
    approvedAt: new Date().toISOString(),
  };
  const subject = merge && { base: merge.base, head: merge.head, tree: merge.tree };
  // The frozen approval format includes a decision for every plan.
  const growth = { initial: digest, previous: null, decision: 'within', approver: null } as const;
  const config = planned.configuration.config;
  if (operationSettings(config).mode === 'team') {
    const account = await actingAccount(
      approvalAccount(host, approving.adapter, planned.candidate),
    );
    if (!isVcsAccount(account))
      throw new CliRefusal('account_unavailable', 'a personal VCS account is required');
    const actor = { ...approver, account };
    const approval: PlanApproval = {
      ...common,
      schemaVersion: 3,
      mode: 'team',
      subject,
      approver: actor,
      growth,
    };
    if (!approvalAccountAllowed(approval, config))
      throw new CliRefusal('approval_refused', 'plan approval requires a valid account');
    return approval;
  }
  if (subject || approving.exclude.length)
    throw new CliRefusal('invalid_option', 'confirmation and exclusions require team mode');
  return { ...common, mode: 'single-user', approver, growth, schemaVersion: 1 };
}

// The local execution record compares this identifier on reuse. A different
// desktop domain or OS version must not take over a previous Mac result.
export function desktopPlatform(version: string, uid: number) {
  if (!/^[0-9]{1,3}(?:\.[0-9]{1,3}){0,2}$/.test(version) || !Number.isSafeInteger(uid) || uid <= 0)
    throw new CliRefusal('host_unavailable', 'macOS version or GUI domain unavailable');
  return 'darwin-' + version.replaceAll('.', '_') + '-launchd-coalition-gui-' + uid;
}
function executionPlatform(platform: string) {
  if (platform !== 'darwin') return platform;
  const answer = spawnSync('/usr/bin/sw_vers', ['-productVersion'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    timeout: 5000,
  });
  return desktopPlatform(
    !answer.error && answer.status === 0 ? answer.stdout.trim() : '',
    process.getuid?.() ?? 0,
  );
}

function executionHost(host: Host, stateRoot: string, stateDir: string): ExecutionHost {
  const jobRoot = slotJobRoot(stateRoot, stateDir);
  return {
    platform: executionPlatform(host.platform),
    arch: process.arch,
    // A pseudonym of this host: reuse refuses results of another host (claim 3).
    host: hostPseudonym(),
    helper(acquisition) {
      const ticket = hostSupervisor.recover(join(jobRoot, acquisition));
      const artifact = ticket === undefined ? undefined : jobArtifact(ticket);
      return artifact === undefined ? null : { path: artifact.path, sha256: artifact.sha256 };
    },
    policy: () => (host.platform === 'win32' ? policyContext() : null),
  };
}

interface DirtyTreeStatus {
  readonly trackedOrStaged: readonly string[];
  readonly untracked: readonly string[];
}

function dirtyTreeStatus(
  git: string,
  repository: string,
  timeoutMs = 10_000,
): DirtyTreeStatus | null {
  const result = spawnSync(
    git,
    [
      '-C',
      repository,
      ...gitSettings,
      'status',
      '--porcelain=v1',
      '-z',
      '--ignore-submodules=dirty',
    ],
    {
      env: gitEnvironment(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 16 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const trackedOrStaged: string[] = [];
  const untracked: string[] = [];
  const parts = result.stdout.split('\0');
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index]!;
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path) (status === '??' ? untracked : trackedOrStaged).push(path);
    if (status[0] === 'R' || status[0] === 'C') index += 1;
  }
  return { trackedOrStaged, untracked };
}

export async function safeDirtyTreeStatus(
  repo: GitRepository,
  {
    timeoutMs = 10_000,
    checkUntrusted = untrustedConfigurationKeys,
  }: {
    readonly timeoutMs?: number;
    readonly checkUntrusted?: typeof untrustedConfigurationKeys;
  } = {},
): Promise<DirtyTreeStatus | null> {
  const untrusted = await checkUntrusted(repo).catch(() => ['unreadable'] as const);
  if (untrusted.length > 0) return null;
  return dirtyTreeStatus(repo.git, repo.repository, timeoutMs);
}

export function hasDispatchedAttempt(run: Verification['execution']): boolean {
  return (
    run?.outcome === 'executed' &&
    run.obligations.some((entry) => 'attempts' in entry && entry.attempts.length > 0)
  );
}

export function dirtyTreeHint(status: DirtyTreeStatus): string {
  const paths = [...status.trackedOrStaged, ...status.untracked];
  if (paths.length === 0)
    return 'The working tree or index has uncommitted changes. Run "git status", commit or discard your changes, and run the same command again.';
  const shown = paths.slice(0, 3).map((path) => JSON.stringify(path));
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : '';
  return `The working tree or index has uncommitted changes: ${shown.join(', ')}${more}. Run "git status", commit or discard your changes, and run the same command again.`;
}

export function treeDifferenceHint(
  reason: 'dirty_tree' | 'dirty_tree_line_endings',
  status: DirtyTreeStatus | null,
): string {
  if (reason === 'dirty_tree_line_endings') {
    return 'Line endings differ from the committed bytes and the Git checkout rules. Check git ls-files --eol, the committed text and eol attributes, core.autocrlf and core.eol.';
  }
  return dirtyTreeHint(status ?? { trackedOrStaged: [], untracked: [] });
}

function staleTrackedHint(paths: readonly string[], duringRun: boolean): string {
  const shown = paths.slice(0, 3).map((path) => JSON.stringify(path));
  const more = paths.length > 3 ? ` and ${paths.length - 3} more` : '';
  return duringRun
    ? `Tests changed tracked files while running: ${shown.join(', ')}${more}. Run "git status" to inspect the edits, commit and push what belongs to your change (or discard unwanted changes), then run the same command again.`
    : `Tracked files changed after planning: ${shown.join(', ')}${more}. Run "git status", commit or discard your changes, and run the same command again.`;
}

function runView(
  verification: Verification,
  planned: PlannedChange,
  dirty: DirtyTreeStatus | null,
) {
  const labels = new Map(planned.basePlan.steps.map((step) => [step.id, step.label]));
  const run = verification.execution;
  return {
    ...(run?.outcome === 'executed' && run.detailUnavailable?.length
      ? { detailUnavailable: run.detailUnavailable }
      : {}),
    ...(run?.outcome === 'executed' && run.observations ? { observations: run.observations } : {}),
    ...(run?.outcome === 'refused' ? { executionRefusal: run.reason } : {}),
    verdict: verification.result.verdict,
    reason: verification.gitFailed ? 'git_failed' : verification.result.reason,
    mode: verification.result.mode,
    blocks: verification.blocks,
    stopped: verification.stopped,
    // Why admission refused the start, with its fields (the binding fields, groups or keys).
    admission:
      verification.admission === null || verification.admission.outcome === 'admitted'
        ? null
        : verification.admission,
    ...(verification.result.reason === 'dirty_tree_line_endings' ||
    verification.result.reason === 'dirty_tree'
      ? {
          hint: treeDifferenceHint(verification.result.reason, dirty),
        }
      : {}),
    counts: verification.result.counts,
    reuse: run?.outcome === 'executed' ? run.reuse.state : null,
    obligations:
      run?.outcome === 'executed'
        ? run.obligations.map((entry) => ({
            step: entry.step,
            label: labels.get(entry.step) ?? null,
            outcome: entry.outcome,
            reason: 'reason' in entry ? entry.reason : null,
            cases: 'cases' in entry ? entry.cases : null,
          }))
        : [],
    recorded: verification.recorded,
    green: verification.green,
  };
}

function inventoryHint(planned: PlannedChange): string {
  return planned.pytestMarker
    ? `Setup found the pytest marker filter ${planned.pytestMarker}. Check the selected cases with python -m pytest --collect-only. ${cures.notListed}`
    : cures.notListed;
}

/** What a run without a green result adds to its answer: where the cause stands and what to do. */
async function causeView(
  verification: Verification,
  planned: PlannedChange,
  places: VerifyPlaces,
  launchers: BoundLaunchers['report'],
  commands: CommandWatch,
  dirty: DirtyTreeStatus | null,
  vitestChanged?: ReadonlySet<string>,
) {
  const { basePlan } = planned;
  const run = verification.execution;
  const passed = new Set(
    run?.outcome === 'executed'
      ? run.obligations.filter(({ outcome }) => outcome === 'passed').map(({ step }) => step)
      : [],
  );
  const configured = commandsOf(planned.configuration.settings.stack);
  let vitest = undefined;
  if (
    vitestChanged &&
    vitestChanged.size > 0 &&
    verification.result.verdict === 'passed' &&
    !verification.blocks &&
    configured.length > 0
  ) {
    const headPaths = await treePaths(planned.candidate, planned.head).catch(() => null);
    if (headPaths)
      vitest = vitestFilesTracker(planned.candidate.repository, configured, headPaths, {
        onlyPaths: vitestChanged,
      });
  }
  const answer = commands.answer({
    folder: join(places.results, verification.result.run),
    passed: new Set(basePlan.steps.filter(({ id }) => passed.has(id)).map(({ label }) => label)),
    ...(vitest ? { onCaseFile: vitest.record } : {}),
  });
  let vitestHint: string | undefined;
  if (vitest && run?.outcome === 'executed') {
    const labels = new Map(basePlan.steps.map((step) => [step.id, step.label]));
    const problemNames = new Set(
      (answer.commands ?? []).filter((entry) => entry.problems.length > 0).map((e) => e.name),
    );
    const countsByCommand = new Map<string, number>();
    for (const entry of run.obligations) {
      if (entry.outcome !== 'passed' || !('cases' in entry) || !entry.cases) continue;
      const label = labels.get(entry.step);
      if (label && !problemNames.has(label))
        countsByCommand.set(label, entry.cases.passed + entry.cases.skipped);
    }
    vitestHint = vitest.notice(countsByCommand);
  }
  const red = await redSteps(
    verification,
    basePlan.steps,
    places.evidence,
    join(places.results, verification.result.run),
  );
  const { reason, candidate } = verification.result;
  // Staged additions and renames do not live in HEAD, so commit-based untrackedAdditions includes
  // them. Keep untrackedCure for genuinely untracked additions (and empty folders) when nothing
  // tracked or staged changed; for stale_plan with tracked/staged edits, name up to three files.
  const onlyUntrackedDirty = reason === 'dirty_tree' && (dirty?.trackedOrStaged.length ?? 0) === 0;
  const staleTracked =
    reason === 'stale_plan' && (dirty?.trackedOrStaged.length ?? 0) > 0
      ? dirty!.trackedOrStaged
      : null;
  if (reason === 'no_results' && run?.outcome === 'executed' && !verification.gitFailed) {
    const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
    if (blocked?.reason === 'other_worktree')
      return { hint: cures.otherWorktree, ...red, ...answer };
    if (blocked?.reason === 'worktrees_unreadable')
      return { hint: cures.unknownWorktrees, ...red, ...answer };
  }
  const baseNotAncestor =
    verification.admission?.outcome === 'refused' &&
    verification.admission.reason === 'base_not_ancestor';
  let cure = verification.gitFailed
    ? gitCure(planned.candidate.git)
    : baseNotAncestor
      ? staleBaseHint(undefined, 'verify run')
      : staleTracked !== null
        ? staleTrackedHint(staleTracked, hasDispatchedAttempt(run))
        : // A command that leaves files behind makes its own plan stale.
          onlyUntrackedDirty || reason === 'stale_plan'
          ? await untrackedCure(planned.candidate, candidate)
          : runCure(
              reason,
              launchers
                .filter(({ outcome }) => outcome !== 'bound')
                .map((entry) => entry.package ?? entry.tool),
              answer.commands,
              red.failures,
              run?.outcome === 'executed' ? run.unread : [],
              (await timeWasUp(verification, places.evidence))
                ? verifyExecutionSettings(planned.configuration.config).slots.runtimeLimitMs
                : null,
              reason === 'no_results'
                ? await unmatchedPytestCase(
                    verification,
                    basePlan.steps,
                    places.evidence,
                    planned.reportRoot,
                  )
                : null,
              process.platform,
              commands.firstFailed,
            );
  const failed =
    reason === 'red_evidence'
      ? (answer.commands ?? red.failures)?.find((entry) => entry.reasons?.length)
      : undefined;
  if (failed && cure) {
    const cwd =
      'name' in failed
        ? (commandsOf(planned.configuration.settings.stack).find(
            (command) => command.name === failed.name,
          )?.cwd ?? '.')
        : basePlan.steps.find((step) => step.label === failed.step)?.command.cwd;
    if (cwd !== undefined) cure = redTestHint(cure, planned.candidate, cwd, failed);
  }
  const hint =
    cure !== null
      ? reason === 'inventory_missing' && planned.pytestMarker
        ? inventoryHint(planned)
        : cure
      : vitestHint;
  return {
    ...(hint === undefined ? {} : { hint }),
    ...red,
    ...answer,
  };
}

/** Writes the recorded result's canonical text for `temrax observe`; the store holds the same bytes. */
function writeResultFile(places: VerifyPlaces, verification: Verification): string | null {
  if (verification.recorded === null) return null;
  const folder = join(places.results, verification.result.run);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'verify-result.json');
  writeFileSync(file, canonicalJson(verification.result), { flag: 'wx' });
  return file;
}

/** Only the two bare commands infer a checkout. An explicit order must still name both inputs. */
async function defaultVerification(host: Host, operation: 'plan' | 'run'): Promise<string[]> {
  const explicit = `temrax verify ${operation} --repository <absolute-folder> --base <full-commit-id>`;
  let repository: string | null;
  try {
    repository = checkoutOf(process.cwd());
  } catch {
    repository = null;
  }
  if (repository === null)
    throw new CliRefusal('checkout_refused', `Run this in a Git checkout or use "${explicit}".`);
  const git = gitExecutable(host, parseOptions([], SHARED));
  let target;
  try {
    // This lookup precedes readBase, which checks the settings again before reading the commit.
    const keys = await untrustedConfigurationKeys({ repository, git });
    if (keys.length > 0) throw new CliRefusal('unsafe_git_configuration', cures.gitSettings(keys));
    target = await originDefault(repository, git);
  } catch (error) {
    if (error instanceof VerifyRefusal)
      throw refusedBy(error, git, 'verification refused', repository);
    throw error;
  }
  if (target === null) {
    const diagnosis = diagnoseMissingOrigin(repository, git);
    const detail =
      diagnosis.kind === 'unknown_default_branch'
        ? `Set the default branch with "git remote set-head origin --auto" or use "${explicit}".`
        : (() => {
            const { cause, next } = missingOriginNextStep(diagnosis, temraxCommand('init'));
            return `${cause} ${next} Or use "${explicit}".`;
          })();
    throw new CliRefusal('base_unresolved', `Git cannot resolve origin/HEAD here. ${detail}`);
  }
  return ['--repository', repository, '--base', target.commit, '--git', git];
}

export async function verify(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [name, ...rest] = argv;
  if (name === undefined || !Object.hasOwn(VERIFY_OPERATIONS, name))
    throw new CliRefusal(
      'invalid_option',
      `verify takes one of the operations ${Object.keys(VERIFY_OPERATIONS).join(', ')}`,
    );
  const args =
    rest.length === 0 && (name === 'run' || name === 'plan')
      ? await defaultVerification(host, name)
      : rest;
  const options = parseOptions(args, VERIFY_OPERATIONS[name]!);
  if (isMarkerOperation(name)) return verifyMarker(host, name, options);
  if (name === CI_SHARD) return ciShard(host, options);
  if (name === CONFIRMATION) return confirmationStatus(host, options);
  if (name === 'check') return verifyCheck(host, options);
  const enforcing = await verifyEnforcing(options);
  if (name === 'aggregate-ci') return aggregateCi(host, options, enforcing);
  if (name === QUEUE_RUN) {
    const node = toolPath(host, options, '--node') ?? host.node;
    const tools = new Map<string, ToolCommand>([['node', { executable: node, args: [] }]]);
    const matrix = {
      index: options.value('--part'),
      count: options.value('--parts'),
      digest: options.value('--plan-digest'),
      tools: options.values('--part-tool'),
    };
    return verifyQueueRun(
      host,
      {
        repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
        git: gitExecutable(host, options),
        planFolder: hostPath(host, requiredValue(options, '--plan'), '--plan'),
        out: hostPath(host, requiredValue(options, '--out'), '--out'),
        attempt: attemptOf(requiredValue(options, '--attempt')),
        ...(matrix.index !== undefined ||
        matrix.count !== undefined ||
        matrix.digest !== undefined ||
        matrix.tools.length
          ? { matrix }
          : {}),
        tools,
      },
      async (runHost, request) => {
        let last: string | null = null;
        const capturing: Host = {
          ...runHost,
          write(text: string) {
            last = text;
            runHost.write(text);
          },
        };
        const exit = await verifyOperation(
          capturing,
          {
            operation: 'run',
            known: null,
            refresh: null,
            enforcing,
            queueRepository: request.queueRepository,
            places: request.places,
            repository: request.repository,
            git: request.git,
            base: request.base,
            contract: request.contract,
            tools: request.tools,
            approving: null,
            approval: request.approval,
            ...(request.fullSelection ? { fullSelection: true as const } : {}),
            assigned: null,
            head: null,
          },
          null,
        );
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = last === null ? null : (JSON.parse(last) as Record<string, unknown>);
        } catch {
          parsed = null;
        }
        return { exit, line: parsed };
      },
      async (request, queue) => {
        const { planned, profile, inventory, plan, index, run } = queue;
        const { places } = request;
        const journal = await journalFolder(planned.candidate, approvalStore(planned).ref, places);
        mkdirSync(journal, { recursive: true });
        const bound = boundLaunchers(request.repository, planned.basePlan, request.tools);
        const input = {
          inventory,
          ...verificationWork(
            places,
            host,
            { ...request, enforcing },
            planned,
            profile,
            plan.binding.profile,
            run,
            await layoutOf(planned),
            journal,
            bound,
            plan.parts.length > 1 ? partReportArguments : reportArguments,
          ),
        };
        if (plan.parts.length === 1) {
          const { green, execution, admission, result } = await verifyWithSlots(input);
          const reason =
            admission?.outcome === 'refused'
              ? admission.reason
              : (execution?.reason ?? result.reason);
          return { green, execution, reason };
        }
        const { result: part } = await withVerificationSlots(input, (guarded) =>
          runVerificationPart(guarded, plan, index),
        );
        return {
          green: null,
          execution: part.outcome === 'executed' ? part : null,
          reason: part.reason,
        };
      },
    );
  }
  const operation = name as Operation;
  const ci = ciChoice(options);
  const request = verifyRequest(host, operation, options, enforcing);
  // Confirmation creates a merge and worktree before normal planning reads the base.
  const fullSelection = operation === 'run' && request.approval === null;
  if (
    fullSelection ||
    ci === 'none' ||
    operation === 'confirm' ||
    request.approving?.exclude.length
  ) {
    try {
      const { config } = await readBase(request, request.base);
      checkCi(ci, config);
      const team = operationSettings(config).mode === 'team';
      if (team && fullSelection) requiredValue(options, '--approval');
      if (!team && (operation === 'confirm' || request.approving?.exclude.length))
        throw new CliRefusal('invalid_option', 'confirmation and exclusions require team mode');
    } catch (error) {
      if (error instanceof PlanStopped)
        throw new CliRefusal(
          error.stop,
          baseCure(error.stop, error.detail) ?? 'the verification base was refused',
          error.issue,
        );
      if (error instanceof VerifyRefusal)
        throw refusedBy(error, request.git, 'verification refused', request.repository);
      throw error;
    }
  }
  if (fullSelection) return verifyOperation(host, { ...request, fullSelection: true }, null);
  if (operation !== 'confirm') return verifyOperation(host, request, null);
  return confirm(host, request, verifyOperation);
}

// Breadth is independent of the approved run. A scoped adapter cannot see
// the other commands when the aggregate compares its plan with the whole tree.
function aggregateAdapter(
  host: Host,
  planned: PlannedChange,
  profile: Profile,
  places: OwnedPlaces,
) {
  if (!planned.commands.skipped.length) return planned.adapter;
  return installedAdapter(host, planned.candidate, planned.configuration, planned.tree, {
    profile,
    places,
    ...(planned.reportRoot ? { reportRoot: planned.reportRoot } : {}),
  });
}

/** The protected job supplies the checkout and stored plan approval. The platform
 * supplies the target and the marker supplies the start, never command-line values. */
async function aggregateCi(
  host: Host,
  options: ParsedOptions,
  enforcing: readonly string[],
): Promise<ExitCode> {
  const candidate = {
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    git: gitExecutable(host, options),
  };
  knownEnvironment(host);
  return ownCheckout(host, candidate.repository, (places) =>
    aggregateIn(places, candidate, host, options, enforcing),
  );
}

async function aggregateIn(
  places: OwnedPlaces,
  candidate: GitRepository,
  host: Host,
  options: ParsedOptions,
  enforcing: readonly string[],
): Promise<ExitCode> {
  const program = '/usr/bin/gh';
  const runner = host.github?.(program) ?? ghCommand({ program });
  const site = await githubSite(candidate);
  singleUserOnly(site.host, 'Team mode');
  const vcs = githubAggregate(runner, host.environment, site.host);
  const run = randomBytes(16).toString('hex');
  let resultFile: string | null = null;
  using reports = verificationReports();
  const answer = await runTeamAggregate({
    vcs,
    run,
    history: aggregateHistory(candidate),
    now: host.now ?? (() => new Date()),
    async policy(tip) {
      const base = await readBase(candidate, tip);
      if ((await resolveCommit(candidate, 'HEAD')) !== tip)
        throw new Error('Stale aggregate checkout');
      return base.config;
    },
    async prepare(start, tip) {
      const request = verifyRequest(host, 'run', options, enforcing, start);
      const approval = request.approval!;
      const environment = stepEnvironment(host.platform, host.environment);
      if (!environment || !(await isWorkingTreeClean(candidate, tip))) return null;
      for (const folder of [places.evidence, places.results])
        mkdirSync(folder, { recursive: true });
      const contract = request.contract;
      const { configuration, profile, profileDigest } = await profileOf(
        host,
        request,
        {
          profile: { environment, tools: request.tools },
          profileDigest: environmentProfileDigest(environment, request.tools),
        },
        places,
      );
      const planned = await planCandidate({
        configuration,
        reportRoot: reports.open(places.reports),
        host,
        candidate,
        base: start,
        head: tip,
        contract,
        profile,
        profileDigest,
        places,
      });
      if (operationSettings(planned.configuration.config).mode !== 'team') return null;
      const plan = planned.basePlan;
      const binding = planBinding({
        head: tip,
        tree: planned.tree,
        base: start,
        basePlan: plan,
        profile: profileDigest,
        contract,
      });
      const approvals = approvalStore(planned);
      if (
        !(await approvedAggregatePlan({
          repository: candidate,
          adapter: aggregateAdapter(host, planned, profile, places),
          approvals,
          approval,
          plan,
          binding,
        }))
      )
        return null;
      return {
        plan,
        binding,
        approval,
        async execute(runId) {
          if (
            (await resolveCommit(candidate, 'HEAD')) !== tip ||
            !(await isWorkingTreeClean(candidate, tip))
          )
            return { verdict: 'blocked', checked: null, confirmedEnd: true };
          const journal = await journalFolder(candidate, approvals.ref, places);
          mkdirSync(journal, { recursive: true });
          const inventory = await countInventory(host, planned, profile, places, {
            requireConfirmedEnd: true,
          });
          const input = {
            inventory,
            ...verificationWork(
              places,
              host,
              request,
              planned,
              profile,
              profileDigest,
              runId,
              await layoutOf(planned),
              journal,
              boundLaunchers(candidate.repository, plan, profile.tools),
            ),
          };
          const verification = await verifyWithSlots(input);
          resultFile = writeResultFile(places, verification);
          const execution = verification.execution;
          const confirmedEnd =
            !(verification.stopped === 'execution' && execution === null) &&
            (execution?.outcome !== 'executed' || execution.locked.length === 0);
          const checked =
            verification.green &&
            (await checkGreenRecord(
              { store: approvals, evidence: input.execution.store, journal },
              verification.green,
            ).catch(() => null));
          return {
            verdict: verification.result.verdict,
            confirmedEnd,
            checked: checked && checked.outcome === 'valid' ? checked.green : null,
          };
        },
      };
    },
  });
  const exit = answer.outcome === 'advanced' ? EXIT.passed : EXIT.domainBlocked;
  host.write(
    JSON.stringify({ command: 'verify', operation: 'aggregate-ci', exit, ...answer, resultFile }),
  );
  return exit;
}

/**
 * Whether a confirmation is stored for the merge of `--head` into `--base` under the contract
 * `--contract`: a plan approval of the base's approval store that names exactly this
 * subject and contract. It plans nothing and writes nothing; Git forms the merge's tree only.
 */
async function confirmationStatus(host: Host, options: ParsedOptions): Promise<ExitCode> {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const base = requiredValue(options, '--base');
  const head = requiredValue(options, '--head');
  for (const [name, value] of [
    ['--base', base],
    ['--head', head],
  ] as const)
    if (!OBJECT_ID.test(value))
      throw new CliRefusal('invalid_option', `option ${name} takes a full object ID`);
  const git = gitExecutable(host, options);
  const contract = readContract(hostPath(host, requiredValue(options, '--contract'), '--contract'));
  const target = { repository, git };
  const line = { command: 'verify', operation: CONFIRMATION };
  try {
    const configuration = await baseConfiguration(target, base);
    if (operationSettings(configuration.config).mode !== 'team')
      throw new CliRefusal('invalid_option', 'confirmation requires team mode');
    const tree = await mergeTree(target, base, head);
    if (tree === null) {
      host.write(
        JSON.stringify({
          ...line,
          exit: EXIT.domainBlocked,
          outcome: 'unconfirmed',
          reason: 'merge_conflict',
          subject: { base, head, tree: null },
        }),
      );
      return EXIT.domainBlocked;
    }
    const subject = { base, head, tree };
    const approvals = await storedConfirmations(
      { ...target, ref: configuration.settings.git.approvalRef },
      subject,
      recordDigest(contract),
      configuration.config,
    );
    const confirmed = approvals.length > 0;
    host.write(
      JSON.stringify({
        ...line,
        exit: confirmed ? EXIT.passed : EXIT.domainBlocked,
        outcome: confirmed ? 'confirmed' : 'unconfirmed',
        ...(confirmed ? {} : { reason: 'confirmation_missing' }),
        subject,
        approvals,
      }),
    );
    return confirmed ? EXIT.passed : EXIT.domainBlocked;
  } catch (error) {
    if (error instanceof VerifyRefusal || error instanceof ConfigRefusal)
      throw refusedBy(error, git, 'the confirmation was not read');
    throw error;
  }
}

/**
 * The base's configuration and the profile of the run. The test commands of the base add their
 * tools and environment names to it; every other project keeps the profile it was given.
 */
async function profileOf(
  host: Host,
  request: VerifyRequest,
  given: { readonly profile: Profile; readonly profileDigest: string },
  places: VerifyPlaces,
): Promise<{
  readonly configuration: Awaited<ReturnType<typeof checkedBase>>;
  readonly profile: Profile;
  readonly profileDigest: string;
  readonly pythonEnvironment: string | null;
}> {
  const candidate = { repository: request.repository, git: request.git };
  const configuration = await checkedBase(candidate, request.base);
  if (commandsOf(configuration.settings.stack).length === 0) {
    if (configuration.settings.stack.adapter === 'python') {
      const tools = new Map(given.profile.tools);
      let pythonEnvironment: string | null = null;
      if (!tools.has('python')) {
        const checked = resolveOptionalPythonEnvironment(
          candidate,
          host.environment,
          host.platform,
          { allowFlagHint: true },
        );
        if (checked !== null) {
          tools.set('python', {
            executable: checked.executable,
            args: [],
            ...(checked.files.length > 0 ? { files: checked.files } : {}),
          });
          pythonEnvironment = checked.projectEnvironment ?? null;
        }
      }
      const python = tools.get('python');
      const folders = python
        ? pythonFolders(candidate, python.executable, given.profile.environment)
        : [];
      const environment = {
        ...given.profile.environment,
        ...pythonPath(given.profile.environment, folders),
        PYTHONDONTWRITEBYTECODE: '1',
      };
      const profile = { ...given.profile, environment, tools };
      return {
        configuration,
        profile,
        profileDigest: environmentProfileDigest(profile.environment, profile.tools),
        pythonEnvironment,
      };
    }
    return { configuration, ...given, pythonEnvironment: null };
  }
  const approval =
    request.operation === 'run' &&
    request.approval &&
    requiresAllCommands(configuration.settings.stack)
      ? await readApproval(
          { ...candidate, ref: configuration.settings.git.approvalRef },
          request.approval,
        )
      : null;
  const commandResult = await commandProfile({
    ...(approval && approval.binding.contract === recordDigest(request.contract)
      ? { confirmed: approval.binding }
      : {}),
    ...(request.allowedEnvironment && { allowedEnvironment: request.allowedEnvironment }),
    host,
    candidate,
    configuration,
    base: request.base,
    tools: given.profile.tools,
    state: places.root,
  });
  const profile: Profile = {
    environment: commandResult.environment,
    tools: commandResult.tools,
    ...(commandResult.commandChange ? { commandChange: commandResult.commandChange } : {}),
  };
  return {
    configuration,
    profile,
    profileDigest: environmentProfileDigest(profile.environment, profile.tools),
    pythonEnvironment:
      commandResult.pythonEnvironments && commandResult.pythonEnvironments.length > 0
        ? commandResult.pythonEnvironments.join(', ')
        : null,
  };
}

/** Only the gate writes to its output. The digest comes from verification, never from job output. */
export async function verifyMerge(
  host: Host,
  checkout: Pick<VerifyRequest, 'repository' | 'git' | 'places' | 'moduleSource' | 'reusable'>,
  base: string,
  contract: ContractHead,
  python?: string,
  onOriginal?: (digest: string, cases: VerifiedCases | null, candidate: string) => void,
  onLine?: (line: string) => void,
  teamCommit?: string,
  allowedEnvironment?: readonly string[],
): Promise<Verification | null> {
  const options = parseOptions(
    [
      '--repository',
      checkout.repository,
      '--git',
      checkout.git,
      '--base',
      base,
      // A Conda version link has no pyvenv.cfg. Resolve its activation again in the checkout
      // instead of treating it as an explicit standalone interpreter.
      ...(python && !usesConda(host.environment) ? ['--python', python] : []),
    ],
    VERIFY_OPERATIONS.run!,
  );
  const request = verifyRequest(host, 'run', options, await verifyEnforcing(options));
  let answer: Verification | null = null;
  await verifyOperation(
    { ...host, write: (line) => onLine?.(line) },
    {
      ...request,
      moduleSource: checkout.moduleSource,
      reusable: checkout.reusable,
      ...(checkout.places && { places: checkout.places }),
      contract,
      fullSelection: true,
      ...(teamCommit ? { teamCommit } : {}),
      ...(allowedEnvironment && { allowedEnvironment }),
    },
    null,
    (verification) => {
      answer = verification;
    },
    onOriginal,
  );
  return answer;
}

/**
 * One operation of a request: plan, count, approve, confirm or run. A confirmation plans the
 * checkout of the predicted merge `merge`, which `confirm` made and removes again.
 */
async function verifyOperation(
  host: Host,
  request: VerifyRequest,
  merge: PredictedMerge | null,
  onVerification?: (answer: Verification) => void,
  onOriginal?: (digest: string, cases: VerifiedCases | null, candidate: string) => void,
): Promise<ExitCode> {
  // Refuse before preparing any local run state. A base that cannot be read is refused below.
  if (request.operation === 'aggregate') {
    const base = await readBase(request, request.base).catch(() => null);
    const refusal = base && localAggregateRefusal(base.config);
    if (refusal) return blockedAggregate(host, request, refusal.reason);
  }
  const environment = knownEnvironment(host);
  const operate = (places: OwnedPlaces) =>
    operateIn(places, environment, host, request, merge, onVerification, onOriginal);
  return request.places ? operate(request.places) : ownCheckout(host, request.repository, operate);
}

function blockedAggregate(
  host: Host,
  request: VerifyRequest,
  reason: string,
  plan?: PlannedChange,
): ExitCode {
  host.write(
    JSON.stringify({
      command: 'verify',
      operation: request.operation,
      exit: EXIT.domainBlocked,
      outcome: 'blocked',
      stage: 'aggregate',
      reason,
      plan: plan && planView(plan, request.contract),
    }),
  );
  return EXIT.domainBlocked;
}

/** The operation in a checkout this process owns, from its first job to its last. */
async function operateIn(
  places: OwnedPlaces,
  environment: Profile['environment'],
  host: Host,
  request: VerifyRequest,
  merge: PredictedMerge | null,
  onVerification?: (answer: Verification) => void,
  onOriginal?: (digest: string, cases: VerifiedCases | null, candidate: string) => void,
): Promise<ExitCode> {
  const operation = request.operation;
  let profile: Profile = { environment, tools: request.tools };
  using reports = verificationReports();
  const head = { command: 'verify', operation };
  const candidate = {
    repository: request.repository,
    git: request.git,
    ...(request.moduleSource ? { moduleSource: request.moduleSource } : {}),
  };

  let profileDigest: string;
  let pythonEnvironment: string | null = null;
  let planned: PlannedChange;
  let inventory: Awaited<ReturnType<typeof countInventory>>;
  let count: CaseCount;
  const runId = randomBytes(16).toString('hex');
  // An aggregate run starts only on the owner's assignment of exactly its window, through the
  // marker store, and before anything of the candidate runs (a listing imports its tests): nothing
  // runs when the start is refused, and every way out after the start frees its own marker.
  let window: AggregateToken | null = null;
  let journal: string | null = null;
  let bound: BoundLaunchers = { launchers: new Map(), report: [] };
  try {
    try {
      profileDigest = environmentProfileDigest(environment, request.tools);
    } catch {
      throw new CliRefusal('invalid_option', 'a tool cannot be read');
    }
    for (const folder of [places.evidence, places.journal, places.results])
      mkdirSync(folder, { recursive: true });
    const own = await profileOf(host, request, { profile, profileDigest }, places);
    ({ profile, profileDigest, pythonEnvironment } = own);
    planned = await planCandidate({
      configuration: own.configuration,
      ...(request.teamCommit ? { teamCommit: request.teamCommit } : {}),
      ...(request.queueRepository ? { queueRepository: request.queueRepository } : {}),
      reportRoot: reports.open(places.reports),
      host,
      candidate,
      base: request.base,
      contract: request.contract,
      profile,
      profileDigest,
      places,
    });
    // These operations do not run admitPlan. Refuse before a listing loads candidate code
    // or an approval reaches the store, including for the predicted merge.
    if (operation === 'plan' || operation === 'approve' || operation === 'confirm') {
      const guard = mixedChangeGuard(
        planned.basePlan.changed,
        await layoutOf(planned),
        planned.configuration.config,
        request.enforcing,
      );
      if (guard.outcome === 'refused') {
        host.write(
          JSON.stringify({
            ...head,
            exit: EXIT.domainBlocked,
            outcome: 'blocked',
            stage: 'admission',
            reason: guard.reason,
            admission: guard,
            ...(planned.commands.skipped.length
              ? { skippedCommands: planned.commands.skipped }
              : {}),
          }),
        );
        return EXIT.domainBlocked;
      }
    }
    if (operation === 'run' || operation === 'aggregate')
      journal = await journalFolder(candidate, approvalStore(planned).ref, places);
    if (operation === 'aggregate') {
      const started = await startWindow({
        planned,
        assignment: { candidate: request.assigned!, since: request.base },
        run: runId,
      });
      if (started.outcome !== 'started')
        return blockedAggregate(host, request, started.reason, planned);
      window = started.token;
    }
  } catch (error) {
    if (error instanceof PlanStopped) {
      const cure = baseCure(error.stop, error.detail);
      if (error.stop === 'no_change') host.terminal?.()?.show(cures.noChange);
      const planHint =
        error.stop === 'unsupported_submodule' && typeof error.detail['hint'] === 'string'
          ? error.detail['hint']
          : undefined;
      host.write(
        JSON.stringify({
          ...head,
          exit: EXIT.domainBlocked,
          outcome: 'blocked',
          stage: 'plan',
          reason: error.stop,
          ...(error.skippedCommands.length ? { skippedCommands: error.skippedCommands } : {}),
          ...(planHint === undefined ? {} : { hint: planHint }),
          detail: {
            hint: [cure, error.issue?.message].filter(Boolean).join(' ') || undefined,
            ...error.detail,
          },
        }),
      );
      return EXIT.domainBlocked;
    }
    if (error instanceof VerifyRefusal || error instanceof ConfigRefusal)
      throw refusedBy(error, candidate.git, 'verification refused', candidate.repository);
    throw error;
  }
  // Keep the report directory alive through the last adapter read.
  if (window === null) return await afterStart();
  try {
    return await afterStart();
  } catch (error) {
    await freeWindow();
    throw error;
  }

  /** Counting, approving or running, after planning and, for an aggregate run, its start. */
  async function afterStart(): Promise<ExitCode> {
    const skipped = planned.commands.skipped;
    const omissions = skipped.length ? { skippedCommands: skipped } : {};
    const configured = commandsOf(planned.configuration.settings.stack);
    const images =
      configured.length && operation === 'run'
        ? imageStore(placesOf(host.home).state, candidate.repository, planned.head)
        : null;
    let layout: Awaited<ReturnType<typeof layoutOf>> | undefined;
    if (onOriginal && journal && request.fullSelection) {
      layout = await layoutOf(planned);
      const digest = await deliveryGreen(
        verificationWork(
          places,
          host,
          request,
          planned,
          profile,
          profileDigest,
          runId,
          layout,
          journal,
          boundLaunchers(candidate.repository, planned.basePlan, profile.tools),
        ),
      );
      const original =
        digest &&
        (await readGreenRecord(localEvidenceStore(places.evidence), digest).catch(() => null));
      if (
        digest &&
        original &&
        original.binding.tree === planned.tree &&
        (!images || images.current(digest)?.base === planned.base) &&
        (!request.reusable || (await request.reusable(digest)))
      ) {
        if (pythonEnvironment || skipped.length)
          host.write(
            JSON.stringify({ ...(pythonEnvironment ? { pythonEnvironment } : {}), ...omissions }),
          );
        onOriginal(digest, await greenCaseCounts(places.evidence, original), planned.head);
        return EXIT.passed;
      }
    }
    if (
      planned.basePlan.steps.some((step) => step.command.tool === 'python') &&
      !profile.tools.has('python')
    )
      resolvePythonEnvironment(candidate, host.environment, host.platform, { allowFlagHint: true });
    try {
      inventory = await countInventory(host, planned, profile, places, {
        exact: request.known !== null || request.refresh !== null,
      });
      count = countCases(planned.basePlan, inventory);
    } catch (error) {
      if (error instanceof VerifyRefusal || error instanceof ConfigRefusal)
        throw refusedBy(error, candidate.git, 'verification refused');
      throw error;
    }
    const view = planView(planned, request.contract);

    if (operation === 'plan' || operation === 'approve' || operation === 'confirm') {
      if (count.outcome !== 'counted') {
        host.write(
          JSON.stringify({
            ...head,
            exit: EXIT.domainBlocked,
            outcome: 'blocked',
            stage: 'inventory',
            reason: 'inventory_missing',
            hint: inventoryHint(planned),
            plan: view,
            steps: count.steps,
            ...(pythonEnvironment ? { pythonEnvironment } : {}),
          }),
        );
        return EXIT.domainBlocked;
      }
      const scaffold = scaffoldOf(planned, request, profileDigest, count);
      const cases = { total: count.inventory.total, notListable: count.notListable.length };
      if (operation === 'plan') {
        host.write(
          JSON.stringify({
            ...head,
            exit: EXIT.passed,
            outcome: 'planned',
            submodules: planned.submodules,
            plan: view,
            inventory: cases,
            scaffold: recordDigest(scaffold),
            ...(pythonEnvironment ? { pythonEnvironment } : {}),
            ...omissions,
          }),
        );
        return EXIT.passed;
      }
      const approval = await approvalOf(host, planned, request, scaffold, merge);
      let digest: string;
      try {
        digest = await storeApproval(approvalStore(planned), {
          contract: request.contract,
          basePlan: planned.basePlan,
          scaffold,
          approval,
        });
      } catch (error) {
        if (error instanceof VerifyRefusal)
          throw new CliRefusal('approval_refused', `the approval was not stored: ${error.code}`);
        throw error;
      }
      host.write(
        JSON.stringify({
          ...head,
          exit: EXIT.passed,
          outcome: operation === 'confirm' ? 'confirmed' : 'approved',
          submodules: planned.submodules,
          plan: view,
          inventory: cases,
          scaffold: approval.scaffold,
          approval: digest,
          ...(approval.schemaVersion !== 1 && approval.subject !== null
            ? { subject: approval.subject }
            : {}),
          decisions: approval.decisions.map(({ group, decision, reason }) => ({
            group,
            decision,
            reason,
          })),
          growth: { ...approval.growth, approver: approval.growth.approver !== null },
          ...(pythonEnvironment ? { pythonEnvironment } : {}),
        }),
      );
      return EXIT.passed;
    }

    // `run` and `aggregate`: the inventory answer goes to the run as it is; a missing one blocks it
    // there.
    layout ??= await layoutOf(planned);
    // The project tools the plan names by identity, bound to the launchers installed in the
    // checkout (row M7.6n); one that does not bind leaves its obligation unresolved.
    bound = boundLaunchers(candidate.repository, planned.basePlan, profile.tools);
    const check: FailureCheck | null =
      request.known === null && request.refresh === null
        ? null
        : {
            aggregate: window !== null,
            digest: request.known,
            inventory,
            store: localEvidenceStore(
              await knownFailingFolder(candidate, approvalStore(planned).ref, places),
            ),
          };
    let approval = request.approval;
    // Queue runs already carry the planner's digest. Replacing it would accept a changed profile.
    if (request.fullSelection && approval === null && count.outcome === 'counted') {
      try {
        approval = await storeFullSelection(approvalStore(planned), {
          contract: request.contract,
          basePlan: planned.basePlan,
          scaffold: scaffoldOf(planned, request, profileDigest, count),
        });
        // The first plan of a clone starts its store, and with it the journal of this clone.
        journal = await journalFolder(candidate, approvalStore(planned).ref, places);
      } catch (error) {
        if (error instanceof VerifyRefusal)
          throw refusedBy(error, candidate.git, 'the plan was not stored');
        throw error;
      }
    }
    mkdirSync(journal!, { recursive: true });
    const input = {
      inventory,
      ...verificationWork(
        places,
        host,
        { ...request, approval },
        planned,
        profile,
        profileDigest,
        runId,
        layout,
        journal!,
        bound,
      ),
    };
    using commands = watchCommands(
      planned.reportRoot!,
      planned.commands.run,
      (line) => host.output('stderr', Buffer.from(`${line}\n`)),
      () => runningStep(places),
    );
    const verification = await verifyWithSlots({
      ...input,
      execution: {
        ...input.execution,
        adapter: commands.keeping(input.execution.adapter),
        ...(check ? { knownFailing: check } : {}),
      },
    });
    const dirty =
      verification.result.reason === 'dirty_tree' || verification.result.reason === 'stale_plan'
        ? await safeDirtyTreeStatus({ repository: request.repository, git: request.git })
        : null;
    const vitestChanged =
      operation === 'run' &&
      request.fullSelection &&
      planned.commands.skipped.length === 0 &&
      planned.basePlan.changed.length > 0
        ? new Set(planned.basePlan.changed)
        : undefined;
    const cause = await causeView(
      verification,
      planned,
      places,
      bound.report,
      commands,
      dirty,
      vitestChanged,
    );
    const shown = runView(verification, planned, dirty);
    if (verification.result.verdict === 'passed' && !verification.blocks && cause.hint)
      host.output('stderr', Buffer.from(`${cause.hint}\n`));
    // Said here for every red or stopped run in which a command of the project was dispatched.
    const leftRunning =
      verification.result.verdict !== 'passed' && hasDispatchedAttempt(verification.execution)
        ? withLeftRunning(cause.hint ?? shown.hint)
        : undefined;
    let imageChecks = 0;
    if (images) {
      images.invalidate();
      try {
        const batch = collectImages(
          planned.reportRoot!,
          verification.green ? configured : (cause.commands ?? []),
          jobSecurity(planned.configuration.config, 'openai'),
        );
        if (verification.green) {
          images.save(planned.base, verification.green, batch);
          await images.prune(async (commit) =>
            Boolean(await resolveCommit(candidate, `${commit}^{commit}`).catch(() => null)),
          );
        }
        imageChecks = batch.requests.length;
      } catch (error) {
        // A red test remains the primary failure even when it left incomplete reports.
        if (verification.green || !(error instanceof CliRefusal)) throw error;
      }
    }
    onVerification?.(verification);
    const retried = await retriedSteps(
      verification,
      planned.basePlan.steps,
      places.evidence,
      commands.firstFailed,
    );
    if (retried.length > 0) host.output('stderr', Buffer.from(`${passedOnSecond(retried)}\n`));
    const end =
      window === null
        ? null
        : await finishWindow(
            { ...planned, adapter: aggregateAdapter(host, planned, profile, places) },
            places,
            journal!,
            window,
            verification.green,
          );
    const file = writeResultFile(places, verification);
    const refresh =
      window &&
      check &&
      request.refresh &&
      (end?.outcome === 'advanced' || (end?.outcome === 'kept' && end.reason === 'not_green'))
        ? await refreshFailures(host, planned, window, verification, check, request.refresh)
        : null;
    // The aggregate run's answer allows only when the marker moved to its candidate.
    const exit =
      verification.blocks || (end !== null && end.outcome !== 'advanced')
        ? EXIT.domainBlocked
        : EXIT.passed;
    host.write(
      JSON.stringify({
        ...head,
        exit,
        outcome: verification.result.verdict,
        submodules: planned.submodules,
        plan: view,
        ...shown,
        imageChecks,
        ...cause,
        ...(leftRunning === undefined ? {} : { hint: leftRunning }),
        ...omissions,
        ...(retried.length === 0 ? {} : { retried }),
        ...(refresh ? { refresh } : {}),
        ...(pythonEnvironment ? { pythonEnvironment } : {}),
        ...(bound.report.length === 0 ? {} : { launchers: bound.report }),
        ...(window === null
          ? {}
          : {
              aggregate: {
                since: window.since,
                candidate: window.candidate,
                merges: window.merges.length,
                end,
              },
            }),
        resultFile: file,
      }),
    );
    return exit;
  }

  /** A run that ended without a result frees its own marker; the last green commit stays. */
  async function freeWindow(): Promise<void> {
    if (window !== null)
      await finishWindow(planned, places, journal!, window, null).catch(() => null);
  }
}

function verificationWork(
  places: OwnedPlaces,
  host: Host,
  request: Pick<VerifyRequest, 'approval' | 'contract' | 'enforcing' | 'fullSelection'>,
  planned: PlannedChange,
  profile: Profile,
  profileDigest: string,
  run: string,
  layout: Awaited<ReturnType<typeof layoutOf>>,
  journal: string,
  bound: BoundLaunchers,
  bindReports = reportArguments,
): Omit<VerificationInput, 'inventory'> {
  const candidate = planned.candidate;
  const stateRoot = placesOf(host.home).state;
  // The slot state folder of verify runs, from the base configuration only.
  const settings = verifyExecutionSettings(planned.configuration.config);
  const approvals = approvalStore(planned);
  return {
    admission: {
      candidate,
      store: approvals,
      approval: request.approval,
      ...(request.fullSelection ? { fullSelection: true as const } : {}),
      base: planned.base,
      contract: request.contract,
      profile: profileDigest,
      basePlan: planned.basePlan,
      layout,
      enforcing: request.enforcing,
      checkers: [{ role: 'adapter', location: stackAdapterProgram() }],
    },
    execution: {
      run,
      obligations: obligationsOf(planned),
      checkout: candidate,
      adapter: planned.adapter,
      reports: planned.reportRoot ? { root: planned.reportRoot, bind: bindReports } : undefined,
      slots: notedSlots(
        withSlotWaitNotice(openSlots({ stateRoot, settings }), (line) =>
          host.output('stderr', Buffer.from(line + '\n')),
        ),
        places,
        settings.slots.stateDir,
      ),
      tools: profile.tools,
      launchers: bound.launchers,
      environment: profile.environment,
      store: localEvidenceStore(places.evidence),
      journal,
      host: executionHost(host, stateRoot, settings.slots.stateDir),
      records: { basePlan: planned.basePlan, contract: request.contract, approvals },
      // No grant: the installation has no protected grant configuration, so nothing is reused.
      ...(request.fullSelection ? {} : { reuse: { grant: null, resume: null } }),
    },
  };
}

async function layoutOf(planned: PlannedChange) {
  const layout = await planned.adapter.layout(planned.basePlan.changed);
  return layout.outcome === 'answered' ? layout.output.classes : [];
}

/** The only writer of the private list store. A proposal alone never activates an exception. */
async function refreshFailures(
  host: Host,
  planned: PlannedChange,
  window: AggregateToken,
  verification: Verification,
  check: FailureCheck,
  choice: VcsChoice,
) {
  const terminal = host.terminal?.();
  if (!terminal) {
    const proposal = proposeFailures(window, verification);
    return proposal ? { proposal, reason: 'terminal_required' } : { reason: 'inexact_evidence' };
  }
  try {
    return await approveFailures({
      window,
      verification,
      store: check.store,
      account: approvalAccount(host, choice, planned.candidate),
      approvers: mergeGovernanceSettings(planned.configuration.config).approvers,
      consent: async (text) => {
        terminal.show(text);
        return (
          (await terminal.ask(
            'Type yes to approve exactly these observed failures at the tested commit: ',
          )) === 'yes'
        );
      },
    });
  } catch {
    return { reason: 'approval_refused' };
  }
}
