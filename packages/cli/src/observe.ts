import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, relative, resolve, sep, win32 } from 'node:path';
import { actingAccount } from '@temrax/core/vcs';
import { approvalAccount, vcsChoice } from './pull-vcs.ts';
import {
  ConfigRefusal,
  operationSettings,
  loadConfig,
  type EffectiveConfig,
} from '@temrax/core/config';
import {
  measurementLineEnabled,
  observationDefaults,
  observationNamespace,
  observationSettings,
  observationVariablePrefix,
  sharesResults,
} from '@temrax/core/observation';
import type { ObservationSettings, OutsideReading, TelemetryFile } from '@temrax/core/observation';
import {
  analyze,
  ARCHITECT_SOURCE,
  classifySharedTime,
  observationInstant,
  buildReport,
  pseudonym,
  readJournal,
  readSharedSessionScopes,
  teamFacts,
  teamGap,
  teamRefusal,
  analysisEvents,
  withQueueDecisions,
  landedHeadMemory,
  recordTimes,
  proofsByLanding,
  type LandingProof,
  type ProofFacts,
  type StreamLayout,
  writeTeamReport,
  type Analysis,
  type AnalysisInput,
  type CollectStatus,
  type ObservationReport,
  type SharedSessionScope,
  type UsageMeasurement,
  collect,
  openDestination,
  predicateById,
  decidedHeads,
  DECISION_STORE,
  measurementLine,
  originDefault,
  lastSuccessfulCollection,
  readCollectionState,
  readCommitDeliveries,
  checkKnownCommits,
  knownCommits,
  landedCommits,
  outcomeLevels,
  outcomeProofs,
  attemptMemory,
  sessionMemory,
  type OpenCommits,
  outcomeLine,
  undecidableLine,
  pullHeads,
  readDecisionCommits,
  readDecisions,
  readLandedLines,
  processChanges,
  readMainLine,
  readReportHistory,
  reportVersion2,
  reportVersion3,
  readWorktrees,
  type SessionPlace,
  selectStream,
  storedRecords,
  streamLayout,
  writeReport,
  createInbox,
  entryReader,
  type EntryReader,
  leaveOutKnown,
  readSetupDay,
  type SetupDay,
  endAtLanding,
  journalLandingClock,
  currentCostNames,
  commonGitFolder,
  mainWithoutPlan,
  hostedOrigin,
  GitReadFailure,
  resultNamesOnMain,
  type CollectOptions,
  type CollectResult,
  type DecisionReader,
  type DeliveryMerge,
  type DirectCommitIndex,
  type LandedHead,
  type RunFacts,
} from '@temrax/observer';
import { bundledCatalog } from '@temrax/pricing';
import {
  GovernanceRecordRefusal,
  parseDeliveryProof,
  type DeliveryProof,
  governanceRefs,
  parseGovernanceRecord,
} from '@temrax/schema/governance';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import {
  teamAccount,
  readObserverEvent,
  type JournalEntry,
  type ObservationStream,
  type ObserverEvent,
} from '@temrax/schema/observer-event';
import {
  readRouterJobRecord,
  type ReviewTiming,
  RouterJobRecordRefusal,
  type RouterJobRecord,
} from '@temrax/schema/router-job-record';
import { createHash } from 'node:crypto';
import {
  antigravityTranscriptSourceFor,
  attemptBillingsOf,
  attributeUsage,
  claudeTranscriptSource,
  folds,
  folderKey,
  hookWorktree,
  codexRolloutSource,
  createCodexRolloutReading,
  fileSession,
  gitMergeSource,
  localGateSource,
  openRecordFile,
  readRecordFile,
  readTelemetryRecord,
  recordGap,
  type ReadingContext,
  repositoryName,
  routerJobRecordSource,
  routerResultSource,
  TelemetryRecordRefusal,
  textLines,
  verifyResultSource,
} from '@temrax/telemetry';
import type { AttemptBilling, WorkTimes } from '@temrax/telemetry';
import type { Host } from './host.ts';
import { githubSite, pinnedGithubHost } from './github-site.ts';
import { parsePushOrigin, resolveSshConfigHost, type PushOrigin } from './git-push.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { cures, NEWER_RECORD } from './cures.ts';
import { diagnoseMissingOrigin, missingOriginNextStep } from './origin-default.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import {
  FETCH_TIMEOUT_MS,
  fetchGitHostMain,
  fetchMain,
  readSingleOriginUrl,
} from './collection.ts';
import { waitForNetwork } from './network-wait.ts';
import { temraxCommand } from './cli-name.ts';
import { hostPath, gitExecutable } from './settings.ts';
import { imageTimes, qaTimes, reviewTimes, timingGap } from './observe-timing.ts';
import { ciChoice, CI_OPTIONS } from './ci.ts';
import { operationEvent, OPERATION_OPTIONS, refusedOperation } from './observe-emit.ts';
import { deliveryProofRef, resolveCommit, VerifyRefusal } from '@temrax/verify';
import {
  checkoutOf,
  insideCheckout,
  mainCheckoutFolder,
  readRememberedDefaultBranch,
  rootState,
} from './observe-root.ts';
import { collectActivities } from './observe-activities.ts';
import { observeHook, readHooks } from './observe-hook.ts';
import { collectRecords, type StoredRuns } from './observe-records.ts';
import {
  RESULT_BYTES,
  RESULT_FILE,
  VERIFY_RESULT_FILE,
  candidateRecord,
  resultSources,
  type ResultKind,
  type ResultReading,
} from './observe-sources.ts';
import { createPrivateFolder, placesOf, realHome } from './places.ts';
import {
  namesProject,
  PROJECT_FILE,
  projectIdentity,
  type ProjectIdentity,
  observedSite,
} from './project-identity.ts';
import { MARK_SOURCE as SESSION_MARKS, nameSession, readMarks } from './session-mark.ts';
import {
  BACKGROUND_LIMIT_MS,
  collectGitHub,
  githubObservation,
  githubProgram,
  observationGit,
  GITHUB_OBSERVATION_OPTIONS,
  type GitHubObservation,
} from './observe-github.ts';
import { unreadableProject } from './observe-git.ts';
import { counted, signOfLife, type SignOfLife } from './sign-of-life.ts';
import {
  attemptOf,
  openAttempts,
  refusedOf,
  type Refused,
  type TestRun,
} from './observe-refused.ts';
import { githubServer, gitServer, sharedAnswer, type SharedProject } from './shared-results.ts';

const TARGET_OPTIONS = {
  '--vcs': 'value',
  '--git': 'value',
  '--repository': 'value',
  '--root': 'value',
  '--main': 'value',
  '--config-dir': 'value',
  '--stream': 'value',
} as const;

/** What names a project and its records. `temrax ui` takes these and asks no service. */
export const SOURCE_OPTIONS = {
  ...TARGET_OPTIONS,
  '--project-folder': 'list',
  '--antigravity-conversation': 'list',
  '--codex-home': 'list',
  '--delivery-pattern': 'value',
  '--claude-projects': 'value',
  '--codex-sessions': 'value',
  '--router-results': 'list',
  '--router-job-records': 'list',
  '--verify-results': 'list',
  '--verify-evidence': 'list',
  '--queue-runs': 'list',
  '--record-repository': 'value',
  '--expect': 'list',
} as const;
const OBSERVE_OPTIONS = {
  ...CI_OPTIONS,
  ...GITHUB_OBSERVATION_OPTIONS,
  ...SOURCE_OPTIONS,
  '--measurement-line': 'value',
  '--report-version': 'value',
  '--fetch': 'flag',
} as const;

const STREAMS = ['operational', 'evaluation'] as const;
const MAIN_REF = /^refs\/(?:heads|remotes\/[A-Za-z0-9._-]+)\/[A-Za-z0-9._/-]{1,255}$/u;
const ADAPTER_ID = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
// Without a record of the default branch of `origin`.
export const DEFAULT_MAIN = 'refs/remotes/origin/main';
const unresolvedMain = (
  repository: string,
  git: string,
  explicitMain: boolean,
  Refusal = CliRefusal,
  fetchFailed = false,
) => {
  if (explicitMain)
    return new Refusal(
      'repository_unreadable',
      'Git could not resolve the main branch. Check the ref passed to --main, or omit --main to use the default branch.',
    );
  const diagnosis = diagnoseMissingOrigin(repository, git);
  if (diagnosis.kind === 'unknown_default_branch')
    return new Refusal(
      'repository_unreadable',
      'Git could not resolve the main branch. Run git remote set-head origin --auto, or name the ref with --main.',
    );
  if (fetchFailed && diagnosis.kind === 'unfetched_origin')
    return new Refusal(
      'repository_unreadable',
      'Git has not fetched "origin" yet. Run "git remote set-head origin --auto" after fetching if the default branch is still unknown. Or name the ref with --main.',
    );
  const { cause, next } = missingOriginNextStep(diagnosis, temraxCommand('init'));
  const message =
    diagnosis.kind === 'no_commits'
      ? `${cause} ${next}`
      : `${cause} ${next} Or name the ref with --main.`;
  return new Refusal('repository_unreadable', message);
};
// The router job record's file names: beside a result (`route`, `review run`, `doctor`), or the
// name the pinned review starter gives it.
const JOB_RECORD_FILES: ReadonlySet<string> = new Set(['job-record.json', 'probe-record.json']);
export const ROLLOUT_FILE = /^rollout-.*\.jsonl$/u;

interface ObserveRequest {
  readonly reportVersion: '2' | '3' | '4';
  readonly github: GitHubObservation;
  readonly githubHost: string;
  readonly platform: NodeJS.Platform;
  readonly repository: string;
  readonly root: string;
  readonly rootNamed: boolean;
  readonly stream: ObservationStream;
  readonly main: string;
  /** `null`: a delivery is named by its pull request number. */
  readonly deliveryPattern: string | null;
  readonly claudeProjects: string;
  readonly claudeGiven: boolean;
  readonly antigravityConversations: readonly string[];
  /** Rollout folders: `sessions` and `archived_sessions` of every Codex home, and any given one. */
  readonly codexFolders: readonly string[];
  /** Folders below which a client record is read whether or not its worktree still exists. */
  readonly projectFolders: readonly string[];
  /** The delivery whose measurement line the command writes, or `null` (off by default). */
  readonly measurementLine: string | null;
  readonly routerResults: readonly string[];
  readonly routerJobRecords: readonly string[];
  readonly verifyResults: readonly string[];
  /** The verify results come from the folder that all projects of this user share. */
  readonly sharedResults: boolean;
  /**
   * Folders that the host names for the project it works for, while this one was found from the current
   * folder. Only what this project knows of them counts, and what cannot be read there is not its own.
   */
  readonly foreign: ReadonlySet<string>;
  /** Where `temrax` keeps the router results of all projects, however the call names it. */
  readonly keptRuns: string;
  readonly project: ProjectIdentity;
  readonly verifyEvidence: readonly string[];
  readonly queueRuns: readonly string[];
  readonly recordRepository: string | null;
  readonly recordsNamed: boolean;
  readonly expected: readonly string[];
}

// A list the host names in one variable, split by the platform's path list separator.
const hostList = (host: Host, name: string): readonly string[] =>
  (host.environment[name] ?? '')
    .split(host.platform === 'win32' ? ';' : ':')
    .filter((part) => part.length > 0);

// A folder from its option, else from the host's variable, else the fallback.
function folderOption(
  host: Host,
  options: ParsedOptions,
  name: string,
  variable: string | null,
  fallback: string,
) {
  const given = options.value(name);
  if (given !== undefined) return { path: resolve(hostPath(host, given, name)), given: true };
  const named = variable === null ? undefined : host.environment[variable];
  return named === undefined || named === ''
    ? { path: fallback, given: false }
    : { path: resolve(hostPath(host, named, variable!)), given: true };
}

// Folders from a list option, else from the host's list variable.
function folderList(host: Host, options: ParsedOptions, name: string, variable: string) {
  const given = options.values(name);
  if (given.length > 0) return given.map((value) => resolve(hostPath(host, value, name)));
  return hostList(host, variable).map((value) => resolve(hostPath(host, value, variable)));
}

export { rootState } from './observe-root.ts';

// The checkout around the folder the command was typed in, by its real name.
const currentCheckout = (command: 'observe' | 'ui') => (): string => {
  const checkout = checkoutOf(realpathSync.native(process.cwd()));
  if (checkout === null)
    throw new CliRefusal(
      'missing_option',
      `Type ${temraxCommand(command)} in a project folder, or name the project with --repository.`,
    );
  return checkout;
};

// Reads the request from the command line; every refusal happens before anything is read or written.
// What the command needs before it reads the configuration: the repository (from its option, the
// host's `TEMRAX_OBS_REPOSITORY` or `current`) and the configuration folder.
function observationLocation(host: Host, options: ParsedOptions, current?: () => string) {
  const variable = `${observationVariablePrefix}REPOSITORY`;
  const named = host.environment[variable] || undefined;
  const given = options.value('--repository');
  const found = given === undefined && named === undefined && current !== undefined;
  const repository = found
    ? current()
    : resolve(
        given === undefined && named !== undefined
          ? hostPath(host, named, variable)
          : hostPath(host, requiredValue(options, '--repository'), '--repository'),
      );
  const main = options.value('--main');
  if (main !== undefined && !MAIN_REF.test(main))
    throw new CliRefusal('invalid_option', 'option --main takes a full branch or remote ref name');
  const configDir = options.value('--config-dir');
  const base = {
    repository,
    // The project is the one around the current folder; neither the call nor the host names it.
    found,
    configDir: configDir === undefined ? null : resolve(hostPath(host, configDir, '--config-dir')),
  };
  // Checked before the configuration is read: a link named by the host or the command line is never
  // followed.
  const repositoryState = rootState(host.platform, base.repository);
  if (repositoryState === 'absent')
    throw new CliRefusal('source_missing', 'the folder of option --repository does not exist');
  if (repositoryState === 'refused')
    throw new CliRefusal(
      'source_refused',
      'the folder of option --repository is a link or no folder',
    );
  // A missing configuration folder stays the loader's refusal (`config_refused`); a link is refused here.
  if (base.configDir !== null && rootState(host.platform, base.configDir) === 'refused')
    throw new CliRefusal(
      'source_refused',
      'the folder of option --config-dir is a link or no folder',
    );
  return base;
}

async function observeBase(host: Host, options: ParsedOptions, current?: () => string) {
  const base = observationLocation(host, options, current);
  const { repository } = base;
  const main = options.value('--main');
  let chosenMain = main;
  let mainNote: string | null = null;
  if (chosenMain === undefined) {
    const mainPath = await readWorktrees(repository)
      .then((list) => list[0] ?? mainCheckoutFolder(repository))
      .catch(() => mainCheckoutFolder(repository));
    const remembered = readRememberedDefaultBranch(host, mainPath);
    const git = await workingGit(host, options, repository);
    const resolves = async (ref: string) =>
      git !== null && (await resolveCommit({ repository, git }, ref).catch(() => null)) !== null;
    if (remembered !== null && (git === null || (await resolves(remembered)))) {
      chosenMain = remembered;
    } else {
      const recorded = await originDefault(repository);
      const hasOriginMain = await resolves(DEFAULT_MAIN);
      if (hasOriginMain) {
        chosenMain = DEFAULT_MAIN;
        if (recorded !== null && recorded !== DEFAULT_MAIN) {
          mainNote = `Using ${DEFAULT_MAIN} instead of origin/HEAD (${recorded}). Pass --main ${recorded} if another branch is the default, or run "${temraxCommand('deliver')}" once so Temrax remembers GitHub's default branch.`;
        }
      } else {
        chosenMain = recorded ?? DEFAULT_MAIN;
      }
    }
  }
  return { ...base, main: chosenMain, mainNote };
}

/** One name for all worktrees of a project: its main folder's own name and a key of its place. */
async function projectName(host: Host, repository: string) {
  let main;
  try {
    main = (await readWorktrees(repository))[0] ?? repository;
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    throw unreadableProject(repository);
  }
  return await originName(host, repository, main);
}

async function originName(host: Host, repository: string, main: string) {
  const origin = await hostedOrigin(repository);
  if (!origin) return nameOf(host, main);
  const { host: server, port, path } = origin;
  const name = server + (port ? ':' + port : '') + '/' + path;
  return { ...nameOf(host, main, name), name };
}

function selectedPattern(options: ParsedOptions) {
  const deliveryPattern = options.value('--delivery-pattern') ?? null;
  try {
    if (deliveryPattern?.length === 0 || (deliveryPattern?.length ?? 0) > 200)
      throw new SyntaxError();
    if (deliveryPattern !== null) new RegExp(deliveryPattern, 'u');
  } catch {
    throw new CliRefusal(
      'invalid_option',
      'option --delivery-pattern takes a pattern of 1 to 200 characters',
    );
  }
  return deliveryPattern;
}

/**
 * Resolve only the address of an earlier page. A selection with external tools or further sources
 * waits for the ordinary option and account checks. Even a matching address never skips those checks.
 */
