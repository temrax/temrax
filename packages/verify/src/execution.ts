// Execution of an admitted verification plan (REQ-VERIFY-007, -011, -013; claims 9 and 18; record
// 0004 decisions 5, 6 and 11; record 0007 decision 8). Each obligation runs through the slot API and
// so through the supervisor, with exactly the bound environment; each dispatch is journalled before
// its command starts, and on a recorded completion it gets a step record with its receipt. What the
// supervisor reported (the outcome class, a helper failure, a stop, the environment) is kept beside
// it. One check decides before and after every dispatch whether the run still has what the binding
// names: head, tree, no foreign file, the environment and the tools. A run never turns green without
// usable results or cases, never retries a helper, supervisor or slot failure, and stops at red
// evidence or at any end it cannot confirm.
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import {
  readEvidence,
  type EvidenceStore,
  type Qualification,
  type RunnerEvidence,
  type StackAdapter,
} from '@temrax/core/evidence';
import { mergeGovernanceSettings } from '@temrax/core/config';
import { baseConfiguration } from './provenance.ts';
import { mandatoryGroups } from './plan.ts';
import {
  matchesCases,
  observedCases,
  readKnownFailures,
  selectCases,
  type CaseSelection,
  type FailureCheck,
  type ListRefusal,
} from './known-failing.ts';
import type { StepReport } from '@temrax/schema/stack-protocol';
import type {
  BasePlan,
  CaseCounts,
  ContractHead,
  Dispatch,
  PlanApproval,
  PlanBinding,
  StepBody,
  StepRecord,
} from '@temrax/schema/verify';
import { SlotRefusal, type Hold, type RunOutcome, type Slots } from '@temrax/slots';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import type { Admission } from './admission.ts';
import { readApproval, type ApprovalStore } from './approval-store.ts';
import { canonicalJson, checkedRecord, recordDigest, sha256 } from './canonical.ts';
import {
  executionRecordText,
  type ExecutionOutcome,
  type ExecutionRecordV2,
  type HelperIdentity,
  type PolicyState,
} from './execution-record.ts';
import {
  commitIndex,
  isTreeIntact,
  isWorkingTreeClean,
  resolveCommit,
  trackedEntries,
  untrackedEntries,
  type CommitIndex,
  type GitRepository,
  type TrackedEntry,
} from './git.ts';
import { createJournal, type JournalWriter } from './journal.ts';
import { scopeCovers } from './scope.ts';
import {
  appendReuseList,
  chooseOriginal,
  grantCovers,
  indexJournals,
  resumedOriginals,
  type IndexedDispatch,
  type ReuseGrant,
  type ReuseRefusal,
  type RunDispatch,
} from './reuse.ts';

/** How the core starts a step's `tool`: an absolute executable and its leading arguments. */
export interface ToolCommand {
  readonly executable: string;
  readonly args: readonly string[];
}
/** One admitted step with what the stack adapter's `steps` answer said about it. */
export interface Obligation {
  readonly step: StepBody;
  readonly qualification: Qualification;
  readonly report: StepReport | null;
}
/** What the entry layer knows about the host the steps run on. */
export interface ExecutionHost {
  readonly platform: string;
  readonly arch: string;
  /** SHA-256 pseudonym of the host. */
  readonly host: string;
  /** The helper the supervisor runs the hold's jobs with, from its records, or `null`. */
  helper(acquisition: string): HelperIdentity | null;
  /** Application-control state (`policyContext()` on Windows), `null` elsewhere. */
  policy(): PolicyState | null;
}
export type AdmittedPlan = Extract<Admission, { outcome: 'admitted' }>;
export interface ExecutionInput {
  /** 32 lowercase hex digits, new for each run. */
  readonly run: string;
  readonly admission: AdmittedPlan;
  /** Exactly one per admitted step. */
  readonly obligations: readonly Obligation[];
  /** The checkout of the bound tree, and the Git executable that reads it. */
  readonly checkout: GitRepository;
  /** The trusted stack adapter bound to the same tree; it reads the reports into evidence. */
  readonly adapter: StackAdapter;
  readonly slots: Slots;
  /**
   * The environment profile: tools by name and the explicit environment of every step. A command
   * receives exactly this environment and its resources' run environment, nothing inherited.
   */
  readonly tools: ReadonlyMap<string, ToolCommand>;
  /**
   * Project tools the run bound to their installed launchers (row M7.6n), by step tool name: apart
   * from the profile, which the plan binds and which holds only the base's tools. A step's tool is
   * looked up in the profile first; one in neither is unresolved and its obligation blocks.
   */
  readonly launchers?: ReadonlyMap<string, ToolCommand>;
  readonly environment: Readonly<Record<string, string>>;
  readonly store: EvidenceStore;
  /** Absolute folder of the run journals, outside the checkout. */
  readonly journal: string;
  readonly host: ExecutionHost;
  readonly signal?: AbortSignal;
  /**
   * The admitted plan's records, read from the approval store by the binding's digests; reuse and
   * known-failing steps need them, and their digests must be the binding's.
   */
  readonly records?: {
    readonly basePlan: BasePlan;
    readonly contract: ContractHead;
    readonly approvals: ApprovalStore;
  };
  /**
   * Reuse of original results (claim 3): only with a tier-3 `grant` from the installation's
   * protected configuration that covers the base plan's stack adapter; `resume` limits the
   * originals to that earlier run. Absent, or without a covering grant, every obligation runs fresh.
   */
  readonly reuse?: { readonly grant: ReuseGrant | null; readonly resume: string | null };
  /** Request exact runner results for list use or an aggregate refresh. */
  readonly knownFailing?: FailureCheck;
  /** The clock; the system clock by default. */
  readonly now?: () => Date;
}

/** Why an obligation did not pass without red evidence; the plan stays as it is. */
export type BlockReason =
  | 'runner_unqualified'
  | 'capture_unproven'
  | 'window_required'
  | 'tool_unresolved'
  | 'output_unsafe'
  | 'no_results'
  | 'unmatched_case'
  | 'interrupted'
  | 'slot_refused'
  | 'tree_changed'
  | 'profile_changed'
  /** A step that needs the window got a hold that is not the window (REQ-VERIFY-023). */
  | 'window_missing'
  /** The evidence store refused a write; nothing more runs (fail closed). */
  | 'evidence_unwritable';
