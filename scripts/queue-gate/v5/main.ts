// Queue-gate wrapper version 5. Read the proposed tree as Git data. P plans, V runs the
// assigned work without credentials and G judges the exact group. A single-user repair
// still needs CI, valid queue subjects and a runnable next workflow. It never launches
// the potentially broken pin that it replaces.

import { spawnSync } from 'node:child_process';
import {
  accessSync,
  appendFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, posix } from 'node:path';

import {
  auditWindow,
  baseAudit,
  baseAuditLine,
  type BaseAuditReason,
  type AuditClock,
} from './base-audit.ts';
import { ENFORCING } from './enforcing.ts';
import { launcherGraph } from './imports.ts';
import { exactJsonOf, isRecord, parseExactJson, utf8 } from './json.ts';
import { assignmentOf, checkPythonAction, DIGEST, matrixOf, partDigests, sha256 } from './parts.ts';
import { readModule } from './module.ts';
import { approvedRepair, repairRequest } from './repair-approval.ts';
import { queueEntry, repairOnly } from './repair.ts';
import { queueRunner, RUNNER_OUTPUT } from './runner.ts';
import {
  mergeGroupOf,
  pullRequestBaseOf,
  pullRequestSubject,
  queueSubject,
  workflowEntries,
  type RulesRead,
  type RunEnvironment,
  type SubjectGit,
  type SubjectReason,
} from './subject.ts';
import {
  INSTALL_TIMEOUT_MS,
  pick,
  prepareTool,
  queuePlanArguments,
  runGate,
  runTool,
  VERIFY_DOMAIN_BLOCKED,
  VERIFY_TIMEOUT_MS,
  verifyRunArguments,
  type GateRun,
  type GateStageOneB,
  type QueueRunTarget,
  type Pin,
  type ProcessAnswer,
  type Tool,
  type ToolSources,
} from './tool.ts';
import { regularFileOf } from './tree.ts';
import {
  CONFIG_PATH,
  PIN_PATH,
  pinOf,
  stageOf,
  wouldRun,
  type Stage,
  type WouldRunReason,
  type WouldRunSources,
} from './would-run.ts';
import { REQUIRED_PATH } from './workflow.ts';

/** This launcher, as the workflow step names it. */
export const SELF = 'scripts/queue-gate/v5/main.ts';
export const VERSION = 'v5';
const API_TIMEOUT_MS = 20_000;
const PAGE = 100;
const COMMIT = /^[0-9a-f]{40}$/u;

export type PinReason = 'pin_unknown' | 'pin_unsupported';
export type GateReason =
  | BaseAuditReason
  | 'plan_failed'
  | 'tool_unavailable'
  | 'queue_run_blocked'
  | 'queue_run_void'
  | 'queue_run_refused'
  | 'queue_run_failed';

/** What became of the pinned gate in this run. */
export type GateResult =
  | { readonly kind: 'not_started' }
  | { readonly kind: 'tool_unavailable' }
  | {
      readonly kind: 'ran';
      /** The exit status; null when a signal or the time limit ended the gate. */
      readonly exit: number | null;
      /** Whether its output folder holds a decision record as a regular file. */
      readonly decided: boolean;
    };

