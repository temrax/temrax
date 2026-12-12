// The queue gate wrapper, version 4: the launcher that `.github/workflows/queue-gate-shadow.yml`
// starts, and after the switch `.github/workflows/queue-gate.yml`. `docs/design/queue-gate.md` is
// the design ("The wrapper, version 2", and "The way back with a working wrapper and a broken
// gate" for what version 3 adds).
//
//   node scripts/queue-gate/v4/main.ts [plan | verify]
//
// It runs from a checkout of S, the workflow's own commit (`GITHUB_WORKFLOW_SHA`), with the commit
// under test X (`GITHUB_SHA`) fetched as Git objects only. Version 1's checks stay as they were: the
// subject, the would-run check on X and the pin at S. In a queue run it then starts the pinned gate
// (tool.ts): `temrax gate queue-run` judges the group commit from the published records, its report
// goes into the job summary, and its output folder stays for the run's artifact. Version 3 adds the
// recovery class (recovery.ts): a group commit that returns `main` to the state before B's pin, with
// the wrapper unchanged, is judged by the preceding pin's gate instead of B's.
//
// Red or green depends on the run's role, read from the workflow path the run names:
// - as the required workflow, red when the wrapper fails, when the would-run check finds a reason,
//   or when the queue gate is `required` at S and any reason is found, the gate's included; while it
//   observes, nothing the gate answers turns the run red;
// - as the shadow, a repository workflow that runs the candidate's own files, red when the wrapper
//   fails, when the would-run check finds a reason, or when a queue run reports no decision. Its
//   green run on a group commit is the evidence the switch reads: this version runs to a judgement.
//
// Trust boundaries: the run's environment, the event file, GitHub's answers (rules, runs), the
// answer of `git ls-remote`, the Git objects of S, X and the base, the tool checkout's state and the
// exit status of every program are external and read exactly; the pinned gate's answer and the
// values between these modules are internal. The job token goes to the wrapper's own REST reads and
// to the pinned gate only: no Git process and no install sees it.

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

import { ENFORCING } from './enforcing.ts';
import { launcherGraph } from './imports.ts';
import { exactJsonOf, isRecord, parseExactJson, utf8 } from './json.ts';
import { assignmentOf, checkPythonAction, DIGEST, matrixOf, partDigests, sha256 } from './parts.ts';
import { readModule } from './module.ts';
import { judgeOf, type Entry, type Judge } from './recovery.ts';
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
import { REQUIRED_PATH, SHADOW_PATH } from './workflow.ts';

/** This launcher, as the workflow step names it. */
export const SELF = 'scripts/queue-gate/v4/main.ts';
export const VERSION = 'v4';
const API_TIMEOUT_MS = 20_000;
const PAGE = 100;
const COMMIT = /^[0-9a-f]{40}$/u;

export type Role = 'required' | 'shadow';
export type PinReason = 'pin_unknown' | 'pin_unsupported';
export type GateReason =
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
  readonly role: Role;
  readonly stage: Stage;
  readonly subjectReasons: readonly SubjectReason[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly WouldRunReason[];
  readonly gateReasons: readonly GateReason[];
  /** Whether the pinned gate reported a decision. */
  readonly decided: boolean;
  readonly decision: 'would-pass' | 'would-block';
  readonly red: boolean;
  /** The preceding pin when the recovery class chose it as the judge; null when B's pin judged. */
  readonly recovery: Recovery | null;
}

/** The preceding pin that judged a group commit of the recovery class. */
export interface Recovery {
  readonly tag: string;
  readonly commit: string;
  /** C: where B's pin record took effect. */
  readonly changed: string;
  /** P: the state before it. */
  readonly state: string;
}

/**
 * The run's role from the workflow path in `GITHUB_WORKFLOW_REF` (`<repository>/<path>@<ref>`):
 * the shadow when it is exactly the shadow's path, the required workflow for any other value.
 */
export function roleOf(workflowRef: string, repository: string): Role {
  const prefix = `${repository}/`;
  if (!workflowRef.startsWith(prefix)) return 'required';
  const rest = workflowRef.slice(prefix.length);
  const at = rest.indexOf('@');
  return at >= 0 && rest.slice(0, at) === SHADOW_PATH ? 'shadow' : 'required';
}