/** One dispatch of an obligation, as journalled. */
export interface Attempt {
  readonly attempt: 1 | 2;
  readonly sequence: number;
  /** Digests in the evidence store: the dispatch record, the execution record, the step record. */
  readonly dispatch: string;
  readonly execution: string;
  readonly record: string | null;
  readonly outcome: ExecutionOutcome;
}
export type ObligationResult =
  | {
      readonly step: string;
      readonly outcome: 'passed';
      readonly attempts: readonly Attempt[];
      /** The reused step record and the original it names, when the result was taken over. */
      readonly reused: {
        readonly record: string;
        readonly original: string;
        readonly run: string;
      } | null;
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly step: string;
      readonly outcome: 'failed';
      readonly reason?: 'unmatched_case';
      readonly attempts: readonly Attempt[];
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly step: string;
      readonly outcome: 'blocked';
      readonly reason: BlockReason;
      readonly attempts: readonly Attempt[];
    }
  | { readonly step: string; readonly outcome: 'not_run' }
  /** A known-failing step no criterion, risk, changed test or affected group protects: not run. */
  | { readonly step: string; readonly outcome: 'known_failing' };
/**
 * Whether reuse was considered: `granted` (a covering tier-3 grant and a readable journal folder),
 * else why every obligation ran fresh; `fresh` names each obligation's reason when it was.
 */
export interface ReuseSummary {
  readonly state: 'granted' | 'not_requested' | 'tier_unqualified' | 'journal_unreadable';
  readonly fresh: readonly { readonly step: string; readonly reason: ReuseRefusal }[];
}
/** The run's verdict in the reasons of the verify result format (REQ-VERIFY-021). */
export type RunVerdict =
  | { readonly verdict: 'passed'; readonly reason: null }
  | { readonly verdict: 'failed'; readonly reason: 'red_evidence' }
  | {
      readonly verdict: 'blocked';
      readonly reason:
        | 'runner_unqualified'
        | 'window_missing'
        | 'no_results'
        | 'interrupted'
        | 'stale_plan'
        | 'uncovered';
    };
/** A slot hold whose release was refused: its job directory stays, with the refusal's cause. */
export interface ReleaseFailure {
  readonly acquisition: string;
  /** The slot API's refusal code, or `null` for anything else it threw. */
  readonly code: string | null;
  readonly helper: HelperFailureRecord | null;
}
export type ExecutionRun =
  | ({
      readonly outcome: 'executed';
      readonly run: string;
      /** The journal file of this run. */
      readonly journal: string;
      readonly obligations: readonly ObligationResult[];
      readonly exactAggregate?: boolean;
      readonly detailUnavailable?: readonly string[];
      readonly observations?: ReturnType<typeof observedCases>;
      /** Slot holds left with an unconfirmed end or a refused release: they stay locked. */
      readonly locked: readonly string[];
      /** Releases the slot API refused; any makes the run `blocked` (`interrupted`). */
      readonly releases: readonly ReleaseFailure[];
      readonly reuse: ReuseSummary;
    } & RunVerdict)
  | {
      readonly outcome: 'refused';
      readonly reason:
        | ListRefusal
        | 'unbound_obligations'
        | 'unbound_records'
        | 'profile_mismatch'
        | 'tree_changed'
        | 'journal_inside_checkout';
    };

const runPattern = /^[0-9a-f]{32}$/u;
const maximumReportBytes = 64 * 1024 * 1024;
const order: Readonly<Record<StepBody['class'], number>> = { build: 0, static: 1, test: 2 };

const sortedEntries = (values: Readonly<Record<string, string>>) =>
  Object.keys(values)
    .sort()
    .map((name) => [name, sha256(values[name]!)]);

function fileDigest(path: string): string {
  if (!lstatSync(path).isFile()) throw new TypeError('A tool file must be a regular file');
  return sha256(readFileSync(path));
}

function toolDigest(tool: ToolCommand): string {
  if (!isAbsolute(tool.executable)) throw new TypeError('A tool executable must be absolute');
  const files = tool.args.filter((arg) => isAbsolute(arg)).map((arg) => [arg, fileDigest(arg)]);
  return sha256(
    canonicalJson({ executable: fileDigest(tool.executable), args: [...tool.args], files }),
  );
}

/**
 * The digest of an environment profile: every variable by name with the SHA-256 of its value, and
 * every tool with the SHA-256 of its executable and of each absolute file among its arguments, read
 * now. The binding's `profile` must be this digest before every dispatch: a plan approved for one
 * profile never runs with another, and a tool file changed during the run stops it.
 */
export function environmentProfileDigest(
  environment: Readonly<Record<string, string>>,
  tools: ReadonlyMap<string, ToolCommand>,
): string {
  const toolDigests = [...tools.keys()].sort().map((name) => [name, toolDigest(tools.get(name)!)]);
  return sha256(canonicalJson({ environment: sortedEntries(environment), tools: toolDigests }));
}

function isInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}

const local = (checkout: string, path: string) => join(checkout, ...path.split('/'));
const trimmed = (path: string) => (path.endsWith('/') ? path.slice(0, -1) : path);
// Paths compared as a case-insensitive file system would: a name that differs only in case or
// Unicode form from a tracked one names the same file there.
const folded = (path: string) => path.normalize('NFC').toLowerCase();

/**
 * Whether an output or report path may be removed and written right now: no tracked entry has its
 * name or lies below it (compared without regard to case or Unicode form), and every entry on its
 * way that exists is exactly what its name says: no link or junction, no file where a folder must
 * be, and a real path inside the checkout that equals its name (no case or short-name alias).
 */
