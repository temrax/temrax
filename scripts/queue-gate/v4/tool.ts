// The pinned gate of a queue run: a tool checkout of the pinned commit beside the wrapper's own
// checkout, installed from its lock file, and the start of its `temrax gate queue-run`.
//
// The tool is the pin's code, never the candidate's. The commit comes from the pin record at the
// workflow's own commit; it is fetched by the pin's tag, which must name it, and checked out
// detached into a folder of its own. A pinned commit without the queue command starts no gate.
// The install runs without any token; the gate gets the job token as `GH_TOKEN` and nothing else
// of the run's environment but `PATH` and `HOME`.
//
// Trust boundaries: Git's answers, the exit status of every program and the files the gate leaves
// are read here; what the pinned gate answers is internal and trusted.

import { posix } from 'node:path';

import type { Assignment } from './parts.ts';
import { regularFileOf } from './tree.ts';

/** The file of the pinned tool that holds `temrax gate queue-run`; a pin without it starts no gate. */
export const QUEUE_COMMAND_PATH = 'packages/cli/src/gate-queue-run.ts';
/** The ref of the wrapper's own checkout that the pin's tag is fetched into. */
export const PIN_REF = 'refs/queue-gate/pin';
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
export const GATE_TIMEOUT_MS = 10 * 60_000;
/** V runs the obligations, the tests included: the job's own limit is the bound that matters. */
export const VERIFY_TIMEOUT_MS = 25 * 60_000;
/** EXIT.domainBlocked in the pinned CLI. The launcher can import only its own folder. */
export const VERIFY_DOMAIN_BLOCKED = 1;

export type ToolStep = 'fetch' | 'executables' | 'folders' | 'checkout' | 'install';

export interface Pin {
  readonly tag: string;
  readonly commit: string;
}

/** A program's exit status (null when a signal or the time limit ended it) and standard output. */
export interface ProcessAnswer {
  readonly status: number | null;
  readonly stdout: Buffer;
}

export interface RunOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

/** What the tool steps read and start; tests replace every part. */
export interface ToolSources {
  /** Git in the wrapper's own checkout. */
  git(args: readonly string[]): ProcessAnswer;
  /** Starts a program and waits for it. */
  run(file: string, args: readonly string[], options: RunOptions): ProcessAnswer;
  /** The absolute path of an executable file of that name on `PATH`, or null. */
  which(name: string): string | null;
  /** The bytes of a regular file, or null for anything else or nothing. */
  readFile(path: string): Uint8Array | null;
  /** Creates a folder in an existing parent; false when anything is at the path already. */
  makeNewFolder(path: string): boolean;
}

export interface Executables {
  readonly node: string;
  readonly git: string;
  readonly gh: string;
  readonly pnpm: string;
}

export type Tool =
  | { readonly kind: 'ready'; readonly folder: string; readonly executables: Executables }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'unavailable'; readonly step: ToolStep };

function text(answer: ProcessAnswer): string {
  return answer.stdout.toString('utf8').trim();
}

/** The named variables of an environment that are set, and nothing else. */
export function pick(
  env: (name: string) => string | undefined,
  names: readonly string[],
): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of names) {
    const value = env(name);
    if (value !== undefined && value !== '') picked[name] = value;
  }
  return picked;
}

/**
 * The tool checkout of the pin in `folder`, step by step: the pin's tag fetched and naming the
 * pinned commit; the commit holding the queue command (else `unsupported`); the executables found;
 * the tool folder and the gate's working folder both new; the detached checkout at that commit,
 * clean; the install from the lock file. The first step that fails names the tool unavailable.
 */
