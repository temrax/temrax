import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireGitleaks } from '../.githooks/lib/gitleaks.ts';
import { HookBlocked } from '../.githooks/lib/process.ts';
import { APPROVALS_REF, RECORD_REFS } from '../.githooks/lib/record-refs.ts';
import { printable } from '../.githooks/lib/report.ts';
import { loadSearchListFromGit, type SearchList } from '../.githooks/lib/search-list.ts';

import {
  CommandRefused,
  hostSeams,
  readSubmitAnswer,
  appClient,
  appCredentials,
  appResult,
  personalResult,
  submitSteps,
  type Steps,
  type AppCredentials,
  type AppClient,
  type Target,
  type GhSeams,
  type SubmitState,
} from './checked-gh.ts';
import {
  blobAtBase,
  checkPinnedTool,
  CONFIG_PATH,
  inside,
  jsonAtBase,
  parseExactJson,
  parsePin,
  PIN_PATH,
  realDirectory,
  resolveCommit,
  StarterRefusal,
  afterSubmit,
  type Pin,
} from './pinned-review.ts';
import { readModule } from './queue-gate/v3/module.ts';
import { judgeOf, type Judge, type RecoverySources } from './queue-gate/v3/recovery.ts';
import { regularFileOf } from './queue-gate/v3/tree.ts';

// The launcher of Temrax's own gate: submits a pull request into the merge queue through the gate
// of the tool checkout at the pin (record 0016, decisions 4 and 8). Pin record, stage plan and
// configuration come from the tip of the base branch, never from the pull request or a working
// tree; this file and the two it builds on must equal their copies at the base. An unknown pin
// refuses before anything is written and before any gate runs. In this stage the gate observes:
// its answer is recorded and never decides the enqueue. `docs/design/vcs-github.md` is the note.
// Before the enqueue it also publishes the records a gate run in the merge queue judges from
// (`docs/design/published-records.md`): the pinned `temrax gate records` writes the contract choice
// and checks the stores, and the launcher pushes exactly the tips it answered, through the
// repository's pre-push hook. A pin without that command publishes nothing.
//
// The recovery class (`docs/design/queue-gate.md`, "The way back with a working wrapper and a
// broken gate"): a head whose merge with the base returns the pin record, the configuration and
// these launcher files to the state before the base's pin, with the queue gate's wrapper unchanged,
// is judged by the preceding pin, as the queue run judges it. The launcher derives that pin from
// `main`'s first parents itself and runs the gate from the clone `--preceding-tool` names, which
// must stand at that pin with its tag; the option names a place, never which pin. For any other head
// the option is not used.
//
//   node scripts/pinned-gate.ts --pull-request <n> --expected-head <commit> --repository <dir>
//        --contract <file> --green <digest> --tool <dir> [--preceding-tool <dir>] [--git <file>]
//        [--gh <file> | --github-app-id <id> --github-app-key <absolute-file>]
//
// The confirmation (stage 1b, REQ-VERIFY-024): the architect confirms the merge predicted for the
// head with `temrax verify confirm` in the architect's own session; the launcher only asks the pinned
// `temrax verify confirmation` whether one is stored for the base tip, the expected head, their
// merge's tree and the contract, and records the answer. While the gate observes, a missing
// confirmation is a reason in the line and stops nothing.
//
// The queue path under `required` (row M7.7b; `docs/design/queue-gate.md`, "The launcher under
// `required`"): the last `queue-gate` record of the base's stage plan chooses the path. Absent or
// `observing` is the path above. Under `required` the judging pin must hold the preliminary
// judgement, the pinned `temrax gate --preliminary` decides (only `evidence_pending` goes on), the
// confirmation is recorded as on the other path, and a refused publication stops: nothing is
// enqueued then. The plain gate never runs under `required`.
//
// Every pinned child runs with TEMP, TMP and TMPDIR set to a folder the launcher creates fresh for
// the run below the CLI's private state folder (`.temrax/state/launcher` in the user's home folder)
// and removes after it, so no verdict's validity depends on the calling session's temporary folder.
//
// The launcher builds the gate's argument list itself; nothing the caller supplies is passed
// through. Exit codes: 3 refused before any write; 2 stopped under `required`; otherwise the exit
// of the submit (0 enqueued or nothing to change, 1 a text or account hit the search list, 2
// refused or blocked).

export const LAUNCHER_PATH = 'scripts/pinned-gate.ts';
/** The files of the launcher that must equal their copies at the base. */
export const LAUNCHER_FILES = [
  LAUNCHER_PATH,
  'scripts/pinned-review.ts',
  'scripts/checked-gh.ts',
] as const;

const OPTIONS = {
  '--pull-request': 'value',
  '--expected-head': 'value',
  '--repository': 'value',
  '--contract': 'value',
  '--green': 'value',
  '--tool': 'value',
  '--preceding-tool': 'value',
  '--git': 'value',
  '--gh': 'value',
  '--github-app-id': 'value',
  '--github-app-key': 'value',
} as const;
type OptionName = keyof typeof OPTIONS;

const NUMBER = /^[1-9][0-9]{0,9}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;

/** A refusal before anything was written; `check` names the pin check that failed. */
export class LauncherRefusal extends Error {
  readonly code: string;
  readonly check: string | null;
  constructor(code: string, message: string, check: string | null = null) {
    super(message);
    this.code = code;
    this.check = check;
  }
}

export interface LauncherInput {
  readonly number: string;
  readonly expectedHead: string;
  readonly repository: string;
  readonly contract: string;
  readonly green: string;
  readonly tool: string;
  /** The clone of the preceding pin, used only for a head of the recovery class. */
  readonly precedingTool: string | null;
  readonly git: string;
  readonly gh: string;
  readonly app?: AppCredentials;
}