export async function previousPageProject(host: Host, options: ParsedOptions) {
  for (const [name, kind] of Object.entries(SOURCE_OPTIONS)) {
    if (['--repository', '--main', '--root', '--stream', '--delivery-pattern'].includes(name))
      continue;
    if (kind === 'list' ? options.values(name).length : options.value(name) !== undefined)
      return null;
  }
  if (options.value('--gh') !== undefined) return null;
  choice(options, '--stream', STREAMS, 'operational');
  selectedPattern(options);
  const { repository } = observationLocation(host, options, currentCheckout('ui'));
  const root = folderOption(host, options, '--root', null, '');
  if (root.given && (rootState(host.platform, root.path) !== 'folder' || insideCheckout(root.path)))
    return null;
  const main = options.value('--main');
  if (main !== undefined) {
    const git = observationGit(host, options, repository);
    if (!(await resolveCommit({ repository, git }, main))) return null;
  }
  // In a main checkout, listing all linked worktrees can take longer than opening the page.
  const direct = lstatSync(join(repository, '.git'), { throwIfNoEntry: false })?.isDirectory();
  const { folder } = direct
    ? await originName(host, repository, realpathSync.native(repository))
    : await projectName(host, repository);
  return { repository, folder, account: () => observerAccount(host, options, repository) };
}

/** The main folder of a checkout where Git cannot tell it: a worktree has a file that names it. */
function mainFolder(checkout: string): string {
  try {
    const text = readFileSync(join(checkout, '.git'), 'utf8');
    const main = /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/u.exec(text)?.[1];
    return main === undefined ? checkout : resolve(checkout, main);
  } catch {
    return checkout;
  }
}

function nameOf(host: Host, main: string, origin?: string) {
  const name = basename(main);
  const location = folderKey(host.platform, main) ?? main;
  const key = sha256(Buffer.from(origin ? JSON.stringify([origin, location]) : location));
  const folder = `${name.replace(/[^A-Za-z0-9._-]/gu, '-').slice(0, 40)}-${key.slice(0, 12)}`;
  return { name, folder };
}

// Where the observation data of a project stands when the call names no root: below the user's own
// state, one place for all worktrees of the project.
const ownRoot = async (host: Host, state: string, repository: string) =>
  join(state, 'observation', (await projectName(host, repository)).folder);

// The rest of the request. Every folder comes from its option, else from the host's variable of the
// declared namespace (`prefix`, for example `TEMRAX_OBS_OBSERVATION_ROOT`), so a call on a host
// that names them needs no option.
async function observeRequest(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
  prefix: string,
): Promise<ObserveRequest> {
  // The host's root holds the project the host works for. A project found from the current folder
  // never writes into it.
  const named = folderOption(host, options, '--root', base.found ? null : `${prefix}ROOT`, '');
  const root = named.given
    ? named.path
    : await ownRoot(host, placesOf(realHome(host.home)).state, base.repository);
  const request = await besideOwnRoot(host, options, base, prefix, named);
  return { ...request, root, rootNamed: named.given };
}

/** What the call and the host name. The project's own place is left out, since only Git knows it. */
async function besideOwnRoot(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
  prefix: string,
  named: ReturnType<typeof folderOption>,
): Promise<Omit<ObserveRequest, 'root' | 'rootNamed'>> {
  const { repository } = base;
  const { state, routerResults: keptRuns } = placesOf(realHome(host.home));
  const { main } = base;
  // Without a pattern a delivery is named by its pull request number.
  const deliveryPattern = selectedPattern(options);
  const expected = options.values('--expect');
  if (
    !expected.every((name) => ADAPTER_ID.test(name)) ||
    new Set(expected).size !== expected.length
  )
    throw new CliRefusal('invalid_option', 'option --expect takes distinct adapter ids');
  const claude = folderOption(
    host,
    options,
    '--claude-projects',
    `${prefix}CLAUDE_PROJECTS`,
    join(host.home, '.claude', 'projects'),
  );
  // Every Codex home the host or the command names, else the user's own; each with its sessions
  // and the sessions Codex archived (an archived thread leaves `sessions`).
  const homes = folderList(host, options, '--codex-home', `${prefix}CODEX_HOMES`);
  const sessions = options.value('--codex-sessions');
  const codexFolders = [
    ...(homes.length > 0 || sessions !== undefined ? homes : [join(host.home, '.codex')]).flatMap(
      (home) => [join(home, 'sessions'), join(home, 'archived_sessions')],
    ),
    ...(sessions === undefined ? [] : [resolve(hostPath(host, sessions, '--codex-sessions'))]),
  ];
  const projectFolders = folderList(host, options, '--project-folder', `${prefix}PROJECT_FOLDERS`);
  const namedRuns = folderList(host, options, '--router-results', `${prefix}ROUTER_RESULTS`);
  const namedJobRecords = folderList(
    host,
    options,
    '--router-job-records',
    `${prefix}ROUTER_JOB_RECORDS`,
  );
  const namedResults = folderList(host, options, '--verify-results', `${prefix}VERIFY_RESULTS`);
  // Without a named folder, the one where `temrax` itself keeps every result of that kind.
  const ownOr = (named: readonly string[], own: string) =>
    named.length > 0 || rootState(host.platform, own) === 'absent' ? named : [own];
  const verifyResults = ownOr(namedResults, join(state, 'verify', 'results'));
  const routerResults = ownOr(namedRuns, keptRuns);
  // A job record belongs to its result, so the kept ones are read only with the kept results.
  const readsKept = routerResults.some((path) => below(host.platform, keptRuns, path));
  const routerJobRecords = readsKept ? ownOr(namedJobRecords, keptRuns) : namedJobRecords;
  const verifyEvidence = folderList(host, options, '--verify-evidence', `${prefix}VERIFY_EVIDENCE`);
  const queueRuns = folderList(host, options, '--queue-runs', `${prefix}QUEUE_RUNS`);
  const namedRecords =
    options.value('--record-repository') ?? host.environment[`${prefix}RECORD_REPOSITORY`];
  const github = githubObservation(host, options, prefix, repository);
  const site = github
    ? await githubSite({ repository, git: github.git })
    : await observedSite(repository, options.value('--git'));
  const recordRepository = namedRecords ?? site.name;
  if (recordRepository !== null && !repositoryName.test(recordRepository))
    throw new CliRefusal('invalid_option', 'option --record-repository needs a repository name');
  if (queueRuns.length && !recordRepository)
    throw new CliRefusal('invalid_option', 'option --queue-runs needs --record-repository');
  const byHost = (name: string, folders: readonly string[]) =>
    base.found && options.values(name).length === 0 ? folders : [];
  const line = options.value('--measurement-line');
  if (line !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(line))
    throw new CliRefusal('invalid_option', 'option --measurement-line takes a delivery id');
  const request = {
    github,
    githubHost: site.host,
    platform: host.platform,
    repository,
    stream: choice(options, '--stream', STREAMS, 'operational'),
    reportVersion: choice(options, '--report-version', ['2', '3', '4'] as const, '4'),
    main,
    deliveryPattern,
    claudeProjects: claude.path,
    claudeGiven: claude.given,
    antigravityConversations: folderList(
      host,
      options,
      '--antigravity-conversation',
      `${prefix}ANTIGRAVITY_CONVERSATIONS`,
    ),
    codexFolders,
    projectFolders,
    measurementLine: line ?? null,
    routerResults,
    routerJobRecords,
    verifyResults,
    sharedResults: namedResults.length === 0,
    foreign: new Set([
      ...byHost('--router-results', namedRuns),
      ...byHost('--router-job-records', namedJobRecords),
      ...byHost('--verify-results', namedResults),
    ]),
    keptRuns,
    project: await projectIdentity(
      host.platform,
      repository,
      namedRecords,
      options.value('--git'),
      site,
    ),
    verifyEvidence,
    queueRuns,
    recordRepository,
    recordsNamed: namedRecords !== undefined,
    expected,
  };
  for (const [path, name] of [
    [request.repository, '--repository'],
    ...(named.given ? [[named.path, '--root']] : []),
    ...(claude.given ? [[claude.path, '--claude-projects']] : []),
    ...homes.map((path) => [path, '--codex-home']),
    ...(sessions === undefined ? [] : [[codexFolders.at(-1)!, '--codex-sessions']]),
    ...projectFolders.map((path) => [path, '--project-folder']),
    ...namedRuns.map((path) => [path, '--router-results']),
    ...namedJobRecords.map((path) => [path, '--router-job-records']),
    ...namedResults.map((path) => [path, '--verify-results']),
    ...verifyEvidence.map((path) => [path, '--verify-evidence']),
    ...queueRuns.map((path) => [path, '--queue-runs']),
  ] as const) {
    const state = rootState(host.platform, path);
    if (state === 'absent')
      throw new CliRefusal('source_missing', `the folder of option ${name} does not exist`);
    if (state === 'refused')
      throw new CliRefusal('source_refused', `the folder of option ${name} is a link or no folder`);
  }
  if (named.given) requireExternalRoot(named.path);
  return request;
}

/** The project's own place is created when it is missing. A named one has to exist. */
function createOwnRoot(host: Host, { root, rootNamed }: ObserveRequest) {
  if (rootNamed) return;
  requireExternalRoot(root);
  createPrivateFolder(root, host.platform, host.environment);
  if (rootState(host.platform, root) !== 'folder')
    throw new CliRefusal('source_refused', 'The folder of the observation data is a link.');
}

function requireExternalRoot(root: string) {
  if (insideCheckout(root))
    throw new CliRefusal(
      'root_inside_checkout',
      'Choose an observation root outside every checkout.',
    );
}

/** The main line gives no settings yet: nothing was pushed, or it holds no configuration. */
export class NotSetUp extends CliRefusal {}

async function settingsSource(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
  fetchFailed = false,
) {
  if (base.configDir !== null) return { kind: 'installation', directory: base.configDir } as const;
  const git = observationGit(host, options, base.repository);
  const commit = await resolveCommit({ repository: base.repository, git }, base.main);
  if (!commit)
    throw unresolvedMain(
      base.repository,
      git,
      options.value('--main') !== undefined,
      NotSetUp,
      fetchFailed,
    );
  return { kind: 'base', repository: base.repository, gitExecutable: git, commit } as const;
}

// The configuration of the main commit (or the explicit installation): observation from version 2,
// the documented defaults in version 1. The file is only read, never changed.
async function observeSettings(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
  fetchFailed = false,
): Promise<{
  readonly config: EffectiveConfig;
  readonly settings: ObservationSettings;
  readonly assignmentRoles: readonly string[];
  readonly allowRequestedLine: boolean;
}> {
  try {
    const config = await loadConfig({
      source: await settingsSource(host, options, base, fetchFailed),
    });
    return {
      config,
      settings: observationSettings(config),
      assignmentRoles: config.router.assignments.map((assignment) => assignment.role),
      allowRequestedLine: measurementLineEnabled(config, 'local'),
    };
  } catch (error) {
    if (error instanceof VerifyRefusal)
      throw unresolvedMain(
        base.repository,
        observationGit(host, options, base.repository),
        options.value('--main') !== undefined,
        CliRefusal,
        fetchFailed,
      );
    if (error instanceof ConfigRefusal) {
      const Refusal = error.code === 'source_unavailable' ? NotSetUp : CliRefusal;
      const detail = error.layer ? `${error.code}, ${error.layer}` : error.code;
      const layer = error.layer ? ` (${error.layer})` : '';
      const fromDir = base.configDir !== null;
      const target = options.value('--main') === undefined ? 'the default branch' : base.main;
      const message =
        error.code === 'unsupported_version'
          ? fromDir
            ? `Could not read temrax.config.json from --config-dir: ${error.code}${layer}. Upgrade Temrax to the version this configuration uses, or check the configuration in --config-dir.`
            : `Could not read temrax.config.json on ${target}: ${error.code}${layer}. Upgrade Temrax to the version this repository uses, or check temrax.config.json on ${target}.`
          : fromDir
            ? error.code === 'source_unavailable'
              ? `Could not find temrax.config.json in --config-dir (${detail}). Check the folder path, or omit --config-dir to use the default branch.`
              : `Could not read temrax.config.json from --config-dir (${detail}). Check the file syntax and settings, or omit --config-dir to use the default branch.`
            : error.code === 'source_unavailable'
              ? `Could not find temrax.config.json on the default branch (${detail}). Run "${temraxCommand('init')}" and commit it, or pass --config-dir with a valid configuration folder.`
              : `Could not read temrax.config.json on the default branch (${detail}). Check the file syntax and settings, or pass --config-dir with a valid configuration folder.`;
      throw new Refusal('config_refused', message, error.issue);
    }
    throw error;
  }
}

/** Whether `path` is `folder` or lies in it, by the path rules of the platform. */
function below(platform: NodeJS.Platform, folder: string, path: string): boolean {
  const [outer, inner] = [folder, path].map((name) => folderKey(platform, name));
  const separator = platform === 'win32' ? '\\' : '/';
  return !!outer && !!inner && (inner + separator).startsWith(outer + separator);
}

/**
 * The entries below a folder of results or job records. In the folder that all projects share only
 * the jobs of this project are seen, whichever way the call names it: nothing else there is read,
 * counted or waited for.
 */
function* projectFiles(
  { platform, keptRuns, project }: ObserveRequest,
  root: string,
  test: (name: string) => boolean,
) {
  for (const found of entriesBelow(root, test)) {
    const shared = below(platform, keptRuns, found.path);
    if (!shared || found.path === root || isOwn(dirname(found.path), project))
      yield { ...found, shared };
  }
}

function isOwn(folder: string, project: ProjectIdentity): boolean {
  try {
    const { bytes } = readRecordFile(folder, join(folder, PROJECT_FILE), 1024);
    return namesProject(new TextDecoder('utf-8', { fatal: true }).decode(bytes), project);
  } catch {
    return false;
  }
}

// Every entry below a folder: a regular file whose name passes the test is `file`; a link (never
// followed: it may lead to or name a source file) and a folder that cannot be listed are
// `refused`, so the caller counts them instead of reading nothing in silence.
export function* entriesBelow(
  folder: string,
  test: (name: string) => boolean,
): Generator<{ readonly path: string; readonly kind: 'file' | 'refused' }> {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    yield { path: folder, kind: 'refused' };
    return;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const path = join(folder, entry.name);
    if (entry.isSymbolicLink()) yield { path, kind: 'refused' };
    else if (entry.isDirectory()) yield* entriesBelow(path, test);
    else if (test(entry.name)) yield { path, kind: entry.isFile() ? 'file' : 'refused' };
  }
}

export { folderKey } from '@temrax/telemetry';

// Claude Code names a session's file and the folder of its subagents after the session.
const claudeSession = (folder: string, path: string) =>
  fileSession(
    'claude-code',
    `${relative(folder, path)
      .split(sep)[0]!
      .replace(/\.jsonl$/u, '')}.jsonl`,
  );

/** The files of the marked sessions in a project folder that belongs to other work. */
export function* markedEntries(folder: string, marked: (session: string | null) => boolean) {
  let names: string[] = [];
  try {
    names = readdirSync(folder);
  } catch {
    // The folder belongs to other work, so its state is no finding here.
  }
  for (const name of names) {
    const path = join(folder, name);
    if (!marked(claudeSession(folder, path))) continue;
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
      yield* entriesBelow(path, (file) => file.endsWith('.jsonl'));
    else yield { path, kind: 'file' as const };
  }
}

type ClientHost = Pick<Host, 'home' | 'platform'>;

// Claude Code names a project folder after the folder the session started in, every character
// other than an ASCII letter or digit replaced by a dash. The name is lossy, so it only selects
// candidate folders; each transcript's own recorded folder decides.
const claudeFolderName = (host: ClientHost, folder: string) => {
  const name = folder.replace(/[^A-Za-z0-9]/gu, '-');
  return folds(host.platform) ? name.toLowerCase() : name;
};

interface SourceTally {
  read: number;
  refused: number;
  /** Lines a structure reading judged; those outside it, and the member names that put them there. */
  lines: number;
  outside: number;
  readonly outsideMembers: Set<string>;
}

interface Collected {
  /** The time of the oldest source file read but left for a later run, in ms since the epoch. */
  oldestUnstored: number | null;
  readonly lines: string[];
  /** Original file digest to job pseudonym for results the work reader accepted. */
  readonly workResults: Map<string, string>;
  readonly sessions: SessionPlace[];
  readonly filePlaces: { observation: string; session: string; worktree: string | null }[];
  /** The conversations of routed workers. Their results count them already. */
  readonly workers: Set<string>;
  /** The helpers of marked Codex threads, with the thread whose marks count for them. */
  readonly helpers: Map<string, string>;
  readonly tallies: Map<string, SourceTally>;
  /** What was read for changes that did not land. The journal does not take it. */
  readonly open: string[];
  readonly openRuns: TestRun[];
  /** Whether a session file was not read, since nobody used it after the project got Temrax. */
  leftOut: boolean;
  /** Undecidable usage responses of multi-project sessions kept out of the journal. */
  undecidable?: number;
  /** Minimal timestamps of excluded shared-session usages, for pre-branch doubt checks. */
  readonly excludedUsages?: Map<string, string[]>;
}