/** The gate's reason by its result: none for a gate not started or passed. */
export function gateReasonOf(gate: GateResult): GateReason | null {
  if (gate.kind === 'not_started') return null;
  if (gate.kind === 'tool_unavailable') return 'tool_unavailable';
  switch (gate.exit) {
    case 0:
      return null;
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
  readonly role: Role;
  readonly stage: Stage;
  readonly subjectReasons: readonly SubjectReason[];
  readonly pinReasons: readonly PinReason[];
  readonly wouldRunReasons: readonly WouldRunReason[];
  readonly gate: GateResult;
  readonly recovery?: Recovery | null;
}

/**
 * The decision over the reasons. The would-run check is red in every role. The required workflow is
 * red for any other reason only when the queue gate is required; the shadow is red only when a
 * queue run reports no decision.
 */
export function decide(input: DecideInput): Outcome {
  const gateReason = gateReasonOf(input.gate);
  const gateReasons = gateReason === null ? [] : [gateReason];
  const decided = decidedBy(input.gate);
  const any =
    input.subjectReasons.length +
      input.pinReasons.length +
      input.wouldRunReasons.length +
      gateReasons.length >
    0;
  const roleRed =
    input.role === 'shadow'
      ? input.mode === 'queue' && !decided
      : input.stage === 'required' && any;
  return {
    mode: input.mode,
    role: input.role,
    stage: input.stage,
    subjectReasons: input.subjectReasons,
    pinReasons: input.pinReasons,
    wouldRunReasons: input.wouldRunReasons,
    gateReasons,
    decided,
    decision: any ? 'would-block' : 'would-pass',
    red: input.wouldRunReasons.length > 0 || roleRed,
    recovery: input.recovery ?? null,
  };
}

/** The pin at S whose tag names its commit at origin, or null (`pin_unknown`). */
export function knownPin(
  pinRecord: Uint8Array | null,
  tagCommit: (tag: string) => string | null | 'unreadable',
): Pin | null {
  const pin = pinOf(exactJsonOf(pinRecord));
  return pin === undefined || tagCommit(pin.tag) !== pin.commit ? null : pin;
}

/**
 * The commit a tag names in the answer of `git ls-remote origin refs/tags/<tag> refs/tags/<tag>^{}`:
 * the peeled line of an annotated tag, else the tag's own line. A line of another form or ref, a
 * ref named twice, or a peeled line without its tag is unreadable; no line means no such tag.
 */
export function tagCommitOf(answer: string, tag: string): string | null | 'unreadable' {
  const own = `refs/tags/${tag}`;
  const peeled = `${own}^{}`;
  const named = new Map<string, string>();
  for (const line of answer.split('\n').filter((text) => text !== '')) {
    const [commit, ref, ...rest] = line.split('\t');
    if (
      commit === undefined ||
      ref === undefined ||
      rest.length > 0 ||
      !COMMIT.test(commit) ||
      (ref !== own && ref !== peeled) ||
      named.has(ref)
    )
      return 'unreadable';
    named.set(ref, commit);
  }
  if (named.has(peeled) && !named.has(own)) return 'unreadable';
  return named.get(peeled) ?? named.get(own) ?? null;
}

/**
 * Whether the newest run of the shadow as a repository workflow, on `merge_group` with head
 * `commit`, succeeded in its latest attempt. The list must be complete on one page and every run in
 * it readable before any is chosen; any doubt answers no.
 */
export function shadowRunGreenOf(answer: unknown, commit: string, workflowsUrl: string): boolean {
  if (!isRecord(answer)) return false;
  const runs = answer.workflow_runs;
  if (!Array.isArray(runs) || answer.total_count !== runs.length || runs.length >= PAGE)
    return false;
  for (const run of runs)
    if (
      !isRecord(run) ||
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(run.workflow_id) ||
      typeof run.workflow_url !== 'string' ||
      typeof run.path !== 'string' ||
      typeof run.event !== 'string' ||
      typeof run.head_sha !== 'string' ||
      !COMMIT.test(run.head_sha) ||
      typeof run.status !== 'string' ||
      (run.conclusion !== null && typeof run.conclusion !== 'string')
    )
      return false;
  const matching = (runs as Record<string, unknown>[]).filter(
    (run) =>
      run.path === SHADOW_PATH &&
      run.event === 'merge_group' &&
      run.head_sha === commit &&
      run.workflow_url === `${workflowsUrl}/${String(run.workflow_id)}`,
  );
  const newest = matching.sort((a, b) => (b.id as number) - (a.id as number))[0];
  return newest !== undefined && newest.status === 'completed' && newest.conclusion === 'success';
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
  api(path: string): Promise<{ readonly status: number; readonly text: string }>;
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

/**
 * G's stage 1b options (row M7.6c): the digest of P's manifest, as P's job output hands it over, and
 * the history folder. Without a digest P planned nothing, and G runs without them: verify missing.
 */
export function stageOf1b(
  sources: WrapperSources,
  run: RunEnvironment,
  pin: Pin,
  history: string,
): GateStageOneB | null {
  const planDigest = sources.env('QUEUE_GATE_PLAN_DIGEST');
  if (planDigest === undefined || !DIGEST.test(planDigest)) return null;
  return {
    workflowRef: run.workflowRef,
    workflowSha: run.workflowSha,
    pin,
    planDigest,
    partDigests: partDigests(sources.env),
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
  /** What a path holds at a commit, for the recovery class: only true absence is null. */
  const entry = (commit: string, path: string): Entry => {
    const listed = sources.git(['ls-tree', '-z', commit, '--', path]);
    if (listed.status !== 0) throw new Error(`git ls-tree failed for ${commit}`);
    const text = listed.stdout.toString('utf8');
    if (text === '') return null;
    return regularFileOf(text, path) === null ? 'other' : blob(commit, path);
  };
  const tagCommit = (tag: string): string | null | 'unreadable' => {
    const result = sources.git(['ls-remote', 'origin', `refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
    return result.status === 0 ? tagCommitOf(result.stdout.toString('utf8'), tag) : 'unreadable';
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
  const role = roleOf(run.workflowRef, run.repository);

  // The running wrapper must read itself whole at S; otherwise it is broken.
  const atSource = (path: string) => blob(run.workflowSha, path);
  if (launcherGraph(SELF, atSource, sources.readModule, true).reasons.length > 0)
    throw new Error("the wrapper's own files are not whole at its commit");
  const ownStage = stageOf(atSource(CONFIG_PATH));
  if ('reason' in ownStage)
    throw new Error(`the configuration at the workflow's commit: ${ownStage.reason}`);

  const subjectGit: SubjectGit = {
    parents: (commit) => gitText(['rev-list', '--parents', '-n', '1', commit]).split(' ').slice(1),
    isAncestor: (older, newer) =>
      sources.git(['merge-base', '--is-ancestor', older, newer]).status === 0,
    mainTip: gitText(['rev-parse', 'refs/remotes/origin/main^{commit}']),
  };
  return {
    required,
    blob,
    entry,
    tagCommit,
    rulesOfMain,
    run,
    event,
    role,
    atSource,
    ownStage,
    subjectGit,
  };
}

export type RunRead = ReturnType<typeof readRun>;

/**
 * The pin whose tool judges the group commit: the pin at S, or the preceding pin when the group
 * returns main to the state before B's pin (the recovery class). P, V and G take the same one, so
 * the plan, the run and the judgement name one pin.
 */
export function pinOfRun(
  sources: WrapperSources,
  read: RunRead,
): { judge: Judge; pin: Pin | null } {
  const group = mergeGroupOf(read.event);
  const judgeAnswer = judgeOf(group.baseSha, read.run.sha, {
    firstParent: (commit) => read.subjectGit.parents(commit)[0] ?? null,
    blob: read.entry,
    readModule: sources.readModule,
  });
  const pinRecord =
    judgeAnswer.kind === 'preceding'
      ? read.blob(judgeAnswer.preceding.state, PIN_PATH)
      : read.atSource(PIN_PATH);
  return { judge: judgeAnswer, pin: knownPin(pinRecord, read.tagCommit) };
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
  const { pin } = pinOfRun(sources, read);
  if (pin === null) return '- pin: pin_unknown';
  const tool = prepareTool(pin, places, sources.node, sources.env, sources);
  if (tool.kind === 'unsupported') return `- pin ${pin.tag}: pin_unsupported`;
  if (tool.kind === 'unavailable') return `- pin ${pin.tag}: tool_unavailable (${tool.step})`;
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
  const places = placesOf(read.required('RUNNER_TEMP'));
  const target = targetOf(sources, read);
  const lines = [`- job P; group commit ${target.group}; base ${target.base}`];
  let manifest = '';
  let include: ReturnType<typeof matrixOf> = [];
  const chosen = toolOf(sources, read, places);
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
      checkPythonAction(
        include,
        read.atSource(read.role === 'shadow' ? SHADOW_PATH : REQUIRED_PATH),
      );
      manifest = sha256(bytes);
      lines.push(`- planned V jobs: ${include.length}`);
    }
    lines.push(
      `- pin ${pin.tag} at ${pin.commit}; P exit ${ran.exit ?? 'none'}; planned: ${manifest === '' ? 'no' : `yes, manifest ${manifest}`}`,
    );
  }
  // The artifact's name as this attempt uploads it: a rerun of V alone keeps P's attempt.
  sources.output('artifact', `temrax-plan-${target.attempt}`);
  sources.output('planned', manifest === '' ? 'false' : 'true');
  sources.output('manifest', manifest);
  sources.output('count', String(include.length));
  sources.output('matrix', JSON.stringify({ include }));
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
  if (installed.status !== 0) throw new Error(`pin ${pin.tag}: the install of Q failed before V`);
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
  lines.push(
    `- pin ${pin.tag} at ${pin.commit}; V ${part.index} of ${part.count} exit ${ran.exit ?? 'none'}`,
  );
  const bytes = sources.readFile(posix.join(places.verify, 'manifest.json'));
  if (ran.exit !== 0 || bytes === null)
    throw new Error(`part ${part.index} produced no successful run (exit ${ran.exit ?? 'none'})`);
  sources.output('digest', part.index + ':' + sha256(bytes));
  return { lines };
}

async function judge(sources: WrapperSources): Promise<{ lines: string[]; outcome: Outcome }> {
  const read = readRun(sources);
  const {
    required,
    blob,
    tagCommit,
    rulesOfMain,
    run,
    event,
    role,
    atSource,
    ownStage,
    subjectGit,
  } = read;
  const mode = run.eventName === 'merge_group' ? 'queue' : 'pull_request';
  const readSubject = (rules: RulesRead): SubjectReason[] => {
    if (run.eventName === 'merge_group')
      return queueSubject(run, mergeGroupOf(event), rules, subjectGit);
    if (run.eventName === 'pull_request')
      return pullRequestSubject(run, pullRequestBaseOf(event), rules, subjectGit);
    return ['subject_event'];
  };
  const subjectFirst = readSubject(workflowEntries(await rulesOfMain()));

  // The one shadow run the check may ask for is the run on S; it is read before the check.
  const shadowName = SHADOW_PATH.slice(SHADOW_PATH.lastIndexOf('/') + 1);
  let shadowGreen = false;
  try {
    const answer = await sources.api(
      `/actions/workflows/${shadowName}/runs?event=merge_group&head_sha=${run.workflowSha}&per_page=${PAGE}`,
    );
    const apiUrl = sources.env('GITHUB_API_URL') || 'https://api.github.com';
    shadowGreen =
      answer.status === 200 &&
      shadowRunGreenOf(
        parseExactJson(answer.text),
        run.workflowSha,
        `${apiUrl}/repos/${run.repository}/actions/workflows`,
      );
  } catch {
    shadowGreen = false;
  }
  const wouldRunReasons = wouldRun(
    { source: run.workflowSha, subject: run.sha, launcher: SELF },
    {
      blob,
      readModule: sources.readModule,
      tagCommit,
      shadowRunGreen: (commit) => commit === run.workflowSha && shadowGreen,
    },
  );

  // A queue run: the judge (the pin at S, or the preceding pin for the recovery class), and its gate
  // on the group commit.
  const pins: PinReason[] = [];
  let judgeAnswer: Judge | null = null;
  let gate: GateResult = { kind: 'not_started' };
  let tool: Tool | null = null;
  let gateRun: GateRun | null = null;
  let report: string | null = null;
  const places = mode === 'queue' ? placesOf(required('RUNNER_TEMP')) : null;
  if (places !== null) {
    // A fresh runner has none of the wrapper's folders; one found there holds something unknown.
    if (!sources.makeNewFolder(places.artifact))
      throw new Error("the wrapper's output folder exists before the run");
    const group = mergeGroupOf(event);
    const chosen = pinOfRun(sources, read);
    judgeAnswer = chosen.judge;
    const { pin } = chosen;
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

  // The subject again, right before the result: the rules are read once more.
  const lastRules = await rulesOfMain();
  const subjectReasons = unique([...subjectFirst, ...readSubject(workflowEntries(lastRules))]);
  const outcome = decide({
    mode,
    role,
    stage: ownStage.stage,
    subjectReasons,
    pinReasons: pins,
    wouldRunReasons,
    gate,
    recovery: recoveryOf(judgeAnswer),
  });
  const base = mode === 'queue' ? mergeGroupOf(event).baseSha : '(none)';
  const lines = [
    `- role: ${outcome.role}; mode: ${mode}; stage of the queue gate at the workflow's commit: ${outcome.stage}`,
    `- workflow commit S ${run.workflowSha}; commit under test ${run.sha}; base ${base}`,
    `- workflow ref ${run.workflowRef}; run ${sources.env('GITHUB_RUN_ID') ?? '?'} attempt ${sources.env('GITHUB_RUN_ATTEMPT') ?? '?'}`,
    `- would-decision: **${outcome.decision}**`,
    `- subject: ${subjectReasons.join(', ') || 'bound'}`,
    `- pin: ${pins.join(', ') || pinSummary(tool)}`,
    judgeSummary(judgeAnswer),
    gateSummary(gate, tool, gateRun),
    `- gate reasons: ${outcome.gateReasons.join(', ') || 'none'}; decision reported: ${outcome.decided ? 'yes' : 'no'}`,
    `- would-run: ${wouldRunReasons.join(', ') || 'holds'}`,
    `- result: ${outcome.red ? 'red' : 'green'}; observing-no-merge-guarantee`,
    '',
    '### Active rules of main, as the job token reads them',
    ...rulesSummary(lastRules),
  ];
  if (report !== null) lines.push('', '### The pinned gate', '', report.trimEnd());
  if (places !== null)
    sources.writeFile(places.wrapper, `${JSON.stringify({ wrapper: VERSION, outcome })}\n`);
  return { lines, outcome };
}

/** The preceding pin the recovery class chose, or null. */
export function recoveryOf(judge: Judge | null): Recovery | null {
  if (judge === null || judge.kind === 'base') return null;
  const { pin, changed, state } = judge.preceding;
  return { tag: pin.tag, commit: pin.commit, changed, state };
}

/** One line on the judge for the summary: which pin judged, and why. */
export function judgeSummary(judge: Judge | null): string {
  if (judge === null) return '- judge: not chosen in a pull request run';
  if (judge.kind === 'base')
    return `- judge: the pin at the workflow's commit; not the recovery class: ${judge.reasons.join(', ')}`;
  const { pin, changed, state } = judge.preceding;
  return `- judge: the preceding pin ${pin.tag} (${pin.commit}), for the recovery class: B's pin record took effect at ${changed}, the state before it is ${state}`;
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
    api: async (path) => {
      const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
      const repository = process.env.GITHUB_REPOSITORY;
      if (!token || !repository) throw new Error('GITHUB_TOKEN or GITHUB_REPOSITORY is not set');
      const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
        },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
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