/** The wrapper's outcome: the would-decision, and whether the run is red. */
export interface Outcome {
  readonly mode: 'queue' | 'pull_request';
  readonly stage: Stage;
  readonly subjectReasons: readonly SubjectReason[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly WouldRunReason[];
  readonly gateReasons: readonly GateReason[];
  /** Whether the pinned gate reported a decision. */
  readonly decided: boolean;
  readonly decision: 'would-pass' | 'would-block';
  readonly red: boolean;
  readonly repair: boolean;
}

/** The gate's reason by its result: none for a gate not started or passed. */
export function gateReasonOf(gate: GateResult): GateReason | null {
  if (gate.kind === 'not_started') return null;
  if (gate.kind === 'tool_unavailable') return 'tool_unavailable';
  switch (gate.exit) {
    case 0:
      return gate.decided ? null : 'queue_run_failed';
    case 1:
      return 'queue_run_blocked';
    case 2:
      return 'queue_run_void';
    case 3:
      return 'queue_run_refused';
    default:
      return 'queue_run_failed';
  }
}

/** Whether the gate reported a decision: it ended with 0, 1 or 2 and left its decision record. */
export function decidedBy(gate: GateResult): boolean {
  return (
    gate.kind === 'ran' && (gate.exit === 0 || gate.exit === 1 || gate.exit === 2) && gate.decided
  );
}

export interface DecideInput {
  readonly mode: Outcome['mode'];
  readonly stage: Stage;
  readonly subjectReasons: readonly SubjectReason[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly WouldRunReason[];
  readonly gate: GateResult;
  readonly repair: boolean;
  readonly planFailed?: boolean;
  readonly auditFailure?: BaseAuditReason | null;
}

/** An unreadable successor always blocks. At the required stage any reason blocks. */
export function decide(input: DecideInput): Outcome {
  const gateReason = gateReasonOf(input.gate);
  const gateReasons: GateReason[] = [
    ...(input.planFailed ? (['plan_failed'] as const) : []),
    ...(gateReason === null ? [] : [gateReason]),
    ...(input.auditFailure ? [input.auditFailure] : []),
  ];
  const decided = decidedBy(input.gate);
  const any =
    input.subjectReasons.length +
      input.pinReasons.length +
      input.wouldRunReasons.length +
      gateReasons.length >
    0;
  return {
    mode: input.mode,
    stage: input.stage,
    subjectReasons: input.subjectReasons,
    pinReasons: input.pinReasons,
    wouldRunReasons: input.wouldRunReasons,
    gateReasons,
    decided,
    decision: any ? 'would-block' : 'would-pass',
    red:
      !!input.auditFailure ||
      input.wouldRunReasons.length > 0 ||
      (input.stage === 'required' && any),
    repair: input.repair,
  };
}

/** The rules of `main` in one line per rule: type, source, and each workflows entry. */
export function rulesSummary(rules: unknown): string[] {
  const shown = (value: unknown) => JSON.stringify(value) ?? 'undefined';
  if (!Array.isArray(rules)) return ['- the rules of main were not read'];
  return rules.map((rule) => {
    if (!isRecord(rule)) return '- (a rule that is no object)';
    const parameters = isRecord(rule.parameters) ? rule.parameters : {};
    const entries = Array.isArray(parameters.workflows)
      ? `: ${parameters.workflows.map((entry) => shown(entry)).join('; ')}`
      : '';
    return `- ${shown(rule.type)} (${shown(rule.ruleset_source_type)} ${shown(rule.ruleset_id)})${entries}`;
  });
}

/** One line on the gate for the summary: its exit, outcome and decision, as its output line names them. */
export function gateSummary(gate: GateResult, tool: Tool | null, run: GateRun | null): string {
  if (tool === null) return '- gate: not started';
  if (tool.kind === 'unsupported')
    return '- gate: not started; the pinned commit has no queue command';
  if (tool.kind === 'unavailable')
    return `- gate: not started; tool_unavailable at step ${tool.step}`;
  if (gate.kind !== 'ran' || run === null) return '- gate: not started';
  const exit = gate.exit === null ? 'none (a signal or the time limit)' : String(gate.exit);
  const line = exactJsonOf(run.line);
  const shown = (value: unknown) => JSON.stringify(value) ?? 'undefined';
  if (!isRecord(line)) return `- gate: exit ${exit}; its output line is unreadable`;
  const decision = isRecord(line.decision) ? line.decision : null;
  return [
    `- gate: exit ${exit}; outcome ${shown(line.outcome)}`,
    decision === null
      ? 'no decision'
      : `decision ${shown(decision.decision)}, digest ${shown(decision.digest)}`,
  ].join('; ');
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** The variables that hold the job token: only the REST reads and the pinned gate get it. */
export const TOKEN_VARIABLES: readonly string[] = ['GITHUB_TOKEN', 'GH_TOKEN'];

/** An environment without the job token, for every Git process the wrapper starts. */
export function withoutToken(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env))
    if (value !== undefined && !TOKEN_VARIABLES.includes(name)) kept[name] = value;
  return kept;
}

// ---- The run: everything it reads comes through these sources --------------------------------

/** What the wrapper reads and starts; tests replace every part. */
export interface WrapperSources extends ToolSources {
  env(name: string): string | undefined;
  /** The event file's text. */
  eventText(): string;
  readModule: WouldRunSources['readModule'];
  /** One answer of the repository's REST API (`path` below `/repos/{repository}`), as text. */
  api(
    path: string,
    signal?: AbortSignal,
  ): Promise<{ readonly status: number; readonly text: string }>;
  readonly auditClock?: AuditClock;
  /** The Node executable that runs this launcher. */
  readonly node: string;
  /** Writes a text file. */
  writeFile(path: string, text: string): void;
  /** Sets one output of the running step (`GITHUB_OUTPUT`), which the job hands on. */
  output(name: string, value: string): void;
}

export interface WrapperRun {
  readonly lines: readonly string[];
  readonly outcome: Outcome | null;
  readonly exitCode: 0 | 1;
}

/** The job a launch runs: G without an argument, P with `plan`, V with `verify`. */
export type Job = 'gate' | 'plan' | 'verify';

/** The job the launch's arguments name; anything else fails the wrapper. */
export function jobOf(args: readonly string[]): Job | null {
  if (args.length === 0) return 'gate';
  if (args.length === 1 && (args[0] === 'plan' || args[0] === 'verify')) return args[0];
  return null;
}

/** Runs one job of the wrapper over its sources; any error makes the run red. */
export async function execute(
  sources: WrapperSources,
  job: Job | null = 'gate',
): Promise<WrapperRun> {
  const header = `## queue-gate wrapper ${VERSION}${job === 'gate' ? '' : `, job ${job ?? 'unknown'}`}`;
  try {
    if (job === null) throw new Error('the launch names no job of the wrapper');
    if (job !== 'gate') {
      const ran = await (job === 'plan' ? planJob(sources) : verifyJob(sources));
      return { lines: [header, ...ran.lines], outcome: null, exitCode: 0 };
    }
    const { lines, outcome } = await judge(sources);
    return { lines: [header, ...lines], outcome, exitCode: outcome.red ? 1 : 0 };
  } catch (error) {
    return {
      lines: [
        header,
        `- wrapper_failed: ${error instanceof Error ? error.message : String(error)}`,
        '- result: red',
      ],
      outcome: null,
      exitCode: 1,
    };
  }
}

/** The places of a queue run below the runner's temporary folder. */
export function placesOf(runnerTemp: string) {
  const artifact = posix.join(runnerTemp, 'queue-gate');
  return {
    artifact,
    out: posix.join(artifact, 'queue-run'),
    wrapper: posix.join(artifact, 'wrapper.json'),
    tool: posix.join(runnerTemp, 'queue-gate-tool'),
    cwd: posix.join(runnerTemp, 'queue-gate-cwd'),
    /** P's output, uploaded as `temrax-plan-<attempt>`; V downloads it to the same place. */
    plan: posix.join(runnerTemp, 'queue-gate-plan'),
    /** V's checkout of Q, made by the workflow without user or system Git configuration. */
    checkout: posix.join(runnerTemp, 'queue-gate-q'),
    /** Each V runner uploads its own folder under its attempt, index and count. */
    verify: posix.join(runnerTemp, 'queue-gate-verify'),
    /** G's history, uploaded as `temrax-history-<attempt>`. */
    history: posix.join(runnerTemp, 'queue-gate-history'),
  };
}

/** Even without a plan G needs the workflow, pin and history folder to carry the index forward. */
export function stageOf1b(
  sources: WrapperSources,
  run: RunEnvironment,
  pin: Pin,
  history: string,
): GateStageOneB {
  const digest = sources.env('QUEUE_GATE_PLAN_DIGEST');
  const planReady = sources.env('QUEUE_GATE_PLAN_RESULT') === 'success';
  return {
    workflowRef: run.workflowRef,
    workflowSha: run.workflowSha,
    pin,
    plan:
      planReady && digest !== undefined && DIGEST.test(digest)
        ? { digest, partDigests: partDigests(sources.env) }
        : null,
    historyOut: history,
  };
}

/**
 * The run as every job reads it (row M7.6c): the environment's commits, the checkout of S, the
 * event, the wrapper whole at S and the stage at S, and the Git reads over S, X and the base.
 */
export function readRun(sources: WrapperSources) {
  const required = (name: string): string => {
    const value = sources.env(name);
    if (value === undefined || value === '') throw new Error(`${name} is not set`);
    return value;
  };
  const gitText = (args: readonly string[]): string => {
    const result = sources.git(args);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
    return result.stdout.toString('utf8').trim();
  };
  /** A regular file at a commit, read through its tree entry; null for anything else. */
  const blob = (commit: string, path: string): Uint8Array | null => {
    const entry = sources.git(['ls-tree', '-z', commit, '--', path]);
    if (entry.status !== 0) throw new Error(`git ls-tree failed for ${commit}`);
    const object = regularFileOf(entry.stdout.toString('utf8'), path);
    if (object === null) return null;
    const content = sources.git(['cat-file', 'blob', object]);
    if (content.status !== 0) throw new Error(`git cat-file failed for ${path}`);
    return content.stdout;
  };
  const rulesOfMain = async (): Promise<unknown> => {
    try {
      const answer = await sources.api(`/rules/branches/main?per_page=${PAGE}`);
      return answer.status === 200 ? parseExactJson(answer.text) : undefined;
    } catch {
      return undefined;
    }
  };

  const run: RunEnvironment = {
    eventName: required('GITHUB_EVENT_NAME'),
    repository: required('GITHUB_REPOSITORY'),
    repositoryId: required('GITHUB_REPOSITORY_ID'),
    workflowRef: required('GITHUB_WORKFLOW_REF'),
    workflowSha: required('GITHUB_WORKFLOW_SHA'),
    sha: required('GITHUB_SHA'),
  };
  for (const commit of [run.workflowSha, run.sha])
    if (!COMMIT.test(commit)) throw new Error('a commit of the run is not a full commit');
  if (gitText(['rev-parse', 'HEAD']) !== run.workflowSha)
    throw new Error("the checkout is not the workflow's own commit");
  gitText(['cat-file', '-e', `${run.sha}^{commit}`]);
  const event = parseExactJson(sources.eventText());

  // The running wrapper must read itself whole at S; otherwise it is broken.
  const atSource = (path: string) => blob(run.workflowSha, path);
  if (launcherGraph(SELF, atSource, sources.readModule, true).reasons.length > 0)
    throw new Error("the wrapper's own files are not whole at its commit");
  const configuration = atSource(CONFIG_PATH);
  const ownStage = stageOf(configuration);
  if ('reason' in ownStage)
    throw new Error(`the configuration at the workflow's commit: ${ownStage.reason}`);

  const subjectGit: SubjectGit = {
    parents: (commit) => gitText(['rev-list', '--parents', '-n', '1', commit]).split(' ').slice(1),
    isAncestor: (older, newer) =>
      sources.git(['merge-base', '--is-ancestor', older, newer]).status === 0,
    mainTip: gitText(['rev-parse', 'refs/remotes/origin/main^{commit}']),
  };
  let history: Set<string> | undefined;
  function onMain(commit: string) {
    history ??= new Set(gitText(['rev-list', '--first-parent', subjectGit.mainTip]).split('\n'));
    return history.has(commit);
  }
  function repair() {
    if (run.eventName !== 'merge_group') return false;
    const base = mergeGroupOf(event).baseSha;
    if (base !== subjectGit.mainTip || base !== run.workflowSha) return false;
    const diff = sources.git(['diff', '--no-renames', '--name-only', '-z', base, run.sha, '--']);
    if (diff.status !== 0) return false;
    const raw = utf8(diff.stdout);
    if (
      !raw?.endsWith('\0') ||
      !repairOnly(exactJsonOf(blob(base, CONFIG_PATH)), raw.slice(0, -1).split('\0'))
    )
      return false;
    const pin = pinOf(exactJsonOf(atSource(PIN_PATH)));
    if (!pin || !onMain(pin.commit)) return false;
    const entry = sources.git(queueEntry(pin.commit));
    return entry.status === 0 && entry.stdout.length === 0;
  }
  return {
    required,
    blob,
    onMain,
    repair,
    rulesOfMain,
    run,
    event,
    atSource,
    ownStage,
    configuration,
    subjectGit,
  };
}

export type RunRead = ReturnType<typeof readRun>;

/** P, V and G all select the same commit from the trusted workflow checkout. */
function pinOfRun(read: RunRead): Pin | null {
  const pin = pinOf(exactJsonOf(read.atSource(PIN_PATH)));
  return pin && read.onMain(pin.commit) ? pin : null;
}

/** The group commit of a merge group run and the run that plans, runs and judges it. */
export function targetOf(sources: WrapperSources, read: RunRead): QueueRunTarget {
  const group = mergeGroupOf(read.event);
  return {
    remote: `${sources.env('GITHUB_SERVER_URL') || 'https://github.com'}/${read.run.repository}`,
    repository: read.run.repository,
    base: group.baseSha,
    group: group.headSha,
    runId: read.required('GITHUB_RUN_ID'),
    attempt: read.required('GITHUB_RUN_ATTEMPT'),
  };
}

/** P reports whether it planned. Each V must finish its own assignment. G decides. */
export interface JobRun {
  readonly lines: readonly string[];
}

/** The pinned tool for P or V, or the line that says why there is none. */
function toolOf(
  sources: WrapperSources,
  read: RunRead,
  places: ReturnType<typeof placesOf>,
): { tool: Extract<Tool, { kind: 'ready' }>; pin: Pin } | string {
  const pin = pinOfRun(read);
  if (pin === null) return '- pin: pin_unknown';
  const tool = prepareTool(pin, places, sources.node, sources.env, sources);
  if (tool.kind === 'unsupported') return `- pin ${pin.commit}: pin_unsupported`;
  if (tool.kind === 'unavailable') return `- pin ${pin.commit}: tool_unavailable (${tool.step})`;
  return { tool, pin };
}

/**
 * Job P (row M7.6c), trusted: plans the group commit with the pinned tool, which resolves the pull
 * request, its head and the contract from Q and B itself (row M7.6e), and writes P's folder for the
 * plan artifact. P binds the matrix to the same manifest that G reads. Without a plan the
 * workflow skips V and G judges verify missing.
 */
export async function planJob(sources: WrapperSources): Promise<JobRun> {
  const read = readRun(sources);
  if (read.run.eventName !== 'merge_group') throw new Error('P runs only in a merge group run');
  const runner = queueRunner(sources.env('QUEUE_RUNNER'));
  const places = placesOf(read.required('RUNNER_TEMP'));
  const target = targetOf(sources, read);
  const lines = [
    `- job P; group commit ${target.group}; base ${target.base}`,
    `- V runner: ${runner}`,
  ];
  let manifest = '';
  let include: ReturnType<typeof matrixOf> = [];
  const chosen = read.repair()
    ? '- single-user repair, no pinned plan'
    : toolOf(sources, read, places);
  if (typeof chosen === 'string') lines.push(chosen);
  else {
    const { tool, pin } = chosen;
    const ran = runTool(
      tool,
      queuePlanArguments(
        tool,
        target,
        { workflowRef: read.run.workflowRef, workflowSha: read.run.workflowSha, pin },
        places.plan,
      ),
      places.cwd,
      read.required('GITHUB_TOKEN'),
      sources.env,
      sources,
    );
    const bytes =
      ran.exit === 0 ? sources.readFile(posix.join(places.plan, 'manifest.json')) : null;
    if (bytes !== null) {
      include = matrixOf(bytes);
      checkPythonAction(include, read.atSource(REQUIRED_PATH));
      manifest = sha256(bytes);
      const audit = stageOf(read.configuration, 'base-audit');
      if ('stage' in audit && audit.stage === 'required') {
        const plan = exactJsonOf(bytes);
        const request = repairRequest(
          read.run.repositoryId,
          target,
          isRecord(plan) ? plan.subject : null,
        );
        if (request) lines.push('- For a base audit repair only: `' + request + '`');
      }
      lines.push(`- planned V jobs: ${include.length}`);
    }
    lines.push(
      `- pin ${pin.commit}; P exit ${ran.exit ?? 'none'}; planned: ${manifest === '' ? 'no' : `yes, manifest ${manifest}`}`,
    );
  }
  // The artifact's name as this attempt uploads it: a rerun of V alone keeps P's attempt.
  sources.output('artifact', `temrax-plan-${target.attempt}`);
  sources.output('planned', manifest === '' ? 'false' : 'true');
  sources.output('manifest', manifest);
  sources.output('count', String(include.length));
  sources.output('matrix', JSON.stringify({ include }));
  sources.output(RUNNER_OUTPUT, runner);
  return { lines };
}

/**
 * Job V (row M7.6c), untrusted from its first candidate step on: in the checkout of Q the workflow
 * made without user or system Git configuration, it installs Q's dependencies and runs exactly P's
 * obligations with the pinned tool, which writes V's folder for the verify artifact. The tool is
 * prepared before any candidate code runs; no token reaches the install or the run.
 */
export async function verifyJob(sources: WrapperSources): Promise<JobRun> {
  const read = readRun(sources);
  if (read.run.eventName !== 'merge_group') throw new Error('V runs only in a merge group run');
  const places = placesOf(read.required('RUNNER_TEMP'));
  const target = targetOf(sources, read);
  const lines = [`- job V; group commit ${target.group}; base ${target.base}`];
  const chosen = toolOf(sources, read, places);
  if (typeof chosen === 'string') throw new Error(chosen);
  const { tool, pin } = chosen;
  const part = assignmentOf(
    sources.readFile(posix.join(places.plan, 'manifest.json')),
    sources.env,
  );
  // Leave candidate scripts and hooks until the pinned runner has checked its tools.
  const installed = sources.run(
    tool.executables.pnpm,
    ['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'],
    {
      cwd: places.checkout,
      env: {
        ...pick(sources.env, ['PATH', 'HOME']),
        CI: 'true',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
      },
      timeoutMs: INSTALL_TIMEOUT_MS,
    },
  );
  if (installed.status !== 0)
    throw new Error(`pin ${pin.commit}: the install of Q failed before V`);
  const ran = runTool(
    tool,
    verifyRunArguments(
      tool,
      { checkout: places.checkout, plan: places.plan, attempt: target.attempt },
      part,
      places.verify,
    ),
    places.cwd,
    null,
    sources.env,
    sources,
    VERIFY_TIMEOUT_MS,
  );
  lines.push(`- pin ${pin.commit}; V ${part.index} of ${part.count} exit ${ran.exit ?? 'none'}`);
  const bytes = sources.readFile(posix.join(places.verify, 'manifest.json'));
  if ((ran.exit !== 0 && ran.exit !== VERIFY_DOMAIN_BLOCKED) || bytes === null)
    throw new Error(`part ${part.index} has no usable manifest (exit ${ran.exit ?? 'none'})`);
  sources.output('digest', part.index + ':' + sha256(bytes));
  return { lines };
}

async function judge(sources: WrapperSources): Promise<{ lines: string[]; outcome: Outcome }> {
  const read = readRun(sources);
  const { required, blob, onMain, rulesOfMain, run, event, ownStage, subjectGit } = read;
  const mode = run.eventName === 'merge_group' ? 'queue' : 'pull_request';
  const readSubject = (rules: RulesRead): SubjectReason[] => {
    if (run.eventName === 'merge_group')
      return queueSubject(run, mergeGroupOf(event), rules, subjectGit);
    if (run.eventName === 'pull_request')
      return pullRequestSubject(run, pullRequestBaseOf(event), rules, subjectGit);
    return ['subject_event'];
  };
  const subjectFirst = readSubject(workflowEntries(await rulesOfMain()));

  const wouldRunReasons = wouldRun(
    { subject: run.sha },
    { blob, readModule: sources.readModule, onMain },
  );
  const planSucceeded = sources.env('QUEUE_GATE_PLAN_RESULT') === 'success';
  const planFailed = mode === 'queue' && !planSucceeded;
  const repair =
    subjectFirst.length === 0 && wouldRunReasons.length === 0 && planSucceeded && read.repair();
  const pins: PinReason[] = [];
  let gate: GateResult = { kind: 'not_started' };
  let tool: Tool | null = null;
  let gateRun: GateRun | null = null;
  let report: string | null = null;
  const places = mode === 'queue' ? placesOf(required('RUNNER_TEMP')) : null;
  if (places !== null) {
    // A fresh runner has none of the wrapper's folders; one found there holds something unknown.
    if (!sources.makeNewFolder(places.artifact))
      throw new Error("the wrapper's output folder exists before the run");
    if (!repair) {
      const pin = pinOfRun(read);
      if (pin === null) pins.push('pin_unknown');
      else {
        tool = prepareTool(pin, places, sources.node, sources.env, sources);
        if (tool.kind === 'unsupported') pins.push('pin_unsupported');
        else if (tool.kind === 'unavailable') gate = { kind: 'tool_unavailable' };
        else {
          gateRun = runGate(
            tool,
            targetOf(sources, read),
            ENFORCING,
            places,
            required('GITHUB_TOKEN'),
            sources.env,
            sources,
            stageOf1b(sources, run, pin, places.history),
          );
          gate = { kind: 'ran', exit: gateRun.exit, decided: gateRun.decision !== null };
          report = gateRun.report === null ? null : (utf8(gateRun.report) ?? null);
        }
      }
    }
  }

  const base = mode === 'queue' ? mergeGroupOf(event).baseSha : '(none)';
  const auditStage = stageOf(read.configuration, 'base-audit');
  if ('reason' in auditStage) throw new Error(auditStage.reason);
  const readAudit = (signal?: AbortSignal) =>
    baseAudit(base, run.repositoryId, (path) => sources.api(path, signal));
  const window =
    mode === 'queue' && auditStage.stage === 'required'
      ? auditWindow(readAudit, sources.auditClock)
      : null;
  let audit = mode === 'queue' ? await (window ? window.wait() : readAudit()) : null;

  // Confirm a green audit after refreshing the active rules, never after a refusal.
  const lastRules = await rulesOfMain();
  const subjectReasons = unique([...subjectFirst, ...readSubject(workflowEntries(lastRules))]);
  if (window && audit?.reason === null) audit = await window.confirm();
  const grant =
    window &&
    (audit?.reason === 'base_audit_failed' || audit?.reason === 'base_audit_missing') &&
    ownStage.stage === 'required' &&
    gateRun?.exit === 0 &&
    gateRun.decision !== null
      ? await approvedRepair(
          sources.api,
          run.repositoryId,
          targetOf(sources, read),
          sources.env('QUEUE_REPAIR_OWNER'),
          gateRun.line,
        )
      : null;
  const outcome = decide({
    mode,
    stage: ownStage.stage,
    subjectReasons,
    pinReasons: pins,
    wouldRunReasons,
    gate,
    repair,
    planFailed,
    auditFailure: window && audit && !grant ? audit.reason : null,
  });
  const lines = [
    `- mode: ${mode}, queue gate stage at the workflow commit: ${outcome.stage}`,
    `- workflow commit S ${run.workflowSha}; commit under test ${run.sha}; base ${base}`,
    `- workflow ref ${run.workflowRef}; run ${sources.env('GITHUB_RUN_ID') ?? '?'} attempt ${sources.env('GITHUB_RUN_ATTEMPT') ?? '?'}`,
    `- would-decision: **${outcome.decision}**`,
    `- subject: ${subjectReasons.join(', ') || 'bound'}`,
    repair
      ? '- single-user repair: CI decides after subject and workflow validation'
      : `- pin: ${pins.join(', ') || pinSummary(tool)}`,
    gateSummary(gate, tool, gateRun),
    `- gate reasons: ${outcome.gateReasons.join(', ') || 'none'}; decision reported: ${outcome.decided ? 'yes' : 'no'}`,
    `- would-run: ${wouldRunReasons.join(', ') || 'holds'}`,
    `- result: ${outcome.red ? 'red' : 'green'}`,
    ...(audit ? [baseAuditLine(audit, auditStage.stage)] : []),
    ...(grant ? ['- Owner approved: `' + grant + '`'] : []),
    '',
    '### Active rules of main, as the job token reads them',
    ...rulesSummary(lastRules),
  ];
  if (report !== null) lines.push('', '### The pinned gate', '', report.trimEnd());
  if (places !== null)
    sources.writeFile(places.wrapper, `${JSON.stringify({ wrapper: VERSION, outcome })}\n`);
  return { lines, outcome };
}

function pinSummary(tool: Tool | null): string {
  if (tool === null) return 'not read in a pull request run';
  return tool.kind === 'ready' ? 'known, holds the queue command' : 'known';
}

// ---- The live sources: the run's environment, Git, programs and the GitHub API -----------------

/**
 * Takes the job token out of an environment: it answers `GITHUB_TOKEN` and removes every token
 * variable, so that no process started from that environment inherits it.
 */
export function takeToken(env: Record<string, string | undefined>): string | undefined {
  const token = env.GITHUB_TOKEN;
  for (const name of TOKEN_VARIABLES) Reflect.deleteProperty(env, name);
  return token;
}

/** The live sources over the run's environment, from which the job token was taken already. */
function liveSources(token: string | undefined): WrapperSources {
  return {
    env: (name) => (name === 'GITHUB_TOKEN' ? token : process.env[name]),
    eventText: () => {
      const file = process.env.GITHUB_EVENT_PATH;
      if (file === undefined || file === '') throw new Error('GITHUB_EVENT_PATH is not set');
      return readFileSync(file, 'utf8');
    },
    git: (args) => {
      const result = spawnSync('git', [...args], {
        env: withoutToken(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
      if (result.error) throw new Error('Git could not be started');
      return { status: result.status, stdout: result.stdout };
    },
    // A program that cannot start, or that a signal or the time limit ends, answers no status.
    // Its output goes to the job log.
    run: (file, args, options) => {
      const result = spawnSync(file, [...args], {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: ['ignore', 'inherit', 'inherit'],
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
      });
      return { status: result.error ? null : result.status, stdout: Buffer.alloc(0) };
    },
    which: (name) => {
      for (const folder of (process.env.PATH ?? '').split(delimiter)) {
        if (!posix.isAbsolute(folder)) continue;
        const candidate = posix.join(folder, name);
        try {
          if (!lstatSync(candidate).isDirectory()) {
            accessSync(candidate, constants.X_OK);
            return candidate;
          }
        } catch {
          // Not here; look in the next folder.
        }
      }
      return null;
    },
    readFile: (path) => {
      try {
        return lstatSync(path).isFile() ? readFileSync(path) : null;
      } catch {
        return null;
      }
    },
    makeNewFolder: (path) => {
      try {
        mkdirSync(path);
        return true;
      } catch {
        return false;
      }
    },
    writeFile: (path, text) => writeFileSync(path, text),
    output: (name, value) => {
      const file = process.env.GITHUB_OUTPUT;
      if (file === undefined || file === '') throw new Error('GITHUB_OUTPUT is not set');
      appendFileSync(file, `${name}=${value}\n`);
    },
    readModule,
    node: process.execPath,
    api: async (path, signal) => {
      const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
      const repository = process.env.GITHUB_REPOSITORY;
      if (!token || !repository) throw new Error('GITHUB_TOKEN or GITHUB_REPOSITORY is not set');
      const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(API_TIMEOUT_MS)])
          : AbortSignal.timeout(API_TIMEOUT_MS),
      });
      return { status: response.status, text: await response.text() };
    },
  };
}

async function main(): Promise<void> {
  // Before anything starts: the job token leaves the environment that every child inherits (Git,
  // the module reader's parser, the install); only the REST reads and the pinned gate get it.
  const job = process.argv.slice(2);
  const run = await execute(liveSources(takeToken(process.env)), jobOf(job));
  const text = `${run.lines.join('\n')}\n`;
  process.stdout.write(text);
  process.stdout.write(`${JSON.stringify({ wrapper: VERSION, outcome: run.outcome })}\n`);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) appendFileSync(summaryFile, text);
  process.exitCode = run.exitCode;
}

if (import.meta.main) await main();