function tally(collected: Collected, adapter: string): SourceTally {
  let entry = collected.tallies.get(adapter);
  if (entry === undefined)
    collected.tallies.set(
      adapter,
      (entry = { read: 0, refused: 0, lines: 0, outside: 0, outsideMembers: new Set() }),
    );
  return entry;
}

type Rollouts = ReturnType<typeof createCodexRolloutReading>;
type RolloutFacts = Parameters<Rollouts['reuse']>[0];
type Location = { index?: number; parent?: string | null; at?: number | null };
type SessionReading = {
  stamp: string;
  location: Location;
  activity?: RolloutFacts;
  readable: string[];
  events: number;
  starts: { session: string; since: string; observation: string }[];
  lines: number;
  outside: number;
  members: string[];
  undecidable?: number;
  excludedSession?: string;
  excludedTimes?: string[];
};
type SessionMemory = Awaited<ReturnType<typeof sessionMemory<SessionReading>>>;

interface SharedClientFilter {
  readonly scopes: ReadonlyMap<string, SharedSessionScope>;
  readonly storedIds: ReadonlySet<string>;
}

const inSharedInterval = (
  at: string,
  interval: { readonly start: string | null; readonly end: string },
) =>
  (interval.start === null || observationInstant(at) >= observationInstant(interval.start)) &&
  observationInstant(at) < observationInstant(interval.end);

function filterSharedEvents(
  rawLines: readonly string[],
  scope: SharedSessionScope,
  allowFirstBeforeBegun: boolean,
  storedIds: ReadonlySet<string>,
): {
  readonly lines: readonly string[];
  readonly undecidable: number;
  readonly excludedTimes: readonly string[];
} {
  const admittedOwn =
    allowFirstBeforeBegun && scope.firstOwnBeforeBegun
      ? [{ start: null, end: scope.firstOwnBeforeBegun.end }, ...scope.own]
      : scope.own;
  const parsed = rawLines.map((line) => ({ line, event: readObserverEvent(line) }));
  const spansById = new Map<string, ObserverEvent[]>();
  for (const { event } of parsed) {
    if (event.kind !== 'time_span') continue;
    const own = spansById.get(event.payload.span) ?? [];
    own.push(event);
    spansById.set(event.payload.span, own);
  }
  const keptSpans = new Set<string>();
  for (const [span, edges] of spansById) {
    let spanStart: string | null = null;
    let spanEnd: string | null = null;
    for (const edge of edges) {
      if (edge.kind !== 'time_span' || edge.occurredAt === null) continue;
      if (edge.payload.edge === 'start') {
        if (
          spanStart === null ||
          observationInstant(edge.occurredAt) < observationInstant(spanStart)
        )
          spanStart = edge.occurredAt;
      } else if (
        spanEnd === null ||
        observationInstant(edge.occurredAt) > observationInstant(spanEnd)
      ) {
        spanEnd = edge.occurredAt;
      }
    }
    const overlaps =
      spanStart !== null && spanEnd !== null
        ? observationInstant(spanStart) === observationInstant(spanEnd)
          ? admittedOwn.some((interval) => inSharedInterval(spanStart, interval))
          : admittedOwn.some(
              (interval) =>
                (interval.start === null ||
                  observationInstant(spanEnd) > observationInstant(interval.start)) &&
                observationInstant(spanStart) < observationInstant(interval.end),
            )
        : (spanStart !== null &&
            admittedOwn.some((interval) => inSharedInterval(spanStart, interval))) ||
          (spanEnd !== null && admittedOwn.some((interval) => inSharedInterval(spanEnd, interval)));
    if (overlaps) keptSpans.add(span);
  }
  const kept: string[] = [];
  let undecidable = 0;
  let earliestExcluded: string | null = null;
  const gapWitnesses: (string | null)[] = scope.preBegunGaps.map(() => null);
  const noteExcluded = (at: string | null) => {
    if (at === null) return;
    if (earliestExcluded === null || observationInstant(at) < observationInstant(earliestExcluded))
      earliestExcluded = at;
    for (let i = 0; i < scope.preBegunGaps.length; i++) {
      if (gapWitnesses[i] !== null) continue;
      if (inSharedInterval(at, scope.preBegunGaps[i]!)) gapWitnesses[i] = at;
    }
  };
  for (const { line, event } of parsed) {
    if (event.kind === 'usage') {
      if (
        event.occurredAt !== null &&
        admittedOwn.some((interval) => inSharedInterval(event.occurredAt!, interval))
      ) {
        kept.push(line);
        continue;
      }
      noteExcluded(event.occurredAt);
      if (
        classifySharedTime(event.occurredAt, scope) !== 'foreign' &&
        !storedIds.has(event.eventId)
      )
        undecidable += 1;
    } else if (event.kind === 'time_span') {
      if (keptSpans.has(event.payload.span)) kept.push(line);
    } else if (event.kind === 'gap') {
      if (admittedOwn.length > 0) kept.push(line);
    } else {
      kept.push(line);
    }
  }
  const excludedTimes = [
    ...new Set([earliestExcluded, ...gapWitnesses].filter((at): at is string => at !== null)),
  ];
  return { lines: kept, undecidable, excludedTimes };
}

// Keep only placement and cross-file facts beside the journal. Usage and
// amounts always come from the journal, including when all files are skipped.
function sessionReader(
  collected: Collected,
  telemetry: { stream: ObservationStream; observedAt: string; readable: Set<string> },
  worktrees: readonly string[],
  memory: SessionMemory,
  shared?: SharedClientFilter,
) {
  const context = { ...telemetry, context: {}, readable: new Set<string>() };
  const rollouts = createCodexRolloutReading(context);
  let reused = 0,
    known = 0;
  function source(
    adapter: string,
    root: string,
    file: string,
    locate: (record: TelemetryFile, location: Location) => string | null | undefined,
    decode: (
      record: TelemetryFile,
      outside: OutsideReading,
      save: (a: RolloutFacts) => void,
    ) => readonly string[],
    routed = false,
    sharedKey?: () => { readonly scopeId: string; readonly sessionId: string } | null,
  ) {
    let record;
    const counts = tally(collected, adapter);
    try {
      record = openRecordFile(root, file);
      const stamp = record.stamp();
      const key = sha256(Buffer.from(JSON.stringify([adapter, root, file, routed])));
      const prior = memory.get(key);
      const saved = prior && prior.stamp === stamp ? prior : undefined;
      const location = saved?.location ?? {};
      const worktree = locate(record, location);
      if (worktree === undefined) return;
      const sharedInfo = sharedKey?.();
      const sharedScope =
        shared && sharedInfo
          ? shared.scopes.get(pseudonym('session', sharedInfo.scopeId))
          : undefined;
      const storedSession =
        sharedInfo && sharedScope ? pseudonym('session', sharedInfo.sessionId) : undefined;
      let value = saved;
      if (value) {
        if (value.activity) rollouts.reuse(value.activity);
        reused++;
        if (!routed) known += value.events;
      } else {
        context.readable.clear();
        const members = new Set<string>();
        let lines = 0,
          outside = 0,
          activity: RolloutFacts | undefined;
        const rawEvents = decode(
          record,
          (names) => {
            lines++;
            if (names.length) outside++;
            for (const name of names) members.add(name);
          },
          (a) => {
            activity = a;
          },
        );
        const filtered =
          sharedScope && !routed
            ? filterSharedEvents(rawEvents, sharedScope, worktree !== null, shared!.storedIds)
            : null;
        const events = filtered ? filtered.lines : rawEvents;
        const starts = new Map<string, { session: string; since: string; observation: string }>();
        for (const line of events) {
          collected.lines.push(line);
          const event = readObserverEvent(line);
          const session = event.context.session;
          if (session === undefined || event.occurredAt === null) continue;
          const first = starts.get(session);
          if (!first || observationInstant(event.occurredAt) < observationInstant(first.since))
            starts.set(session, { session, since: event.occurredAt, observation: event.eventId });
        }
        value = {
          stamp: stamp ?? '',
          location,
          ...(activity ? { activity } : {}),
          events: events.length,
          starts: [...starts.values()],
          lines,
          outside,
          members: [...members],
          readable: [...context.readable],
          ...(filtered && filtered.undecidable > 0 ? { undecidable: filtered.undecidable } : {}),
          ...(filtered && filtered.excludedTimes.length > 0 && storedSession
            ? { excludedSession: storedSession, excludedTimes: [...filtered.excludedTimes] }
            : {}),
        };
      }
      if (stamp && stamp === record.stamp()) memory.set(key, value);
      counts.read++;
      counts.lines += value.lines;
      counts.outside += value.outside;
      for (const member of value.members) counts.outsideMembers.add(member);
      for (const id of value.readable) telemetry.readable.add(id);
      if (value.undecidable)
        collected.undecidable = (collected.undecidable ?? 0) + value.undecidable;
      if (value.excludedSession && value.excludedTimes?.length && collected.excludedUsages) {
        const list = collected.excludedUsages.get(value.excludedSession) ?? [];
        list.push(...value.excludedTimes);
        collected.excludedUsages.set(value.excludedSession, list);
      }
      for (const { session, since, observation } of value.starts) {
        if (worktree !== null) collected.sessions.push({ session, worktree, since });
        collected.filePlaces.push({ session, worktree, observation });
      }
    } catch (error) {
      if (!(error instanceof TelemetryRecordRefusal)) throw error;
      counts.refused++;
    } finally {
      record?.close();
    }
  }
  function finish() {
    context.readable = telemetry.readable;
    for (const line of rollouts.subagentLines()) collected.lines.push(line);
    return { reused, known };
  }
  // The ordered worktree list is part of the scope. Never persist a folder.
  function placed(location: Location, find: () => string | null | undefined) {
    if (location.index === undefined) {
      const value = find();
      location.index = value === undefined ? -2 : value === null ? -1 : worktrees.indexOf(value);
    }
    return location.index === -1 ? null : worktrees[location.index];
  }
  return { context, rollouts, source, placed, finish };
}

const isWorkers = (event: ObserverEvent, workers: ReadonlySet<string>) =>
  event.context.session !== undefined && workers.has(event.context.session);

const plainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/** What each line of a session file holds, `null` for no JSON. It ends where no text follows. */
function* parsedLines(record: TelemetryFile): Generator<unknown> {
  try {
    for (const { text } of textLines(record)) yield text === null ? null : parseLine(text);
  } catch (error) {
    if (!(error instanceof TelemetryRecordRefusal)) throw error;
  }
}

// The working folder a Codex rollout records in its first line (`session_meta`), read by exact
// type only to place the rollout; it is never written anywhere.
export function rolloutStart(record: TelemetryFile) {
  const none = { folder: null, parent: null, isRead: false, at: -Infinity };
  const [first] = parsedLines(record);
  if (!plainObject(first) || first.type !== 'session_meta' || !plainObject(first.payload))
    return none;
  const { cwd, source, parent_thread_id: direct } = first.payload;
  const subagent = plainObject(source) ? source.subagent : null;
  const spawn = plainObject(subagent) ? subagent.thread_spawn : null;
  // A helper that the client itself called, such as its reviewer, has no record of a spawn.
  const parent = plainObject(spawn) ? spawn.parent_thread_id : plainObject(subagent) && direct;
  return {
    folder: typeof cwd === 'string' && cwd.length > 0 ? cwd : null,
    // The thread that started this one as its helper.
    parent: typeof parent === 'string' ? fileSession('codex', `${parent}.jsonl`) : null,
    isRead: true,
    at: (typeof first.timestamp === 'string' && Date.parse(first.timestamp)) || -Infinity,
  };
}

/** When a file was last written. One that cannot be asked counts as new, and its reading refuses it. */
function writtenAt(path: string): number {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return Infinity;
  }
}

/**
 * Leaves out the files of sessions that nobody used since then. A session stands for everything it
 * called: its helpers end before it does. A file whose name is no session's is never left out.
 */
function usedSince<Found extends { readonly path: string; readonly kind: string }>(
  found: Iterable<Found>,
  since: number,
  sessionOf: (path: string) => string | null,
): readonly Found[] {
  const files = [...found];
  if (since === -Infinity) return files;
  const last = new Map<string, number>();
  for (const { path } of files) {
    const session = sessionOf(path);
    if (session !== null)
      last.set(session, Math.max(last.get(session) ?? -Infinity, writtenAt(path)));
  }
  return files.filter(({ path }) => (last.get(sessionOf(path) ?? '') ?? Infinity) >= since);
}

// The working folder a Claude Code transcript records: the `cwd` of its first line that names one,
// read by exact type only to place the transcript; it is never written anywhere.
function transcriptFolder(record: TelemetryFile): string | null {
  for (const value of parsedLines(record)) {
    if (!plainObject(value) || !Object.hasOwn(value, 'cwd')) continue;
    const cwd = value.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
  }
  return null;
}

/** The folders of the marked Antigravity conversations. The others are only listed by name. */
export function markedConversations(host: ClientHost, marked: ReadonlySet<string>): string[] {
  if (marked.size === 0) return [];
  return ['antigravity', 'antigravity-cli'].flatMap((client) => {
    const brain = join(host.home, '.gemini', client, 'brain');
    let names: string[];
    try {
      names = readdirSync(brain);
    } catch {
      return [];
    }
    return names
      .filter((name) => marked.has(fileSession('antigravity', name) ?? ''))
      .map((name) => join(brain, name));
  });
}

function claudeProject(host: ClientHost, folders: readonly string[]) {
  const prefixes = folders
    .filter((folder) => folderKey(host.platform, folder) !== null)
    .map((folder) => claudeFolderName(host, folder));
  return (name: string) => {
    const folded = folds(host.platform) ? name.toLowerCase() : name;
    return prefixes.some(
      (prefix) =>
        folded === prefix || folded.startsWith(prefix.endsWith('-') ? prefix : `${prefix}-`),
    );
  };
}