export function prepareTool(
  pin: Pin,
  places: { readonly tool: string; readonly cwd: string },
  node: string,
  env: (name: string) => string | undefined,
  sources: ToolSources,
): Tool {
  const unavailable = (step: ToolStep): Tool => ({ kind: 'unavailable', step });

  const fetched = sources.git([
    'fetch',
    '--no-tags',
    '--quiet',
    'origin',
    `+refs/tags/${pin.tag}:${PIN_REF}`,
  ]);
  if (fetched.status !== 0) return unavailable('fetch');
  const peeled = sources.git(['rev-parse', '--verify', '--quiet', `${PIN_REF}^{commit}`]);
  if (peeled.status !== 0 || text(peeled) !== pin.commit) return unavailable('fetch');
  const entry = sources.git(['ls-tree', '-z', pin.commit, '--', QUEUE_COMMAND_PATH]);
  if (entry.status !== 0) return unavailable('fetch');
  if (regularFileOf(entry.stdout.toString('utf8'), QUEUE_COMMAND_PATH) === null)
    return { kind: 'unsupported' };

  const git = sources.which('git');
  const gh = sources.which('gh');
  const pnpm = sources.which('pnpm');
  if (git === null || gh === null || pnpm === null) return unavailable('executables');

  if (!sources.makeNewFolder(places.tool) || !sources.makeNewFolder(places.cwd))
    return unavailable('folders');
  const folder = places.tool;

  const added = sources.git(['worktree', 'add', '--detach', '--quiet', folder, pin.commit]);
  if (added.status !== 0) return unavailable('checkout');
  const head = sources.git(['-C', folder, 'rev-parse', 'HEAD']);
  if (head.status !== 0 || text(head) !== pin.commit) return unavailable('checkout');
  const status = sources.git(['-C', folder, 'status', '--porcelain', '--untracked-files=all']);
  if (status.status !== 0 || text(status) !== '') return unavailable('checkout');

  const installed = sources.run(pnpm, ['install', '--frozen-lockfile'], {
    cwd: folder,
    env: { ...pick(env, ['PATH', 'HOME']), CI: 'true' },
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if (installed.status !== 0) return unavailable('install');
  return { kind: 'ready', folder, executables: { node, git, gh, pnpm } };
}

/** The group commit a queue run judges and the run that judges it. */
export interface QueueRunTarget {
  readonly remote: string;
  readonly repository: string;
  readonly base: string;
  readonly group: string;
  readonly runId: string;
  readonly attempt: string;
}

/**
 * What stage 1b binds a plan and a judgement to (row M7.6c): the workflow that runs and its
 * commit, and the pin whose tool runs P, V and G.
 */
export interface StageOneB {
  readonly workflowRef: string;
  readonly workflowSha: string;
  readonly pin: Pin;
}

/** G carries history on every run. Only P's manifest can bind V's outputs. */
export interface GateStageOneB extends StageOneB {
  readonly plan: { readonly digest: string; readonly partDigests: readonly string[] } | null;
  readonly historyOut: string;
}

const stageOneBArguments = (stage: StageOneB): string[] => [
  '--workflow-ref',
  stage.workflowRef,
  '--workflow-sha',
  stage.workflowSha,
  '--pin-tag',
  stage.pin.tag,
  '--pin-commit',
  stage.pin.commit,
];

/**
 * The command line of P, `temrax gate queue-plan`, from the tool checkout (row M7.6c): the tool
 * resolves the pull request, its head and the contract from Q and B itself, with G's readers
 * (`--remote`, row M7.6e).
 */
export function queuePlanArguments(
  tool: Extract<Tool, { kind: 'ready' }>,
  target: QueueRunTarget,
  stage: StageOneB,
  out: string,
): string[] {
  return [
    posix.join(tool.folder, 'packages/cli/src/main.ts'),
    'gate',
    'queue-plan',
    '--parts',
    '--remote',
    target.remote,
    '--repository-name',
    target.repository,
    '--base',
    target.base,
    '--group',
    target.group,
    '--run-id',
    target.runId,
    '--attempt',
    target.attempt,
    ...stageOneBArguments(stage),
    '--out',
    out,
    '--gh',
    tool.executables.gh,
    '--git',
    tool.executables.git,
  ];
}

/** The command line of V, `temrax verify queue-run`, in V's own checkout of Q. */
export function verifyRunArguments(
  tool: Extract<Tool, { kind: 'ready' }>,
  run: { readonly checkout: string; readonly plan: string; readonly attempt: string },
  part: Assignment,
  out: string,
): string[] {
  return [
    posix.join(tool.folder, 'packages/cli/src/main.ts'),
    'verify',
    'queue-run',
    '--repository',
    run.checkout,
    '--plan',
    run.plan,
    '--out',
    out,
    '--attempt',
    run.attempt,
    '--plan-digest',
    part.digest,
    '--part',
    String(part.index),
    '--parts',
    String(part.count),
    ...part.tools.flatMap((identity) => ['--part-tool', identity]),
    '--git',
    tool.executables.git,
  ];
}

/** The command line of `temrax gate queue-run` from the tool checkout. */
export function queueRunArguments(
  tool: Extract<Tool, { kind: 'ready' }>,
  target: QueueRunTarget,
  enforcing: readonly string[],
  out: string,
  stage: GateStageOneB,
): string[] {
  return [
    posix.join(tool.folder, 'packages/cli/src/main.ts'),
    'gate',
    'queue-run',
    '--remote',
    target.remote,
    '--repository-name',
    target.repository,
    '--base',
    target.base,
    '--group',
    target.group,
    '--run',
    target.runId,
    '--attempt',
    target.attempt,
    ...enforcing.flatMap((prefix) => ['--enforcing', prefix]),
    ...stageOneBArguments(stage),
    '--history-out',
    stage.historyOut,
    ...(stage.plan === null
      ? []
      : [
          '--plan-digest',
          stage.plan.digest,
          ...stage.plan.partDigests.flatMap((pair) => ['--part-digest', pair]),
        ]),
    '--out',
    out,
    '--gh',
    tool.executables.gh,
    '--git',
    tool.executables.git,
  ];
}

/** What the gate left: its exit, and the files of its output folder (null when absent). */
export interface GateRun {
  /** The exit status; null when a signal or the time limit ended it. */
  readonly exit: number | null;
  /** `queue-run.json`, `report.md` and `decision.json` of the output folder. */
  readonly line: Uint8Array | null;
  readonly report: Uint8Array | null;
  readonly decision: Uint8Array | null;
}

/**
 * Starts the pinned gate on the queue run's group commit, from the new working folder the tool
 * steps made, with the job token as `GH_TOKEN` and only `PATH` and `HOME` beside it; `out` lies in
 * the wrapper's new output folder, so it does not exist yet.
 */
export function runGate(
  tool: Extract<Tool, { kind: 'ready' }>,
  target: QueueRunTarget,
  enforcing: readonly string[],
  places: { readonly out: string; readonly cwd: string },
  token: string,
  env: (name: string) => string | undefined,
  sources: ToolSources,
  stage: GateStageOneB,
): GateRun {
  const answer = sources.run(
    tool.executables.node,
    queueRunArguments(tool, target, enforcing, places.out, stage),
    {
      cwd: places.cwd,
      env: { ...pick(env, ['PATH', 'HOME']), GH_TOKEN: token },
      timeoutMs: GATE_TIMEOUT_MS,
    },
  );
  const file = (name: string) => sources.readFile(posix.join(places.out, name));
  return {
    exit: answer.status,
    line: file('queue-run.json'),
    report: file('report.md'),
    decision: file('decision.json'),
  };
}

/** What P or V left: the exit; the files it wrote are read from its output folder. */
export interface ToolRun {
  /** The exit status; null when a signal or the time limit ended it. */
  readonly exit: number | null;
}

/**
 * Starts P or V from the tool checkout in the new working folder, with only `PATH` and `HOME`
 * beside the token: P reads the queue entry and its run's artifacts with the job token, V gets none.
 */
export function runTool(
  tool: Extract<Tool, { kind: 'ready' }>,
  args: readonly string[],
  cwd: string,
  token: string | null,
  env: (name: string) => string | undefined,
  sources: ToolSources,
  timeoutMs: number = GATE_TIMEOUT_MS,
): ToolRun {
  const answer = sources.run(tool.executables.node, args, {
    cwd,
    env: { ...pick(env, ['PATH', 'HOME']), ...(token === null ? {} : { GH_TOKEN: token }) },
    timeoutMs,
  });
  return { exit: answer.status };
}
