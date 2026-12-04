// Execution of an admitted verification plan (REQ-VERIFY-007, -011, -013; claims 9 and 18; record
// 0004 decisions 5, 6 and 11; record 0007 decision 8). Each obligation runs through the slot API and
// so through the supervisor; each dispatch is journalled before its command starts, and on a
// recorded completion it gets a step record with its receipt. What the supervisor reported (the
// outcome class, a helper failure, the environment) is kept beside it. A run never turns green
// without usable results or cases, never retries a helper, supervisor or slot failure, and stops
// at red evidence or at any end it cannot confirm.
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import type {
  EvidenceStore,
  Qualification,
  RunnerEvidence,
  StackAdapter,
} from '@temrax/core/evidence';
import type { StepReport } from '@temrax/schema/stack-protocol';
import type {
  CaseCounts,
  Dispatch,
  PlanBinding,
  StepBody,
  StepRecord,
} from '@temrax/schema/verify';
import { SlotRefusal, type Hold, type RunOutcome, type Slots } from '@temrax/slots';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { runEnvironment } from '@temrax/supervisor/host';
import type { Admission } from './admission.ts';
import { canonicalJson, checkedRecord, recordDigest, sha256 } from './canonical.ts';
import {
  executionRecordText,
  type ExecutionOutcome,
  type ExecutionRecord,
  type HelperIdentity,
  type PolicyState,
} from './execution-record.ts';
import {
  isTreeIntact,
  resolveCommit,
  trackedEntries,
  type GitRepository,
  type TrackedEntry,
} from './git.ts';
import { createJournal, type JournalWriter } from './journal.ts';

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
  /** The environment profile: tools by name and the explicit environment of every step. */
  readonly tools: ReadonlyMap<string, ToolCommand>;
  readonly environment: Readonly<Record<string, string>>;
  readonly store: EvidenceStore;
  /** Absolute folder of the run journals, outside the checkout. */
  readonly journal: string;
  readonly host: ExecutionHost;
  readonly signal?: AbortSignal;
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
  | 'interrupted'
  | 'slot_refused'
  | 'tree_changed';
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
      readonly cases: CaseCounts | null;
      readonly evidence: RunnerEvidence | null;
    }
  | {
      readonly step: string;
      readonly outcome: 'failed';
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
  | { readonly step: string; readonly outcome: 'not_run' };
/** The run's verdict in the reasons of the verify result format (REQ-VERIFY-021). */
export type RunVerdict =
  | { readonly verdict: 'passed'; readonly reason: null }
  | { readonly verdict: 'failed'; readonly reason: 'red_evidence' }
  | {
      readonly verdict: 'blocked';
      readonly reason:
        'runner_unqualified' | 'window_missing' | 'no_results' | 'interrupted' | 'stale_plan';
    };
export type ExecutionRun =
  | ({
      readonly outcome: 'executed';
      readonly run: string;
      /** The journal file of this run. */
      readonly journal: string;
      readonly obligations: readonly ObligationResult[];
      /** Slot holds left with an unconfirmed end: their job directories stay locked. */
      readonly locked: readonly string[];
    } & RunVerdict)
  | {
      readonly outcome: 'refused';
      readonly reason:
        'unbound_obligations' | 'profile_mismatch' | 'tree_changed' | 'journal_inside_checkout';
    };

const runPattern = /^[0-9a-f]{32}$/u;
const maximumReportBytes = 64 * 1024 * 1024;
const order: Readonly<Record<StepBody['class'], number>> = { build: 0, static: 1, test: 2 };

const sortedEntries = (values: Readonly<Record<string, string>>) =>
  Object.keys(values)
    .sort()
    .map((name) => [name, sha256(values[name]!)]);

/**
 * The digest of an environment profile: every variable by name with the SHA-256 of its value, and
 * every tool with the SHA-256 of its executable and of each absolute file among its arguments. The
 * binding's `profile` must be this digest: a plan approved for one profile never runs with another.
 */
export function environmentProfileDigest(
  environment: Readonly<Record<string, string>>,
  tools: ReadonlyMap<string, ToolCommand>,
): string {
  const toolDigests = [...tools.keys()].sort().map((name) => [name, toolDigest(tools.get(name)!)]);
  return sha256(canonicalJson({ environment: sortedEntries(environment), tools: toolDigests }));
}

const fileDigests = new Map<string, string>();
function fileDigest(path: string): string {
  const known = fileDigests.get(path);
  const status = lstatSync(path, { bigint: true });
  const key = `${path}\0${status.size}\0${status.mtimeNs}\0${status.ino}`;
  if (known !== undefined && known.startsWith(key + '\0')) return known.slice(key.length + 1);
  if (!status.isFile()) throw new TypeError('A tool file must be a regular file');
  const digest = sha256(readFileSync(path));
  fileDigests.set(path, key + '\0' + digest);
  return digest;
}

function toolDigest(tool: ToolCommand): string {
  if (!isAbsolute(tool.executable)) throw new TypeError('A tool executable must be absolute');
  const files = tool.args.filter((arg) => isAbsolute(arg)).map((arg) => [arg, fileDigest(arg)]);
  return sha256(
    canonicalJson({ executable: fileDigest(tool.executable), args: [...tool.args], files }),
  );
}

function isInside(folder: string, path: string): boolean {
  const between = relative(folder, path);
  return between === '' || (!between.startsWith('..') && !isAbsolute(between));
}

const local = (checkout: string, path: string) => join(checkout, ...path.split('/'));
const trimmed = (path: string) => (path.endsWith('/') ? path.slice(0, -1) : path);

/**
 * Whether an output or report path may be removed and written: it is no tracked file and holds
 * none, and no folder on its way inside the checkout is a link.
 */
function outputIsSafe(checkout: string, tracked: readonly TrackedEntry[], path: string): boolean {
  const own = trimmed(path);
  if (own.length === 0) return false;
  if (tracked.some((entry) => entry.path === own || entry.path.startsWith(own + '/'))) return false;
  const parts = own.split('/');
  for (let index = 1; index < parts.length; index += 1) {
    const folder = local(checkout, parts.slice(0, index).join('/'));
    try {
      if (!lstatSync(folder).isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      return false;
    }
  }
  return true;
}

/** Removes stale outputs and the report, and creates the report's folder. */
function prepareOutputs(checkout: string, paths: readonly string[], report: string | null) {
  for (const path of paths)
    rmSync(local(checkout, trimmed(path)), { recursive: true, force: true });
  if (report !== null) {
    const parts = report.split('/');
    if (parts.length > 1)
      mkdirSync(local(checkout, parts.slice(0, -1).join('/')), { recursive: true });
  }
}

/** The files below the step's outputs after the run, by path with their SHA-256, as a document. */
function outputManifest(checkout: string, outputs: readonly string[]): string {
  const files: [string, string][] = [];
  const walk = (path: string) => {
    let status;
    try {
      status = lstatSync(local(checkout, path));
    } catch {
      return;
    }
    if (status.isSymbolicLink()) files.push([path, 'link']);
    else if (status.isFile()) files.push([path, sha256(readFileSync(local(checkout, path)))]);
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
  /** Captured output was complete; a stdout report needs it. */
  readonly complete: boolean;
}

/** The outcome class of one protected run, from what the slot API returned or threw. */
function classifyRun(result: RunOutcome | unknown, thrown: boolean): Classified {
  if (thrown) {
    if (result instanceof SlotRefusal) {
      if (
        (result.code === 'helper_start_failed' || result.code === 'policy_blocked') &&
        result.helper
      )
        return {
          outcome: result.helper.outcome,
          exit: null,
          failure: result.helper,
          complete: false,
        };
      if (result.code === 'end_unconfirmed')
        return { outcome: 'end_unconfirmed', exit: null, failure: result.helper, complete: false };
      // Every other refusal of `run` comes before a launch: the job never started.
      return { outcome: 'launch_refused', exit: null, failure: null, complete: false };
    }
    // Anything else is not proven: the end stays unconfirmed (fail closed).
    return { outcome: 'end_unconfirmed', exit: null, failure: null, complete: false };
  }
  const run = result as RunOutcome;
  switch (run.outcome) {
    case 'ended':
      return {
        outcome: 'ended',
        exit: run.exitCode,
        failure: null,
        complete: run.output === 'complete',
      };
    case 'launch_failed':
    case 'crash_cleanup':
      if (run.helper !== undefined)
        return { outcome: run.helper.outcome, exit: null, failure: run.helper, complete: false };
      return run.outcome === 'launch_failed'
        ? { outcome: 'launch_refused', exit: null, failure: null, complete: false }
        : { outcome: 'ended', exit: null, failure: null, complete: false };
    case 'unconfirmed':
      return {
        outcome: 'end_unconfirmed',
        exit: null,
        failure: run.helper ?? null,
        complete: false,
      };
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
  interrupted: 'interrupted',
  slot_refused: 'interrupted',
  tree_changed: 'stale_plan',
};

function verdictOf(results: readonly ObligationResult[]): RunVerdict {
  if (results.some((result) => result.outcome === 'failed'))
    return { verdict: 'failed', reason: 'red_evidence' };
  const blocked = results.find((result) => result.outcome === 'blocked');
  if (blocked !== undefined) return { verdict: 'blocked', reason: blockedReasons[blocked.reason] };
  if (results.some((result) => result.outcome === 'not_run'))
    return { verdict: 'blocked', reason: 'interrupted' };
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
 * longer holds the bound head and tree, or the journal would lie inside the checkout.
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
  let profile: string;
  try {
    profile = environmentProfileDigest(input.environment, input.tools);
  } catch {
    // A tool whose executable or files cannot be read is no profile at all.
    return { outcome: 'refused', reason: 'profile_mismatch' };
  }
  if (profile !== binding.profile) return { outcome: 'refused', reason: 'profile_mismatch' };
  const intact = async () =>
    (await resolveCommit(checkout, 'HEAD')) === binding.head &&
    (await isTreeIntact(checkout, binding.head));
  if (!(await intact())) return { outcome: 'refused', reason: 'tree_changed' };

  const tracked = await trackedEntries(checkout, binding.head);
  const journal = createJournal(input.journal, input.run);
  const policy = input.host.policy();
  const obligations = [...input.obligations].sort(
    (one, two) =>
      order[one.step.class] - order[two.step.class] ||
      Number(one.step.needs.window) - Number(two.step.needs.window) ||
      (one.step.id < two.step.id ? -1 : 1),
  );
  const context: RunContext = {
    input,
    binding,
    journal,
    tracked,
    policy,
    now,
    intact,
    sequence: 0,
    hold: null,
    locked: [],
    stop: false,
  };
  const results: ObligationResult[] = [];
  try {
    for (const obligation of obligations) {
      if (context.stop) {
        results.push({ step: obligation.step.id, outcome: 'not_run' });
        continue;
      }
      results.push(await runObligation(context, obligation));
    }
  } finally {
    await releaseHold(context);
  }
  return {
    outcome: 'executed',
    run: input.run,
    journal: journal.file,
    obligations: results,
    locked: context.locked,
    ...verdictOf(results),
  };
}

interface RunContext {
  readonly input: ExecutionInput;
  readonly binding: PlanBinding;
  readonly journal: JournalWriter;
  readonly tracked: readonly TrackedEntry[];
  readonly policy: PolicyState | null;
  readonly now: () => Date;
  readonly intact: () => Promise<boolean>;
  sequence: number;
  hold: { readonly hold: Hold; readonly window: boolean } | null;
  locked: string[];
  stop: boolean;
}

async function releaseHold(context: RunContext): Promise<boolean> {
  const current = context.hold;
  if (current === null) return true;
  context.hold = null;
  try {
    await current.hold.release();
    return true;
  } catch {
    // A hold that cannot be released keeps its job directory; nothing else runs in it.
    context.locked.push(current.hold.acquisition);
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
    context.hold = { hold, window };
    return hold;
  } catch {
    return null;
  }
}

async function store(context: RunContext, bytes: string | Uint8Array): Promise<string> {
  const data = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  const digest = await context.input.store.put(data);
  if (digest !== sha256(data)) throw new Error('evidence-store-digest-mismatch');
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
  const tool = context.input.tools.get(step.command.tool);
  if (tool === undefined) return blocked('tool_unresolved');
  const checkout = context.input.checkout.repository;
  const writable = [...step.outputs, ...(report === null ? [] : [report.path])];
  if (!writable.every((path) => outputIsSafe(checkout, context.tracked, path)))
    return blocked('output_unsafe');
  if (step.class === 'test' && report === null) return blocked('no_results');

  const attempts: Attempt[] = [];
  for (const attempt of [1, 2] as const) {
    const done = await dispatchOnce(context, obligation, tool, attempt);
    if (done.attempt !== null) attempts.push(done.attempt);
    switch (done.kind) {
      case 'passed':
        return {
          step: step.id,
          outcome: 'passed',
          attempts,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'red':
        // A failing test may run once more; a risk- or criterion-bound failure blocks at once.
        if (attempt === 1 && mayRetry(step)) continue;
        context.stop = true;
        return {
          step: step.id,
          outcome: 'failed',
          attempts,
          cases: done.cases,
          evidence: done.evidence,
        };
      case 'blocked':
        if (done.stop) context.stop = true;
        return blocked(done.reason, attempts);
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
      /** Whether the run stops: an interruption, a refused slot or a changed tree. */
      readonly stop: boolean;
    };

async function dispatchOnce(
  context: RunContext,
  obligation: Obligation,
  tool: ToolCommand,
  attempt: 1 | 2,
): Promise<Dispatched> {
  const { input, binding } = context;
  const { step, report } = obligation;
  const checkout = input.checkout.repository;
  // The bound tree is checked right before the command starts.
  if (!(await context.intact()))
    return { kind: 'blocked', attempt: null, reason: 'tree_changed', stop: true };
  const hold = await holdFor(context, step);
  if (hold === null) return { kind: 'blocked', attempt: null, reason: 'slot_refused', stop: true };
  prepareOutputs(checkout, step.outputs, report?.path ?? null);
  if (report !== null) rmSync(local(checkout, report.path), { recursive: true, force: true });

  const extra = { ...hold.environment, ...input.environment };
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
      inputs: inputsDigest(binding.tree, step, context.tracked),
      environment: sha256(canonicalJson(sortedEntries(runEnvironment(extra)))),
      tool: toolDigest(tool),
    },
    acquisition: hold.acquisition,
    startedAt: context.now().toISOString(),
  };
  const dispatchDigest = recordDigest(checkedRecord(dispatch, 'dispatch'));
  await store(context, canonicalJson(dispatch));
  // Journalled at start: on disk before the command can run (REQ-VERIFY-007).
  context.journal.append({ entry: 'start', sequence: dispatch.sequence, dispatch: dispatchDigest });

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
  const classified = classifyRun(result, thrown);
  const ended = classified.outcome === 'ended';
  if (classified.outcome === 'end_unconfirmed') {
    // The job may still run: its hold and job directory stay; nothing more runs in this run.
    context.locked.push(hold.acquisition);
    context.hold = null;
  }
  const tree = ended ? ((await context.intact()) ? 'intact' : 'changed') : 'unknown';
  const execution: ExecutionRecord = {
    schemaVersion: 1,
    kind: 'verify-execution',
    dispatch: dispatchDigest,
    outcome: classified.outcome,
    exit: classified.exit,
    failure: classified.failure,
    jobDirectory: classified.outcome === 'end_unconfirmed' ? 'locked' : 'free',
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
  // No recorded completion: no receipt, never green, never retried (REQ-VERIFY-007, -013).
  if (!ended || classified.exit === null) {
    context.journal.append({
      entry: 'interrupted',
      sequence: dispatch.sequence,
      dispatch: dispatchDigest,
      execution: executionDigest,
    });
    return { kind: 'blocked', attempt: attemptOf(null), reason: 'interrupted', stop: true };
  }
  const exit = classified.exit;

  // The report: the step's own file, or its captured stdout saved at the report path.
  let reportData: Buffer | null = null;
  if (report !== null) {
    if (report.stdout) {
      if (classified.complete && !overflow) {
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
    const answer = await input.adapter.evidence(step, report.path, exit);
    if (answer.outcome === 'answered' && answer.output.step === step.id) {
      const { step: _step, ...rest } = answer.output;
      evidence = rest;
    }
  }
  const cases = step.class === 'test' ? (evidence?.cases ?? null) : null;
  const outputs =
    step.outputs.length === 0 ? null : await store(context, outputManifest(checkout, step.outputs));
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
  context.journal.append({
    entry: 'end',
    sequence: dispatch.sequence,
    dispatch: dispatchDigest,
    record: recordDigestValue,
    execution: executionDigest,
  });
  const done = attemptOf(recordDigestValue);
  // A command that changed the bound tree leaves nothing to trust after it.
  if (tree !== 'intact')
    return { kind: 'blocked', attempt: done, reason: 'tree_changed', stop: true };
  if (passed) return { kind: 'passed', attempt: done, cases, evidence };
  // Red evidence: the command failed or its report names failed cases.
  if (exit !== 0 || (cases !== null && cases.failed > 0))
    return { kind: 'red', attempt: done, cases, evidence };
  return { kind: 'blocked', attempt: done, reason: 'no_results', stop: false };
}

/**
 * The digest of a step's effective inputs: the bound tree, the step's input scope and every
 * tracked file and link within it by mode and object. Ignored files are not part of it.
 */
function inputsDigest(tree: string, step: StepBody, tracked: readonly TrackedEntry[]): string {
  const within = (path: string) =>
    step.inputs === 'repository' ||
    step.inputs.some((prefix) =>
      prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix,
    );
  const entries = tracked
    .filter((entry) => entry.mode !== '040000' && within(entry.path))
    .map((entry) => [entry.path, entry.mode, entry.object]);
  return sha256(canonicalJson({ tree, inputs: step.inputs, entries }));
}