/** Candidates only. In shared folders the collector still decides which records belong here. */
export function* liveSourceFiles(
  host: ClientHost,
  request: Pick<
    ObserveRequest,
    | 'antigravityConversations'
    | 'projectFolders'
    | 'claudeProjects'
    | 'codexFolders'
    | 'verifyResults'
    | 'routerResults'
    | 'keptRuns'
  >,
  worktrees: readonly string[],
  marked: ReadonlySet<string>,
) {
  const folder = (path: string) => rootState(host.platform, path) === 'folder';
  function* matching(roots: readonly string[], test: (name: string) => boolean) {
    for (const root of roots) {
      if (!folder(root)) continue;
      for (const entry of entriesBelow(root, test)) if (entry.kind === 'file') yield entry.path;
    }
  }
  // The default result folders can appear with the first run, after the page opened.
  const { verifyResults, routerResults, claudeProjects } = request;
  yield* matching(
    verifyResults.length
      ? verifyResults
      : [join(placesOf(realHome(host.home)).state, 'verify', 'results')],
    (name) => name === VERIFY_RESULT_FILE,
  );
  yield* matching(
    routerResults.length ? routerResults : [request.keptRuns],
    (name) => name === RESULT_FILE,
  );
  yield* matching(request.codexFolders, (name) => ROLLOUT_FILE.test(name));
  for (const path of [...request.antigravityConversations, ...markedConversations(host, marked)]) {
    const logs = join(path, '.system_generated', 'logs');
    if (folder(logs)) yield join(logs, 'transcript.jsonl');
  }
  if (!folder(claudeProjects)) return;
  const own = claudeProject(host, [...worktrees, ...request.projectFolders]);
  for (const entry of readdirSync(claudeProjects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(claudeProjects, entry.name);
    if (own(entry.name)) yield* matching([path], (name) => name.endsWith('.jsonl'));
    else if (marked.size) {
      for (const file of markedEntries(path, (session) => session !== null && marked.has(session)))
        if (file.kind === 'file') yield file.path;
    }
  }
}

export function readClients(
  host: ClientHost,
  request: Pick<
    ObserveRequest,
    'antigravityConversations' | 'projectFolders' | 'claudeProjects' | 'codexFolders'
  >,
  worktrees: readonly string[],
  marked: ReadonlySet<string>,
  collected: Collected,
  telemetry: {
    readonly stream: ObservationStream;
    readonly observedAt: string;
    readonly readable: Set<string>;
  },
  memory: SessionMemory,
  /** Sessions that ended before are left out, in ms since the epoch. */
  since: number,
  alive: SignOfLife,
  shared?: SharedClientFilter,
) {
  const reader = sessionReader(collected, telemetry, worktrees, memory, shared);
  const { context, rollouts, placed } = reader;
  let files = 0;
  const reading = () => {
    files += 1;
    alive(
      () =>
        `Still reading the sessions of this project: ${counted(files)} ${files === 1 ? 'file' : 'files'} so far.`,
    );
  };
  // Each named folder binds exactly one conversation. Of the client's own folders only those that a
  // mark names are opened.
  for (const folder of new Set([
    ...request.antigravityConversations,
    ...markedConversations(host, marked),
  ])) {
    const id = basename(folder);
    const conversation = folds(host.platform) ? id.toLowerCase() : id;
    const source = antigravityTranscriptSourceFor(conversation);
    const session = fileSession('antigravity', conversation);
    const logs = join(folder, '.system_generated', 'logs');
    let state;
    try {
      state = id ? rootState(host.platform, logs) : 'refused';
    } catch {
      state = 'refused';
    }
    if (state !== 'folder') {
      tally(collected, source.adapter).refused += 1;
      continue;
    }
    reader.source(
      source.adapter,
      logs,
      join(logs, 'transcript.jsonl'),
      () => null,
      (record, outside) => readTelemetryRecord(source, record, context, outside),
      session !== null && collected.workers.has(session),
      () => (session === null ? null : { scopeId: session, sessionId: session }),
    );
  }
  // Each worktree by its folder as text, and the project folder names Claude Code gives them.
  const byFolder = new Map<string, string>();
  for (const worktree of worktrees) {
    const key = folderKey(host.platform, worktree);
    if (key === null) continue;
    byFolder.set(key, worktree);
  }
  // A host-named project folder can also cover a worktree that is gone. Read it without a place.
  const projects = request.projectFolders.flatMap((folder) => {
    const key = folderKey(host.platform, folder);
    if (key === null) return [];
    return [key];
  });
  // A nested worktree owns its sessions, even when its parent is listed first.
  const roots = [...byFolder.keys()].sort((a, b) => b.length - a.length);
  const separator = host.platform === 'win32' ? '\\' : '/';
  const place = (folder: string | null): string | null | undefined => {
    const key = folder === null ? null : folderKey(host.platform, folder);
    if (key === null) return undefined;
    const contains = (root: string) =>
      key === root || key.startsWith(root.endsWith(separator) ? root : `${root}${separator}`);
    const root = roots.find(contains);
    if (root !== undefined) return byFolder.get(root);
    return projects.some(contains) ? null : undefined;
  };
  // A session that began elsewhere is read, without a place, when its marks name this project.
  const isMarked = (session: string | null) => session !== null && marked.has(session);
  const placeOf = (folder: string | null, session: string | null) => {
    const worktree = place(folder);
    return worktree === undefined && isMarked(session) ? null : worktree;
  };
  // A Claude project folder belongs to the project when its name is a worktree's or starts with a
  // project folder's name.
  const projectName = claudeProject(host, [...worktrees, ...request.projectFolders]);
  const claude = claudeTranscriptSource.adapter;
  // A default root that does not exist holds nothing; one that is a link or no folder is refused.
  const claudeRoot = rootState(host.platform, request.claudeProjects);
  if (claudeRoot === 'refused') tally(collected, claude).refused += 1;
  if (claudeRoot === 'folder') {
    let projects;
    try {
      projects = readdirSync(request.claudeProjects, { withFileTypes: true });
    } catch {
      projects = null;
      tally(collected, claude).refused += 1;
    }
    for (const entry of projects ?? []) {
      const own = projectName(entry.name);
      if (!own && (marked.size === 0 || !entry.isDirectory())) continue;
      const folder = join(request.claudeProjects, entry.name);
      if (!entry.isDirectory()) {
        tally(collected, claude).refused += 1;
        continue;
      }
      const all = own
        ? [...entriesBelow(folder, (name) => name.endsWith('.jsonl'))]
        : [...markedEntries(folder, isMarked)];
      const used = usedSince(all, since, (path) => claudeSession(folder, path));
      if (used.length < all.length) collected.leftOut = true;
      for (const found of used) {
        reading();
        if (found.kind === 'refused') {
          tally(collected, claude).refused += 1;
          continue;
        }
        const sessionId = claudeSession(folder, found.path);
        reader.source(
          claude,
          request.claudeProjects,
          found.path,
          (record, where) => placed(where, () => placeOf(transcriptFolder(record), sessionId)),
          (record, outside) =>
            readTelemetryRecord(claudeTranscriptSource, record, context, outside),
          false,
          () => (sessionId === null ? null : { scopeId: sessionId, sessionId }),
        );
      }
    }
  }
  const codex = codexRolloutSource.adapter;
  // A rollout of another folder belongs to another project and is not read. A helper works for
  // the change of the thread that started it, which stands before it in the folder.
  const threads = new Set<string | null>();
  type Rollout = { folder: string; path: string };
  const waiting = new Map<string, Rollout[]>();
  let firstStart = Infinity;
  const readRollout = (folder: string, path: string, helpersOnly: boolean) => {
    let rolloutScope: { readonly scopeId: string; readonly sessionId: string } | null = null;
    reader.source(
      codex,
      folder,
      path,
      (record, where) => {
        const worktree = placed(where, () => {
          const head = rolloutStart(record);
          where.parent = head.parent;
          where.at = Number.isFinite(head.at) ? head.at : null;
          return place(head.folder);
        });
        const parent = where.parent ?? null;
        if (helpersOnly && parent === null) return;
        if (helpersOnly && parent !== null && !threads.has(parent)) {
          const children = waiting.get(parent) ?? [];
          children.push({ folder, path });
          waiting.set(parent, children);
          return;
        }
        const session = fileSession('codex', basename(path));
        const caller = parent === null ? undefined : (collected.helpers.get(parent) ?? parent);
        const called = session !== null && caller !== undefined && marked.has(caller);
        if (called && !marked.has(session)) collected.helpers.set(session, caller);
        const here =
          worktree === undefined && isMarked(called ? caller : session) ? null : worktree;
        if (here === undefined) return;
        const scopeId = called ? caller : session;
        rolloutScope =
          session !== null && scopeId !== null && scopeId !== undefined
            ? { scopeId, sessionId: session }
            : null;
        threads.add(session);
        firstStart = Math.min(firstStart, where.at ?? -Infinity);
        return here;
      },
      (record, outside, save) => rollouts.read(record, outside, save),
      false,
      () => rolloutScope,
    );
  };
  const early: Rollout[] = [];
  for (const folder of request.codexFolders) {
    // A home without archived sessions holds nothing there; a folder that is a link is refused.
    const codexRoot = rootState(host.platform, folder);
    if (codexRoot === 'refused') tally(collected, codex).refused += 1;
    if (codexRoot !== 'folder') continue;
    for (const found of entriesBelow(folder, (name) => ROLLOUT_FILE.test(name))) {
      reading();
      if (found.kind === 'refused') {
        tally(collected, codex).refused += 1;
        continue;
      }
      const session = fileSession('codex', basename(found.path));
      if (session === null || isMarked(session) || writtenAt(found.path) >= since)
        readRollout(folder, found.path, false);
      else early.push({ folder, path: found.path });
    }
  }
  // A thread that goes on can have started helpers that ended long before. No other file is opened.
  for (const { folder, path } of early)
    if (writtenAt(path) >= firstStart) readRollout(folder, path, true);
  // A helper may precede its parent in another folder. Set iteration visits
  // each newly admitted parent once, including deeper levels of the tree.
  for (const parent of threads) {
    if (parent === null) continue;
    for (const { folder, path } of waiting.get(parent) ?? []) readRollout(folder, path, true);
  }
  if (early.some(({ path }) => !threads.has(fileSession('codex', basename(path)))))
    collected.leftOut = true;
  // These events describe work inside a parent turn. Keep the existing session placements.
  return reader.finish();
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// Work status uses the modification times of two fixed, empty markers. Nothing else
// in the job directory is a source, and even a valid result need not have a local clock.
export function workTimes(host: Host, job: string): WorkTimes | null {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(job)) return null;
  const folder = join(placesOf(host.home).state, 'work', 'v1', 'jobs', job);
  try {
    if (rootState(host.platform, folder) !== 'folder') return null;
    const started = lstatSync(join(folder, 'started'));
    const ended = lstatSync(join(folder, 'ended'));
    if (![started, ended].every((entry) => entry.isFile() && entry.nlink === 1 && entry.size === 0))
      return null;
    if (ended.mtimeMs < started.mtimeMs) return null;
    return { job, started: started.mtimeMs, ended: ended.mtimeMs };
  } catch {
    return null;
  }
}

/** Where each result read went: the delivery it was journaled with, or left for a later run. */
type ResultPlaces = Map<
  string,
  | ({ readonly delivery: string | null } & Partial<
      Pick<ResultReading, 'review' | 'qa' | 'image' | 'role'>
    >)
  | 'awaiting'
>;

interface FileIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly birthtimeNs: string;
}

const OBJECT_STORE_KEY = '\0object-store';
const PACK_FILE =
  /^(?:pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx|rev|bitmap|mtimes|keep)|multi-pack-index(?:\.(?:rev|bitmap))?)$/u;
const COMMIT_GRAPH_FILE = /^(?:commit-graph-chain|graph-[0-9a-f]{40}(?:[0-9a-f]{24})?\.graph)$/u;
const LOOSE_TAIL = /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/u;

type VerifyResultHint =
  | { readonly identity: FileIdentity; readonly status: 'settled'; readonly events: number }
  | { readonly identity: FileIdentity; readonly status: 'foreign'; readonly candidate: string }
  | { readonly status: 'store'; readonly fingerprint: string };

type VerifyResultMemory = Awaited<ReturnType<typeof sessionMemory<VerifyResultHint>>>;

export async function objectStoreFingerprint(repository: string): Promise<string | null> {
  try {
    const objectsDir = join(await commonGitFolder(repository), 'objects');
    const rootStat = lstatSync(objectsDir, { bigint: true });
    if (!rootStat.isDirectory()) return null;
    const hash = createHash('sha256');
    const entries = readdirSync(objectsDir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) return null;
      const subDir = join(objectsDir, entry.name);
      if (entry.name === 'pack') {
        const packEntries = readdirSync(subDir, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const pe of packEntries) {
          if (pe.isSymbolicLink() || !pe.isFile() || !PACK_FILE.test(pe.name)) return null;
          const id = fileIdentity(join(subDir, pe.name));
          if (!id) return null;
          hash.update(
            `pack\0${pe.name}\0${id.dev}\0${id.ino}\0${id.size}\0${id.mtimeNs}\0${id.ctimeNs}\0${id.birthtimeNs}\n`,
          );
        }
      } else if (entry.name === 'info') {
        const infoEntries = readdirSync(subDir, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const ie of infoEntries) {
          if (ie.isSymbolicLink()) return null;
          if ((ie.name === 'packs' || ie.name === 'commit-graph') && ie.isFile()) {
            hash.update(`info\0${ie.name}\n`);
          } else if (ie.name === 'commit-graphs' && ie.isDirectory()) {
            const graphs = readdirSync(join(subDir, ie.name), { withFileTypes: true }).sort(
              (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
            );
            for (const ge of graphs) {
              if (ge.isSymbolicLink() || !ge.isFile() || !COMMIT_GRAPH_FILE.test(ge.name))
                return null;
              hash.update(`info-graph\0${ge.name}\n`);
            }
          } else {
            return null;
          }
        }
      } else if (/^[0-9a-f]{2}$/u.test(entry.name)) {
        const dirStat = lstatSync(subDir, { bigint: true });
        if (!dirStat.isDirectory() || dirStat.ino === 0n || dirStat.ctimeNs === 0n) return null;
        hash.update(`dir\0${entry.name}\0${dirStat.ino}\0${dirStat.mtimeNs}\0${dirStat.ctimeNs}\n`);
        const loose = readdirSync(subDir, { withFileTypes: true }).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        for (const le of loose) {
          if (le.isSymbolicLink() || !le.isFile() || !LOOSE_TAIL.test(le.name)) return null;
          hash.update(`loose\0${entry.name}${le.name}\n`);
        }
      } else {
        return null;
      }
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

function fileIdentity(path: string): FileIdentity | null {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.nlink !== 1n || stat.ino === 0n || stat.ctimeNs === 0n)
      return null;
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
      birthtimeNs: String(stat.birthtimeNs),
    };
  } catch {
    return null;
  }
}

const sameIdentity = (left: FileIdentity, right: FileIdentity) =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs &&
  left.birthtimeNs === right.birthtimeNs;

// A candidate awaiting its delivery is counted and retried later. A work job can
// already disclose the missing binding under its permanent run identifier.
async function readResults(
  { request, newerRecord }: Project,
  kind: ResultKind,
  merges: readonly DeliveryMerge[],
  mainCommits: ReadonlySet<string>,
  collected: Collected,
  telemetry: Omit<ReadingContext, 'context'>,
  places: ResultPlaces,
  commits: Record<'decided' | 'landed', ReadonlyMap<string, string>>,
  witnesses: Awaited<ReturnType<typeof collectRecords>>,
  /** The configured role of a work job, by its run. */
  jobs: ReadonlyMap<string, string>,
  open: OpenCommits,
  verifyHints?: VerifyResultMemory,
  checkCommits: typeof checkKnownCommits = checkKnownCommits,
): Promise<{
  readonly awaiting: number;
  readonly known: number;
  readonly verifiedOnMain: boolean;
  readonly failedVerifyHeads: readonly string[];
}> {
  let records: (ResultReading & {
    record: { bytes: Uint8Array };
    digest: string;
    path: string;
    shared: boolean;
    identity: FileIdentity | null;
  })[] = [];
  const cachedForeign: {
    readonly root: string;
    readonly path: string;
    readonly identity: FileIdentity;
    readonly candidate: string;
    readonly foreign: boolean;
    readonly shared: boolean;
  }[] = [];
  const verify = kind.adapter === verifyResultSource.adapter;
  const useHints = verify && request.verifyEvidence.length === 0 && verifyHints !== undefined;
  let skippedKnown = 0;
  const counts = tally(collected, kind.adapter);
  for (const root of kind.roots) {
    const foreign = request.foreign.has(root);
    const refuse = () => (counts.refused += foreign ? 0 : 1);
    if (rootState(request.platform, root) !== 'folder') {
      refuse();
      continue;
    }
    for (const found of projectFiles(request, root, (name) => name === kind.file)) {
      if (found.kind === 'refused') {
        refuse();
        continue;
      }
      const identity = useHints ? fileIdentity(found.path) : null;
      const hint = identity ? verifyHints!.get(found.path) : undefined;
      if (
        useHints &&
        identity &&
        hint &&
        hint.status !== 'store' &&
        sameIdentity(hint.identity, identity)
      ) {
        if (hint.status === 'settled') {
          counts.read += 1;
          skippedKnown += hint.events;
          verifyHints!.set(found.path, hint);
          continue;
        }
        if (hint.status === 'foreign') {
          cachedForeign.push({
            root,
            path: found.path,
            identity,
            candidate: hint.candidate,
            foreign,
            shared: foreign || request.sharedResults,
          });
          continue;
        }
      }
      let record;
      try {
        record = readRecordFile(root, found.path, kind.bytes);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        refuse();
        continue;
      }
      const digest = sha256(record.bytes);
      const reading = kind.inspect(candidateRecord(record), digest);
      const shared = foreign || (verify ? request.sharedResults : found.shared);
      records.push({ record, digest, ...reading, path: found.path, shared, identity });
    }
  }
  if (records.some(({ shared }) => shared) || cachedForeign.length > 0) {
    // Of a shared folder only what this repository knows is taken: a candidate as a commit or from
    // a decision, a QA plan from its stored record. Cached foreign verify results skip the Git
    // lookup only when the repository's object store is byte-for-byte unchanged (same packs and
    // loose object set, no alternates); any store change re-checks every cached foreign candidate.
    const currentStore = useHints ? await objectStoreFingerprint(request.repository) : null;
    const priorStore = useHints ? verifyHints!.get(OBJECT_STORE_KEY) : undefined;
    const storeUnchanged =
      currentStore !== null &&
      priorStore?.status === 'store' &&
      priorStore.fingerprint === currentStore;
    const toCheck = [
      ...records.flatMap((item) => (item.candidate === null ? [] : [item.candidate])),
      ...(storeUnchanged ? [] : cachedForeign.map((item) => item.candidate)),
    ];
    const { known, unchecked } =
      toCheck.length === 0
        ? { known: new Set<string>(), unchecked: new Set<string>() }
        : await checkCommits(request.repository, toCheck);
    if (useHints && currentStore !== null && unchecked.size === 0)
      verifyHints!.set(OBJECT_STORE_KEY, { status: 'store', fingerprint: currentStore });
    const isKnownCandidate = (candidate: string) =>
      [known, commits.decided, commits.landed].some((held) => held.has(candidate));
    for (const item of cachedForeign) {
      if (!isKnownCandidate(item.candidate)) {
        if (!unchecked.has(item.candidate))
          verifyHints!.set(item.path, {
            identity: item.identity,
            status: 'foreign',
            candidate: item.candidate,
          });
        continue;
      }
      let record;
      try {
        record = readRecordFile(item.root, item.path, kind.bytes);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        counts.refused += item.foreign ? 0 : 1;
        continue;
      }
      const digest = sha256(record.bytes);
      const reading = kind.inspect(candidateRecord(record), digest);
      records.push({
        record,
        digest,
        ...reading,
        path: item.path,
        shared: item.shared,
        identity: reading.candidate === item.candidate ? item.identity : null,
      });
    }
    const kept: typeof records = [];
    for (const item of records) {
      const { shared, candidate, digest, qa, image, identity, path } = item;
      const include =
        !shared ||
        (qa !== undefined
          ? witnesses.plans.has(digest)
          : image !== undefined && candidate === null
            ? true
            : candidate !== null && isKnownCandidate(candidate));
      if (include) kept.push(item);
      else if (useHints && identity && candidate !== null && !unchecked.has(candidate))
        verifyHints!.set(path, { identity, status: 'foreign', candidate });
    }
    records = kept;
  }
  for (const { sources } of records) tally(collected, sources[0].adapter).read += 1;
  const candidates = [
    ...new Set(records.flatMap((item) => (item.candidate === null ? [] : [item.candidate]))),
  ];
  const bound =
    candidates.length === 0
      ? new Map<string, string | null>()
      : await readCommitDeliveries(request.repository, {
          commits: candidates,
          merges,
          main: request.main,
          decided: commits.decided,
        });
  let awaiting = 0;
  let verifiedOnMain = false;
  const failedVerifyHeads: string[] = [];
  for (const {
    record,
    digest,
    sources,
    candidate,
    work,
    review,
    qa,
    image,
    role,
    tested,
    path,
    identity,
    newerVersion,
  } of records) {
    if (newerVersion) newerRecord();
    if (work) collected.workResults.set(digest, work.run);
    if (work?.conversation) collected.workers.add(work.conversation);
    const resolved =
      candidate === null
        ? (witnesses.plans.get(digest)?.delivery ?? null)
        : (bound.get(candidate) ??
          commits.landed.get(candidate) ??
          (verify
            ? witnesses.queueDelivery(record, candidate)
            : work
              ? null
              : witnesses.routerDelivery(candidate)));
    // A contradictory binding cannot give the accompanying probes a delivery either.
    const delivery = work && resolved !== work.delivery ? null : resolved;
    if ((candidate !== null || qa !== undefined) && resolved === null) {
      if (verify && candidate !== null && mainCommits.has(candidate)) {
        if (tested?.reason === null) verifiedOnMain = true;
        else if (tested !== undefined) failedVerifyHeads.push(candidate);
      }
      awaiting += 1;
      unstored(collected, path);
      places.set(digest, 'awaiting');
      if (!work) {
        const change = candidate === null ? undefined : open.get(candidate);
        const context = { delivery: String(change?.pullRequest) };
        for (const source of change ? sources : [])
          collected.open.push(...readTelemetryRecord(source, record, { ...telemetry, context }));
        if (change && tested) collected.openRuns.push(tested);
        continue;
      }
    } else {
      places.set(digest, { delivery, review, qa, image, role });
    }
    const context = {
      ...(delivery === null ? {} : { delivery }),
      ...(role ? { role } : {}),
      ...(work ? { role: jobs.get(work.run) ?? 'author', run: work.run } : {}),
    };
    let emittedLines = 0;
    for (const source of sources) {
      const readLines = readTelemetryRecord(source, record, { ...telemetry, context });
      emittedLines += readLines.length;
      collected.lines.push(...readLines);
    }
    if (useHints && identity && candidate !== null && delivery !== null && emittedLines > 0)
      verifyHints!.set(path, { identity, status: 'settled', events: emittedLines });
    if (verify && delivery) witnesses.steps(record, delivery);
  }
  return { awaiting, known: skippedKnown, verifiedOnMain, failedVerifyHeads };
}