function pathIsSafe(checkout: string, tracked: readonly TrackedEntry[], path: string): boolean {
  const own = trimmed(path);
  if (own.length === 0) return false;
  const key = folded(own);
  if (
    tracked.some((entry) => folded(entry.path) === key || folded(entry.path).startsWith(key + '/'))
  )
    return false;
  let root: string;
  try {
    root = realpathSync.native(checkout);
  } catch {
    return false;
  }
  const parts = own.split('/');
  for (let index = 1; index <= parts.length; index += 1) {
    const name = parts.slice(0, index).join('/');
    const entry = local(checkout, name);
    let status;
    try {
      status = lstatSync(entry);
    } catch (error) {
      // Nothing exists from here on: nothing can redirect a removal or a write below it.
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    if (status.isSymbolicLink()) return false;
    if (index < parts.length && !status.isDirectory()) return false;
    try {
      if (relative(root, realpathSync.native(entry)).split(sep).join('/') !== name) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Whether an untracked entry is a `.gitignore` file or a folder that holds one at any depth, the name
 * compared without regard to case or Unicode form (a case-insensitive file system opens `.GITIGNORE`
 * as the folder's `.gitignore`). A folder too large to walk counts as holding one (fail closed).
 */
function holdsIgnoreFile(checkout: string, entry: string): boolean {
  const name = entry.replace(/\/$/u, '');
  if (!entry.endsWith('/')) return folded(name.split('/').at(-1)!) === '.gitignore';
  let budget = 100000;
  const walk = (folder: string): boolean => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return true;
    }
    for (const child of names) {
      if ((budget -= 1) < 0) return true;
      if (folded(child) === '.gitignore') return true;
      const path = join(folder, child);
      try {
        const status = lstatSync(path);
        if (status.isDirectory() && walk(path)) return true;
      } catch {
        return true;
      }
    }
    return false;
  };
  return walk(local(checkout, name));
}

/**
 * The digest of every untracked file in the checkout, ignored or not (dependency folders, caches,
 * build outputs, the outputs and reports of steps that ran before, a stale report of one that has not
 * run yet), each by path with the SHA-256 of its bytes, a link by its target, except the step's own
 * outputs and report: what a step writes as its result is not its input. A report taken over is put
 * back on disk from the store, so later steps find and bind what its original left there.
 * Steps read untracked files although the tree does not hold them (record 0004 decision 5: no input
 * unbound). `entries` is the list of every untracked entry (`CommitIndex.untrackedEntries`) read
 * right before, with nothing written in between; the files themselves are read here.
 */
function untrackedState(
  context: RunContext,
  own: readonly string[],
  entries: readonly string[],
): { readonly digest: string; readonly unbound: boolean } {
  const checkout = context.input.checkout;
  const items: [string, string][] = [];
  let unbound = false;
  const skipped = (path: string) =>
    own.some((mine) => path === mine || path.startsWith(mine + '/'));
  const root = realpathSync.native(checkout.repository);
  const visit = (path: string) => {
    if (skipped(path)) return;
    const file = local(checkout.repository, path);
    const status = lstatSync(file);
    if (status.isSymbolicLink()) {
      items.push([path, 'link:' + readlinkSync(file)]);
      // A link out of the checkout leads to files nothing here binds: such inputs are unbound.
      try {
        if (!isInside(root, realpathSync.native(file))) unbound = true;
      } catch {
        unbound = true;
      }
    } else if (status.isFile()) items.push([path, sha256(readFileSync(file))]);
    else if (status.isDirectory())
      for (const name of readdirSync(file).sort()) visit(path + '/' + name);
    else items.push([path, 'special']);
  };
  for (const entry of entries) visit(entry.replace(/\/$/u, ''));
  items.sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0));
  return { digest: sha256(canonicalJson(items)), unbound };
}

/** Removes stale outputs and the report, and creates the report's folder. */
function prepareOutputs(checkout: string, paths: readonly string[], report: string | null) {
  for (const path of paths)
    rmSync(local(checkout, trimmed(path)), { recursive: true, force: true });
  if (report !== null) {
    rmSync(local(checkout, report), { recursive: true, force: true });
    const parts = report.split('/');
    if (parts.length > 1)
      mkdirSync(local(checkout, parts.slice(0, -1).join('/')), { recursive: true });
  }
}

/**
 * The files below the step's outputs after the run, by path with their SHA-256, as a document. The
 * report is left out: the receipt binds its bytes by their own digest, and a report folder is
 * cleared between runs.
 */
function outputManifest(
  checkout: string,
  outputs: readonly string[],
  report: string | null,
): string {
  const files: [string, string][] = [];
  const walk = (path: string) => {
    if (path === report) return;
    let status;
    try {
      status = lstatSync(local(checkout, path));
    } catch {
      return;
    }
    if (status.isSymbolicLink()) {
      const target = readlinkSync(local(checkout, path));
      let inside = false;
      try {
        inside = isInside(
          realpathSync.native(checkout),
          realpathSync.native(local(checkout, path)),
        );
      } catch {
        inside = false;
      }
      files.push([path, (inside ? 'link:' : 'outside:') + target]);
    } else if (status.isFile()) files.push([path, sha256(readFileSync(local(checkout, path)))]);
    else if (status.isDirectory())
      for (const name of readdirSync(local(checkout, path)).sort()) walk(path + '/' + name);
  };
  for (const output of outputs) walk(trimmed(output));
  files.sort(([one], [two]) => (one < two ? -1 : one > two ? 1 : 0));
  return canonicalJson({ outputs: [...outputs], files });
}

/** The report's bytes after the run: a regular file of at most 64 MiB, else no report. */
function reportBytes(checkout: string, path: string): Buffer | null {
  try {
    const file = local(checkout, path);
    const status = lstatSync(file);
    if (!status.isFile() || status.size > maximumReportBytes) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}

interface Classified {
  readonly outcome: ExecutionOutcome;
  readonly exit: number | null;
  readonly failure: HelperFailureRecord | null;
  /** Why the slot API stopped the job, when it did. */
  readonly cancel: 'requested' | 'runtime_limit' | null;
  /** Captured output was complete; a stdout report needs it. */
  readonly complete: boolean;
}

// Refusals the slot API gives before it reserves a start: the job provably never started. Any
// other refusal may come once the job exists, so its end is not proven.
const beforeLaunch: ReadonlySet<string> = new Set([
  'deadline_passed',
  'cancelled',
  'cancel_requested',
  'run_active',
  'not_held',
  'not_holder',
  'invalid_request',
  'identity_unavailable',
]);

/** The outcome class of one protected run, from what the slot API returned or threw. */
function classifyRun(result: RunOutcome | unknown, thrown: boolean): Classified {
  const none = { exit: null, failure: null, cancel: null, complete: false } as const;
  if (thrown) {
    if (result instanceof SlotRefusal) {
      if (
        (result.code === 'helper_start_failed' || result.code === 'policy_blocked') &&
        result.helper
      )
        return { ...none, outcome: result.helper.outcome, failure: result.helper };
      if (beforeLaunch.has(result.code)) return { ...none, outcome: 'launch_refused' };
      return { ...none, outcome: 'end_unconfirmed', failure: result.helper };
    }
    // Anything else is not proven: the end stays unconfirmed (fail closed).
    return { ...none, outcome: 'end_unconfirmed' };
  }
  const run = result as RunOutcome;
  switch (run.outcome) {
    case 'ended':
      return {
        outcome: 'ended',
        exit: run.exitCode,
        failure: null,
        cancel: run.cancel,
        complete: run.output === 'complete',
      };
    case 'launch_failed':
    case 'crash_cleanup':
      if (run.helper !== undefined)
        return { ...none, outcome: run.helper.outcome, failure: run.helper, cancel: run.cancel };
      return {
        ...none,
        outcome: run.outcome === 'launch_failed' ? 'launch_refused' : 'ended',
        cancel: run.cancel,
      };
    case 'unconfirmed':
      return { ...none, outcome: 'end_unconfirmed', failure: run.helper ?? null };
  }
}

const blockedReasons: Readonly<
  Record<BlockReason, Exclude<RunVerdict, { verdict: 'passed' | 'failed' }>['reason']>
> = {
  runner_unqualified: 'runner_unqualified',
  capture_unproven: 'runner_unqualified',
  tool_unresolved: 'runner_unqualified',
  output_unsafe: 'runner_unqualified',
  window_required: 'window_missing',
  no_results: 'no_results',
  unmatched_case: 'no_results',
  interrupted: 'interrupted',
  slot_refused: 'interrupted',
  tree_changed: 'stale_plan',
  profile_changed: 'stale_plan',
  window_missing: 'window_missing',
  evidence_unwritable: 'interrupted',
};

function verdictOf(results: readonly ObligationResult[], released: boolean): RunVerdict {
  if (results.some((result) => result.outcome === 'failed'))
    return { verdict: 'failed', reason: 'red_evidence' };
  const blocked = results.find((result) => result.outcome === 'blocked');
  if (blocked !== undefined) return { verdict: 'blocked', reason: blockedReasons[blocked.reason] };
  // A run that stopped early, or whose hold could not be given back, is interrupted.
  if (!released || results.some((result) => result.outcome === 'not_run'))
    return { verdict: 'blocked', reason: 'interrupted' };
  // An approved omission has no receipt and cannot cover an admitted obligation.
  if (results.some((result) => result.outcome === 'known_failing'))
    return { verdict: 'blocked', reason: 'uncovered' };
  // Never green without cases: at least one passed case among the obligations (claim 18).
  const cases = results.reduce(
    (sum, result) => sum + (result.outcome === 'passed' ? (result.cases?.passed ?? 0) : 0),
    0,
  );
  return cases > 0
    ? { verdict: 'passed', reason: null }
    : { verdict: 'blocked', reason: 'no_results' };
}

/** Whether a step may be dispatched once more after red evidence (REQ-VERIFY-013). */
const mayRetry = (step: StepBody) =>
  step.class === 'test' && step.risks.length === 0 && step.criteria.length === 0;

/**
 * Executes the obligations of an admitted plan. Refuses before anything starts when the obligations
 * are not exactly the admitted steps, the environment profile is not the bound one, the checkout no
 * longer holds exactly the bound head and tree, or the journal would lie inside the checkout.
 */
export async function executePlan(input: ExecutionInput): Promise<ExecutionRun> {
  const { admission, checkout } = input;
  const { binding } = admission;
  const now = input.now ?? (() => new Date());
  if (!runPattern.test(input.run)) throw new TypeError('A run is 32 lowercase hex digits');
  if (!isAbsolute(input.journal) || !isAbsolute(checkout.repository))
    throw new TypeError('The journal folder and the checkout must be absolute');
  if (isInside(checkout.repository, input.journal) || isInside(input.journal, checkout.repository))
    return { outcome: 'refused', reason: 'journal_inside_checkout' };
  // The obligations are exactly the admitted steps, each once and unchanged.
  const admitted = new Map(admission.steps.map((step) => [step.id, canonicalJson(step)]));
  const seen = new Set<string>();
  for (const obligation of input.obligations) {
    if (
      admitted.get(obligation.step.id) !== canonicalJson(obligation.step) ||
      seen.has(obligation.step.id)
    )
      return { outcome: 'refused', reason: 'unbound_obligations' };
    seen.add(obligation.step.id);
  }
  if (seen.size !== admitted.size) return { outcome: 'refused', reason: 'unbound_obligations' };
  if (Object.keys(input.environment).length === 0)
    return { outcome: 'refused', reason: 'profile_mismatch' };
  // Reuse and known-failing steps need the plan's records, exactly those the binding names.
  const records = input.records ?? null;
  let approval: PlanApproval | null = null;
  if (input.reuse !== undefined || input.knownFailing !== undefined) {
    if (
      records === null ||
      recordDigest(records.basePlan) !== binding.basePlan ||
      recordDigest(records.contract) !== binding.contract
    )
      return { outcome: 'refused', reason: 'unbound_records' };
    approval = await readApproval(records.approvals, admission.approval).catch(() => null);
    if (approval === null) return { outcome: 'refused', reason: 'unbound_records' };
  }
  let selection: CaseSelection | null = null;
  if (input.knownFailing) {
    const { store, digest, inventory, aggregate } = input.knownFailing;
    if (!aggregate && digest === null)
      return { outcome: 'refused', reason: 'known_failing_invalid' };
    const list =
      digest === null
        ? null
        : await readKnownFailures(
            store,
            digest,
            binding.base,
            mergeGovernanceSettings((await baseConfiguration(checkout, binding.base)).config)
              .approvers,
          );
    if (typeof list === 'string') return { outcome: 'refused', reason: list };
    selection = selectCases(admission.steps, inventory, list?.failures ?? [], aggregate);
    if (!selection) return { outcome: 'refused', reason: 'unmatched_case' };
  }
  const context: RunContext = {
    selection,
    input,
    binding,
    journal: null,
    tracked: [],
    policy: null,
    now,
    sequence: 0,
    hold: null,
    written: new Set(),
    reports: input.obligations.flatMap((entry) =>
      entry.report === null ? [] : [trimmed(entry.report.path)],
    ),
    baseline: new Set(),
    locked: [],
    releases: [],
    stop: false,
    records,
    approval,
    reuseState: 'not_requested',
    index: [],
    runDispatches: [],
    fresh: [],
  };
  // Before anything starts: the working tree exactly clean, as at admission.
  const start = await boundState(context, 'start');
  if (start !== null)
    return {
      outcome: 'refused',
      reason: start === 'profile_changed' ? 'profile_mismatch' : 'tree_changed',
    };

  context.tracked = await trackedEntries(checkout, binding.head);
  // Reuse only under a covering tier-3 grant (REQ-STACK-003) and a journal folder read exactly.
  if (selection === null && input.reuse !== undefined && records !== null) {
    if (!grantCovers(input.reuse.grant, records.basePlan)) context.reuseState = 'tier_unqualified';
    else {
      const index = await indexJournals(input.journal, input.run, input.store, records.approvals);
      if (index === null) context.reuseState = 'journal_unreadable';
      else {
        context.reuseState = 'granted';
        context.index = index;
      }
    }
  }
  context.journal = createJournal(input.journal, input.run);
  context.policy = input.host.policy();
  const obligations = [...input.obligations].sort(
    (one, two) =>
      order[one.step.class] - order[two.step.class] ||
      Number(one.step.needs.window) - Number(two.step.needs.window) ||
      (one.step.id < two.step.id ? -1 : 1),
  );
  const results: ObligationResult[] = [];
  let released = true;
  try {
    for (const obligation of obligations) {
      if (context.stop) {
        results.push({ step: obligation.step.id, outcome: 'not_run' });
        continue;
      }
      results.push(await runObligation(context, obligation));
    }
  } finally {
    released = await releaseHold(context);
    context.journal.close();
  }
  return {
    outcome: 'executed',
    run: input.run,
    journal: context.journal.file,
    obligations: results,
    ...(selection
      ? {
          exactAggregate: input.knownFailing!.aggregate,
          detailUnavailable: results.flatMap((entry) =>
            selection.listed.get(entry.step)?.ids === null ||
            ('evidence' in entry && entry.evidence?.files.some((file) => file.detail === null))
              ? [entry.step]
              : [],
          ),
          observations: selection.unmatched
            .map((row) => ({ ...row, observation: 'unmatched_case' }))
            .concat(
              results.flatMap((entry) =>
                'evidence' in entry && entry.evidence
                  ? observedCases(entry.step, entry.evidence, selection)
                  : [],
              ),
            ),
        }
      : {}),
    locked: context.locked,
    releases: context.releases,
    reuse: { state: context.reuseState, fresh: context.fresh },
    ...verdictOf(results, released && context.releases.length === 0),
  };
}

interface RunContext {
  readonly selection: CaseSelection | null;
  readonly input: ExecutionInput;
  readonly binding: PlanBinding;
  journal: JournalWriter | null;
  tracked: readonly TrackedEntry[];
  policy: PolicyState | null;
  readonly now: () => Date;
  sequence: number;
  hold: { readonly hold: Hold; readonly window: boolean } | null;
  /** Output and report paths of the obligations dispatched so far: the only untracked files allowed. */
  readonly written: Set<string>;
  /** The report paths of every obligation of the run. */
  readonly reports: readonly string[];
  /** Every untracked entry at the start, without ignore rules, wholly untracked folders as one. */
  baseline: ReadonlySet<string>;
  readonly locked: string[];
  readonly releases: ReleaseFailure[];
  stop: boolean;
  readonly records: ExecutionInput['records'] | null;
  readonly approval: PlanApproval | null;
  reuseState: ReuseSummary['state'];
  index: readonly IndexedDispatch[];
  /** The fresh dispatches of this run so far, for the overlap rule of reuse. */
  readonly runDispatches: RunDispatch[];
  readonly fresh: { readonly step: string; readonly reason: ReuseRefusal }[];
}

/**
 * One moment of the binding check, right before or right after a dispatch. One index of the bound
 * commit serves every untracked listing of the moment, each listing reading the working tree anew;
 * `entries` keeps the check's own list of every untracked entry once it was read.
 */
interface Moment {
  readonly when: 'before' | 'after';
  readonly index: CommitIndex;
  entries: readonly string[] | null;
}

/** A moment of the check; its index is made at the first listing and removed by `index.close()`. */
function openMoment(context: RunContext, when: Moment['when']): Moment {
  return { when, index: commitIndex(context.input.checkout, context.binding.head), entries: null };
}

/**
 * Whether the checkout and the profile are still what the binding names: `null`, or why not. At the
 * start the working tree must be exactly clean (as at admission); before and after each dispatch it
 * must hold the bound head and tree, and its only untracked, not ignored files are the outputs and
 * reports of obligations already dispatched. Before the start and before each dispatch the
 * environment and the tools, read again, must give the bound profile digest.
 */
async function boundState(
  context: RunContext,
  at: 'start' | Moment,
): Promise<'tree_changed' | 'profile_changed' | null> {
  const { input, binding } = context;
  const checkout = input.checkout;
  const moment = at === 'start' ? at : at.when;
  if (moment !== 'after') {
    let profile: string;
    try {
      profile = environmentProfileDigest(input.environment, input.tools);
    } catch {
      return 'profile_changed';
    }
    if (profile !== binding.profile) return 'profile_changed';
  }
  if ((await resolveCommit(checkout, 'HEAD')) !== binding.head) return 'tree_changed';
  if (at === 'start') {
    if (!(await isWorkingTreeClean(checkout, binding.head))) return 'tree_changed';
    // Every untracked entry as Git lists it without any ignore rule, wholly untracked folders as one
    // entry: what a step adds beyond it is checked for ignore files of its own below.
    context.baseline = new Set(await untrackedEntries(checkout, binding.head));
    return null;
  }
  if (!(await isTreeIntact(checkout, binding.head))) return 'tree_changed';
  const allowed = [...context.written];
  const outside = (path: string) =>
    !allowed.some((written) => path === written || path.startsWith(written + '/'));
  const files = await at.index.untrackedFiles();
  if (files.some(outside)) return 'tree_changed';
  // An ignore file the run did not start with could hide what a step wrote: only the ignore files
  // the run started with may make a new untracked file invisible to the check above. A new ignore
  // file is foreign wherever it lies, a declared output or report included, since its rules reach
  // beyond it. A new folder holding one is foreign too, unless rules from outside it, which it
  // cannot change, already ignore it whole (Git then lists neither it nor a file below it among the
  // untracked entries it does not ignore): its own ignore file hides nothing more.
  const shown = new Set(await at.index.untrackedFiles(true));
  at.entries = await at.index.untrackedEntries();
  for (const entry of at.entries) {
    if (context.baseline.has(entry) || !holdsIgnoreFile(checkout.repository, entry)) continue;
    if (!entry.endsWith('/')) return 'tree_changed';
    if (shown.has(entry) || files.some((path) => path.startsWith(entry))) return 'tree_changed';
  }
  return null;
}

async function releaseHold(context: RunContext): Promise<boolean> {
  const current = context.hold;
  if (current === null) return true;
  context.hold = null;
  try {
    await current.hold.release();
    return true;
  } catch (error) {
    // A hold that cannot be released keeps its job directory; nothing else runs in it.
    context.locked.push(current.hold.acquisition);
    context.releases.push({
      acquisition: current.hold.acquisition,
      code: error instanceof SlotRefusal ? error.code : null,
      helper: error instanceof SlotRefusal ? error.helper : null,
    });
    return false;
  }
}

/** The hold for a step: the load slot, or the exclusive window for a step that needs it. */
async function holdFor(context: RunContext, step: StepBody): Promise<Hold | null> {
  const window = step.needs.window;
  if (context.hold !== null && context.hold.window === window && step.resources.length === 0)
    return context.hold.hold;
  if (!(await releaseHold(context))) return null;
  try {
    const hold = await context.input.slots.acquire(
      window ? { request: 'exclusive' } : { request: 'load' },
      {
        label: 'verify',
        resources: [...step.resources],
        ...(context.input.signal ? { signal: context.input.signal } : {}),
      },
    );
    // The hold says what it is: only the window's entry counts as the window.
    context.hold = { hold, window: hold.entry === 'window' };
    return hold;
  } catch {
    return null;
  }
}

/** An evidence store that refused a write, or answered another digest than the bytes have. */
class StoreFailure extends Error {
  constructor() {
    super('evidence_unwritable');
    this.name = 'StoreFailure';
  }
}

async function store(context: RunContext, bytes: string | Uint8Array): Promise<string> {
  const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  let digest: string;
  try {
    digest = await context.input.store.put(data);
  } catch {
    throw new StoreFailure();
  }
  if (digest !== sha256(data)) throw new StoreFailure();
  return digest;
}

async function runObligation(
  context: RunContext,
  obligation: Obligation,
): Promise<ObligationResult> {
  const { step, qualification, report } = obligation;
  const blocked = (reason: BlockReason, attempts: readonly Attempt[] = []): ObligationResult => ({
    step: step.id,
    outcome: 'blocked',
    reason,
    attempts,
  });
  // Missing qualification blocks this obligation alone; the plan stays (claim 18).
  if (qualification.outcome !== 'qualified') return blocked(qualification.reason);
  const tool =
    context.input.tools.get(step.command.tool) ?? context.input.launchers?.get(step.command.tool);
  if (tool === undefined) return blocked('tool_unresolved');
  if (step.class === 'test' && report === null) return blocked('no_results');
  // A known-failing step runs before merge only when something protects it (REQ-VERIFY-012).
  if (context.selection?.omit.has(step.id) && !isProtected(context, step))
    return { step: step.id, outcome: 'known_failing' };
  // Under a covering grant every decision reads the journals again: one unreadable at the start
  // names its reason for each obligation, and one completed since may serve.
  const attempts: Attempt[] = [];
  try {
    return await reuseOrDispatch(context, obligation, tool, attempts);
  } catch (error) {
    // A store that refuses a write blocks the obligation and stops the run: a dispatch whose record
    // was not stored never starts, and one whose results were not stored stays an open start.
    if (!(error instanceof StoreFailure)) throw error;
    context.stop = true;
    return blocked('evidence_unwritable', attempts);
  }
}

async function reuseOrDispatch(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
  attempts: Attempt[],
): Promise<ObligationResult> {
  const { step } = obligation;
  const blocked = (reason: BlockReason): ObligationResult => ({
    step: step.id,
    outcome: 'blocked',
    reason,
    attempts,
  });
  if (context.reuseState === 'granted' || context.reuseState === 'journal_unreadable') {
    const reused = await reuseOriginal(context, obligation, tool);
    if (reused !== null) return reused;
  }
  for (const attempt of [1, 2] as const) {
    const done = await dispatchOnce(context, obligation, tool, attempt);
    if (done.attempt !== null) attempts.push(done.attempt);
    switch (done.kind) {
      case 'passed':
        return {
          step: step.id,
          outcome: 'passed',
          attempts,
          reused: null,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'red':
        // A failing test may run once more; a risk- or criterion-bound failure blocks at once.
        if (context.selection === null && attempt === 1 && mayRetry(step)) continue;
        context.stop = true;
        return {
          step: step.id,
          outcome: 'failed',
          ...(context.selection && step.class === 'test' && !done.evidence
            ? { reason: 'unmatched_case' as const }
            : {}),
          attempts,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'blocked':
        if (done.stop) context.stop = true;
        return blocked(done.reason);
    }
  }
  throw new Error('unreachable');
}

type Dispatched =
  | {
      readonly kind: 'passed' | 'red';
      readonly attempt: Attempt;
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly kind: 'blocked';
      readonly attempt: Attempt | null;
      readonly reason: BlockReason;
      /** Whether the run stops: anything but a missing usable result of this obligation alone. */
      readonly stop: boolean;
    };

async function dispatchOnce(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
  attempt: 1 | 2,
): Promise<Dispatched> {
  const { input, binding } = context;
  const journal = context.journal!;
  const { step, report } = obligation;
  const checkout = input.checkout.repository;
  const writable = [...step.outputs, ...(report === null ? [] : [report.path])].map(trimmed);
  // The hold first: acquiring it may wait, and nothing may pass between the checks and the start.
  const hold = await holdFor(context, step);
  if (hold === null) return { kind: 'blocked', attempt: null, reason: 'slot_refused', stop: true };
  // A measurement runs only in the exclusive window, held to its confirmed end (REQ-VERIFY-023).
  if (step.needs.window && context.hold?.window !== true)
    return { kind: 'blocked', attempt: null, reason: 'window_missing', stop: false };
  // The binding is checked once the hold is there, right before the command starts, on every attempt.
  const checkBefore = openMoment(context, 'before');
  let entriesBefore: readonly string[];
  try {
    const before = await boundState(context, checkBefore);
    if (before !== null) return { kind: 'blocked', attempt: null, reason: before, stop: true };
    // Every path the step may write is checked right before anything is removed, on every attempt:
    // an earlier attempt may have left a link on the way.
    if (!writable.every((path) => pathIsSafe(checkout, context.tracked, path)))
      return { kind: 'blocked', attempt: null, reason: 'output_unsafe', stop: attempt > 1 };
    prepareOutputs(checkout, step.outputs, report?.path ?? null);
    for (const path of writable) context.written.add(path);
    // Stale outputs were removed after the check listed the untracked entries: listed again.
    entriesBefore = await checkBefore.index.untrackedEntries();
  } finally {
    await checkBefore.index.close();
  }
  // The files are read once the moment's index is gone: the temporary folder may lie in the checkout.
  const inputsBefore = untrackedState(context, writable, entriesBefore);

  const environment = { ...hold.environment, ...input.environment };
  const dispatch: Dispatch = {
    schemaVersion: 1,
    kind: 'dispatch',
    run: input.run,
    sequence: ++context.sequence,
    step: step.id,
    attempt,
    binding,
    approval: input.admission.approval,
    effective: {
      inputs: inputsDigest(binding.tree, step, context.tracked, inputsBefore.digest),
      environment: sha256(canonicalJson(sortedEntries(environment))),
      tool: toolDigest(tool),
    },
    acquisition: hold.acquisition,
    startedAt: context.now().toISOString(),
  };
  const dispatchDigest = recordDigest(checkedRecord(dispatch, 'dispatch'));
  await store(context, canonicalJson(dispatch));
  // Journalled at start: on disk, whole, before the command can run (REQ-VERIFY-007).
  journal.append({ entry: 'start', sequence: dispatch.sequence, dispatch: dispatchDigest });

  const stdout: Buffer[] = [];
  let stdoutBytes = 0;
  let overflow = false;
  let result: unknown;
  let thrown = false;
  try {
    result = await hold.run(
      {
        executable: tool.executable,
        cwd: local(checkout, step.command.cwd),
        args: [...tool.args, ...step.command.args],
        env: input.environment,
        // Exactly the bound environment: nothing of the verifier's own environment reaches the job.
        inherit: false,
      },
      {
        output(channel, bytes) {
          if (channel !== 'stdout' || report?.stdout !== true) return;
          stdoutBytes += bytes.length;
          if (stdoutBytes <= maximumReportBytes) stdout.push(bytes);
          else overflow = true;
        },
      },
    );
  } catch (error) {
    result = error;
    thrown = true;
  }
  const stopped = classifyRun(result, thrown);
  // The slot API stops a job at the hold's runtime limit; when that stop is read without its reason
  // recorded (a failed cancellation write, the job's own time limit firing first), an end at or after
  // the deadline is still a stop, never a recorded completion.
  const classified =
    stopped.outcome === 'ended' && stopped.cancel === null && Date.now() >= hold.deadline
      ? { ...stopped, cancel: 'runtime_limit' as const }
      : stopped;
  const started = Date.parse(dispatch.startedAt);
  const ran = (passed: boolean) => context.runDispatches.push({ step, started, passed });
  const ended = classified.outcome === 'ended';
  if (classified.outcome === 'end_unconfirmed') {
    // The job may still run: its hold and job directory stay; nothing more runs in this run.
    context.locked.push(hold.acquisition);
    context.hold = null;
  }
  const checkAfter = openMoment(context, 'after');
  let tree: ExecutionRecordV2['tree'];
  let entriesAfter: readonly string[] | null;
  try {
    tree = ended
      ? (await boundState(context, checkAfter)) === null
        ? 'intact'
        : 'changed'
      : 'unknown';
    // Nothing is written between the check's list of the untracked entries and the inputs below,
    // so the check's own list serves.
    entriesAfter = ended
      ? (checkAfter.entries ?? (await checkAfter.index.untrackedEntries()))
      : null;
  } finally {
    await checkAfter.index.close();
  }
  // The inputs right after the command, beside those right before it: an original whose inputs
  // moved while it ran is never taken over. The files are read once the moment's index is gone.
  const after = entriesAfter === null ? null : untrackedState(context, writable, entriesAfter);
  const execution: ExecutionRecordV2 = {
    schemaVersion: 2,
    inputs:
      after === null
        ? null
        : {
            before: dispatch.effective.inputs,
            after: inputsDigest(binding.tree, step, context.tracked, after.digest),
          },
    kind: 'verify-execution',
    dispatch: dispatchDigest,
    outcome: classified.outcome,
    exit: classified.exit,
    failure: classified.failure,
    jobDirectory: classified.outcome === 'end_unconfirmed' ? 'locked' : 'free',
    cancel: classified.cancel,
    tree,
    environment: {
      platform: input.host.platform,
      arch: input.host.arch,
      host: input.host.host,
      helper: input.host.helper(hold.acquisition),
      policy: context.policy,
    },
    endedAt: context.now().toISOString(),
  };
  const executionDigest = await store(context, executionRecordText(execution));
  const attemptOf = (record: string | null): Attempt => ({
    attempt,
    sequence: dispatch.sequence,
    dispatch: dispatchDigest,
    execution: executionDigest,
    record,
    outcome: classified.outcome,
  });
  // No recorded completion: no receipt, never green, never retried (REQ-VERIFY-007, -013). A job
  // the slot API stopped (its runtime limit or a requested cancellation) is one, whatever its exit.
  if (!ended || classified.exit === null || classified.cancel !== null) {
    journal.append({
      entry: 'interrupted',
      sequence: dispatch.sequence,
      dispatch: dispatchDigest,
      execution: executionDigest,
    });
    ran(false);
    return { kind: 'blocked', attempt: attemptOf(null), reason: 'interrupted', stop: true };
  }
  const exit = classified.exit;

  // The report: the step's own file, or its captured stdout saved at the report path, written only
  // while the path is still safe.
  let reportData: Buffer | null = null;
  if (report !== null) {
    if (report.stdout) {
      if (classified.complete && !overflow && pathIsSafe(checkout, context.tracked, report.path)) {
        try {
          writeFileSync(local(checkout, report.path), Buffer.concat(stdout), { flag: 'wx' });
          reportData = reportBytes(checkout, report.path);
        } catch {
          reportData = null;
        }
      }
    } else reportData = reportBytes(checkout, report.path);
  }
  const reportDigest = reportData === null ? null : await store(context, reportData);
  let evidence: RunnerEvidence | null = null;
  if (step.class === 'test' && report !== null && reportDigest !== null) {
    const answer = await input.adapter.evidence(
      step,
      report.path,
      exit,
      context.selection ? reportDigest : undefined,
    );
    if (answer.outcome === 'answered' && answer.output.step === step.id) {
      const { step: _step, ...rest } = answer.output;
      if (
        !context.selection ||
        (rest.reportDigest === reportDigest && matchesCases(context.selection, step.id, rest))
      )
        evidence = rest;
    }
  }
  const cases = step.class === 'test' ? (evidence?.cases ?? null) : null;
  const outputs =
    step.outputs.length === 0
      ? null
      : await store(context, outputManifest(checkout, step.outputs, report?.path ?? null));
  const usable =
    step.class !== 'test' ||
    (cases !== null &&
      cases.passed > 0 &&
      // An image obligation needs its own capture evidence; image evidence covers only it.
      (!step.needs.capture || (evidence!.fingerprint !== null && evidence!.images.length > 0)));
  const passed = exit === 0 && (cases === null || cases.failed === 0) && usable;
  const record: StepRecord = {
    schemaVersion: 1,
    kind: 'step-record',
    run: input.run,
    step: step.id,
    class: step.class,
    attempt,
    outcome: passed ? 'passed' : 'failed',
    origin: 'fresh',
    receipt: {
      dispatch: dispatchDigest,
      endedAt: execution.endedAt,
      exit,
      report: reportDigest,
      cases,
      outputs,
    },
    original: null,
  };
  const recordText = canonicalJson(checkedRecord(record, 'step-record'));
  const recordDigestValue = await store(context, recordText);
  journal.append({
    entry: 'end',
    sequence: dispatch.sequence,
    dispatch: dispatchDigest,
    record: recordDigestValue,
    execution: executionDigest,
  });
  const done = attemptOf(recordDigestValue);
  ran(passed && tree === 'intact');
  // A command that changed the bound tree leaves nothing to trust after it.
  if (tree !== 'intact')
    return { kind: 'blocked', attempt: done, reason: 'tree_changed', stop: true };
  if (context.selection && step.class === 'test' && !evidence && exit === 0)
    return { kind: 'blocked', attempt: done, reason: 'unmatched_case', stop: true };
  if (passed) return { kind: 'passed', attempt: done, cases, evidence };
  // Red evidence: the command failed or its report names failed cases.
  if (exit !== 0 || (cases !== null && cases.failed > 0))
    return { kind: 'red', attempt: done, cases, evidence };
  return { kind: 'blocked', attempt: done, reason: 'no_results', stop: false };
}

/**
 * The digest of a step's effective inputs (REQ-VERIFY-007): the bound tree's object ID (a step may
 * read any tracked file, shared configuration, lock files and the runner's configuration included,
 * whatever its declared scope, so the scope never narrows what is bound), the step's input scope with
 * every tracked file and link within it by path, mode and object, and the state of every untracked
 * file (`untrackedState`). The run starts only on a
 * clean checkout, so every untracked file a step can read was written during the run (by an earlier
 * step) or is ignored; both are in the untracked state. The environment and the tool are bound by
 * their own digests.
 */
function inputsDigest(
  tree: string,
  step: StepBody,
  tracked: readonly TrackedEntry[],
  ignored: string,
): string {
  const entries = tracked
    .filter((entry) => entry.mode !== '040000' && scopeCovers(step.inputs, entry.path))
    .map((entry) => [entry.path, entry.mode, entry.object]);
  return sha256(canonicalJson({ tree, inputs: step.inputs, entries, ignored }));
}

// Approval reasons that protect a known-failing step: a consumer of the change (`affected`), a
// risk class, a criterion or a changed test. Mandatory groups and fixed steps are checked separately.
const protectingReasons: ReadonlySet<string> = new Set([
  'affected',
  'risk',
  'criterion',
  'changed_test',
]);

/**
 * Whether a known-failing step is protected (REQ-VERIFY-012): it is bound to a criterion or a risk
 * class the contract names, a member is a criterion test of the contract or a changed path of the
 * plan, or a group holding it runs for a consumer, risk, criterion or changed-test reason.
 */
function isProtected(context: RunContext, step: StepBody): boolean {
  const records = context.records!;
  const { contract, basePlan } = records;
  const mandatory = mandatoryGroups(basePlan, contract);
  if (
    step.fixed ||
    basePlan.groups.some((group) => group.steps.includes(step.id) && mandatory.has(group.group))
  )
    return true;
  if (step.criteria.length > 0) return true;
  if (step.risks.some((risk) => contract.risks.includes(risk))) return true;
  if (
    step.members.some((member) => contract.criteria.some((entry) => entry.tests.includes(member)))
  )
    return true;
  if (step.members.some((member) => basePlan.changed.includes(member))) return true;
  const groups = new Set(
    basePlan.groups.filter((group) => group.steps.includes(step.id)).map((group) => group.group),
  );
  return context.approval!.decisions.some(
    (decision) =>
      groups.has(decision.group) &&
      decision.decision === 'run' &&
      protectingReasons.has(decision.reason),
  );
}

/**
 * Takes over an original result for the obligation when one may stand for it now (claim 3): the
 * bound state is checked first, a step with resources never reuses (its data comes from a lease),
 * and the reused step record names the original. `null` when the obligation must run fresh; the
 * reason is kept in the run's reuse summary.
 */
async function reuseOriginal(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
): Promise<ObligationResult | null> {
  const { input, binding } = context;
  const { step, report } = obligation;
  const fresh = (reason: ReuseRefusal) => {
    context.fresh.push({ step: step.id, reason });
    return null;
  };
  if (step.resources.length > 0) return fresh('inputs_changed');
  const checkout = input.checkout.repository;
  const writable = [...step.outputs, ...(report === null ? [] : [report.path])].map(trimmed);
  const check = openMoment(context, 'before');
  let index: Awaited<ReturnType<typeof indexJournals>>;
  let entries: readonly string[];
  try {
    if ((await boundState(context, check)) !== null) return null;
    // The journal folder is read again for every decision: another run may have added to it.
    index = await indexJournals(input.journal, input.run, input.store, context.records!.approvals);
    if (index === null) return fresh('journal_unreadable');
    entries = await check.index.untrackedEntries();
  } finally {
    await check.index.close();
  }
  // The files are read once the moment's index is gone, as before a dispatch.
  const state = untrackedState(context, writable, entries);
  if (state.unbound) return fresh('inputs_unbound');
  const outputs =
    step.outputs.length === 0 ? null : outputManifest(checkout, step.outputs, report?.path ?? null);
  if (outputs !== null && outputs.includes('"outside:')) return fresh('outputs_changed');
  const resume = input.reuse?.resume ?? null;
  const resumed =
    resume === null
      ? new Set<string>()
      : await resumedOriginals(input.journal, resume, index, input.store);
  const choice = await chooseOriginal({
    step,
    index,
    runDispatches: context.runDispatches,
    resume,
    resumeContract: context.records!.contract,
    resumed,
    current: {
      binding,
      adapter: {
        name: context.records!.basePlan.adapter.name,
        version: context.records!.basePlan.adapter.version,
      },
      effective: {
        inputs: inputsDigest(binding.tree, step, context.tracked, state.digest),
        environment: sha256(canonicalJson(sortedEntries(input.environment))),
        tool: toolDigest(tool),
      },
      host: input.host.host,
      platform: input.host.platform,
      arch: input.host.arch,
      outputs,
    },
    store: input.store,
    checkout: input.checkout,
  });
  if (choice.outcome === 'refused') return fresh(choice.reason);
  const original = choice.original;
  // The original's report goes back on disk from the store, where later steps may read it: what
  // they find there is what the original left. An original whose report was not stored (none
  // written, or one too large to keep) cannot put it back and is not taken over.
  if (report !== null) {
    const path = trimmed(report.path);
    const digest = original.terminal.record.receipt!.report;
    if (digest === null) return fresh('incomplete_receipt');
    const bytes = await readEvidence(input.store, digest);
    if (bytes === null || !pathIsSafe(checkout, context.tracked, path))
      return fresh('outputs_changed');
    prepareOutputs(checkout, [], path);
    writeFileSync(local(checkout, path), bytes, { flag: 'wx' });
  }
  const record: StepRecord = {
    schemaVersion: 1,
    kind: 'step-record',
    run: input.run,
    step: step.id,
    class: step.class,
    attempt: 1,
    outcome: 'passed',
    origin: 'reused',
    receipt: null,
    original: {
      record: original.terminal.recordDigest,
      run: original.run,
      head: original.dispatch.binding.head,
      tree: original.dispatch.binding.tree,
      base: original.dispatch.binding.base,
    },
  };
  const digest = await store(context, canonicalJson(checkedRecord(record, 'step-record')));
  // The run's reuse list: what it took over, for a later resume of this run.
  appendReuseList(input.journal, input.run, {
    dispatch: original.digest,
    record: digest,
    step: step.id,
  });
  // The original's outputs stay as they are; later checks allow them like dispatched ones.
  for (const path of [...step.outputs, ...(report === null ? [] : [report.path])])
    context.written.add(trimmed(path));
  return {
    step: step.id,
    outcome: 'passed',
    attempts: [],
    reused: { record: digest, original: original.terminal.recordDigest, run: original.run },
    cases: original.terminal.record.receipt!.cases,
    evidence: null,
  };
}