export function parseOptions(
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): LauncherInput {
  const values = new Map<OptionName, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]!;
    if (!Object.hasOwn(OPTIONS, name))
      throw new LauncherRefusal('invalid_option', 'unknown option or positional argument');
    const option = name as OptionName;
    if (values.has(option))
      throw new LauncherRefusal('invalid_option', `repeated option ${option}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new LauncherRefusal('invalid_option', `option ${option} takes a value`);
    values.set(option, value);
  }
  const required = (name: OptionName, form?: RegExp): string => {
    const value = values.get(name);
    if (value === undefined)
      throw new LauncherRefusal('invalid_option', `option ${name} is required`);
    if (form !== undefined && !form.test(value))
      throw new LauncherRefusal('invalid_option', `option ${name} has not its form`);
    return value;
  };
  const path = (name: OptionName, fallback?: string): string => {
    const value = values.get(name) ?? fallback;
    if (value === undefined)
      throw new LauncherRefusal('invalid_option', `option ${name} is required`);
    if (!isAbsolute(value))
      throw new LauncherRefusal('invalid_option', `option ${name} takes an absolute path`);
    return resolve(value);
  };
  let app: AppCredentials | undefined;
  try {
    app = appCredentials(values.get('--github-app-id'), values.get('--github-app-key'));
  } catch {
    throw new LauncherRefusal(
      'invalid_option',
      'expected a GitHub App ID and an absolute key file',
    );
  }
  if (app && values.has('--gh'))
    throw new LauncherRefusal('invalid_option', 'the GitHub App cannot be combined with --gh');
  const windows = platform === 'win32';
  return {
    ...(app ? { app } : {}),
    number: required('--pull-request', NUMBER),
    expectedHead: required('--expected-head', COMMIT),
    repository: path('--repository'),
    contract: path('--contract'),
    green: required('--green', DIGEST),
    tool: path('--tool'),
    precedingTool: values.has('--preceding-tool') ? path('--preceding-tool') : null,
    git: path('--git', windows ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git'),
    gh: path('--gh', windows ? 'C:\\Program Files\\GitHub CLI\\gh.exe' : '/usr/bin/gh'),
  };
}

/** The stage of the queue gate the base's stage plan names. */
export type QueueGateStage = 'absent' | 'observing' | 'required';

/** The stage plan's component of the queue gate. */
export const QUEUE_GATE_COMPONENT = 'queue-gate';
/** The pinned tool's file that holds the preliminary judgement (`temrax gate --preliminary`). */
export const PRELIMINARY_PATH = 'packages/gate/src/preliminary.ts';

/** What the launcher checked before any write: the base, the judging pin and its tool checkout. */
export interface Prepared {
  readonly base: string;
  readonly pin: Pin;
  readonly tool: string;
  /** The preceding pin's place in `main`'s history when the recovery class chose it; else null. */
  readonly recovery: Recovery | null;
}

/** What `prepare` checked, with the stage that chooses the path. */
export interface PreparedLaunch extends Prepared {
  /** The last `queue-gate` record of the base's stage plan. */
  readonly queueGate: QueueGateStage;
}

/** The preceding pin that judges a head of the recovery class. */
export interface Recovery {
  readonly tag: string;
  readonly commit: string;
  /** Where the base's pin record took effect. */
  readonly changed: string;
  /** The state before it. */
  readonly state: string;
}

/** Git's standard output in `directory`, with its configuration isolated; null when Git fails. */
function gitAnswer(git: string, directory: string, args: readonly string[]): Buffer | null {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) environment[name] = value;
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  environment.GIT_NO_REPLACE_OBJECTS = '1';
  environment.GIT_TERMINAL_PROMPT = '0';
  const result = spawnSync(git, ['-C', directory, ...args], {
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return result.error || result.status !== 0 ? null : result.stdout;
}

/**
 * The records repository's history and files for the recovery class. A failed read of a commit or
 * tree that exists refuses: the class is never chosen from what could not be read.
 */
export function recoverySources(git: string, repository: string): RecoverySources {
  return {
    firstParent: (commit) => {
      const answer = gitAnswer(git, repository, ['rev-list', '--parents', '-n', '1', commit]);
      if (answer === null)
        throw new LauncherRefusal('git_failed', `the parents of ${commit} could not be read`);
      return answer.toString('utf8').trim().split(' ')[1] ?? null;
    },
    blob: (treeish, path) => {
      const entry = gitAnswer(git, repository, ['ls-tree', '-z', treeish, '--', path]);
      if (entry === null)
        throw new LauncherRefusal('git_failed', `the tree of ${treeish} could not be read`);
      if (entry.length === 0) return null;
      // An executable, a link, a folder or a submodule at the path is no regular file.
      const object = regularFileOf(entry.toString('utf8'), path);
      if (object === null) return 'other';
      const content = gitAnswer(git, repository, ['cat-file', 'blob', object]);
      if (content === null) throw new LauncherRefusal('git_failed', `${path} could not be read`);
      return content;
    },
    readModule,
  };
}

/**
 * The tree of the merge of `head` into `base` in the records repository, as the queue would form it;
 * null when the head is not a commit there or the two do not merge cleanly. Git writes the tree's
 * objects into the repository's object store, where nothing refers to them.
 */
export function mergeTreeOf(
  git: string,
  repository: string,
  base: string,
  head: string,
): string | null {
  if (resolveCommit(git, repository, head) !== head) return null;
  const answer = gitAnswer(git, repository, [
    'merge-tree',
    '--write-tree',
    '--no-messages',
    base,
    head,
  ]);
  const tree = answer?.toString('utf8').split('\n')[0]?.trim() ?? '';
  return COMMIT.test(tree) ? tree : null;
}

/** The judge of a head: the recovery class over the merge of the head into the base. */
export function judgeHead(input: LauncherInput, base: string): Judge {
  const subject = mergeTreeOf(input.git, input.repository, base, input.expectedHead);
  return judgeOf(base, subject, recoverySources(input.git, input.repository));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A team base must pass the project reader with the required server gate. Its gate
 * effect is required even when omitted. Single-user bases still need explicit observation.
 */
export function checkGateStage(config: unknown): void {
  if (isRecord(config) && isRecord(config.operation) && config.operation.mode === 'team') {
    try {
      const { resolveConfig }: typeof import('../packages/core/src/config.ts') = createRequire(
        import.meta.url,
      )('../packages/core/src/config.ts');
      resolveConfig({ project: JSON.stringify(config) });
    } catch {
      throw new LauncherRefusal(
        'config_unreadable',
        'the base does not define a valid team project',
      );
    }
    if (queueGateStageOf(config) !== 'required')
      throw new LauncherRefusal(
        'queue_gate_stage_refused',
        'team submission needs a required queue gate',
      );
    return;
  }
  const records =
    isRecord(config) && isRecord(config.delivery) ? config.delivery.stages : undefined;
  const gate = Array.isArray(records)
    ? records.filter((record) => isRecord(record) && record.component === 'gate').at(-1)
    : undefined;
  if (!isRecord(gate))
    throw new LauncherRefusal('gate_not_in_use', 'the stage plan at the base has no gate record');
  if (gate.stage === 'required')
    throw new LauncherRefusal(
      'gate_required_unsupported',
      'this launcher runs the gate only while it is observing',
    );
  if (gate.stage !== 'observing')
    throw new LauncherRefusal(
      'gate_not_in_use',
      'the stage plan at the base does not use the gate',
    );
  const governance = isRecord(config) ? config.mergeGovernance : undefined;
  const effect =
    isRecord(governance) && isRecord(governance.gate) ? governance.gate.effectLevel : undefined;
  if (effect !== 'observing')
    throw new LauncherRefusal(
      'gate_not_observing',
      'the configuration at the base does not set the gate to observing',
    );
}

/**
 * The last `queue-gate` record of a configuration's stage plan, read as the product's
 * `queueGateStage` and the wrapper's `stageOf` read it: no `delivery` or no `stages` is `absent`;
 * a `delivery` that is no object, `stages` that are no array of objects, or a last record with
 * another stage refuses.
 */
export function queueGateStageOf(config: unknown): QueueGateStage {
  const refused = () =>
    new LauncherRefusal(
      'queue_gate_stage_refused',
      'the stage plan at the base names a queue gate stage this launcher does not know',
    );
  if (!isRecord(config)) throw refused();
  const delivery = config.delivery;
  if (delivery === undefined) return 'absent';
  if (!isRecord(delivery)) throw refused();
  const stages = delivery.stages;
  if (stages === undefined) return 'absent';
  if (!Array.isArray(stages) || !stages.every(isRecord)) throw refused();
  const record = stages.filter((entry) => entry.component === QUEUE_GATE_COMPONENT).at(-1);
  if (record === undefined) return 'absent';
  if (record.stage === 'observing' || record.stage === 'required') return record.stage;
  throw refused();
}

/**
 * Whether the pinned commit holds the preliminary judgement as a regular file: Git lists the path
 * at the commit in the tool checkout, or nothing. A failure of Git refuses as an unknown pin.
 */
export function pinHoldsPreliminary(git: string, tool: string, pin: Pin): boolean {
  return pinHoldsFile(git, tool, pin, PRELIMINARY_PATH);
}

function pinHoldsFile(git: string, tool: string, pin: Pin, file: string): boolean {
  const answer = gitAnswer(git, tool, [
    '--no-replace-objects',
    '--literal-pathspecs',
    'ls-tree',
    '-z',
    pin.commit,
    '--',
    file,
  ]);
  if (answer === null)
    throw new LauncherRefusal(
      'pin_unknown',
      `the tree of ${pin.tag} could not be read`,
      'git_failed',
    );
  return regularFileOf(answer.toString('utf8'), file) !== null;
}

/**
 * Every check before any write and before any gate: the base is the platform's tip of the base
 * branch and a commit of the records repository, the launcher's files are the base's, the pin is
 * known to this host, the gate observes, and the base's queue gate stage is one the launcher knows;
 * under `required` the judging pin must hold the preliminary judgement.
 */
export function prepare(
  input: LauncherInput,
  state: SubmitState,
  self: ReadonlyMap<string, Buffer>,
  platform: NodeJS.Platform = process.platform,
): PreparedLaunch {
  const { git, repository } = input;
  const base = state.baseTip;
  if (base === null)
    throw new LauncherRefusal('base_unknown', 'the base branch of the pull request has no tip');
  let found: string | null;
  try {
    found = resolveCommit(git, repository, base);
  } catch (error) {
    if (!(error instanceof StarterRefusal)) throw error;
    throw new LauncherRefusal(error.code, error.message);
  }
  if (found !== base)
    throw new LauncherRefusal(
      'base_missing',
      'the tip of the base branch is no commit of the records repository; fetch it first',
    );
  for (const path of LAUNCHER_FILES) {
    let copy: Buffer;
    try {
      copy = blobAtBase(git, repository, base, path);
    } catch {
      throw new LauncherRefusal('launcher_not_from_base', `${path} is missing at the base`);
    }
    if (!self.get(path)?.equals(copy))
      throw new LauncherRefusal(
        'launcher_not_from_base',
        `${path} differs from its copy at the base`,
      );
  }
  // The judge: the preceding pin for a head of the recovery class, else the base's pin.
  const judge = judgeHead(input, base);
  let pin: Pin;
  let tool: string;
  let recovery: Recovery | null = null;
  try {
    if (judge.kind === 'preceding') {
      if (input.precedingTool === null)
        throw new LauncherRefusal(
          'preceding_tool_missing',
          'the head returns main to the state before its pin: the preceding pin judges it, and --preceding-tool names its clone',
        );
      const { pin: preceding, changed, state } = judge.preceding;
      pin = preceding;
      tool = realDirectory(input.precedingTool, 'tool_missing');
      recovery = { tag: preceding.tag, commit: preceding.commit, changed, state };
    } else {
      pin = parsePin(jsonAtBase(git, repository, base, PIN_PATH));
      tool = realDirectory(input.tool, 'tool_missing');
    }
    checkPinnedTool(git, tool, pin, platform);
  } catch (error) {
    if (!(error instanceof StarterRefusal)) throw error;
    throw new LauncherRefusal('pin_unknown', error.message, error.code);
  }
  const records = realDirectory(repository, 'repository_missing');
  if (inside(records, tool) || inside(tool, records))
    throw new LauncherRefusal(
      'tool_inside_repository',
      'the tool checkout must be a separate folder',
    );
  // The configuration of the judging state: the base's, or for the recovery class the preceding
  // state's, which the head returns to.
  const configAt = (commit: string): unknown => {
    try {
      return jsonAtBase(git, repository, commit, CONFIG_PATH);
    } catch (error) {
      if (!(error instanceof StarterRefusal)) throw error;
      throw new LauncherRefusal('config_unreadable', error.message, error.code);
    }
  };
  const config = configAt(recovery === null ? base : recovery.state);
  checkGateStage(config);
  // The path comes from the base's stage plan, for a head of the recovery class too (record 0016,
  // decision 4: the stage plan is read from the base, never from the head).
  const baseConfig = recovery === null ? config : configAt(base);
  const queueGate = queueGateStageOf(baseConfig);
  if (
    recovery &&
    [config, baseConfig].some(
      (value) => isRecord(value) && isRecord(value.operation) && value.operation.mode === 'team',
    ) &&
    queueGate !== 'required'
  )
    throw new LauncherRefusal(
      'queue_gate_stage_refused',
      'team recovery needs a required queue gate',
    );
  if (queueGate === 'required' && !pinHoldsPreliminary(git, tool, pin))
    throw new LauncherRefusal(
      'pin_unsupported',
      `the queue gate is required at the base and ${pin.tag} has no preliminary judgement`,
    );
  if (input.app && !pinHoldsFile(git, tool, pin, 'packages/vcs-github/src/installation.ts'))
    throw new LauncherRefusal('pin_unsupported', 'the judging pin lacks GitHub App support');
  return { base, pin, tool, recovery, queueGate };
}

/** The argument list of the pinned `temrax gate`, built here from checked values only. */
export function gateArguments(
  input: LauncherInput,
  prepared: Prepared,
  repositoryName: string,
): string[] {
  if (input.app)
    throw new LauncherRefusal('pin_unsupported', 'the plain gate does not support GitHub Apps');
  return [
    join(prepared.tool, 'packages', 'cli', 'src', 'main.ts'),
    'gate',
    '--vcs',
    'github',
    '--repository',
    input.repository,
    '--repository-name',
    repositoryName,
    '--pull-request',
    input.number,
    '--contract',
    input.contract,
    '--green',
    input.green,
    '--git',
    input.git,
    '--gh',
    input.gh,
  ];
}

/** What the pinned gate answered: its exit and its output line, or why it did not run. */
export interface GateRun {
  readonly exit: number | null;
  readonly line: unknown;
}

/**
 * The CLI's private state folder on this host, `.temrax/state` in the user's home folder
 * (`placesOf(home).state` in `packages/cli/src/places.ts`). The CLI creates it private to the user
 * (`createPrivateFolder`: on Windows an access list of its own that grants only the user, and
 * hands that grant down); the launcher never creates it.
 */
export function hostPrivateRoot(): string {
  return join(homedir(), '.temrax', 'state');
}

/**
 * The environment of a pinned child: the launcher's own, with TEMP, TMP and TMPDIR (in whatever
 * letter case they were set) replaced by the launcher's folder for this run.
 */
export function childEnvironment(folder: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^(?:temp|tmp|tmpdir)$/iu.test(name)) environment[name] = value;
  return { ...environment, TEMP: folder, TMP: folder, TMPDIR: folder };
}

/** Runs the pinned gate; it never throws, and nothing it answers stops the submit. */
export function runPinnedGate(
  argv: readonly string[],
  tool: string,
  environment: NodeJS.ProcessEnv,
): GateRun {
  const run = spawnSync(process.execPath, argv, {
    cwd: tool,
    env: environment,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) return { exit: null, line: { error: 'the gate could not be started' } };
  const last = (run.stdout ?? '').trim().split('\n').at(-1) ?? '';
  let line: unknown = null;
  try {
    line = last === '' ? null : JSON.parse(last);
  } catch {
    line = { unreadable: true };
  }
  return { exit: run.status, line };
}

/** The file of the pinned tool that holds `temrax gate records`; a pin without it publishes nothing. */
export const RECORDS_COMMAND_PATH = 'packages/cli/src/gate-records.ts';
/** The published record refs, sorted, as the pre-push hook lists them. */
export const PUBLISHED_REFS: readonly string[] = [...RECORD_REFS.keys()].sort();
/**
 * The published refs a pinned records command answers that predates the approvals ref's
 * publication: all but that ref. Such an answer publishes those four, and the approvals ref waits
 * for a pin whose records command answers it too.
 */
export const EARLIER_PUBLISHED_REFS: readonly string[] = PUBLISHED_REFS.filter(
  (ref) => ref !== APPROVALS_REF,
);
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/u;

/** One published ref and the commit its store's tip names, `null` for an empty store. */
export interface RecordTip {
  readonly ref: string;
  readonly commit: string | null;
}

/** What the launcher did with the records before the enqueue. */
export type Publication =
  | { readonly status: 'pin_unsupported' }
  | {
      readonly status: 'published';
      readonly tips: readonly RecordTip[];
      /** The refs this push moved; the others were current at the remote already. */
      readonly pushed: readonly string[];
    }
  | { readonly status: 'refused'; readonly code: string; readonly reason?: string };

class PublishRefusal extends Error {
  readonly code: string;
  readonly reason: string | undefined;
  constructor(code: string, reason?: string) {
    super(code);
    this.code = code;
    this.reason = reason;
  }
}

/** The argument list of the pinned `temrax gate records`, built here from checked values only. */
export function recordsArguments(
  input: LauncherInput,
  prepared: Prepared,
  repositoryName: string,
): string[] {
  return [
    join(prepared.tool, 'packages', 'cli', 'src', 'main.ts'),
    'gate',
    'records',
    '--repository',
    input.repository,
    '--repository-name',
    repositoryName,
    '--pull-request',
    input.number,
    '--base',
    prepared.base,
    '--head',
    input.expectedHead,
    '--contract',
    input.contract,
    '--git',
    input.git,
  ];
}

/** What the pinned records command answered: its exit and its whole standard output. */
export interface RecordsRun {
  readonly exit: number | null;
  readonly text: string;
}

/** Runs the pinned records command; it never throws. */
export function runPinnedRecords(
  argv: readonly string[],
  tool: string,
  environment: NodeJS.ProcessEnv,
): RecordsRun {
  const run = spawnSync(process.execPath, argv, {
    cwd: tool,
    env: environment,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) return { exit: null, text: '' };
  return { exit: run.status, text: run.stdout ?? '' };
}

/** The last line of an output: the text after the last line end, one final line end not counted. */
function lastLine(text: string): string {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.slice(body.lastIndexOf('\n') + 1);
}

/**
 * The tips the records command answered, read exactly from the last line of its output: the
 * command, the subcommand, exit 0 and `checked`, and exactly the published refs in order, each with
 * an object ID or `null`. A refusal of the command is `records_refused` with its code: exit 1 with
 * `outcome: refused` and a reason code, or exit 3 with the command line's refusal code. Anything
 * else, a refusal without a readable code included, is `answer_unreadable`.
 */
export function readRecordsAnswer(run: RecordsRun): readonly RecordTip[] {
  let answer: unknown;
  try {
    answer = parseExactJson(lastLine(run.text));
  } catch {
    throw new PublishRefusal('answer_unreadable');
  }
  if (!isRecord(answer) || answer.command !== 'gate') throw new PublishRefusal('answer_unreadable');
  // A refusal of the command line, the base or the head, before any write.
  if (answer.exit === 3 && run.exit === 3 && answer.subcommand === undefined) {
    const code = answer.refusal;
    if (typeof code !== 'string' || !REASON_CODE.test(code))
      throw new PublishRefusal('answer_unreadable');
    throw new PublishRefusal('records_refused', code);
  }
  if (answer.subcommand !== 'records') throw new PublishRefusal('answer_unreadable');
  if (answer.outcome === 'refused' && answer.exit === 1 && run.exit === 1) {
    const code = isRecord(answer.reason) ? answer.reason.code : undefined;
    if (typeof code !== 'string' || !REASON_CODE.test(code))
      throw new PublishRefusal('answer_unreadable');
    throw new PublishRefusal('records_refused', code);
  }
  const tips = answer.tips;
  if (answer.outcome !== 'checked' || answer.exit !== 0 || run.exit !== 0 || !Array.isArray(tips))
    throw new PublishRefusal('answer_unreadable');
  // Every published ref in order, or the four of a pinned command before the approvals ref.
  const refs =
    tips.length === PUBLISHED_REFS.length
      ? PUBLISHED_REFS
      : tips.length === EARLIER_PUBLISHED_REFS.length
        ? EARLIER_PUBLISHED_REFS
        : null;
  if (refs === null) throw new PublishRefusal('answer_unreadable');
  return tips.map((tip: unknown, index) => {
    if (
      !isRecord(tip) ||
      Object.keys(tip).sort().join(',') !== 'commit,ref' ||
      tip.ref !== refs[index] ||
      !(tip.commit === null || (typeof tip.commit === 'string' && OBJECT_ID.test(tip.commit)))
    )
      throw new PublishRefusal('answer_unreadable');
    return { ref: tip.ref as string, commit: tip.commit as string | null };
  });
}

// The push and the remote listings run with the user's own Git configuration, which holds the
// credentials of `origin`; the repository's hooks path is checked first.
function pushEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) environment[name] = value;
  environment.GIT_TERMINAL_PROMPT = '0';
  return environment;
}

function gitRun(input: LauncherInput, args: readonly string[]) {
  const run = spawnSync(input.git, ['-C', input.repository, ...args], {
    env: pushEnvironment(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) throw new PublishRefusal('git_failed');
  return { status: run.status, stdout: run.stdout ?? '' };
}

/**
 * The pre-push hook of the records repository is the repository's own `.githooks`, with a
 * `pre-push` entry Git runs: a file this process may execute (on Windows Git runs it as it is).
 */
function checkHooks(input: LauncherInput): void {
  const hooks = gitRun(input, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']);
  if (hooks.status !== 0) throw new PublishRefusal('hooks_inactive');
  let used: string;
  let own: string;
  try {
    // Only the line end goes: a path may end in a space, and that path is the one Git uses.
    used = realpathSync(hooks.stdout.replace(/\r?\n$/u, ''));
    own = realpathSync(join(input.repository, '.githooks'));
    const entry = join(own, 'pre-push');
    if (!statSync(entry).isFile()) throw new Error('no file');
    accessSync(entry, constants.X_OK);
  } catch {
    throw new PublishRefusal('hooks_inactive');
  }
  if (relative(own, used) !== '') throw new PublishRefusal('hooks_inactive');
}

/** The tips of the published refs at `origin`, by exact name. */
function remoteTips(input: LauncherInput): ReadonlyMap<string, string> {
  const listed = gitRun(input, ['ls-remote', 'origin', ...PUBLISHED_REFS]);
  if (listed.status !== 0) throw new PublishRefusal('remote_unreadable');
  const tips = new Map<string, string>();
  for (const line of listed.stdout.split('\n').filter((text) => text.length > 0)) {
    const [object, ref, extra] = line.split('\t');
    if (object === undefined || ref === undefined || extra !== undefined || !OBJECT_ID.test(object))
      throw new PublishRefusal('remote_unreadable');
    if (!PUBLISHED_REFS.includes(ref)) continue;
    if (tips.has(ref)) throw new PublishRefusal('remote_unreadable');
    tips.set(ref, object);
  }
  return tips;
}

/** The local tips of the published refs, as `for-each-ref` names them. */
function localTips(input: LauncherInput): ReadonlyMap<string, string> {
  const listed = gitRun(input, [
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    ...PUBLISHED_REFS,
  ]);
  if (listed.status !== 0) throw new PublishRefusal('git_failed');
  const tips = new Map<string, string>();
  for (const line of listed.stdout.split('\n').filter((text) => text.length > 0)) {
    const [ref, object] = line.split(' ');
    if (ref !== undefined && object !== undefined && PUBLISHED_REFS.includes(ref))
      tips.set(ref, object);
  }
  return tips;
}

/**
 * Pushes exactly the answered tips that `origin` does not hold yet, by commit, all or none, through
 * the pre-push hook; a remote tip must be one the local store grew from. Reads the remote back.
 */
function pushTips(input: LauncherInput, tips: readonly RecordTip[]): string[] {
  // Every answered tip is itself a commit: a tag would be peeled to another object by the push.
  for (const { commit } of tips) {
    if (commit === null) continue;
    const type = gitRun(input, ['cat-file', '-t', commit]);
    if (type.status !== 0 || type.stdout.replace(/\r?\n$/u, '') !== 'commit')
      throw new PublishRefusal('tip_not_commit');
  }
  const remote = remoteTips(input);
  const moves: { readonly ref: string; readonly commit: string }[] = [];
  for (const { ref, commit } of tips) {
    const there = remote.get(ref);
    if (commit === null) {
      // The local store is empty: the remote must be empty too.
      if (there !== undefined) throw new PublishRefusal('remote_diverged');
      continue;
    }
    if (there === commit) continue;
    if (
      there !== undefined &&
      gitRun(input, ['merge-base', '--is-ancestor', there, commit]).status !== 0
    )
      throw new PublishRefusal('remote_diverged');
    moves.push({ ref, commit });
  }
  if (moves.length > 0) {
    // The source names the commit as an object, peeled: `^{commit}` can never be a ref name, so
    // no local branch or tag named like the object can stand in for it.
    const pushed = gitRun(input, [
      'push',
      '--atomic',
      '--no-follow-tags',
      '--quiet',
      'origin',
      ...moves.map(({ ref, commit }) => `${commit}^{commit}:${ref}`),
    ]);
    if (pushed.status !== 0) throw new PublishRefusal('push_refused');
    const after = remoteTips(input);
    for (const { ref, commit } of moves)
      if (after.get(ref) !== commit) throw new PublishRefusal('readback_mismatch');
  }
  return moves.map(({ ref }) => ref);
}

/** The most runs of the pinned records command in one launch. */
export const RECORDS_RUNS = 3;

/** What the publication answered, and how often the records command ran for it. */
export interface PublicationRun {
  readonly publication: Publication;
  readonly runs: number;
}

/**
 * Publishes the records before the enqueue: the pinned records command writes the choice and
 * checks the stores, the answered tips are pushed, and the local tips are read again. Concurrent
 * submits move the stores, so the command runs at most three times in all: again after its refusal
 * `stores_moved`, and once again after a push whose local tips moved meanwhile (a review written
 * between the check and the enqueue). Never throws: what it answers is recorded; whether it stops
 * the enqueue is the caller's.
 */
export function publishRecords(
  input: LauncherInput,
  prepared: Prepared,
  repositoryName: string,
  run: (argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv) => RecordsRun,
  environment: NodeJS.ProcessEnv,
): PublicationRun {
  let runs = 0;
  try {
    // The pinned commit, which the tool checkout was checked to hold, names the command or not.
    const has = gitRun({ ...input, repository: prepared.tool }, [
      'cat-file',
      '-e',
      `${prepared.pin.commit}:${RECORDS_COMMAND_PATH}`,
    ]);
    if (has.status !== 0) return { publication: { status: 'pin_unsupported' }, runs };
    checkHooks(input);
    const argv = recordsArguments(input, prepared, repositoryName);
    let repeatedAfterPush = false;
    for (;;) {
      runs += 1;
      let tips: readonly RecordTip[];
      try {
        tips = readRecordsAnswer(run(argv, prepared.tool, environment));
      } catch (error) {
        const moved =
          error instanceof PublishRefusal &&
          error.code === 'records_refused' &&
          error.reason === 'stores_moved';
        if (moved && runs < RECORDS_RUNS) continue;
        throw error;
      }
      const pushed = pushTips(input, tips);
      const now = localTips(input);
      if (tips.every((tip) => (now.get(tip.ref) ?? null) === tip.commit))
        return { publication: { status: 'published', tips, pushed }, runs };
      if (repeatedAfterPush || runs >= RECORDS_RUNS) throw new PublishRefusal('records_moved');
      repeatedAfterPush = true;
    }
  } catch (error) {
    if (!(error instanceof PublishRefusal)) throw error;
    return {
      publication: {
        status: 'refused',
        code: error.code,
        ...(error.reason === undefined ? {} : { reason: error.reason }),
      },
      runs,
    };
  }
}

/** The pinned tool's file that holds `temrax verify confirmation`; a pin without it answers none. */
export const CONFIRMATION_COMMAND_PATH = 'packages/cli/src/verify-confirm.ts';

/** What the pinned `temrax verify confirmation` answered for the head, or why it did not answer. */
export type ConfirmationCheck =
  | { readonly status: 'confirmed'; readonly approvals: readonly string[] }
  | { readonly status: 'missing'; readonly reason: string }
  | { readonly status: 'pin_unsupported' }
  | { readonly status: 'failed'; readonly refusal: string | null };

/** The argument list of the pinned `temrax verify confirmation`, built here from checked values. */
export function confirmationArguments(input: LauncherInput, prepared: Prepared): string[] {
  return [
    join(prepared.tool, 'packages', 'cli', 'src', 'main.ts'),
    'verify',
    'confirmation',
    '--repository',
    input.repository,
    '--base',
    prepared.base,
    '--head',
    input.expectedHead,
    '--contract',
    input.contract,
    '--git',
    input.git,
  ];
}

/**
 * The confirmation query's answer line, read exactly: the value of the last line only when that
 * line is the canonical JSON text of its value, as the CLI writes it (no duplicate key, no number
 * that a reader rounds, no other spelling); else `{ unreadable: true }`, and `null` for no line.
 */
export function readConfirmationLine(stdout: string): unknown {
  const last =
    stdout
      .replace(/\r?\n$/u, '')
      .split('\n')
      .at(-1) ?? '';
  if (last === '') return null;
  try {
    const value: unknown = JSON.parse(last);
    return JSON.stringify(value) === last ? value : { unreadable: true };
  } catch {
    return { unreadable: true };
  }
}

/** Runs the pinned confirmation query: its exit and its last output line, read exactly. */
export function runPinnedConfirmation(
  argv: readonly string[],
  tool: string,
  environment: NodeJS.ProcessEnv,
): GateRun {
  const run = spawnSync(process.execPath, argv, {
    cwd: tool,
    env: environment,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) return { exit: null, line: { error: 'the query could not be started' } };
  return { exit: run.status, line: readConfirmationLine(run.stdout ?? '') };
}

/**
 * Asks the pinned tool whether the head's predicted merge is confirmed. Never throws: while the gate
 * observes, what it answers is a reason in the launcher's line and never stops the enqueue; a pin
 * without the query leaves the check dormant (`pin_unsupported`), and any failure is recorded as
 * `failed`.
 */
export function checkConfirmation(
  input: LauncherInput,
  prepared: Prepared,
  run: (argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv) => GateRun,
  environment: NodeJS.ProcessEnv = process.env,
): ConfirmationCheck {
  try {
    return askConfirmation(input, prepared, run, environment);
  } catch {
    return { status: 'failed', refusal: null };
  }
}

function askConfirmation(
  input: LauncherInput,
  prepared: Prepared,
  run: (argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv) => GateRun,
  environment: NodeJS.ProcessEnv,
): ConfirmationCheck {
  // Whether the pin's commit holds the query's file: Git lists the path, or nothing when the pin
  // has no such file (no error output either); any failure of Git is `failed`.
  // Replace objects are off: only the pin's own commit and tree answer.
  const has = gitRun({ ...input, repository: prepared.tool }, [
    '--no-replace-objects',
    '--literal-pathspecs',
    'ls-tree',
    '--name-only',
    prepared.pin.commit,
    '--',
    CONFIRMATION_COMMAND_PATH,
  ]);
  if (has.status !== 0) return { status: 'failed', refusal: null };
  const listed = has.stdout.replace(/\n$/u, '');
  if (listed === '') return { status: 'pin_unsupported' };
  if (listed !== CONFIRMATION_COMMAND_PATH) return { status: 'failed', refusal: null };
  const answer = run(confirmationArguments(input, prepared), prepared.tool, environment);
  const line = isRecord(answer.line) ? answer.line : {};
  // An answer counts only as the query's answer to this question: its own command and operation,
  // the exit it reports equal to the process's, and the subject's base and head the ones asked.
  const subject = isRecord(line.subject) ? line.subject : {};
  const bound =
    line.command === 'verify' &&
    line.operation === 'confirmation' &&
    line.exit === answer.exit &&
    subject.base === prepared.base &&
    subject.head === input.expectedHead;
  const approvals = line.approvals;
  if (
    bound &&
    answer.exit === 0 &&
    line.outcome === 'confirmed' &&
    Array.isArray(approvals) &&
    approvals.length > 0 &&
    approvals.every((digest) => typeof digest === 'string' && DIGEST.test(digest))
  )
    return { status: 'confirmed', approvals: approvals as string[] };
  if (
    bound &&
    answer.exit === 1 &&
    line.outcome === 'unconfirmed' &&
    typeof line.reason === 'string' &&
    REASON_CODE.test(line.reason)
  )
    return { status: 'missing', reason: line.reason };
  // A refusal is the query's when the line is `verify`'s and repeats the process's exit (the CLI's
  // refusal line names no operation and no input value).
  const refused =
    line.command === 'verify' &&
    line.exit === answer.exit &&
    typeof line.refusal === 'string' &&
    REASON_CODE.test(line.refusal);
  return { status: 'failed', refusal: refused ? (line.refusal as string) : null };
}

/** The argument list of the pinned `temrax gate --preliminary`: the plain gate's without `--green`. */
export function preliminaryArguments(
  input: LauncherInput,
  prepared: Prepared,
  repositoryName: string,
): string[] {
  return [
    join(prepared.tool, 'packages', 'cli', 'src', 'main.ts'),
    'gate',
    '--preliminary',
    '--vcs',
    'github',
    '--repository',
    input.repository,
    '--repository-name',
    repositoryName,
    '--pull-request',
    input.number,
    '--contract',
    input.contract,
    '--git',
    input.git,
    ...(input.app
      ? ['--github-app-id', String(input.app.appId), '--github-app-key', input.app.privateKeyPath]
      : ['--gh', input.gh]),
  ];
}

/** Runs the pinned preliminary judgement: its exit and its last output line, read exactly. */
export function runPinnedPreliminary(
  argv: readonly string[],
  tool: string,
  environment: NodeJS.ProcessEnv,
): GateRun {
  const run = spawnSync(process.execPath, argv, {
    cwd: tool,
    env: environment,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', argv.includes('--github-app-key') ? 'ignore' : 'inherit'],
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error)
    return { exit: null, line: { error: 'the preliminary judgement could not be started' } };
  return { exit: run.status, line: readConfirmationLine(run.stdout ?? '') };
}

/** Why the launcher stopped under `required`: the step and what that step answered. */
export type Stop = { readonly step: 'preliminary' | 'records' } & Record<string, unknown>;

/**
 * Reads the preliminary answer: `null` goes on, which only exit 0 with `evidence_pending` does in
 * an answer bound to this question (the command's own line, read exactly, with its exit, pull
 * request, base, head and `queueGate: required`). Every other answer is the stop it names: the
 * bound line's state, reasons, pending evidence and refusal; a refusal line of the command; or
 * `answer_unreadable`.
 */
export function preliminaryStop(
  answer: GateRun,
  input: LauncherInput,
  prepared: Prepared,
): Stop | null {
  const line = isRecord(answer.line) ? answer.line : {};
  const bound =
    line.command === 'gate' &&
    line.mode === 'preliminary' &&
    line.exit === answer.exit &&
    line.pullRequest === Number(input.number) &&
    line.base === prepared.base &&
    line.head === input.expectedHead &&
    line.queueGate === 'required';
  if (bound && answer.exit === 0 && line.state === 'evidence_pending') return null;
  if (bound)
    return {
      step: 'preliminary',
      exit: answer.exit,
      state: line.state ?? null,
      reasons: line.reasons ?? [],
      pending: line.pending ?? [],
      refusal: line.refusal ?? null,
    };
  // The command line's refusal names no mode: `gate`'s line repeating the process's exit.
  const refused =
    line.command === 'gate' &&
    line.mode === undefined &&
    line.exit === answer.exit &&
    typeof line.refusal === 'string' &&
    REASON_CODE.test(line.refusal);
  return refused
    ? { step: 'preliminary', exit: answer.exit, refusal: line.refusal }
    : { step: 'preliminary', exit: answer.exit, code: 'answer_unreadable' };
}

/** A stop under `required`: nothing is published or enqueued after it. */
class LauncherStop extends Error {
  readonly stop: Stop;
  constructor(stop: Stop) {
    super(stop.step);
    this.stop = stop;
  }
}

export interface LauncherSeams extends GhSeams {
  runGate(argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv): GateRun;
  /** Runs the pinned preliminary judgement; the pinned tool's by default. */
  runPreliminary?(argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv): GateRun;
  /** Runs the pinned confirmation query; the pinned tool's by default. */
  runConfirmation?(argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv): GateRun;
  /** Runs the pinned records command; the pinned tool's by default. */
  runRecords?(argv: readonly string[], tool: string, environment: NodeJS.ProcessEnv): RecordsRun;
  /**
   * The CLI's private state folder (`hostPrivateRoot()` on the host), below which the launcher's
   * run folders inherit its access list; required, so no caller falls back to the session's
   * temporary folder.
   */
  readonly privateRoot: string;
  /** Writes the launcher's one output line. */
  line(value: Record<string, unknown>): void;
}

/**
 * The launcher's folder for this run: `launcher/run-` plus a random suffix below the CLI's private
 * state folder, made with plain `mkdir` (mode 0700), so it inherits that folder's access list and
 * the launcher sets none itself. The state folder must exist already: one the launcher made would
 * not be private, so without it the launcher refuses.
 */
export function createTemporaryFolder(privateRoot: string): string {
  if (!statSync(privateRoot).isDirectory()) throw new Error('the private root is no folder');
  const parent = join(privateRoot, 'launcher');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(parent, 'run-'));
}

/**
 * The launcher's run: checks, a temporary folder of its own for the pinned children, then today's
 * submit with the path the base's queue gate stage chooses before the enqueue.
 */
export function launch(
  input: LauncherInput,
  searchList: SearchList,
  seams: LauncherSeams,
  self: ReadonlyMap<string, Buffer>,
  platform: NodeJS.Platform = process.platform,
): number {
  if (input.app) throw new CommandRefused('an installation needs the app launcher');
  return personalResult(launchSteps(input, searchList, seams, self, platform, seams.readTarget()));
}

export async function launchCommand(
  input: LauncherInput,
  searchList: SearchList,
  seams: LauncherSeams,
  self: ReadonlyMap<string, Buffer>,
): Promise<number> {
  if (!input.app) return launch(input, searchList, seams, self);
  const target = seams.readTarget();
  const app = await appClient(target, input.app, seams.transport);
  return appResult(launchSteps(input, searchList, seams, self, process.platform, target, app));
}

function* launchSteps(
  input: LauncherInput,
  searchList: SearchList,
  seams: LauncherSeams,
  self: ReadonlyMap<string, Buffer>,
  platform: NodeJS.Platform,
  target: Target,
  app?: AppClient,
): Steps<number> {
  let prepared: PreparedLaunch;
  try {
    const state = readSubmitAnswer(
      app ? yield app.readSubmitState(input.number) : seams.readSubmitState(input.number, target),
    );
    prepared = prepare(input, state, self, platform);
    // Only the preliminary gate understands installation credentials. A plain observing
    // gate could reject its arguments without stopping an enqueue.
    if (app && prepared.queueGate !== 'required')
      throw new LauncherRefusal(
        'queue_gate_stage_refused',
        'app submission needs a required queue gate',
      );
  } catch (error) {
    if (!(error instanceof LauncherRefusal)) throw error;
    seams.line({
      launcher: 'refused',
      code: error.code,
      check: error.check,
      message: error.message,
    });
    return 3;
  }
  let temporary: string | null;
  try {
    temporary = createTemporaryFolder(seams.privateRoot);
  } catch {
    // Under `required` the folder is a condition. Absent or `observing`, nothing binds: the children
    // get the session's temporary folder, as before row M7.7b, and the line says so.
    if (prepared.queueGate === 'required') {
      seams.line({
        launcher: 'refused',
        code: 'temporary_unavailable',
        check: null,
        message: 'the launcher could not create its temporary folder',
      });
      return 3;
    }
    temporary = null;
  }
  try {
    return yield* submitOnPath(
      input,
      searchList,
      seams,
      target,
      prepared,
      temporary === null ? process.env : childEnvironment(temporary),
      temporary === null,
      app,
    );
  } finally {
    if (temporary !== null)
      try {
        rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        seams.say(`the temporary folder ${temporary} could not be removed`);
      }
  }
}

function* submitOnPath(
  input: LauncherInput,
  searchList: SearchList,
  seams: LauncherSeams,
  target: ReturnType<LauncherSeams['readTarget']>,
  prepared: PreparedLaunch,
  environment: NodeJS.ProcessEnv,
  sessionTemporary: boolean,
  app?: AppClient,
): Steps<number> {
  const required = prepared.queueGate === 'required';
  let gate: GateRun | null = null;
  let preliminary: GateRun | null = null;
  let confirmation: ConfirmationCheck | null = null;
  let records: Publication | null = null;
  let attempts = 0;
  const record = {
    pin: prepared.pin,
    base: prepared.base,
    ...(prepared.recovery === null ? {} : { recovery: prepared.recovery }),
  };
  // The line under `required` names the stage and the preliminary answer; under `observing` it is
  // today's line.
  const answered = () =>
    required
      ? {
          queueGate: prepared.queueGate,
          ...record,
          preliminary:
            app && preliminary
              ? {
                  exit: preliminary.exit,
                  pending: preliminaryStop(preliminary, input, prepared) === null,
                }
              : preliminary,
          confirmation,
          records,
          attempts,
        }
      : {
          ...record,
          gate,
          confirmation,
          records,
          ...(sessionTemporary ? { temporary: 'session' } : {}),
        };
  const publish = () => {
    const published = publishRecords(
      input,
      prepared,
      target.repository,
      seams.runRecords ?? runPinnedRecords,
      environment,
    );
    records = published.publication;
    attempts = published.runs;
    return published.publication;
  };
  const confirm = () =>
    (confirmation = checkConfirmation(
      input,
      prepared,
      seams.runConfirmation ?? runPinnedConfirmation,
      environment,
    ));
  let submit: number;
  try {
    submit = yield* submitSteps(
      { number: input.number, expectedHead: input.expectedHead },
      target,
      searchList,
      seams,
      app,
      {
        base: prepared.base,
        run: () => {
          if (!required) {
            gate = seams.runGate(
              gateArguments(input, prepared, target.repository),
              prepared.tool,
              environment,
            );
            confirm();
            publish();
            return;
          }
          // Under `required`: the preliminary judgement decides, then the confirmation and the
          // publication; any stop leaves nothing published after it and nothing enqueued.
          preliminary = (seams.runPreliminary ?? runPinnedPreliminary)(
            preliminaryArguments(input, prepared, target.repository),
            prepared.tool,
            environment,
          );
          const stopped = preliminaryStop(preliminary, input, prepared);
          if (stopped !== null) throw new LauncherStop(stopped);
          // The confirmation is recorded and stops nothing: which one counts is P's to decide.
          confirm();
          const published = publish();
          if (published.status !== 'published')
            throw new LauncherStop({
              step: 'records',
              code: published.status === 'refused' ? published.code : published.status,
              ...(published.status === 'refused' && published.reason !== undefined
                ? { reason: published.reason }
                : {}),
            });
        },
      },
    );
  } catch (error) {
    if (error instanceof LauncherStop) {
      const stop = app && error.stop.step === 'preliminary' ? { step: 'preliminary' } : error.stop;
      seams.line({ launcher: 'stopped', ...answered(), stop });
      return 2;
    }
    if (!(error instanceof CommandRefused) && !(error instanceof HookBlocked)) throw error;
    seams.line({
      launcher: 'submit_refused',
      ...answered(),
      message: app ? 'GitHub App submission refused' : printable(error.message),
    });
    return 2;
  }
  seams.line({ launcher: 'submitted', ...answered(), submit });
  return submit;
}

/** The launcher's files as this process loads them, for the comparison with the base. */
function ownFiles(): Map<string, Buffer> {
  const root = fileURLToPath(new URL('../', import.meta.url));
  return new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(root, path))]));
}

async function main(args: readonly string[]): Promise<number> {
  let input: LauncherInput;
  try {
    input = parseOptions(args);
  } catch (error) {
    if (!(error instanceof LauncherRefusal)) throw error;
    process.stdout.write(
      `${JSON.stringify({ launcher: 'refused', code: error.code, check: null, message: error.message })}\n`,
    );
    return 3;
  }
  requireGitleaks();
  const searchList = loadSearchListFromGit();
  // The launcher's one output line also says whether this run enqueued: only then the gate ran, or
  // under a required queue gate the preliminary judgement (its line has no gate field).
  let written: Record<string, unknown> | null = null;
  const exit = await launchCommand(
    input,
    searchList,
    {
      ...hostSeams(searchList),
      runGate: runPinnedGate,
      privateRoot: hostPrivateRoot(),
      line: (value) => {
        written = value;
        process.stdout.write(`${JSON.stringify(value)}\n`);
      },
    },
    ownFiles(),
  );
  const said = written as Record<string, unknown> | null;
  const enqueued =
    said !== null &&
    (said.queueGate === 'required'
      ? said.launcher === 'submitted' && said.preliminary !== null
      : said.launcher === 'submitted' && said.gate !== null);
  // After the launcher's own result: the collection starts detached and changes nothing here.
  return afterSubmit(exit, {
    repository: input.repository,
    tool: input.tool,
    pullRequest: Number(input.number),
    enqueued,
  });
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    const say = (text: string) => process.stderr.write(`pinned-gate: ${text}\n`);
    if (error instanceof CommandRefused) say(`refused: ${error.message}`);
    else if (error instanceof HookBlocked)
      say(`blocked (fail closed): ${printable(error.message)}`);
    else
      say(
        `blocked (fail closed): internal error ${error instanceof Error ? error.name : 'unknown'}`,
      );
    process.exitCode = 2;
  }
}