// A source file read but left for a later run: the oldest of them names how stale the store is.
function unstored(collected: Collected, path: string): void {
  const at = lstatSync(path, { throwIfNoEntry: false })?.mtimeMs;
  if (at !== undefined && (collected.oldestUnstored === null || at < collected.oldestUnstored))
    collected.oldestUnstored = at;
}

interface JobRecordFile {
  readonly record: { readonly bytes: Uint8Array };
  readonly path: string;
  // The record as its schema reads it, or null for a record of another version or form.
  readonly job: RouterJobRecord | null;
  readonly timing: ReviewTiming | null;
  readonly shared: boolean;
}

// Router job records below the given roots, by exact file name; a link or a file the record reader
// refuses is counted as refused, as for results.
function readJobRecordFiles(request: ObserveRequest, collected: Collected): JobRecordFile[] {
  // Without the option the source is not asked for, and the report names no count for it.
  if (request.routerJobRecords.length === 0) return [];
  const counts = tally(collected, routerJobRecordSource.adapter);
  const files: JobRecordFile[] = [];
  for (const root of request.routerJobRecords) {
    const foreign = request.foreign.has(root);
    const refuse = () => (counts.refused += foreign ? 0 : 1);
    if (rootState(request.platform, root) !== 'folder') {
      refuse();
      continue;
    }
    for (const found of projectFiles(request, root, (name) => JOB_RECORD_FILES.has(name))) {
      if (found.kind === 'refused') {
        refuse();
        continue;
      }
      let record;
      try {
        record = readRecordFile(root, found.path, RESULT_BYTES);
      } catch (error) {
        if (!(error instanceof TelemetryRecordRefusal)) throw error;
        refuse();
        continue;
      }
      let timing: ReviewTiming | null = null;
      let job: RouterJobRecord | null;
      try {
        const value = readRouterJobRecord(
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(record.bytes),
        );
        if (value.schemaVersion === 3) {
          job = value.record;
          timing = value.timing;
          // The v2 adapter sees the exact validated probe projection and retains its event IDs.
          record = { bytes: new TextEncoder().encode(JSON.stringify(job)) };
        } else job = value;
      } catch (error) {
        if (!(error instanceof RouterJobRecordRefusal) && !(error instanceof TypeError))
          throw error;
        job = null;
      }
      files.push({ record, job, timing, path: found.path, shared: foreign || found.shared });
    }
  }
  return files;
}

/** The result digests that a readable job record names: their inferred probe-gate gap is not read. */
// The results whose job record is read, each with its attempts' billing as the record keeps them
// (null for a record without attempts).
function coveredResults(
  files: readonly JobRecordFile[],
): ReadonlyMap<string, readonly AttemptBilling[] | null> {
  return new Map(
    files.flatMap(({ job }) => (job?.result == null ? [] : [[job.result, attemptBillingsOf(job)]])),
  );
}

// Job records go with their result: journaled with the delivery the result was journaled with, or
// left for a later run while the result waits for its delivery or was not handed over in this run
// (its events would otherwise change once it is). A record without a result (`doctor`'s probes) has
// no delivery; a record of another version or form is one gap of the adapter, never zero.
function readJobRecords(
  files: readonly JobRecordFile[],
  places: ResultPlaces,
  reviews: Awaited<ReturnType<typeof collectRecords>>['reviews'],
  collected: Collected,
  telemetry: Omit<ReadingContext, 'context'>,
): number {
  let awaiting = 0;
  for (const { record, job, timing, path, shared } of files) {
    // As for the results: nothing of another project is read or waited for.
    if (shared && !places.has(job?.result ?? '')) continue;
    tally(collected, routerJobRecordSource.adapter).read += 1;
    let context = {};
    if (job !== null && job.result !== null) {
      const place = places.get(job.result);
      if (place === undefined || place === 'awaiting') {
        awaiting += 1;
        unstored(collected, path);
        continue;
      }
      if (place.delivery !== null || place.role) {
        context = {
          ...(place.delivery === null ? {} : { delivery: place.delivery }),
          ...(place.role ? { role: place.role } : {}),
        };
      }
      if (place.delivery !== null) {
        // Only a review of the landed head has a verdict here. An earlier round or a blocked review
        // has its time by the binding of its result, as it has its cost. `null`: verdicts disagree.
        const witness = reviews.get(job.result);
        const result = place.review;
        if (result && witness !== null && (!witness || witness.delivery === place.delivery)) {
          const input = { ...telemetry, delivery: place.delivery };
          if (
            result.job !== job.job ||
            (witness &&
              (witness.job !== job.job ||
                witness.base !== result.base ||
                witness.head !== result.head)) ||
            (timing && result.attempts !== job.attempts?.length)
          )
            collected.lines.push(timingGap(input, 'review-timing', job.result, 'invalid_record'));
          else if (timing)
            collected.lines.push(...reviewTimes(input, job.result, timing, result.attempts));
          else collected.lines.push(timingGap(input, 'review-timing', job.result, 'missing_time'));
        }
        if (place.qa !== undefined) {
          const input = { ...telemetry, delivery: place.delivery };
          if (place.qa !== job.job)
            collected.lines.push(timingGap(input, 'qa-timing', job.result, 'invalid_record'));
          else if (timing) collected.lines.push(...qaTimes(input, job.result, timing));
          else collected.lines.push(timingGap(input, 'qa-timing', job.result, 'missing_time'));
        }
        if (place.image !== undefined) {
          const input = { ...telemetry, delivery: place.delivery };
          if (place.image !== job.job)
            collected.lines.push(timingGap(input, 'image-timing', job.result, 'invalid_record'));
          else if (timing) collected.lines.push(...imageTimes(input, job.result, timing));
          else collected.lines.push(timingGap(input, 'image-timing', job.result, 'missing_time'));
        }
      }
    }
    collected.lines.push(
      ...readTelemetryRecord(routerJobRecordSource, record, { ...telemetry, context }),
    );
  }
  return awaiting;
}

// The gate decision record's exact reader (claim 8): the pull request and the head it names, and
// what a decision to merge counted. The gate counts a verdict only for a review the base requires.
function readDecision(text: string, newerRecord: () => void): ReturnType<DecisionReader> {
  try {
    const record = parseGovernanceRecord(text, 'gate-decision');
    if (record.schemaVersion === 2) {
      const { host, port, path, target, base, head, tree } = record.subject;
      return {
        pullRequest: null,
        head,
        project: { host, port, path },
        target,
        merge: { base, tree, verify: record.inputs.verify, reviewed: false },
      };
    }
    const { subject, decision, inputs, reasons } = record;
    const { pullRequest, head, base, tree } = subject;
    const merge =
      decision === 'merge' && inputs.verify !== null
        ? { base, tree, verify: inputs.verify, reviewed: inputs.verdicts.length > 0 }
        : null;
    const said = { decision, reasons: reasons.map(({ code }) => code) };
    return { pullRequest, head, merge, said };
  } catch (error) {
    if (!(error instanceof GovernanceRecordRefusal)) throw error;
    if (error.code === 'unsupported_version') newerRecord();
    return null;
  }
}
// The store the observer reads is the schema's store of gate decisions.
if (governanceRefs['gate-decision'] !== DECISION_STORE) throw new Error('decision store moved');

/** The staleness line: one line of facts, times and counts only. */
export const stalenessLineOf = (staleness: {
  readonly collectedAt: string;
  readonly previousCollection: string | null;
  readonly pendingInbox: number | null;
  readonly oldestUnstored: string | null;
}) =>
  `observation collected ${staleness.collectedAt}; previous collection ${staleness.previousCollection ?? 'none'}; inbox pending ${staleness.pendingInbox ?? 'unknown'}; oldest source record not yet stored ${staleness.oldestUnstored ?? 'none'}`;

async function journalLinesOf(destination: { lines(): AsyncIterable<string> }) {
  const lines: string[] = [];
  try {
    for await (const line of destination.lines()) lines.push(line);
  } catch {
    // A destination that cannot be read gives the lines read so far; the collector's status says why.
  }
  return lines;
}

async function observerAccount(host: Host, options: ParsedOptions, repository: string) {
  const chosen =
    options.value('--vcs') === undefined
      ? { vcs: 'local' as const, gh: null }
      : vcsChoice(host, options);
  try {
    const account = await actingAccount(
      approvalAccount(host, chosen, {
        repository,
        git: observationGit(host, options, repository),
      }),
    );
    return teamAccount(account) ? account : null;
  } catch {
    return null;
  }
}

// An emitter needs only the destination. In particular it never checks collection inputs,
// reads a worktree, acquires a lock or waits for the collector.
async function emitOperation(argv: readonly string[], host: Host): Promise<ExitCode> {
  const warn = (reason: string) => {
    try {
      host.output('stderr', Buffer.from(`observe emit: ${reason}\n`));
    } catch {
      // A closed diagnostic channel must not change the outcome of the caller either.
    }
  };
  try {
    const options = parseOptions(argv, {
      ...TARGET_OPTIONS,
      '--gh': 'value',
      ...OPERATION_OPTIONS,
    });
    const stream = choice(options, '--stream', STREAMS, 'operational');
    const observedAt = (host.now?.() ?? new Date()).toISOString();
    const base = await observeBase(host, options);
    const { config, settings, assignmentRoles } = await observeSettings(host, options, base);
    const event = operationEvent(options, stream, observedAt, assignmentRoles);
    if (event.kind === 'gap') warn(event.payload.reason);
    const prefix = observationNamespace(settings).variablePrefix;
    const { path: root } = folderOption(host, options, '--root', `${prefix}ROOT`, base.repository);
    const state = rootState(host.platform, root);
    if (state !== 'folder') {
      warn(state === 'absent' ? 'source_missing' : 'source_refused');
      return EXIT.passed;
    }
    requireExternalRoot(root);
    const account =
      operationSettings(config).mode === 'team'
        ? await observerAccount(host, options, base.repository)
        : undefined;
    if (account === null) {
      warn('missing_source');
      return EXIT.passed;
    }
    const inbox = createInbox({ root, settings: { ...settings, privateAccount: account } });
    let outcome = inbox.emit(event);
    if (outcome.status === 'refused') {
      warn(outcome.reason);
      outcome = inbox.emit(refusedOperation(event));
    }
    if (outcome.status === 'refused') warn(outcome.reason);
    if (outcome.status === 'failed') warn('inbox write failed');
  } catch (error) {
    warn(error instanceof CliRefusal ? error.code : 'observation failed');
  }
  return EXIT.passed;
}

async function nonGithubFetchOrigin(
  host: Pick<Host, 'home'>,
  repository: string,
  git: string,
): Promise<PushOrigin | null> {
  const address = readSingleOriginUrl(repository, git);
  if (address === null) return null;
  const parsed = parsePushOrigin(address, (alias) => resolveSshConfigHost(host.home, alias));
  if (parsed.kind === 'push') return parsed.origin;
  if (parsed.kind === 'refused' && parsed.reason === 'credentials_in_url')
    throw new CliRefusal(
      'checkout_refused',
      'The "origin" remote contains a password in its URL. Remove the password from "origin" and use a Git credential helper or SSH, then run "temrax observe --fetch" again.',
    );
  return null;
}

async function hasUnrecordedApprovalOnMain(
  repository: string,
  mainCommits: ReadonlySet<string>,
  failedVerifyHeads: ReadonlySet<string>,
): Promise<boolean> {
  try {
    for await (const entry of storedRecords(repository, 'refs/temrax/approvals')) {
      if (entry.text === null) continue;
      try {
        const record = parseVerifyRecord(entry.text, 'plan-scaffold');
        if (mainCommits.has(record.binding.head) && !failedVerifyHeads.has(record.binding.head))
          return true;
      } catch (error) {
        if (!(error instanceof VerifyRecordRefusal)) throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
  }
  return false;
}

/** Whether the main line names a result that no proof here holds, as after a delivery elsewhere. */
async function namesUnrecordedResults(repository: string, main: string): Promise<boolean> {
  const { proofs } = await readLandingProofs(repository);
  const here = new Set(proofs.flatMap(({ criteria }) => criteria.map(({ id }) => id)));
  // A history that cannot be read in time says nothing.
  const named = await resultNamesOnMain(repository, main).catch(() => []);
  return [...named].some((name) => !here.has(name));
}

/** Read the proof store once, independently of the number or age of the landings. */
export async function readLandingProofs(
  repository: string,
): Promise<Omit<ProofFacts<DeliveryProof>, 'heads'>> {
  const proofs: DeliveryProof[] = [];
  let since: string | null = null;
  let unreadable = false;
  try {
    const times = await recordTimes(repository, deliveryProofRef);
    for (const time of times.values()) if (since === null || time < since) since = time;
    for await (const { text } of storedRecords(repository, deliveryProofRef)) {
      if (text === null) {
        unreadable = true;
        continue;
      }
      try {
        proofs.push(parseDeliveryProof(text));
      } catch (error) {
        if (!(error instanceof GovernanceRecordRefusal)) throw error;
        unreadable = true;
      }
    }
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    unreadable = true;
  }
  return { proofs, since, unreadable };
}

/** The project a call is about: its settings, its places, and its deliveries as Git holds them. */
async function readProject(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
  clock: () => Date = () => new Date(),
) {
  const ci = ciChoice(options);
  let fetchNote: string | null = null;
  // Only a project that shares results asks its server once more, so the line is made when needed.
  let server: (() => SharedProject['server']) | null = null;
  if (options.flag('--fetch')) {
    const programs = {
      git: observationGit(host, options, base.repository),
      gh: githubProgram(host, options, base.repository),
    };
    const explicitGithub = options.value('--github-repository') !== undefined;
    const repo = { repository: base.repository, git: programs.git };
    const nonGithub =
      !explicitGithub && (await pinnedGithubHost(repo)) === null
        ? await nonGithubFetchOrigin(host, base.repository, programs.git)
        : null;
    if (nonGithub !== null) {
      server = () => ({
        line: gitServer(host, programs.git, nonGithub),
        host: nonGithub.host,
      });
      const fetched = await waitForNetwork(host, nonGithub.host, FETCH_TIMEOUT_MS / 1_000, () =>
        fetchGitHostMain(host, base.repository, base.main, programs.git, nonGithub),
      );
      if (!fetched) {
        const branch = base.main.replace(/^refs\/remotes\/origin\//u, '');
        fetchNote = `Could not fetch ${branch} from ${nonGithub.displayHost}. Run "git fetch origin" and then "${temraxCommand('observe')}" instead.`;
      }
    } else {
      const site = await githubSite(repo, explicitGithub ? 'api' : 'checkout');
      const { name } = site;
      if (name !== null)
        server = () => ({ line: githubServer(programs.gh, name, site.host), host: site.host });
      const fetched =
        site.name !== null
          ? await waitForNetwork(host, site.host, FETCH_TIMEOUT_MS / 1_000, () =>
              fetchMain(base.repository, base.main, programs, site.name, site.host),
            )
          : await fetchMain(base.repository, base.main, programs, site.name, site.host);
      if (!fetched && site.name !== null && /^refs\/remotes\/origin\//u.test(base.main)) {
        const branch = base.main.replace(/^refs\/remotes\/origin\//u, '');
        fetchNote = `Could not fetch ${branch} from ${site.host}. Run "git fetch origin" and then "${temraxCommand('observe')}" instead.`;
      }
    }
  }
  let settingsBundle;
  try {
    settingsBundle = await observeSettings(host, options, base, fetchNote !== null);
  } catch (error) {
    if (
      fetchNote !== null &&
      error instanceof CliRefusal &&
      error.code === 'repository_unreadable'
    ) {
      const Refusal = error instanceof NotSetUp ? NotSetUp : CliRefusal;
      throw new Refusal(error.code, `${fetchNote} ${error.message}`);
    }
    throw error;
  }
  const { config, settings, assignmentRoles, allowRequestedLine } = settingsBundle;
  const predicate = predicateById(settings.predicate);
  if (predicate === null)
    throw new CliRefusal('predicate_unknown', 'the configuration names no known predicate');
  const request = await observeRequest(
    host,
    options,
    base,
    observationNamespace(settings).variablePrefix,
  );
  createOwnRoot(host, request);
  // Several sources and report passes can encounter the same unknown version.
  let warned = false;
  const newerRecord = () => {
    if (warned) return;
    warned = true;
    if (host.liveCollection) host.liveCollection.warn(NEWER_RECORD);
    else host.output('stderr', Buffer.from(NEWER_RECORD + '\n'));
  };
  const observedAt = clock().toISOString();
  const {
    decisions,
    direct,
    timedOut: decisionsTimedOut = false,
    incomplete: decisionsIncomplete = false,
    raw: decisionsRaw,
  } = await readDecisions(request.repository, (text) => readDecision(text, newerRecord));
  let merges;
  let worktrees;
  try {
    merges = await readMainLine(
      request.repository,
      { main: request.main, idPattern: request.deliveryPattern },
      decisions,
      direct,
    );
    worktrees = await readWorktrees(request.repository);
  } catch (error) {
    if (error instanceof GitReadFailure) {
      const baseMessage = 'Git could not read the repository or its main line.';
      throw unreadableProject(
        request.repository,
        fetchNote !== null ? `${fetchNote} ${baseMessage}` : baseMessage,
      );
    }
    throw error;
  }
  // Nobody has to have fetched one, so a failure costs the heads and not the collection.
  const fetched = await pullHeads(request.repository).catch((error: unknown) => {
    if (error instanceof GitReadFailure) return null;
    throw error;
  });
  // Where the landing names its head itself, a reference from before it can hold an older one. Numbers
  // start again when a project moves, so only the last landing of a number counts.
  const last = new Map(merges.merges.map(({ pullRequest, commit }) => [pullRequest, commit]));
  const certain = new Set(merges.heads.map(({ landing }) => landing));
  const named: readonly LandedHead[] = [
    ...decisions,
    ...[...(fetched ?? [])].flatMap(([pullRequest, head]) =>
      certain.has(last.get(pullRequest)) ? [] : [{ pullRequest, head }],
    ),
  ];
  const mergesByDelivery = new Map<string, DeliveryMerge[]>();
  for (const merge of merges.merges) {
    let own = mergesByDelivery.get(merge.delivery);
    if (own === undefined) mergesByDelivery.set(merge.delivery, (own = []));
    own.push(merge);
  }
  const deliveries = [...mergesByDelivery].map(([delivery, list]) => ({
    delivery,
    merges: list,
  }));
  return {
    ci,
    config,
    settings,
    assignmentRoles,
    allowRequestedLine,
    predicate,
    request,
    observedAt,
    decisions,
    decisionsTimedOut,
    decisionsIncomplete,
    decisionsRaw,
    // A teammate's local proof is not part of the shared history.
    proofStore:
      operationSettings(config).mode === 'team'
        ? { proofs: [], since: null, unreadable: false }
        : await readLandingProofs(request.repository),
    newerRecord,
    merges,
    /** The heads that a stored decision or a fetched reference names, by their pull request. */
    named,
    headsRead: fetched !== null,
    /** Every head that is known without a record of the queue. */
    heads: [...merges.heads, ...decidedHeads(merges.merges, named)],
    worktrees,
    deliveries,
    team: operationSettings(config).mode === 'team',
    fetchNote,
    // Without the newest main nobody can say what landed on it.
    server: fetchNote === null ? server : null,
  };
}
type Project = Awaited<ReturnType<typeof readProject>>;

/** One project's journal as the analysis reads it. */
export interface JournalView {
  readonly landingProofs: ReadonlyMap<string, LandingProof<DeliveryProof>>;
  readonly proofsSince: string | null;
  readonly report: ObservationReport;
  readonly deliveryHint?: string;
  readonly analysis: Analysis;
  /** What each usage event counts for, by event id. */
  readonly measurements: ReadonlyMap<string, UsageMeasurement>;
  readonly lines: readonly string[];
  /** Reads these lines without validating one twice. */
  readonly readEntry?: EntryReader;
  readonly deliveries: Project['deliveries'];
  /** The titles of the landed commits, read from Git when a page asks for them. */
  readonly titles?: Project['merges']['titles'];
  /** The stored gate decisions of this computer. */
  readonly decisions: Project['decisions'];
  /** The changes that did not land because their last delivery was refused. */
  readonly refused: readonly Refused[];
  /** The stored records of reviews and QA plans. `null`: this call read none. */
  readonly runs: StoredRuns | null;
  readonly config: Project['config'];
  /** How many pull requests the gate let through that the main line read here does not hold. */
  readonly unfetched: number;
  /** The landed pull requests whose head nothing on this computer names. */
  readonly headless: ReadonlySet<number>;
  /** When the main line got a commit that names no pull request. */
  readonly unnamed: readonly string[];
  /** Commits on the main line without Temrax and without a pull request since the first recorded delivery. */
  readonly directCommits?: number;
  /** The setup can be known even when every session was read. */
  readonly setup?: SetupDay | undefined;
  readonly leftOut?: boolean;
  /** No change here is Verified, and the main line names results without a record here. */
  readonly unrecordedResults?: boolean;
  /** Sources whose Git read timed out during this collection. */
  readonly timedOut?: readonly string[];
}

async function projectSetup(project: Project, options: ParsedOptions, marks: readonly number[]) {
  if (options.value('--config-dir') !== undefined) return;
  const { request, merges, decisions, heads, observedAt } = project;
  const landings = new Map(merges.merges.map(({ pullRequest, commit }) => [pullRequest, commit]));
  const setup = await readSetupDay(request.repository, {
    line: merges.line,
    marks,
    heads: [
      ...decisions.map(({ pullRequest, head }) => ({ pullRequest, head })),
      ...heads.flatMap(({ pullRequest, head, landing = landings.get(pullRequest) }) =>
        landing === undefined ? [] : [{ pullRequest, head, landing }],
      ),
    ],
    now: Date.parse(observedAt),
  });
  return setup ?? undefined;
}

function unfetchedOf({ decisions, merges, request }: Project): number {
  // With a pattern of its own a project has landings that no delivery names.
  if (request.deliveryPattern !== null) return 0;
  const landed = new Set(merges.merges.map((merge) => merge.pullRequest));
  const passed = decisions.filter((item) => item.merge !== null && !landed.has(item.pullRequest));
  return new Set(passed.map((item) => item.pullRequest)).size;
}

function headlessOf({ merges, heads }: Project): ReadonlySet<number> {
  const known = new Set(heads.map(({ pullRequest }) => pullRequest));
  return new Set(
    merges.merges.flatMap(({ decision, pullRequest }) =>
      !decision && pullRequest !== null && !known.has(pullRequest) ? [pullRequest] : [],
    ),
  );
}

async function readStored(
  destination: ReturnType<typeof openDestination>,
  stream: ObservationStream,
  account: string | undefined,
  onNewerVersion: () => void,
  seen?: Map<string, JournalEntry>,
  reused?: CollectResult['reused'],
) {
  // A team's private journal holds each event in another envelope than the report reads.
  const readEntry = entryReader(account === undefined && seen ? seen : new Map(), onNewerVersion);
  const privateRead = account
    ? (reused?.journal ??
      (await readJournal(destination, { account, onNewerVersion }).catch(() => null)))
    : null;
  const lines = account
    ? (privateRead?.entries ?? []).map((entry) => JSON.stringify(entry))
    : (reused?.lines ?? (await journalLinesOf(destination)));
  return { privateRead, readEntry, selected: selectStream(lines, stream, readEntry) };
}

/**
 * Counts commits on the main line after the first recorded delivery that came without Temrax and
 * without a pull request, using the cumulative index built during `readMainLine` and the evidence
 * set collected during `analyze` (zero extra Git reads, zero traversal of the main line, and zero
 * extra journal scans).
 */
export function directCommitsSinceFirstDelivery(
  index: DirectCommitIndex,
  deliveries: readonly {
    readonly delivery: string;
    readonly merges: readonly { readonly commit: string; readonly decision?: unknown }[];
  }[],
  analysis: Pick<Analysis, 'deliveries'>,
  recordedDeliveryIds: ReadonlySet<string> = new Set(),
): number {
  if (index.totalUnnamed === 0) return 0;
  const byDelivery = new Map(analysis.deliveries.map((item) => [item.delivery, item]));
  let earliestUnnamed = Infinity;
  for (const { delivery, merges } of deliveries) {
    if (merges.length === 0) continue;
    const item = byDelivery.get(delivery);
    const hasRecord =
      merges.some((merge) => merge.decision !== undefined) ||
      recordedDeliveryIds.has(delivery) ||
      (item !== undefined &&
        (item.judgement.checked ||
          item.cost.valued > 0 ||
          Object.values(item.cost.gaps).some((count) => (count ?? 0) > 0)));
    if (!hasRecord) continue;
    for (const merge of merges) {
      const before = index.unnamedThrough.get(merge.commit);
      if (before !== undefined && before < earliestUnnamed) earliestUnnamed = before;
    }
  }
  return earliestUnnamed === Infinity ? 0 : index.totalUnnamed - earliestUnnamed;
}

export const directCommitsSentence = (count: number): string =>
  `At least ${count} ${count === 1 ? 'commit' : 'commits'} on the main branch ${count === 1 ? 'has' : 'have'} no matching delivery record in this clone since the first recorded delivery; ${count === 1 ? 'it is' : 'they are'} not in the table.`;

/** The timeline reader checked repository, pull and merge commit together. No extra GitHub calls. */
function proofFacts(
  project: Project,
  layout: StreamLayout,
  pull?: { commit: string; head: string } | null,
): ProofFacts<DeliveryProof> {
  const memory = landedHeadMemory(layout);
  const saved = memory.read();
  const heads = new Map(saved);
  if (pull && saved.get(pull.commit) !== pull.head) {
    heads.set(pull.commit, pull.head);
    memory.keep(heads);
  }
  for (const [commit, head] of project.merges.witnessedHeads) heads.set(commit, head);
  return { ...project.proofStore, heads, rewrites: project.merges.rewrites };
}

/** A single join over the already collected landings serves the page and both answers. */
export function deliveryProofs(
  view: Pick<JournalView, 'analysis' | 'deliveries' | 'landingProofs' | 'proofsSince'>,
) {
  const merges = new Map(view.deliveries.map((item) => [item.delivery, item.merges]));
  return outcomeProofs(
    view.analysis.deliveries.map(({ delivery, judgement }) => ({
      delivery,
      checked: judgement.checked,
      ...(judgement.level === undefined ? {} : { level: judgement.level }),
      merges: merges.get(delivery) ?? [],
    })),
    view.landingProofs,
    view.proofsSince,
  );
}

function viewOf(
  project: Project,
  proofs: ProofFacts<DeliveryProof>,
  selected: ReturnType<typeof selectStream>,
  history: AnalysisInput['history'],
  run: RunFacts | null,
  runs: StoredRuns | null,
  readEntry: EntryReader,
  setup?: SetupDay,
  /** The refused changes. Only a collection knows them, since the journal does not hold them. */
  refused: { readonly changes: readonly Refused[]; readonly lines: readonly string[] } = {
    changes: [],
    lines: [],
  },
  leftOut = false,
  timedOut: readonly string[] = [],
  shared?: {
    readonly sessions: ReadonlyMap<string, SharedSessionScope>;
    readonly undecidable: number;
  },
): JournalView {
  const { request, predicate, observedAt } = project;
  const dateMerge = journalLandingClock(selected.lines, readEntry);
  const deliveries = project.deliveries.map(({ delivery, merges }) => ({
    delivery,
    merges: merges.map(dateMerge),
  }));
  const measurements = new Map<string, UsageMeasurement>();
  const costs = project.team
    ? { lines: selected.lines, unresolved: false }
    : currentCostNames(selected.lines, readEntry, project.merges.formerNames);
  const lines = [...endAtLanding(costs.lines, deliveries, readEntry), ...refused.lines];
  const open = refused.changes.map((item) => ({ delivery: String(item.pullRequest), merges: [] }));
  const recordedDeliveryIds = new Set<string>();
  const analysis = analyze(
    {
      singleUser: !project.team,
      history,
      journalLines: lines,
      attribution: attributeUsage(lines, readEntry),
      deliveries: [...deliveries, ...open],
      predicate,
      catalog: bundledCatalog,
      expectedSources: request.expected,
      ...(shared && shared.sessions.size > 0
        ? { sharedSessions: shared.sessions, undecidableSharedUsage: shared.undecidable }
        : {}),
    },
    measurements,
    readEntry,
    recordedDeliveryIds,
  );
  const report = buildReport(
    {
      analysis,
      journalLines: lines,
      stream: request.stream,
      otherStreamEntries: selected.otherStream,
      observedAt,
      run,
    },
    readEntry,
  );
  const { decisions, config } = project;
  const unfetched = unfetchedOf(project);
  for (const event of runs?.events ?? [])
    if (event.context.delivery !== undefined) recordedDeliveryIds.add(event.context.delivery);
  const directCommits = directCommitsSinceFirstDelivery(
    project.merges.directCommitsIndex,
    deliveries,
    analysis,
    recordedDeliveryIds,
  );
  const landingProofs = proofsByLanding(deliveries, proofs, lines, readEntry);
  return {
    report,
    proofsSince: proofs.since,
    landingProofs,
    ...(costs.unresolved
      ? {
          deliveryHint:
            'An earlier delivery name can refer to more than one change. To see the original totals, repeat the command on a copy of the original journal with --delivery-pattern "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$".',
        }
      : {}),
    analysis,
    measurements,
    lines,
    readEntry,
    deliveries,
    titles: project.merges.titles,
    decisions,
    runs,
    config,
    unfetched,
    refused: refused.changes,
    headless: headlessOf(project),
    unnamed: project.merges.line.flatMap(({ named, mergedAt }) => (named ? [] : [mergedAt])),
    ...(directCommits > 0 ? { directCommits } : {}),
    setup,
    leftOut,
    ...(timedOut.length > 0 ? { timedOut } : {}),
  };
}

/** Of what was read for open changes, the lines of the refused ones. */
function linesOf(refused: readonly Refused[], lines: readonly string[]): readonly string[] {
  const names = new Set(refused.map(({ pullRequest }) => String(pullRequest)));
  return lines.filter((line) => names.has(JSON.parse(line).context.delivery));
}

/** What a collection answers: its line for programs, its last sentence, and the journal it left. */
export interface ObserveRun {
  readonly exit: ExitCode;
  readonly status: CollectStatus;
  readonly line: Readonly<Record<string, unknown>>;
  readonly sentence: string | null;
  readonly view: JournalView | null;
}

// Allow two observed 13-second collections with a little room for scheduling.
const COLLECTION_WAIT_MS = 30_000;

/**
 * `temrax observe`: reads this host's telemetry of the repository (Claude Code transcripts and
 * Codex rollouts of its worktrees, router results, verify results), its deliveries and work windows from Git,
 * appends everything to the journal of one stream through the inbox and the collector, and writes
 * the report of that stream below the observation namespace. It needs no router, no network and no
 * procedure package, and it writes nothing outside the namespace. Standard output holds one JSON line
 * for programs; the sentence for the person at the terminal goes to standard error.
 */
export async function observe(
  argv: readonly string[],
  host: Host,
  optionsOverride?: {
    readonly checkCommits?: typeof checkKnownCommits;
    readonly clock?: () => Date;
  },
): Promise<ExitCode> {
  if (argv[0] === 'hook') return observeHook(argv.slice(1), host);
  if (argv[0] === 'emit') return emitOperation(argv.slice(1), host);
  if (argv[0] === 'session') return nameSession(argv.slice(1), host);
  const options = parseOptions(argv, OBSERVE_OPTIONS);
  const base = await observeBase(host, options, currentCheckout('observe'));
  const project = await readProject(host, options, base, optionsOverride?.clock);
  const { exit, line, sentence, view } = await collectProject(
    host,
    options,
    project,
    optionsOverride?.checkCommits,
    host.liveCollection || host.environment.TEMRAX_BACKGROUND_OBSERVE === '1'
      ? 0
      : COLLECTION_WAIT_MS,
  );
  const origin =
    project.request.githubHost === 'github.com' && project.request.github === null
      ? await hostedOrigin(base.repository, options.value('--git'))
      : null;
  host.write(JSON.stringify(origin ? { ...line, origin } : line));
  if (base.mainNote !== null) host.output('stderr', Buffer.from(`${base.mainNote}\n`));
  if (project.fetchNote !== null) host.output('stderr', Buffer.from(`${project.fetchNote}\n`));
  if ('landingNote' in line && line.landingNote)
    host.output('stderr', Buffer.from(line.landingNote + '\n'));
  if (view?.deliveryHint) host.output('stderr', Buffer.from(`${view.deliveryHint}\n`));
  if (sentence !== null) host.output('stderr', Buffer.from(`${sentence}\n`));
  const undecidable = view ? undecidableLine(view.report) : null;
  if (undecidable !== null) host.output('stderr', Buffer.from(`${undecidable}\n`));
  if (view?.directCommits)
    host.output('stderr', Buffer.from(`${directCommitsSentence(view.directCommits)}\n`));
  return exit;
}

/**
 * Refuses an option of `temrax ui` that is wrong or names something which is not there, whatever state
 * the project is in. What the host names is no option: a mistake in it is named on the page.
 */
async function checkOptions(
  host: Host,
  options: ParsedOptions,
  base: Awaited<ReturnType<typeof observeBase>>,
) {
  const { gh } = vcsChoice(host, options);
  if (options.value('--git') !== undefined && !isGit(gitExecutable(host, options)))
    throw new CliRefusal('source_missing', 'option --git names no Git');
  // Windows starts a program without the end of its name, too.
  const names = gh === null ? [] : host.platform === 'win32' ? [gh, `${gh}.exe`] : [gh];
  if (gh !== null && !names.some(isFile))
    throw new CliRefusal('source_missing', 'the program of option --gh does not exist');
  const settings = await observeSettings(host, options, base).catch((error: unknown) => {
    if (error instanceof NotSetUp && base.configDir !== null)
      throw new CliRefusal(
        'source_missing',
        'The folder of option --config-dir holds no configuration. Check the folder path, or omit --config-dir to use the default branch.',
      );
    return null;
  });
  const git = await workingGit(host, options, base.repository);
  // An option can need a repository name that the host gives, or an origin that only Git can read.
  const records = 'RECORD_REPOSITORY';
  const { variablePrefix } = observationNamespace(settings?.settings ?? observationDefaults);
  const named =
    git === null ||
    host.environment[variablePrefix + records] !== undefined ||
    (await observedSite(base.repository, git)).name !== null;
  const own = { ...host, environment: named ? { [records]: 'named/elsewhere' } : {} };
  const root = folderOption(own, options, '--root', null, '');
  await besideOwnRoot(own, options, base, '', root).catch((error: unknown) => {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal('source_refused', 'a folder that an option names cannot be read');
  });
  for (const folder of options.values('--antigravity-conversation'))
    if (rootState(host.platform, resolve(folder)) !== 'folder')
      throw new CliRefusal(
        'source_missing',
        'the folder of option --antigravity-conversation does not exist',
      );
  if (options.value('--main') === undefined || git === null) return;
  const target = { repository: base.repository, git };
  if ((await resolveCommit(target, base.main).catch(() => undefined)) === null)
    throw new CliRefusal('source_missing', 'the ref of option --main does not exist');
}

const canRead = (repository: string, git: string) =>
  commonGitFolder(repository, git).then(
    () => true,
    () => false,
  );

/** A Git that can read the project: the one of this call, else the one on the search path. */
async function workingGit(host: Host, options: ParsedOptions, repository: string) {
  try {
    const git = observationGit(host, options, repository);
    return (await canRead(repository, git)) ? git : null;
  } catch {
    return null;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isGit(program: string): boolean {
  try {
    const answer = execFileSync(program, ['--version'], {
      ...{ encoding: 'utf8', timeout: 5000, windowsHide: true },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return answer.startsWith('git version ');
  } catch {
    return false;
  }
}

/**
 * The project of a `temrax ui` call. `collect` does what `temrax observe` does without a network,
 * `stored` reads the journal as it is and writes nothing.
 */
export async function observedProject(host: Host, options: ParsedOptions) {
  const base = await observeBase(host, options, currentCheckout('ui'));
  let read = true;
  const name = await projectName(host, base.repository).catch((error: unknown) => {
    const checkout = checkoutOf(base.repository);
    if (!(error instanceof CliRefusal) || checkout === null) throw error;
    read = false;
    return nameOf(host, mainFolder(checkout));
  });
  return {
    ...name,
    repository: base.repository,
    /** Refuses a wrong option. */
    check: () => checkOptions(host, options, base),
    // A saved team page still needs an account check if the configuration cannot be opened.
    account: () => observerAccount(host, options, base.repository),
    /** The options are right, so a refusal here is about the project or this computer. */
    async open() {
      if (!read) throw unreadableProject(base.repository);
      let withoutPlanAt;
      try {
        const git = observationGit(host, options, base.repository);
        withoutPlanAt = await mainWithoutPlan(base.repository, git, base.main);
      } catch {
        throw unreadableProject(base.repository);
      }
      const found = await readProject(host, options, base).catch((error: unknown) => {
        throw error instanceof GitReadFailure ? unreadableProject(base.repository) : error;
      });
      // The host can name a GitHub repository for every `temrax observe`. The page asks no service.
      const request = { ...found.request, github: null };
      const merges = { ...found.merges, titles: () => found.merges.titles(withoutPlanAt) };
      const project = { ...found, request, merges };
      const account = project.team
        ? await observerAccount(host, options, request.repository)
        : undefined;
      const settings = { ...project.settings, privateAccount: account ?? undefined };
      return {
        /** `null`: the journal belongs to one member of a team, and nothing says to whom. */
        account,
        collect: () => collectProject(host, options, project),
        async stored(): Promise<JournalView | null> {
          if (account === null) return null;
          const layout = {
            ...streamLayout(request.root, settings, request.stream),
            repository: request.repository,
          };
          const destination = openDestination(layout, settings.destination);
          const { selected, readEntry } = await readStored(
            destination,
            request.stream,
            account,
            project.newerRecord,
          );
          const setup = await projectSetup(project, options, []);
          const roots = new Map<string, string | null>();
          for (const worktree of project.worktrees) {
            const key = hookWorktree(request.platform, worktree, realpathSync.native);
            if (key !== null) roots.set(key, roots.has(key) ? null : worktree);
          }
          const { sessions } = readMarks(host);
          const here =
            sessions.length === 0
              ? new Set<string>()
              : await knownCommits(request.repository, [
                  ...new Set(sessions.map(({ head }) => head)),
                ]);
          const placedMarks = sessions.map((mark) => {
            const { project: markProject, head, worktree } = mark;
            const own = markProject
              ? namesProject(JSON.stringify(markProject), request.project)
              : here.has(head) || (worktree !== null && roots.has(worktree));
            const made = mark.schemaVersion === 1 ? true : mark.made;
            return { ...mark, ...(made === undefined ? {} : { made }), elsewhere: !own };
          });
          const sharedSessions = placedMarks.some((mark) => mark.elsewhere)
            ? await readSharedSessionScopes(request.repository, {
                marks: placedMarks,
                merges: project.merges.merges,
                main: request.main,
                heads: [...project.merges.heads, ...project.named],
                line: project.merges.line,
                roots,
              })
            : new Map<string, SharedSessionScope>();
          return viewOf(
            project,
            proofFacts(project, layout),
            selected,
            [],
            null,
            null,
            readEntry,
            setup,
            undefined,
            false,
            [],
            sharedSessions.size > 0 ? { sessions: sharedSessions, undecidable: 0 } : undefined,
          );
        },
        state: () => readCollectionState(request.root, settings, request.stream),
        lastSuccess: () => lastSuccessfulCollection(request.root, settings, request.stream),
      };
    },
  };
}

const REPORT_COLLISION_LIMIT = 1000;

function writeUniqueReport<R extends Parameters<typeof writeReport>[2]>(
  root: string,
  settings: Parameters<typeof writeReport>[1],
  report: R,
  outcomes: Parameters<typeof writeReport>[3],
  proofs: Parameters<typeof writeReport>[4],
): { readonly written: ReturnType<typeof writeReport>; readonly report: R } {
  let current = report;
  for (let attempt = 0; ; attempt++) {
    try {
      return { written: writeReport(root, settings, current, outcomes, proofs), report: current };
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException | null)?.code !== 'EEXIST' ||
        attempt + 1 >= REPORT_COLLISION_LIMIT
      )
        throw error;
      current = {
        ...current,
        observedAt: new Date(Date.parse(current.observedAt) + 1).toISOString(),
      };
    }
  }
}

async function collectProject(
  host: Host,
  options: ParsedOptions,
  project: Project,
  checkCommits: typeof checkKnownCommits = checkKnownCommits,
  waitMs = 0,
): Promise<ObserveRun> {
  const { ci, config, settings, assignmentRoles, allowRequestedLine, predicate } = project;
  const { request, observedAt, merges, worktrees, deliveries, team } = project;
  const alive = signOfLife(host);
  const readable = new Set<string>();
  const telemetry = { stream: request.stream, observedAt, readable };
  // A head binds to its delivery through the gate decision record written at submit, or through the
  // reference of its pull request.
  let decided: ReadonlyMap<string, string>;
  try {
    decided = await readDecisionCommits(request.repository, {
      merges: merges.merges,
      main: request.main,
      decisions: project.named,
    });
  } catch (error) {
    if (!(error instanceof GitReadFailure)) throw error;
    decided = new Map();
  }
  const landed = await readLandedLines(request.repository, merges.merges);
  const collected: Collected = {
    oldestUnstored: null,
    lines: [],
    workResults: new Map(),
    sessions: [],
    filePlaces: [],
    helpers: new Map(),
    workers: new Set(),
    tallies: new Map(),
    open: [],
    openRuns: [],
    leftOut: false,
    undecidable: 0,
    excludedUsages: new Map(),
  };
  tally(collected, claudeTranscriptSource.adapter);
  tally(collected, codexRolloutSource.adapter);
  const roots = new Map<string, string | null>();
  for (const worktree of worktrees) {
    const key = hookWorktree(request.platform, worktree, realpathSync.native);
    if (key !== null) roots.set(key, roots.has(key) ? null : worktree);
  }
  const { sessions, jobs, refused } = readMarks(host);
  for (const { digest, reason } of refused) {
    tally(collected, SESSION_MARKS).refused++;
    collected.lines.push(recordGap(SESSION_MARKS, { ...telemetry, context: {} }, digest, reason));
  }
  // The marks of every project stand together. Only a session that worked here is read. A mark of a
  // commit hook names no project, so its commit or its worktree does.
  const here = await knownCommits(request.repository, [
    ...new Set(sessions.map(({ head }) => head)),
  ]);
  const marks = sessions.map((mark) => {
    const { project, head, worktree } = mark;
    const own = project
      ? namesProject(JSON.stringify(project), request.project)
      : here.has(head) || (worktree !== null && roots.has(worktree));
    // The mark of a commit hook is left where the commit was made.
    const made = mark.schemaVersion === 1 ? true : mark.made;
    return { ...mark, ...(made === undefined ? {} : { made }), elsewhere: !own };
  });
  const marked = new Set(marks.filter((mark) => !mark.elsewhere).map(({ session }) => session));
  const setup = await projectSetup(
    project,
    options,
    marks.filter((mark) => !mark.elsewhere).map(({ at }) => Date.parse(at)),
  );
  const since = setup === undefined ? -Infinity : Date.parse(setup.since);
  const account = team ? await observerAccount(host, options, request.repository) : undefined;
  const local = { ...settings, privateAccount: account ?? undefined };
  const layout = {
    ...streamLayout(request.root, local, request.stream),
    repository: request.repository,
  };
  const streamFolder = join(layout.root, ...layout.streamLevels);
  host.liveCollection?.watchStream?.(streamFolder);
  host.liveCollection?.watchSources?.(() => liveSourceFiles(host, request, worktrees, marked));
  const destination = openDestination(layout, settings.destination);
  const seen = new Map<string, JournalEntry>();
  const verifyHints =
    request.verifyEvidence.length > 0
      ? undefined
      : await sessionMemory<VerifyResultHint>(
          layout,
          account === null ? null : destination,
          seen,
          [
            'verify-results-v1',
            request.repository,
            request.main,
            request.deliveryPattern,
            request.verifyResults,
            request.sharedResults,
            [...request.foreign].sort(),
            request.queueRuns,
            settings,
          ],
          'verify-result-readings.json',
        );
  const clientPosition = collected.lines.length;
  const github =
    request.github === null
      ? null
      : await collectGitHub(
          host,
          request.github,
          merges.merges,
          telemetry,
          ci,
          request.repository,
          options.flag('--fetch') ? BACKGROUND_LIMIT_MS : undefined,
          request.githubHost,
          merges.rewrites,
        );
  const accounts = team ? new Set<string>() : undefined;
  const witnesses = await collectRecords(
    {
      lines: collected.lines,
      newerRecord: project.newerRecord,
      storedRecords,
      ...(project.decisionsRaw !== undefined && !project.decisionsIncomplete
        ? { preloadedDecisions: project.decisionsRaw }
        : {}),
      tally: (adapter) => tally(collected, adapter),
      entries: entriesBelow,
      pending: (path) => unstored(collected, path),
      telemetry,
    },
    request,
    merges.merges,
    github?.pull ?? null,
    accounts,
  );
  if (project.decisionsIncomplete || project.decisionsTimedOut) {
    tally(collected, localGateSource.adapter).refused++;
    collected.lines.push(
      recordGap(
        localGateSource.adapter,
        { ...telemetry, context: {} },
        project.decisionsTimedOut ? 'decisions-timeout' : 'decisions-unreadable',
        'missing_source',
      ),
    );
  }
  const scope = { ...telemetry, deliveries, predicate };
  const fullReportPath = (relative: string) => join(request.root, ...relative.split('/'));
  const expandTeamReport = <T extends { teamReport?: string; teamReportJson?: string }>(
    team: T,
  ): T => ({
    ...team,
    ...(team.teamReport === undefined ? {} : { teamReport: fullReportPath(team.teamReport) }),
    ...(team.teamReportJson === undefined
      ? {}
      : { teamReportJson: fullReportPath(team.teamReportJson) }),
  });
  if (account === null) {
    if (host.liveCollection)
      return { exit: EXIT.domainBlocked, status: 'failed', line: {}, sentence: null, view: null };
    const result = expandTeamReport(
      await writeTeamReport(layout, scope, null, accounts!, [], true),
    );
    const line = {
      command: 'observe',
      exit: EXIT.domainBlocked,
      stream: request.stream,
      collect: 'failed',
      gaps: 1,
      ...result,
    };
    return { exit: EXIT.domainBlocked, status: 'failed', line, sentence: null, view: null };
  }
  if ('evidence' in config && config.evidence.git.contractRef) {
    const activities = await collectActivities(
      config,
      request.repository,
      () => observationGit(host, options, request.repository),
      telemetry,
      witnesses.activities,
      account,
    );
    for (const event of activities) {
      tally(collected, event.source.adapter).read++;
      collected.lines.push(JSON.stringify(event));
    }
  }
  // The mode of a team delivers through a queue, and its journal is shared.
  const knownAttempts = team ? [] : attemptMemory(layout).read();
  const followed = options.flag('--fetch')
    ? await attemptOf(request.repository, request.github, project.decisions, observedAt)
    : [];
  const { attempts, commits: openOnes } = await openAttempts(
    request.repository,
    request.main,
    merges,
    [...knownAttempts, ...(team ? [] : followed)],
    team ? [] : project.decisions,
  );
  const jobRecordFiles = readJobRecordFiles(request, collected);
  const resultPlaces: ResultPlaces = new Map();
  // Every result source of the list, read alike; the router's places bind its job records.
  const awaitingBy = new Map<string, number>();
  let verifyKnown = 0;
  const input = {
    routerResults: request.routerResults,
    verifyResults: request.verifyResults,
    workTimes: (job: string) => workTimes(host, job),
    covered: coveredResults(jobRecordFiles),
  };
  const mainCommits = new Set(merges.line.map((entry) => entry.commit));
  let verifiedOnMain = false;
  const failedVerifyHeads = new Set<string>();
  for (const kind of resultSources.map((source) => source(input))) {
    if (kind.roots.length === 0 && kind.adapter !== routerResultSource.adapter) continue;
    const {
      awaiting: count,
      known: skipped,
      verifiedOnMain: foundOnMain,
      failedVerifyHeads: failedHeads,
    } = await readResults(
      project,
      kind,
      merges.merges,
      mainCommits,
      collected,
      telemetry,
      resultPlaces,
      { decided, landed: landedCommits(landed) },
      witnesses,
      jobs,
      openOnes,
      verifyHints,
      checkCommits,
    );
    awaitingBy.set(kind.adapter, (awaitingBy.get(kind.adapter) ?? 0) + count);
    verifyKnown += skipped;
    if (foundOnMain) verifiedOnMain = true;
    for (const head of failedHeads) failedVerifyHeads.add(head);
  }
  const refusals = refusedOf(attempts, project.decisions, collected.openRuns);
  const sharedScopes = marks.some((mark) => mark.elsewhere)
    ? await readSharedSessionScopes(request.repository, {
        marks,
        merges: merges.merges,
        main: request.main,
        heads: [...witnesses.landedHeads, ...merges.heads, ...project.named],
        line: merges.line,
        roots,
        ...(refusals.length > 0 ? { refused: refusals, commits: openOnes } : {}),
      })
    : new Map<string, SharedSessionScope>();
  const readings = await sessionMemory<SessionReading>(
    layout,
    account === null ? null : destination,
    seen,
    [
      // Earlier readings left marked sessions in worktree subfolders unplaced.
      'worktree-subfolders',
      request.repository,
      request.project,
      request.projectFolders,
      worktrees,
      [...marked].sort(),
      [...sharedScopes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      settings,
    ],
  );
  if (sharedScopes.size > 0 && seen.size === 0 && account !== null)
    await readJournal(destination, { account: local.privateAccount, seen }).catch(() => null);
  const storedIds =
    sharedScopes.size > 0
      ? new Set([...seen.values()].map((entry) => entry.event.eventId))
      : new Set<string>();
  // Only the results tell us which conversations have their usage counted by
  // a job. Keep the established event order, with sessions before results.
  const following = collected.lines.splice(clientPosition);
  const sessionsRead = readClients(
    host,
    request,
    worktrees,
    marked,
    collected,
    telemetry,
    readings,
    since,
    alive,
    sharedScopes.size > 0 ? { scopes: sharedScopes, storedIds } : undefined,
  );
  for (const line of following) collected.lines.push(line);
  const awaiting = awaitingBy.get(routerResultSource.adapter) ?? 0;
  const jobRecordsAwaiting = readJobRecords(
    jobRecordFiles,
    resultPlaces,
    witnesses.reviews,
    collected,
    telemetry,
  );
  const verifyAwaiting = awaitingBy.get(verifyResultSource.adapter) ?? 0;
  if (github !== null) {
    const counts = tally(collected, github.adapter);
    counts.read += github.read;
    counts.refused += github.refused;
    for (const line of github.lines) collected.lines.push(line);
  } else if (ci === 'none') {
    for (const { delivery, commit } of merges.merges)
      collected.lines.push(
        timingGap({ ...telemetry, delivery }, 'ci-disabled', commit, 'missing_source'),
      );
  }

  const {
    history,
    incomplete,
    timedOut: processTimedOut,
  } = request.reportVersion === '2'
    ? { history: [], incomplete: false, timedOut: false }
    : await readReportHistory(request.repository, merges, {
        rules: ['AGENTS.md', '.githooks'],
        configuration: ['temrax.config.json'],
        pin: ['temrax.pin.json'],
        tooling: ['scripts', '.github/workflows'],
      });
  if (incomplete) {
    tally(collected, 'process-change').refused++;
    collected.lines.push(
      recordGap(
        'process-change',
        { ...telemetry, context: {} },
        processTimedOut ? 'process-history-timeout' : 'process-history-incomplete',
        'missing_source',
      ),
    );
  }
  const timedOutSources = [
    ...(project.decisionsTimedOut ? [localGateSource.adapter] : []),
    ...(processTimedOut ? ['process-change'] : []),
  ];
  if (!project.headsRead) tally(collected, gitMergeSource.adapter).refused++;
  for (const change of processChanges(history, merges.landings, telemetry)) {
    tally(collected, change.source.adapter).read++;
    collected.lines.push(JSON.stringify(change));
  }

  const events = collected.lines
    .map((line) => JSON.parse(line))
    .filter(
      (event) =>
        event?.source?.adapter !== 'antigravity-transcript' || !isWorkers(event, collected.workers),
    );
  const { stream } = request;
  const { rest, known } =
    events.length === 0
      ? { rest: [], known: 0 }
      : await leaveOutKnown(events, {
          root: request.root,
          settings: local,
          stream,
          destination,
          observedAt,
          seen,
        });
  // Every other event goes through the inbox (filter, validation) and the collector (the journal's
  // owner).
  const inbox = createInbox({ root: request.root, settings: local });
  const emitted = {
    written: 0,
    refused: 0,
    failed: 0,
    known: known + sessionsRead.known + verifyKnown,
  };
  let privateRefusals = 0;
  for (const [index, event] of (rest as typeof events).entries()) {
    alive(() => `Still storing what was read: ${counted(index)} of ${counted(rest.length)}.`);
    const { status } = inbox.emit(event);
    emitted[status] += 1;
    if (status === 'refused' && event?.source?.adapter === ARCHITECT_SOURCE) privateRefusals++;
  }
  const hooks = readHooks(layout, inbox, observedAt);
  if (hooks && (hooks.read || hooks.refused)) {
    const counts = tally(collected, hooks.adapter);
    counts.read += hooks.read;
    counts.refused += hooks.refused;
    emitted.written += hooks.written;
    emitted.failed += hooks.failed;
    emitted.refused += hooks.refused;
  }
  // The last collection before this one: the newest report a collection of the stream wrote.
  const previous = readCollectionState(request.root, local, request.stream).lastReport;
  const collectOptions: CollectOptions = {
    project: request.project.name ?? request.project.folder ?? undefined,
    waitMs,
    requested: request.github?.pullRequest
      ? merges.merges.find((merge) => merge.pullRequest === request.github?.pullRequest)
      : undefined,
    ...(team ? {} : { attempts: { seen: knownAttempts, open: attempts } }),
    root: request.root,
    settings: local,
    placement: {
      repository: request.repository,
      main: request.main,
      merges: merges.merges,
      formerNames: team ? undefined : merges.formerNames,
      // Where the queue decided, its record of the landing names the head that a session worked on.
      decided: new Map([...witnesses.heads, ...decided]),
      heads: [...witnesses.landedHeads, ...merges.heads, ...project.named],
      line: merges.line,
      landed,
      sessions: collected.sessions,
      marks: [
        // All of them: a session that began here and marks only another project worked for that one.
        ...marks,
        ...[...collected.helpers].flatMap(([session, caller]) =>
          marks.filter((mark) => mark.session === caller).map((mark) => ({ ...mark, session })),
        ),
      ],
      filePlaces: collected.filePlaces,
      primary:
        !team || ('evidence' in config && config.evidence.git.contractRef)
          ? worktrees[0]
          : undefined,
      roots,
      ...(refusals.length === 0
        ? {}
        : {
            refused: {
              refused: refusals,
              commits: openOnes,
              lines: linesOf(refusals, collected.open),
            },
          }),
      ...(collected.excludedUsages && collected.excludedUsages.size > 0
        ? { excludedUsages: collected.excludedUsages }
        : {}),
    },
    workResults: collected.workResults,
    readable,
    assignmentRoles,
    stream,
    destination,
    seen,
    working: () => {
      host.liveCollection?.working();
      alive(() => 'Still sorting what was stored by change.');
    },
  };
  const live = host.liveCollection;
  live?.enter();
  const collection: CollectResult = await collect(collectOptions).finally(() => live?.leave());
  // Take the position before, never after, the final read. Later changes still need another read.
  live?.beforeRead(
    request.repository,
    streamFolder,
    settings.destination === 'git-ref' ? layout.ref : null,
  );
  const { privateRead, selected, readEntry } = await readStored(
    destination,
    stream,
    account,
    project.newerRecord,
    seen,
    collection.reused,
  );
  if (
    collection.status === 'collected' &&
    !collection.pending &&
    !collection.invalidLines &&
    !collection.refused &&
    !emitted.failed &&
    !emitted.refused &&
    !selected.otherStream
  ) {
    const last = selected.lines.at(-1);
    const tip = last
      ? { sequence: selected.lines.length - 1, hash: sha256(Buffer.from(last)) }
      : null;
    readings.keep(privateRead ? privateRead.tip : tip);
    verifyHints?.keep(privateRead ? privateRead.tip : tip);
  }
  const run: RunFacts = {
    collect: collection.status,
    sources: [...collected.tallies]
      .map(([adapter, counts]) => ({
        adapter,
        read: counts.read,
        refused: counts.refused,
        lines: counts.lines,
        outside: counts.outside,
        outsideMembers: [...counts.outsideMembers].sort(),
      }))
      .sort((a, b) => (a.adapter < b.adapter ? -1 : a.adapter > b.adapter ? 1 : 0)),
    sessions: collection.sessions ?? { placed: 0, unplaced: collected.sessions.length },
    merges: {
      delivered: merges.merges.length,
      unregistered: merges.unregistered,
    },
    routerResultsAwaitingBinding: awaiting,
    olderReadingKept: collection.olderReadingKept,
  };
  const expandedSharedScopes = new Map(sharedScopes);
  for (const [helper, caller] of collected.helpers) {
    const scope = sharedScopes.get(pseudonym('session', caller));
    if (scope !== undefined) expandedSharedScopes.set(pseudonym('session', helper), scope);
  }
  const view = viewOf(
    project,
    proofFacts(project, layout, github?.pull),
    selected,
    history,
    run,
    witnesses.runs,
    readEntry,
    setup,
    { changes: refusals, lines: collection.refusedLines ?? [] },
    collected.leftOut,
    timedOutSources,
    expandedSharedScopes.size > 0
      ? { sessions: expandedSharedScopes, undecidable: collected.undecidable ?? 0 }
      : undefined,
  );
  const { report: current, analysis, measurements } = view;
  const report =
    request.reportVersion === '2'
      ? reportVersion2(current)
      : request.reportVersion === '3'
        ? reportVersion3(current)
        : current;
  const levels = outcomeLevels(analysis);
  const proofs = deliveryProofs(view);
  const counts = { verified: 0, open: 0, earlier: 0 };
  for (const proof of proofs.values()) counts[proof.state]++;
  // Only this computer's records are counted. A team reads the queue's instead of local proofs.
  const unrecordedResults =
    counts.verified === 0 &&
    !project.team &&
    (await namesUnrecordedResults(request.repository, request.main));
  const saveReports = async () => {
    const { written, report: writtenReport } = writeUniqueReport(
      request.root,
      local,
      report,
      levels,
      proofs,
    );
    const reportAt = writtenReport.observedAt;
    let companion;
    if (account && accounts) {
      const facts = teamFacts(account, stream, selected.lines, measurements, readEntry);
      const sharedRefusals = emitted.refused - privateRefusals;
      if (sharedRefusals)
        facts.push(
          teamRefusal(
            account,
            request.stream,
            'inbox',
            teamGap('source', 'invalid_record', sharedRefusals),
          ),
        );
      const pending = readCollectionState(request.root, settings, request.stream).pendingInbox;
      if (pending)
        facts.push(
          teamRefusal(
            account,
            request.stream,
            'unbound',
            teamGap('attribution', 'missing_source', pending),
          ),
        );
      const incomplete =
        !privateRead ||
        !!(
          privateRead.invalid ||
          privateRead.outOfChain ||
          selected.otherStream ||
          emitted.failed ||
          pending === null ||
          collection.status !== 'collected'
        );
      // The shared facts hold no gate decision. The queue's own ones stand in the private journal.
      const { events } = analysisEvents(selected.lines, undefined, undefined, readEntry);
      companion = await writeTeamReport(
        layout,
        { ...scope, observedAt: reportAt, deliveries: withQueueDecisions(deliveries, events) },
        account,
        accounts,
        incomplete ? [] : facts.map((event) => JSON.stringify(event)),
        incomplete,
      );
    }
    return { written, writtenReport, reportAt, companion };
  };
  // Automatic UI refreshes use the same reading. Keep just the last complete report for shutdown.
  if (live && (live.deferReport || collection.status !== 'collected')) {
    const ok = collection.status === 'collected';
    if (ok) live.deferReport?.(saveReports);
    return {
      exit: ok ? EXIT.passed : EXIT.domainBlocked,
      status: collection.status,
      line: {},
      sentence: null,
      view,
    };
  }
  const { written, writtenReport, reportAt, companion } = await saveReports();
  const finalCurrent =
    reportAt === current.observedAt ? current : { ...current, observedAt: reportAt };
  const finalView = { ...view, report: finalCurrent, unrecordedResults };
  // How fresh the store is: this collection, the one before, what waits in the inbox, and the
  // oldest source record read but not yet stored (a result or job record waiting for its delivery).
  const staleness = {
    collectedAt: reportAt,
    previousCollection: previous,
    pendingInbox: readCollectionState(request.root, local, request.stream).pendingInbox,
    oldestUnstored:
      collected.oldestUnstored === null ? null : new Date(collected.oldestUnstored).toISOString(),
  };
  const companionPaths = companion === undefined ? undefined : expandTeamReport(companion);
  const exit = collection.status === 'collected' ? EXIT.passed : EXIT.domainBlocked;
  const proof = github?.pull && view.landingProofs.get(github.pull.commit);
  const landingNote =
    proof?.state === 'open' && proof.reason === 'other_base' ? cures.changedLandingBase : null;
  const line = {
    command: 'observe',
    exit,
    stream: request.stream,
    collect: collection.status,
    emitted,
    ...(sessionsRead.reused ? { reusedSessions: sessionsRead.reused } : {}),
    ...((finalCurrent.figures.undecidableSharedUsage ?? 0) > 0
      ? { undecidableSharedUsage: finalCurrent.figures.undecidableSharedUsage }
      : {}),
    appended: collection.appended,
    journalLines: selected.lines.length,
    ...(view.deliveryHint ? { deliveryHint: view.deliveryHint } : {}),
    ...(landingNote ? { landingNote } : {}),
    deliveries: report.deliveries.length,
    proofs: counts,
    ...(view.directCommits
      ? {
          directCommits: view.directCommits,
          directCommitsNote: directCommitsSentence(view.directCommits),
        }
      : {}),
    gaps: report.gaps.length,
    report: fullReportPath(written.markdown),
    reportJson: fullReportPath(written.json),
    ...companionPaths,
    // The report's run facts name router results only; the job records and verify results left
    // for a later run are named here.
    routerJobRecordsAwaiting: jobRecordsAwaiting,
    verifyResultsAwaitingBinding: verifyAwaiting,
    ...(request.recordRepository === null ? {} : { recordsAwaitingBinding: witnesses.awaiting }),
    staleness,
    stalenessLine: stalenessLineOf(staleness),
    // The caller selects a delivery and the project controls the switch (REQ-OBS-019).
    ...(!allowRequestedLine || request.measurementLine === null
      ? {}
      : { measurementLine: measurementLine(writtenReport, request.measurementLine) }),
  };
  if (collection.status === 'busy') {
    const sentence =
      'Temrax is still collecting results. Run `temrax observe` again in a few minutes.';
    return { exit, status: collection.status, line, sentence, view: finalView };
  }
  const noMergedChanges = finalCurrent.deliveries.every((item) =>
    item.reasons.includes('merge_unknown'),
  );
  const nonGithubHost =
    noMergedChanges &&
    request.githubHost === 'github.com' &&
    request.github === null &&
    (await hostedOrigin(request.repository, options.value('--git'))) !== null;
  const unrecordedDirectDeliveries =
    nonGithubHost &&
    (verifiedOnMain ||
      (await hasUnrecordedApprovalOnMain(request.repository, mainCommits, failedVerifyHeads)));
  const sentence = outcomeLine(finalCurrent, proofs, {
    unrecordedDirectDeliveries,
    unrecordedResults,
    proofsSince: view.proofsSince,
  });
  // The owner's switch on main decides. Without it nothing is asked, said or waited for.
  const shared = sharesResults(project.config)
    ? await sharedAnswer(host, {
        repo: {
          repository: request.repository,
          git: observationGit(host, options, request.repository),
        },
        line: project.merges.line,
        main: request.main,
        proofs: view.landingProofs,
        server: project.server?.() ?? null,
      })
    : null;
  return {
    exit,
    status: collection.status,
    line: shared === null ? line : { ...line, shared: shared.answer },
    sentence: shared?.sentence ? `${sentence}\n${shared.sentence}` : sentence,
    view: finalView,
  };
}
