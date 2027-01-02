// `temrax review`: the review on one seat (REQ-CORE-005, REQ-PROD-002). `status` reads the role's
// records on a pull request and plans its next round; `run` reviews the round, writes the bound
// record, reports it through the VCS adapter and answers under the verdict's effect level.
// `docs/design/review-command.md` is the note.
import { fromVersion5, fromVersion8 } from '@temrax/core/config';
import {
  budgetedPlan,
  confirmGrant,
  recordPermission,
  type RoundException,
} from './review-grant.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  ConfigRefusal,
  loadConfig,
  mergeGovernanceSettings,
  operationSettings,
  reviewSettings,
} from '@temrax/core/config';
import type { EffectiveConfig, ReadConfinement } from '@temrax/core/config';
import { GovernanceStoreRefusal, type StoredGovernanceRecord } from '@temrax/core/governance-store';
import {
  AdapterRefusal,
  matchesReviewAccount,
  reportReview,
  reviewAccount,
} from '@temrax/core/vcs';
import type { PullRequest, Vcs } from '@temrax/core/vcs';
import type { ReviewView } from '@temrax/router';
import {
  credentialName,
  providerDataOf,
  releaseFor,
  releaseRules,
  requestObjection,
  rulesDigest,
} from '@temrax/router';
import {
  assignReview,
  contentKey,
  correctedUnits,
  declaredFor,
  domainAnswer,
  listedProfiles,
  planRound,
  readProfileStanding,
  readRoleResults,
  readVerdicts,
  recordsForPull,
  recordDisclosures,
  recordReasons,
  releasedPaths,
  roundBudget,
  roundUsage,
  renderReport,
  scopeBlock,
  scopedPrompt,
  verdictOutcome,
  writeRoleResult,
  writeVerdict,
} from '@temrax/review';
import type {
  AuthorDeclaration,
  Blocked,
  DeclaredAuthor,
  DomainAnswer,
  DomainBlockCode,
  Locale,
  ReviewContent,
  RoundInput,
  RoundPlan,
  RoundWork,
  Validity,
} from '@temrax/review';
import {
  countFindings,
  findingLines,
  findingPlace,
  readPersonalHost,
  refusedResult,
  resultText as textOfResult,
  ROUTES,
  routerLimits,
  STATE_FORMAT,
  writeResultFile,
} from '@temrax/router';
import type { ModelProfile, ResultHead, Route } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { readContract } from './verify.ts';
import {
  reviewHistory,
  readCriteria,
  criteriaDigest,
  canonicalJson,
  type CriteriaReading,
  repositoryHead,
  changedPaths,
  gitGovernanceStore,
  isAncestor,
  mergeBase,
  resolveCommit,
} from '@temrax/verify';
import type { GitRepository } from '@temrax/verify';
import { ghCommand } from '@temrax/core';
import { githubOrder, githubTarget } from '@temrax/vcs-github';
import { localReport } from '@temrax/vcs-local';
import { orderReader, sha256 } from './qa-order.ts';
import { verifyEnforcing } from './enforcing.ts';
import {
  factsBlock,
  reviewFacts,
  reviewWords,
  priorWords,
  rememberWords,
  partialHistoryHint,
} from './review-input.ts';
import {
  reviewContent,
  recordValidity,
  deriveRequired,
  qaResults,
  ValidityFailureError,
} from '@temrax/gate';
import { checkCi, ciChoice, type CiChoice } from './ci.ts';
import { pairViews } from './gate-views.ts';
import { personalHostPlace } from './host.ts';
import type { Host } from './host.ts';
import {
  bindJobRequest,
  codexJobSettings,
  jobSecurity,
  readJobView,
  runBoundJob,
} from './job-run.ts';
import type { JobRun, JobView } from './job-run.ts';
import { cliCredentials } from './keys.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import { planHeading, reviewRefusal, type PlacedPlan } from './qa-plan-check.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import { changeAuthors, namedAuthors } from './change-authors.ts';
import { printedPath } from './printed-path.ts';
import { shellWord } from './shell-word.ts';
import { clientsFor, findClient, missingClient } from './clients.ts';
import { baseCure, NEWER_RECORD } from './cures.ts';
import { checkoutPull, project } from './deliver.ts';
import { failedCheck } from './probe-message.ts';
import type { ClientSettings } from './providers.ts';
import { checkDays, passedChecks } from './qualification.ts';
import { providerOf, writerHere } from './agents/computer.ts';
import { SUGGESTED } from './agents/template.ts';
import { reviewPrompt } from './reviewer.ts';
import {
  commonFolder,
  APP_OPTIONS,
  readPull as readAdapterPull,
  VCS_OPTIONS,
  pullVcsChoice,
} from './pull-vcs.ts';
import type { PullVcsChoice } from './pull-vcs.ts';
import {
  identifier,
  parseAuthors,
  pullRequestNumber,
  repositoryName,
  utf8File,
} from './review-input.ts';
import { checkOutputFiles, keeperFor, writeJobRecordOf } from './route.ts';
import { readConfinement, requireReadRole } from './route-release.ts';
import {
  CLIENT_OPTIONS,
  WSL_OPTIONS,
  clientSettings,
  gitExecutable,
  hostPath,
} from './settings.ts';

const PULL_OPTIONS = {
  '--git': 'value',
  '--repository': 'value',
  '--pull-request': 'value',
  '--repository-name': 'value',
  '--role': 'value',
  '--operation': 'value',
  '--profile': 'value',
  '--authors': 'value',
  '--author': 'list',
  '--contract': 'value',
  ...VCS_OPTIONS,
  ...APP_OPTIONS,
} as const;

// The options that say where a pull request is. Without any of them the checkout in the current
// folder says it, as for `temrax deliver` and `temrax qa`.
const PLACE_OPTIONS = [
  '--git',
  '--repository',
  '--pull-request',
  '--repository-name',
  ...Object.keys(VCS_OPTIONS),
  ...Object.keys(APP_OPTIONS),
];

export const REVIEW_STATUS_OPTIONS = PULL_OPTIONS;

export const REVIEW_RUN_OPTIONS = {
  ...CLIENT_OPTIONS,
  ...PULL_OPTIONS,
  '--prompt-file': 'value',
  '--request-file': 'value',
  '--result': 'value',
  '--answer': 'value',
  '--probe-record': 'value',
  '--first-role': 'value',
  '--locale': 'value',
  '--route': 'value',
  '--read-confinement': 'value',
  '--caller-provider': 'value',
} as const;

const RUN_REQUIRED = [
  '--repository',
  '--repository-name',
  '--pull-request',
  '--role',
  '--authors',
  '--prompt-file',
  '--result',
] as const;

// A verdict job's prompt ends with the grammar the router's `parseVerdict` reads: without a
// canonical verdict line a finished review records nothing. The finding line stands without code
// marks, because a marked one would not be counted.
const ANSWER_FORMAT = `## Answer format

Write these lines as plain text, outside any code block.
For each finding, one line in this form:
FINDING: <blocker|major|minor> | <file:line> | <why>
Without a finding, this one line:
FINDING: none
The last line of the answer is \`VERDICT: APPROVE\` or \`VERDICT: REQUEST_CHANGES\`, with nothing
else on it. State no verdict anywhere else.
`;

const OPERATIONS = ['review', 'role'] as const;
const LOCALES = ['en', 'de'] as const;
const READ_CONFINEMENTS = ['strict', 'non-strict'] as const;
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/u;

type Kind = 'verdict' | 'role-result';
type Recorded = Verdict | RoleResult;

/**
 * The pull request a review is about, and where its records and objects are: with the local
 * adapter its bare repository, with GitHub's a local repository of the platform's.
 */
interface PullTarget {
  readonly contract: import('@temrax/schema/verify').ContractHead;
  readonly repository: string;
  readonly git: string;
  readonly name: string;
  readonly number: number;
  readonly role: string;
  readonly profile: string | null;
  readonly operation: 'review' | 'role';
  readonly adapter: PullVcsChoice;
  readonly ci: CiChoice;
}

/** The checkout whose branch the review is about, when no option names a pull request. */
interface Here {
  readonly branch: string;
  readonly githubHost: string;
  readonly gh: string;
  readonly operation: PullTarget['operation'];
  readonly target: Omit<PullTarget, 'role'>;
  readonly pull: Pair;
}

function commonTarget(host: Host, options: ParsedOptions) {
  const operation = choice(options, '--operation', OPERATIONS, 'review');
  const profile = options.value('--profile');
  const file = options.value('--contract');
  return {
    contract:
      file === undefined ? repositoryHead() : readContract(hostPath(host, file, '--contract')),
    profile: profile === undefined ? null : identifier(profile, '--profile'),
    operation,
    ci: ciChoice(options),
  };
}

const roleOf = (options: ParsedOptions) => identifier(requiredValue(options, '--role'), '--role');

function pullTarget(host: Host, options: ParsedOptions): PullTarget {
  return {
    ...commonTarget(host, options),
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    git: gitExecutable(host, options),
    name: repositoryName(requiredValue(options, '--repository-name')),
    number: pullRequestNumber(requiredValue(options, '--pull-request')),
    role: roleOf(options),
    adapter: pullVcsChoice(host, options),
  };
}

/** Where the review is: at the pull request the options name, else at the checkout's own. */
async function readPlace(host: Host, options: ParsedOptions): Promise<Here | PullTarget> {
  if (PLACE_OPTIONS.some((name) => options.value(name) !== undefined))
    return pullTarget(host, options);
  const common = commonTarget(host, options);
  const checkout = await project(host, process.cwd());
  const { repo, name, gh, branch } = checkout;
  const pull = await checkoutPull(host, checkout, 'review');
  const adapter = { vcs: 'github', gh } as const;
  const target = { ...common, ...repo, name, number: pull.number, adapter };
  return {
    branch,
    gh,
    githubHost: checkout.githubHost,
    operation: common.operation,
    target,
    pull: { base: pull.base, head: pull.head },
  };
}

const kindOf = (target: PullTarget): Kind =>
  target.operation === 'review' ? 'verdict' : 'role-result';

// The pull request as the adapter holds it now.
function readPull(host: Host, target: PullTarget) {
  return readAdapterPull(
    host,
    target.adapter,
    { repository: target.repository, git: target.git },
    target.name,
    target.number,
  );
}

/** The two commits a review reads and binds. */
interface Pair {
  readonly base: string;
  readonly head: string;
}

/**
 * The initial pair a round reviews. With the local adapter it is the request's base and head. With
 * GitHub's it is the merge base of the platform's base tip and the head, and the head: exactly
 * what the pull request introduces, since the platform's queue does not need branches that contain
 * the tip. Validity is still judged against the base tip, as the gate judges it.
 */
async function reviewPair(
  target: Pick<PullTarget, 'adapter' | 'repository' | 'git'>,
  pull: Pair,
): Promise<Pair> {
  if (target.adapter.vcs === 'local') return { base: pull.base, head: pull.head };
  let base: string | null;
  try {
    base = await mergeBase(git(target), pull.base, pull.head);
  } catch {
    throw new CliRefusal(
      'git_failed',
      'the base tip or the head is no commit of the records repository; fetch them first',
    );
  }
  if (base === null)
    throw new CliRefusal('no_merge_base', 'the base tip and the head have no common ancestor');
  return { base, head: pull.head };
}

// Include file versus directory collisions, even outside the released view.
function overlaps(paths: readonly string[], other: readonly string[]): boolean {
  const files = new Set(other);
  return (
    paths.some((path) => files.has(path)) ||
    hasFileParent(paths, files) ||
    hasFileParent(other, new Set(paths))
  );
}

function hasFileParent(paths: readonly string[], files: ReadonlySet<string>): boolean {
  return paths.some((path) => {
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1))
      if (files.has(path.slice(0, i))) return true;
    return false;
  });
}

// A fresh job may compare the tip with the unchanged head only after a disjoint move.
// Keep the author's paths separate so neither QA nor the reviewer attributes base edits to the PR.
async function refreshPaths(
  target: PullTarget,
  pull: PullRequest,
  view: ReviewView,
  validity: Validity | null,
): Promise<readonly string[] | null> {
  if (view.base === pull.base || validity?.status === 'effective') return null;
  const canRefresh =
    validity?.status === 'stale' &&
    validity.reasons.some((reason) => reason.code === 'base_moved_in_view') &&
    !validity.reasons.some((reason) => reason.code === 'head_changed');
  try {
    const moved = await changedPaths(git(target), view.base, pull.base);
    if (canRefresh) {
      const authored = await changedPaths(git(target), view.base, pull.head);
      if (!overlaps(moved, authored)) return authored;
    } else {
      const viewed = new Set(releasedPaths(view));
      if (!moved.some((path) => viewed.has(path))) return null;
    }
  } catch {
    throw new CliRefusal('git_failed', 'the changes since the merge base could not be read');
  }
  throw new CliRefusal(
    'base_moved_in_view',
    'the base branch changed a path of this review since the merge base; merge it first',
  );
}

// The configuration of the base commit only, as the assignment reads it; a per-run layer may set
// only the router fields `route` and `readConfinement`.
async function baseConfig(
  target: Pick<PullTarget, 'repository' | 'git'>,
  base: string,
  override: string | undefined,
  host?: Pick<Host, 'environment'>,
): Promise<EffectiveConfig> {
  let config: EffectiveConfig;
  try {
    config = await loadConfig({
      source: {
        kind: 'base',
        repository: target.repository,
        commit: base,
        gitExecutable: target.git,
      },
      override,
    });
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        baseCure('configuration_refused', { code: error.code }) ?? error.code,
        error.issue,
      );
    throw error;
  }
  if (!fromVersion5(config))
    throw new CliRefusal(
      'review_unconfigured',
      `The temrax.config.json on the default branch has version ${config.schemaVersion}, which knows no review. Set "schemaVersion" to 10 in it, run temrax agents apply --setup review --writers ${writerHere(host?.environment)} and bring the file to the default branch.`,
    );
  return config;
}

const git = (target: Pick<PullTarget, 'repository' | 'git'>): GitRepository => ({
  repository: target.repository,
  git: target.git,
});

type HistoryCache = Map<Kind, StoredGovernanceRecord<Kind>[]> & {
  readings?: Map<string, Promise<CriteriaReading>>;
};

function branchReader(repository: GitRepository, cache: HistoryCache) {
  const readings = (cache.readings ??= new Map<string, Promise<CriteriaReading>>());
  return (pair: Pair) => {
    const key = pair.base + '/' + pair.head;
    let reading = readings.get(key);
    if (!reading) {
      reading = readCriteria(repository, pair.base, pair.head);
      readings.set(key, reading);
    }
    return reading;
  };
}

// Keep declarations across roles, but plan rounds within the requested role.
async function pullRecords(target: PullTarget, historyCache?: HistoryCache) {
  const pullRequest = { repository: target.name, pullRequest: target.number };
  const repo = git(target);
  const kind = kindOf(target);
  let history = historyCache?.get(kind) ?? null;
  if (history === null) {
    try {
      history = await reviewHistory(repo, kind);
    } catch (error) {
      const newer =
        error instanceof GovernanceStoreRefusal && error.refusal === 'unsupported_version';
      throw new CliRefusal(
        'store_refused',
        newer ? NEWER_RECORD : 'cannot read the review history',
      );
    }
    historyCache?.set(kind, history);
  }
  const read = recordsForPull(history, pullRequest);
  if (read.status !== 'read')
    throw new CliRefusal('store_refused', `the record store was refused: ${read.reason.code}`);
  const records = read.records;
  const selected = ({ record }: StoredGovernanceRecord<Kind>) =>
    record.binding.repository === target.name &&
    record.binding.assignment.role === target.role &&
    (record.kind !== 'role-result' || record.operation === target.operation);
  return { all: records, records: records.filter(selected), history: history.filter(selected) };
}

type ConfigAt = (base: string) => Promise<EffectiveConfig>;

export async function pastRounds(
  work: RoundWork,
  contract: PullTarget['contract'],
  history: readonly StoredGovernanceRecord<Kind>[],
  config: EffectiveConfig,
  viewOf: ReturnType<typeof pairViews>,
  configAt: ConfigAt,
  inputsOf?: (
    record: Recorded,
    digest: string,
  ) => Promise<Pick<RoundWork, 'criteria' | 'request' | 'missingInput'>>,
) {
  const rows = [];
  const seen = new Map<string, { record: Recorded; content: ReviewContent } | null>();
  for (const { digest, record } of history) {
    const { pullRequest, assignment, base, head } = record.binding;
    const key = pullRequest + '/' + assignment.round;
    if (seen.has(key))
      throw new CliRefusal('store_refused', 'the review history has a duplicate round');
    seen.set(key, null);
    let content: ReviewContent;
    if ('contentKey' in record) {
      const { profile: _profile, ...rest } = record.contentKey;
      content = rest;
    } else {
      // Earlier formats carry no order. Never claim they identify another PR.
      if (pullRequest !== work.pullRequest) continue;
      const previous = await viewOf(
        { base, head, operation: work.operation, provider: record.profile.used.provider },
        config,
      ).catch(() => null);
      if (!previous?.review || previous.sha256 !== record.binding.view.sha256)
        throw new CliRefusal('store_refused', 'cannot reconstruct the prior review budget');
      content = reviewContent(previous.review, config, work.role, contract);
    }
    seen.set(key, { record, content });
    const last = seen.get(pullRequest + '/' + (assignment.round - 1));
    const replay =
      'contentKey' in record && last
        ? (criteria: string | null) =>
            reopenedByCorrection(configAt, viewOf, contract, last, record, content, criteria)
        : null;
    rows.push({
      digest,
      record,
      head,
      repository: work.repository,
      role: work.role,
      operation: work.operation,
      pullRequest,
      order: content.order,
      legacy: !('contentKey' in record),
      judged: content.judged,
      replay,
    });
  }

  // A later round can link earlier replacements. Keep each original predecessor,
  // then replay only after the entire history has been checked and connected.
  const linked = new Set(roundBudget(work, rows).history);
  const past = [];
  for (const { replay, record, ...entry } of rows) {
    if (!linked.has(entry.digest)) continue;
    const inputs = await inputsOf?.(record, entry.digest);
    past.push({
      ...entry,
      ...inputs,
      reopened: replay ? await replay(inputs?.criteria ?? null) : false,
    });
  }
  return past;
}

// Only the last review of a linked pull can establish a landing. A local
// merge advances main to its head. A platform landing can be a squash.
async function withLandings(
  work: RoundWork,
  past: Awaited<ReturnType<typeof pastRounds>>,
  current: Awaited<ReturnType<typeof readPull>>,
  target: PullTarget,
  base: string,
) {
  const local = target.adapter.vcs === 'local';
  if (!local && current.branch !== githubTarget(current.vcs)) return past;
  if (!past.some((entry) => entry.pullRequest !== work.pullRequest)) return past;
  const latest = new Map<number, (typeof past)[number]>();
  for (const entry of past) {
    if (entry.pullRequest !== work.pullRequest) latest.set(entry.pullRequest, entry);
  }
  const landed = new Set<string>();
  for (const [number, entry] of latest) {
    if (entry.legacy || entry.order !== work.order) continue;
    try {
      const peer = await current.vcs.readTarget(number);
      if (peer.pull.state !== 'merged' || peer.pull.head !== entry.head) continue;
      if (current.branch !== peer.branch) continue;
      const commit = local ? peer.pull.head : peer.landedCommit;
      if (commit && (await isAncestor(git(target), commit, base))) landed.add(entry.digest);
    } catch {
      // An unreadable pull or missing Git object keeps its charge.
    }
  }
  return past.map((entry) => (landed.has(entry.digest) ? { ...entry, landed: true } : entry));
}

// A change to the judged files already costs a unit. Otherwise a correction costs one
// only if the previous verdict still held when the next round opened.
async function reopenedByCorrection(
  configAt: ConfigAt,
  viewOf: ReturnType<typeof pairViews>,
  contract: PullTarget['contract'],
  { record, content }: { readonly record: Recorded; readonly content: ReviewContent },
  next: Recorded,
  current: ReviewContent,
  criteria: string | null,
): Promise<boolean> {
  if (
    !isDeepStrictEqual(content.judged, current.judged) ||
    content.order !== current.order ||
    content.rules !== current.rules
  )
    return false;
  const { used } = record.profile;
  const { base } = next.binding;
  const replay =
    record.kind === 'verdict' && 'contentKey' in record && record.binding.base !== base;
  if (!replay) {
    if (!isDeepStrictEqual(content.imports, current.imports)) return false;
    if (isDeepStrictEqual(used, next.profile.used)) return true;
  }
  // Missing history must never lift the round limit.
  const config = await configAt(base).catch(() => null);
  if (!config) return true;
  if (replay) {
    const validity = await recordValidity(record, next.binding, {
      // Replay at the next recorded binding. Validity reads the request flag from the stored key.
      content: { config, configAt, contract, criteriaAt: async () => criteria },
      viewOf: (pair) => viewOf(pair, config),
      changes: async () => {
        throw new Error('a v4 verdict requires a content comparison');
      },
    });
    return validity.status !== 'stale';
  }
  const now = config.models.find((model) => model.id === used.id);
  return !!now && contentKey(content, now).profile === contentKey(content, used).profile;
}

// Red as the gate reads it: by the verdict line and the findings of a fix level.
const asksForChanges = (record: Recorded, config: EffectiveConfig): boolean =>
  record.kind === 'verdict' &&
  verdictOutcome(record, reviewSettings(config).fixLevels).outcome === 'changes';

// Whether an equal diff digest proves equal entries. Git names no object for a file whose mode alone
// changed, and a withheld file does not tell, so it counts as such a file.
function diffNamesEntries({ changes, files }: ReviewView): boolean {
  const [base, candidate] = [files.base, files.candidate].map(
    (side) => new Map(side.map(({ path, id }) => [path, id])),
  );
  return changes.every(
    ({ path, status }) => status !== 'modified' || base!.get(path) !== candidate!.get(path),
  );
}

// The pull request's own files corrected since the record's head. Reading both heads from their
// merge bases leaves out whatever only the base branch changed.
async function corrections(
  target: PullTarget,
  record: Recorded,
  pull: PullRequest,
  config: EffectiveConfig,
  viewOf: ReturnType<typeof pairViews>,
) {
  const { provider } = record.profile.used;
  const own = async ({ base, head }: Pair) => {
    const fork = await mergeBase(git(target), base, head);
    if (fork === null) throw new Error('no merge base');
    const read = await viewOf({ base: fork, head, provider, operation: 'review' }, config);
    if (!read.review) throw new Error('review content unavailable');
    return read.review;
  };
  return correctedUnits(await own(record.binding), await own(pull));
}

interface Planned {
  readonly reading: CriteriaReading | null;
  readonly bound?: { readonly criteria: string; readonly request: boolean };
  readonly reviewedWords?: boolean;
  readonly exception?: RoundException;
  readonly all: readonly StoredGovernanceRecord<Kind>[];
  readonly vcs: Vcs;
  readonly pull: PullRequest;
  /** The PR's own changes during a disjoint GitHub refresh. */
  readonly authored: readonly string[] | null;
  readonly fork: string;
  readonly pair: Pair;
  readonly config: EffectiveConfig;
  readonly records: readonly StoredGovernanceRecord<Kind>[];
  readonly newest: StoredGovernanceRecord<Kind> | null;
  readonly read: JobView;
  readonly plan: RoundPlan | null;
  /** The reviews the change is charged, the one the plan is about included. */
  readonly units?: number;
  /** Completed reviews only, even when the plan proposes another one. */
  readonly roundsUsed?: number;
  readonly linkedRounds?: ReadonlyMap<number, number>;
  /** The newest review that counted, which a replaced pull request may hold. */
  readonly counted?: StoredGovernanceRecord<Kind> | null;
  /** The record's release, a view or the changes could not be read. */
  readonly cause: string | null;
}

function reviewMode(record: Recorded, config: EffectiveConfig) {
  return record.team === null ? operationSettings(config).mode : 'team';
}

// Everything the commands read before any job: the pull request, the base configuration, the
// role's records, the pair and its view now, and the round plan.
async function planReview(
  host: Host,
  places: Places,
  target: PullTarget,
  request?: Pick<RunRequest, 'override' | 'confinement' | 'words'>,
  historyCache?: HistoryCache,
): Promise<Planned> {
  const pulled = await readPull(host, target);
  const { vcs, pull } = pulled;
  const config = await baseConfig(target, pull.base, request?.override, host);
  checkCi(target.ci, config);
  if (request) {
    readConfinement(config, null, request.confinement);
    requireReadRole(config, target.role);
  }
  createPrivateFolder(places.state, host.platform, host.environment);
  if (request) mkdirSync(places.checkouts, { recursive: true });
  const single = target.operation === 'review' && operationSettings(config).mode === 'single-user';
  if (request?.words && !single)
    throw new CliRefusal(
      'invalid_option',
      'The request file is only available for single-user reviews.',
    );
  const readBranch = branchReader(git(target), historyCache ?? new Map());
  const { all, records, history } = await pullRecords(target, historyCache);
  const newest = records.at(-1) ?? null;
  let pair = await reviewPair(target, pull);
  const deadline = Date.now() + routerLimits(config.router).limits.jobTimeoutMs;
  const readPair = (pair: Pair, authored: readonly string[] | null = null) =>
    readJobView(
      host,
      places,
      {
        repository: target.repository,
        base: pair.base,
        candidate: pair.head,
        git: target.git,
        authored,
      },
      config,
      deadline,
    );
  let read = await readPair(pair);
  const reading = single ? await readBranch(pull) : null;
  const criteria = reading && criteriaDigest(reading);
  const bound = criteria ? { criteria, request: !!request?.words } : undefined;
  const planned = {
    reading,
    ...(bound ? { bound } : {}),
    vcs,
    pull,
    config,
    all,
    records,
    newest,
    fork: pair.base,
    pair,
    read,
    authored: null,
  };
  if ('cause' in read) return { ...planned, plan: null, cause: read.cause };
  const settings = reviewSettings(config);
  const repository = git(target);
  const viewOf = pairViews(host, places, repository, { view: read.view, deadline });
  const configAt = (base: string) => baseConfig(target, base, undefined);
  let validity =
    newest === null
      ? null
      : await recordValidity(newest.record, pull, {
          content: {
            config,
            configAt,
            contract: target.contract,
            ...(single ? { criteriaAt: async () => criteria } : {}),
            authored:
              pair.base === pull.base ? null : await changedPaths(repository, pair.base, pair.head),
          },
          viewOf: (pair) => viewOf(pair, config),
          changes: (from, to) => changedPaths(repository, from, to),
        });
  if (
    reading &&
    !reading.complete &&
    (criteria || reading.unreadable.length || (validity && validity.status !== 'effective'))
  )
    throw new CliRefusal('history_incomplete', partialHistoryHint);
  if (validity?.status === 'unknown')
    return {
      ...planned,
      plan: null,
      cause: validity.step === 'view' ? validity.failure.cause : 'git_read_failed',
    };
  if (
    validity?.status === 'effective' &&
    newest &&
    request?.words &&
    ((criteria && !validity.request) || priorWords(places, newest.digest) !== request.words.digest)
  ) {
    const paths = read.view.changes.map(({ path }) => path);
    validity = {
      status: 'stale',
      reasons: [{ code: 'view_changed', paths }],
      delta: { role: target.role, paths },
    };
  }
  // The reviewer also reads files outside the judged list. Correcting one of them leaves the content
  // key equal, so a red verdict must reopen here. An equal diff that names every entry corrected none.
  let corrected: Awaited<ReturnType<typeof corrections>> = [];
  if (
    validity?.status === 'effective' &&
    newest &&
    asksForChanges(newest.record, config) &&
    (newest.record.binding.diff !== read.diffSha256 || !diffNamesEntries(read.view))
  ) {
    try {
      corrected = await corrections(target, newest.record, pull, config, viewOf);
    } catch (error) {
      const cause = error instanceof ValidityFailureError ? error.failure.cause : 'git_read_failed';
      return { ...planned, plan: null, cause };
    }
    if (corrected.length > 0) {
      const paths = corrected.map((unit) => unit.path);
      validity = {
        status: 'stale',
        reasons: [{ code: 'head_changed', paths }],
        delta: { role: target.role, paths },
      };
    }
  }
  if (validity?.status === 'effective' && newest && reviewMode(newest.record, config) === 'team') {
    if (!(await matchesReviewAccount(vcs, newest.record)))
      throw new CliRefusal(
        'account_mismatch',
        'the current review must belong to the acting VCS account',
      );
  }
  const authored = await refreshPaths(target, pull, read.view, validity);
  const base =
    authored !== null
      ? pull.base
      : validity?.status === 'effective' &&
          (!('contentKey' in newest!.record) || newest!.record.binding.base === pull.base)
        ? newest!.record.binding.base
        : pair.base;
  if (base !== pair.base) {
    pair = { base, head: pull.head };
    read = await readPair(pair, authored);
    if ('cause' in read) return { ...planned, pair, read, plan: null, cause: read.cause };
  }
  const input: RoundInput = {
    newest:
      newest === null || validity === null
        ? null
        : { round: newest.record.binding.assignment.round, digest: newest.digest, validity },
    view: read.view,
    rounds: settings.rounds,
    shortCheck: settings.shortCheck,
  };
  const result = { ...planned, pair, read, authored, cause: null };
  const current =
    validity?.status === 'effective'
      ? { ...result, reviewedWords: validity.request === true, plan: planRound(input) }
      : null;
  if (current && newest?.record.kind !== 'verdict') return current;
  const { judged, order, imports, rules } = reviewContent(
    read.view,
    config,
    target.role,
    target.contract,
    authored,
    bound,
  );
  const work = {
    ...(single ? { criteria, request: request?.words?.digest ?? null } : {}),
    repository: target.name,
    role: target.role,
    operation: target.operation,
    pullRequest: target.number,
    order,
    judged,
    ...(corrected.length > 0 ? { corrected } : {}),
  };
  // Read only linked rounds. Missing commits or a lost note cannot make a
  // change free. The earlier review used its own provider's release rules.
  const priorInputs = async (record: Recorded, digest: string) => {
    try {
      const prior = await readBranch(record.binding);
      if (!prior.complete) return { missingInput: true as const };
      const criteria = criteriaDigest(prior);
      const request = priorWords(places, digest);
      if (criteria && !request && 'contentKey' in record) {
        const then =
          record.binding.base === pull.base ? config : await configAt(record.binding.base);
        const rules = rulesDigest(jobSecurity(then, record.profile.used.provider));
        const without = sha256(canonicalJson({ rules, criteria, request: false }));
        if (record.contentKey.rules !== without) return { missingInput: true as const };
      }
      return { criteria, request };
    } catch {
      return { missingInput: true as const };
    }
  };
  const charged = async () => {
    const past = await pastRounds(
      work,
      target.contract,
      history,
      config,
      viewOf,
      configAt,
      single ? priorInputs : undefined,
    );
    const rows = await withLandings(work, past, pulled, target, planned.fork);
    const last = rows.findLast((row) => !('landed' in row))?.digest;
    return { rows, counted: history.find(({ digest }) => digest === last) ?? newest };
  };
  if (current) {
    try {
      const { rows, counted } = await charged();
      // The charge as it stood when this pull request's last review ran.
      const own = rows.findLast((row) => row.pullRequest === target.number);
      const usage = own && roundUsage(own, rows);
      const units = usage?.budget.units ?? newest!.record.binding.assignment.round;
      return {
        ...current,
        units,
        roundsUsed: usage?.used ?? units,
        linkedRounds: usage?.linkedRounds,
        counted,
      };
    } catch {
      // A history that cannot be read lifts no limit: the record's own round still counts.
      const units = newest!.record.binding.assignment.round;
      return { ...current, units, roundsUsed: units };
    }
  }
  const { rows, counted } = await charged();
  const next = await budgetedPlan(repository, config, input, work, rows, { imports, rules });
  const { used, budget, linkedRounds } = roundUsage(work, rows);
  return { ...result, ...next, units: budget.units, roundsUsed: used, linkedRounds, counted };
}

/** The review a call is about, or `null` when the changed files need none. */
interface Chosen {
  readonly target: PullTarget;
  readonly planned: Planned;
  /** Every role that has to review the change, in the order in which they do. */
  readonly roles: readonly string[];
  /** The caller named the role, so nothing is known about the others. */
  readonly isNamed: boolean;
  /** The roles before this one, whose reviews pass. */
  readonly passed: readonly Pick<Chosen, 'target' | 'planned'>[];
}

/** The roles whose review the gate will ask for. One that needs a first review comes after it. */
function demandedRoles(config: EffectiveConfig, changed: readonly string[]): string[] {
  const { familyPolicy } = reviewSettings(config);
  const second = (role: string) =>
    familyPolicy.some((entry) => entry.role === role && entry.policy === 'other-model');
  return deriveRequired({ contract: null, changed, config })
    .assignments.filter(({ qa }) => qa !== 'only')
    .map(({ role }) => role)
    .toSorted((a, b) => Number(second(a)) - Number(second(b)));
}

const passes = ({ plan, newest, config }: Planned) =>
  plan?.status === 'current' && recordAnswer(newest!.record, config).reasons.length === 0;

/** What `--setup` takes to keep a review on: without the QA plan in it, the command turns the plan off. */
const setupWithReview = (config: EffectiveConfig) =>
  fromVersion8(config) && config.qa?.required.length ? 'review-and-qa' : 'review';

/** One role for each call: the first whose review is missing, out of date or asks for changes. */
async function chooseReview(
  host: Host,
  places: Places,
  here: Here,
  options: ParsedOptions,
  request?: Pick<RunRequest, 'override' | 'confinement' | 'words'>,
): Promise<Chosen | null> {
  const { target, pull } = here;
  if ((await resolveCommit(git(target), pull.base)) === null)
    throw new CliRefusal(
      'base_unresolved',
      'This clone does not have the current default branch yet. Run git fetch and start again.',
    );
  const config = await baseConfig(target, pull.base, request?.override, host);
  if (operationSettings(config).mode !== 'single-user')
    throw new CliRefusal(
      'delivery_mode',
      'In team mode name the pull request, the role and the contract with their options.',
    );
  const isNamed = options.value('--role') !== undefined || target.operation === 'role';
  if (!isNamed && reviewSettings(config).required.length === 0) {
    // The command takes a file from version 7 on.
    const first =
      config.schemaVersion < 7 ? 'Set "schemaVersion" to 10 in temrax.config.json. Then ' : '';
    throw new CliRefusal(
      'review_unconfigured',
      `The default branch requires no review. ${first}temrax agents apply --setup ${setupWithReview(config)} --writers ${writerHere(host.environment)} turns it on.`,
    );
  }
  const { base, head } = await reviewPair(target, pull);
  const roles = demandedRoles(config, await changedPaths(git(target), base, head));
  let chosen: Chosen | null = null;
  const passed: Pick<Chosen, 'target' | 'planned'>[] = [];
  const historyCache: HistoryCache = new Map();
  for (const role of isNamed ? [roleOf(options)] : roles) {
    // A profile the caller names is for the review to come.
    if (chosen !== null) passed.push({ ...chosen, target: { ...chosen.target, profile: null } });
    const own = { ...target, role };
    const planned = await planReview(host, places, own, request, historyCache);
    if (planned.pull.head !== pull.head || planned.pull.base !== pull.base)
      throw new CliRefusal('pull_changed', 'The pull request changed. Start again.');
    chosen = { target: own, planned, roles, isNamed, passed };
    if (!passes(planned)) break;
  }
  return chosen;
}

function reviewerHint({ skipped }: Blocked['reason']['detail']): string {
  return Array.isArray(skipped) &&
    skipped.length > 0 &&
    skipped.every((entry) => entry?.cause === 'family_shared')
    ? 'Every model that may review wrote in this change, or one of its family did. Add a reviewer of a provider that did not, on the page Agents of "temrax ui" or with "temrax agents set". It takes effect once it is on the default branch. Only the user decides whether a family may review its own work. If a session under "authors" wrote nothing, name the writers with --author <family>.'
    : 'No model of this role may review the change, because each one, or one of its family, wrote in it. temrax agents shows the models. If a session under "authors" wrote nothing, name the writers with --author <family>.';
}

/** What to do when a job ended before its first call, `null` when only the message can say it. */
function jobCure(
  cause: string,
  provider: string,
  keyName: string | null,
  withWords: boolean,
): string | null {
  const again = `Then run ${reviewRunHint(withWords)} again.`;
  if (cause === 'subscription_not_personal')
    return `If this computer is yours alone, run temrax host mark-personal --subscription ${provider} once. ${again}`;
  if (cause === 'key_missing')
    return keyName === null
      ? `Add an entry for ${provider} under credentials.names in temrax.config.json, then run temrax keys set ${provider} in a terminal of your own. ${again}`
      : `Run temrax keys set ${provider} in a terminal of your own. ${again}`;
  if (cause === 'slot_occupied') return occupiedRetry(withWords);
  return null;
}

/** What to say when the reviewer did not pass the check of its reading; `null` for every other end. */
export async function checkFailure(
  job: Pick<JobRun, 'probes' | 'result'>,
  places: Places,
  allowed: readonly ModelProfile[] = [],
  role: string | null = null,
  setup: 'review' | 'review-and-qa' = 'review',
  days: number = Infinity,
  withWords = false,
) {
  const failed = job.probes.findLast(({ passed }) => !passed);
  if (!failed || job.result.status !== 'blocked' || job.result.cause !== 'probe_failed')
    return null;
  // Only the passes of Codex are remembered.
  const checks =
    failed.channel === 'codex-cli' ? await passedChecks(places.qualifications, Date.now()) : {};
  // One that this project no longer counts is no advice.
  const passed = Object.keys(checks)
    .filter((unit) => checks[unit]!.age <= days)
    .toSorted((a, b) => checks[a]!.age - checks[b]!.age);
  const unit = SUGGESTED[providerOf(failed.provider ?? '')?.family ?? ''];
  const other = allowed.find(({ provider }) => provider !== failed.provider);
  return failedCheck(
    failed,
    { passed, suggested: unit ? `${unit.model}:${unit.effort}` : null, setup },
    other === undefined
      ? null
      : {
          options: `${role === null ? '' : `--role ${role} `}--profile ${other.id}`,
          unit: `${other.model}:${other.effort}`,
        },
    reviewRunHint(withWords),
  );
}

function reviewRunHint(withWords: boolean, action: 'run' | 'authorize' = 'run') {
  return `temrax review ${action}${withWords ? ' --request-file <file>' : ''}`;
}

function unfinished(withWords: boolean) {
  return `The review did not finish, and it used none of the reviews this change may have. Run ${reviewRunHint(withWords)} once more. If it ends the same way, run temrax doctor.`;
}

function occupiedRetry(withWords: boolean) {
  return `Wait for the other job to finish, then run ${reviewRunHint(withWords)} again. If it stays occupied, run temrax doctor.`;
}

/** Whether only the user can get the change another review. */
function isUsedUp({ plan, newest, config, units }: Planned): boolean {
  if (plan?.status !== 'current') return plan?.status === 'blocked';
  return asksForChanges(newest!.record, config) && (units ?? 0) >= reviewSettings(config).rounds;
}

/** How this caller reads the findings, runs the next review and lets an approver allow one. */
interface Ways {
  readonly findings: string;
  readonly run: string;
  readonly authorize: string;
}

const hereWays = (withWords: boolean): Ways => ({
  findings: 'this answer',
  run: `${reviewRunHint(withWords)} again`,
  authorize: reviewRunHint(withWords, 'authorize'),
});

/**
 * The same for a call that names the pull request by options. The commands name it the same way, unless
 * a value cannot be printed for every shell or the call used an app, which cannot authorize.
 */
function namedWays(host: Host, options: ParsedOptions, withWords: boolean): Ways {
  const paths = ['--repository', '--git', '--gh', '--contract'];
  const words: (string | null)[] = [];
  for (const name of [...PLACE_OPTIONS, '--role', '--operation', '--contract']) {
    const value = options.value(name);
    if (value === undefined) continue;
    const word = paths.includes(name) ? printedPath(value, host.platform) : shellWord(value);
    words.push(word === null || Object.hasOwn(APP_OPTIONS, name) ? null : `${name} ${word}`);
  }
  const place = words.includes(null) ? null : words.join(' ');
  const request = withWords ? ' --request-file <file>' : '';
  return {
    findings: 'this answer',
    run:
      place === null
        ? 'temrax review run again with the same options'
        : `temrax review run ${place} again, with its other options`,
    authorize:
      place === null
        ? 'temrax review authorize with the options that name this pull request and role'
        : `temrax review authorize ${place}${request}`,
  };
}

/**
 * What the caller does when the change has used its rounds. The limit is the user's: it protects their
 * money and stops a loop, so an agent gets no way past it that does not start with their yes.
 * `uncorrected`: the last review asks for changes, and nothing has been corrected since.
 */
function moreRounds(config: EffectiveConfig, ways: Ways, uncorrected: boolean): string {
  const { rounds } = reviewSettings(config);
  const listed = mergeGovernanceSettings(config).approvers.length > 0;
  const used = rounds === 1 ? 'the one review' : `all ${rounds} reviews`;
  const approver = `a listed approver allows one more${uncorrected ? ', once the correction is pushed,' : ''} at a terminal with ${ways.authorize}. Or `;
  return `This change has used ${used} that review.rounds allows. Only the user decides on more: the limit protects their money and stops a loop. Stop now, and do not raise the limit or merge such a change unasked. Show the user the findings of the last review ("findingLines" of ${ways.findings}) and ask. If the user agrees: ${listed ? approver : ''}"rounds" under "review" in temrax.config.json goes from ${rounds} to the number the user names, on the default branch, in a pull request of its own. Then merge that branch into this one, ${uncorrected ? 'correct the findings, commit, ' : ''}push and run ${ways.run}.`;
}

// A refusal and a delivery have no round summary of their own.
function withLinkedRounds({ roundsUsed, config, linkedRounds }: Planned, hint: string) {
  if (!linkedRounds?.size || roundsUsed === undefined) return hint;
  return roundSummary(roundsUsed, reviewSettings(config).rounds, false, hint, linkedRounds).hint;
}

/** The findings of the newest review that counted, to show to the user. */
async function lastFindings(target: PullTarget, { newest, counted }: Planned) {
  return findingsOf(target, counted ?? newest);
}

async function findingsOf(target: PullTarget, stored: StoredGovernanceRecord<Kind> | null) {
  if (stored?.record.kind !== 'verdict') return {};
  const { pullRequest } = stored.record.binding;
  const kept = await commonFolder(git(target))
    .then((folder) => localReport(folder, pullRequest, stored.digest))
    .catch(() => null);
  return {
    findings: stored.record.findings,
    ...reportedFindings(stored.record, kept?.replace(/^- /gmu, '') ?? null),
  };
}

/**
 * The next request with the findings of the last round. The router refuses a request with a diff
 * header or secret-like text, and a finding may quote one. It also refuses one that is too long.
 * Such a finding goes along without its text or its place. At worst the reviewer hears how many of
 * each severity there were, in a few words. A request without room even for that stays refused:
 * a reviewer who does not hear of an open blocker could approve it.
 */
function askWithFindings(
  view: ReviewView,
  promptBytes: number,
  found: ReturnType<typeof findingLines>,
  ask: (lines: readonly string[]) => string,
): string {
  type Found = (typeof found)[number];
  const allowed = (text: string) => requestObjection(view, text) === null;
  const whole = ({ line }: Found) => line.replace(/^FINDING:\s*/u, '');
  const withoutPlace = ({ severity }: Found) =>
    `${severity} | (Temrax cannot repeat the place and the text of this finding.)`;
  const withoutText = (finding: Found) => {
    const place = findingPlace(finding.line);
    const named = `${finding.severity} | ${place} | (Temrax cannot repeat the text of this finding. Read this place again.)`;
    return place && allowed(named) ? named : withoutPlace(finding);
  };
  const each = (finding: Found) =>
    allowed(whole(finding)) ? whole(finding) : withoutText(finding);
  // A pattern can match across lines and the length adds up, so the whole request decides.
  for (const words of [each, withoutText]) {
    const text = ask(found.map(words));
    if (Buffer.byteLength(text, 'utf8') <= promptBytes && allowed(text)) return text;
  }
  return ask(
    (['blocker', 'major', 'minor'] as const).flatMap((severity) => {
      const count = found.filter((finding) => finding.severity === severity).length;
      return count ? `${severity} | ${count} in all (Temrax cannot repeat them.)` : [];
    }),
  );
}

/**
 * For `deliver`, which asks for a review: the words for a role whose next one the limit refuses, else
 * `null`. A review that cannot be read is left to `review run`, which says why.
 */
export async function usedRounds(
  host: Host,
  place: Pick<PullTarget, 'repository' | 'git' | 'name' | 'number' | 'adapter'>,
  roles: readonly string[],
): Promise<string | null> {
  const common = commonTarget(host, parseOptions([], REVIEW_STATUS_OPTIONS));
  for (const role of roles) {
    try {
      const planned = await planReview(host, placesOf(host.home), { ...common, ...place, role });
      if (!isUsedUp(planned)) continue;
      const ways = hereWays(!!planned.bound);
      const hint = moreRounds(
        planned.config,
        { ...ways, findings: 'temrax review run, which calls no reviewer now' },
        planned.plan?.status === 'current',
      );
      return withLinkedRounds(planned, hint);
    } catch {
      continue;
    }
  }
  return null;
}

const NOT_REQUIRED = {
  command: 'review',
  exit: EXIT.passed,
  status: 'not_required',
  hint: 'No changed file needs a review. Run temrax deliver.',
} as const;

/**
 * What the caller does after this answer, for a call that read everything from the checkout. `open` is
 * the next role whose review is missing.
 */
function nextStep(
  { target, roles, isNamed }: Chosen,
  answer: DomainAnswer,
  open: string | null = null,
  withWords = false,
): string {
  const others = isNamed ? roles.filter((role) => role !== target.role) : [];
  const unknown =
    others.length === 0
      ? ''
      : ` This says nothing about the other reviews the change needs: ${others.map((role) => `"${role}"`).join(', ')}.`;
  const command = reviewRunHint(withWords);
  if (answer.reasons.includes('changes_required'))
    return `The review asks for changes: correct the findings, commit, push and run ${command} again.${unknown}`;
  if (answer.reasons.length > 0)
    return `The gate does not take this answer (${answer.reasons.join(', ')}). Settle that, then run ${command} again.`;
  if (isNamed && roles.some((role) => role !== target.role))
    return `Run ${command} without --role: it goes on with the next review that is missing, or says that every one is there.`;
  return open === null
    ? 'Every review this change needs is there. Run temrax deliver.'
    : `Run ${command} again for the role "${open}".`;
}

/** Whether the chosen reviewer cannot start yet because a subscription mark or API key is missing. */
function readinessCure(
  host: Host,
  places: Places,
  config: EffectiveConfig,
  profile: ModelProfile | undefined,
  withWords: boolean,
): string | null {
  if (!profile) return null;
  const provider = profile.provider;
  let allowed: readonly string[] = [];
  try {
    allowed = readPersonalHost(personalHostPlace(host))?.subscription ?? [];
  } catch {
    return null;
  }
  const personal = allowed.includes(provider);
  if (config.router.route === 'subscription-only' || provider === 'anthropic') {
    return personal ? null : jobCure('subscription_not_personal', provider, null, withWords);
  }
  // Under api-first, the router refuses `key_missing` without switching to the subscription.
  const keyName = credentialName(config, profile);
  if (keyName === null) return jobCure('key_missing', provider, null, withWords);
  let present = false;
  try {
    const value = cliCredentials({
      environment: host.environment,
      keyFile: places.keyFile,
      names: [keyName],
    }).read(keyName);
    present = value !== undefined && value.trim() !== '';
  } catch {
    return null;
  }
  return present ? null : jobCure('key_missing', provider, keyName, withWords);
}

/** Disclaimer for other demanded roles when the caller explicitly names one role. */
function otherRolesNote({ target, roles, isNamed }: Chosen): string {
  if (!isNamed) return '';
  const others = roles.filter((role) => role !== target.role);
  if (others.length === 0) return '';
  const unknown = others.map((role) => `"${role}"`).join(', ');
  return ` This says nothing about the other reviews the change needs: ${unknown}.`;
}

/** The same before the first review. A role that the caller names says nothing about the others. */
function firstStep(chosen: Chosen): string {
  const command = reviewRunHint(!!chosen.planned.bound);
  if (!chosen.isNamed) return `Run ${command}.`;
  return `Run ${command} --role ${chosen.target.role}.${otherRolesNote(chosen)}`;
}

/** Who is counted as an author, and how that is known. */
const authorship = ({ from, authors, planning = 0 }: Declared) => ({
  from,
  entries: authors.entries,
  ...(planning > 0 ? { planning } : {}),
});

/** The answer when no model may review. A call without options learns what to do. */
export const notAssigned = (reason: Blocked['reason'], known: Declared, isShort = true) => ({
  status: 'blocked',
  reason,
  authors: authorship(known),
  ...(isShort && reason.code === 'no_eligible_profile'
    ? { hint: reviewerHint(reason.detail) }
    : {}),
});

// The answer of a stored record under the base configuration.
function recordAnswer(record: Recorded, config: EffectiveConfig): DomainAnswer {
  const settings = reviewSettings(config);
  return domainAnswer(
    recordReasons(record, settings),
    mergeGovernanceSettings(config).verdict.effectLevel,
  );
}

const answerExit = (answer: DomainAnswer): ExitCode =>
  answer.blocks ? EXIT.domainBlocked : EXIT.passed;

function roundCounts(roundsUsed: number, rounds: number) {
  return { roundsUsed, roundsLeft: Math.max(0, rounds - roundsUsed) };
}

function linkedRoundNote(linked?: ReadonlyMap<number, number>) {
  if (!linked?.size) return '';
  const parts = Array.from(linked, ([pull, count]) => `${count} in pull request #${pull}`);
  return ` (${new Intl.ListFormat('en').format(parts)} for the same change)`;
}

export function roundSummary(
  roundsUsed: number,
  rounds: number,
  changes: boolean,
  step?: string,
  linkedRounds?: ReadonlyMap<number, number>,
) {
  const counts = roundCounts(roundsUsed, rounds);
  const noun = roundsUsed === 1 ? 'round' : 'rounds';
  const summary = `${roundsUsed} review ${noun} used, ${counts.roundsLeft} left${linkedRoundNote(linkedRounds)}.`;
  const last =
    changes && counts.roundsLeft === 1
      ? 'Collect and prove all corrections before the one remaining round, because only the user can allow more rounds after that.'
      : '';
  return { ...counts, hint: [step, summary, last].filter(Boolean).join(' ') };
}

/**
 * Who read which commit, and the verdict. Everything comes from the record, so a fallback shows the
 * model that answered, and an earlier review the commit it read instead of the head of now.
 */
function reviewed(record: Recorded) {
  const { provider, model, effort } = record.profile.used;
  return {
    provider,
    model,
    effort,
    commit: record.binding.head,
    verdict: record.kind === 'verdict' ? record.verdictLine.replace('VERDICT: ', '') : record.state,
  };
}

function recordSummary(digest: string, record: Recorded, config: EffectiveConfig) {
  const settings = reviewSettings(config);
  const standing = readProfileStanding(record.readProfile, settings);
  return {
    record: { kind: record.kind, digest, round: record.binding.assignment.round },
    reviewed: reviewed(record),
    ...(record.kind === 'verdict'
      ? {
          verdictLine: record.verdictLine,
          findings: record.findings,
          outcome: verdictOutcome(record, settings.fixLevels).outcome,
        }
      : { state: record.state }),
    readProfile: record.readProfile,
    standing,
  };
}

function answerSummary(answer: DomainAnswer) {
  return {
    effectLevel: answer.effectLevel,
    reasons: answer.reasons,
    wouldBlock: answer.wouldBlock,
  };
}

// An account mismatch refuses the command. Other adapter failures remain report outcomes.
async function report(
  { vcs, pull, config }: Planned,
  stored: StoredGovernanceRecord<Kind>,
  body: string,
): Promise<{ readonly status: 'reported' | 'repeated' } | { status: 'failed'; reason: string }> {
  try {
    const mode = reviewMode(stored.record, config);
    const receipt = await reportReview(vcs, mode, pull, stored, body);
    return { status: receipt.repeated ? 'repeated' : 'reported' };
  } catch (error) {
    if (error instanceof AdapterRefusal && error.reason === 'account_mismatch')
      throw new CliRefusal(error.reason, 'only the attesting account can report a team review');
    if (error instanceof AdapterRefusal) return { status: 'failed', reason: error.reason };
    throw error;
  }
}

function reportBody(
  digest: string,
  record: Recorded,
  text: string | null,
  answer: DomainAnswer,
  config: EffectiveConfig,
  locale: Locale,
): string {
  const settings = reviewSettings(config);
  const policy =
    settings.familyPolicy.find((entry) => entry.role === record.binding.assignment.role)?.policy ??
    null;
  return renderReport({
    digest,
    record,
    findings: text === null ? null : findingLines(text),
    answer,
    rounds: settings.rounds,
    fixLevels: settings.fixLevels,
    disclosures: recordDisclosures(
      record,
      readProfileStanding(record.readProfile, settings),
      policy,
    ),
    locale,
  });
}

/** The findings of a verdict from its answer or its report, `null` when that does not have them. */
function reportedFindings(record: Recorded, text: string | null) {
  if (record.kind !== 'verdict') return {};
  const found = countFindings(text);
  const matches = (['blocker', 'major', 'minor'] as const).every(
    (severity) => found[severity] === record.findings[severity],
  );
  return { findingLines: text !== null && matches ? findingLines(text) : null };
}

function ineligible(): never {
  throw new CliRefusal(
    'profile_not_eligible',
    'the selected profile must be eligible for this role at the target base',
  );
}

// The assignment binds a set of triples. Neither file order nor duplicate entries
// identify another author. A writer and an author remain distinct.
function sameAuthors(left: readonly DeclaredAuthor[], right: readonly DeclaredAuthor[]): boolean {
  const keys = (entries: readonly DeclaredAuthor[]) =>
    new Set(entries.map(({ kind, family, model }) => JSON.stringify([kind, family, model])));
  const a = keys(left);
  const b = keys(right);
  return a.size === b.size && [...a].every((key) => b.has(key));
}

// Use the same base policy and author validation in a status check, in the
// planning view and in the chosen provider's narrower view.
async function assignmentFor(
  { config, pair, plan, all }: Planned,
  target: PullTarget,
  authors: AuthorDeclaration,
  firstRole: string | null,
) {
  const preloadedVerdicts =
    target.operation === 'review' ? (all as readonly StoredGovernanceRecord<'verdict'>[]) : null;
  const first = await firstReview({ target, firstRole }, config, preloadedVerdicts);
  return ({ diffSha256, view }: { readonly diffSha256: string; readonly view: ReviewView }) => {
    const assignment = assignReview(
      {
        role: target.role,
        base: pair.base,
        candidate: pair.head,
        diff: diffSha256,
        view,
        scope: plan?.status === 'review' ? plan.scope : [],
        authors,
        firstReview: first,
      },
      config,
    );
    if (
      target.profile !== null &&
      assignment.status !== 'assigned' &&
      ['no_eligible_profile', 'role_unassigned'].includes(assignment.reason.code)
    )
      ineligible();
    return assignment;
  };
}

// Check the record before reporting it or returning a current plan. A fallback
// binds the profile that actually produced the answer.
async function checkSelection(
  planned: Planned,
  target: PullTarget,
  authors: AuthorDeclaration | null,
  firstRole: string | null,
): Promise<void> {
  const { config, plan, newest, pair } = planned;
  const record = plan?.status === 'current' ? newest!.record : null;
  if (
    record &&
    ((target.profile !== null && target.profile !== record.profile.used.id) ||
      (authors &&
        ((authors.candidate !== pair.head &&
          (record.kind !== 'verdict' || authors.candidate !== record.binding.head)) ||
          (record.kind !== 'verdict' && !sameAuthors(authors.entries, record.binding.authors)))))
  )
    throw new CliRefusal(
      'record_mismatch',
      'the current record has a different profile or author set',
    );
  if (record?.kind === 'verdict') {
    const records = planned.all
      .map((stored) => stored.record)
      .filter((r): r is Verdict => r.kind === 'verdict');
    authors = { candidate: pair.head, entries: declaredFor(record, records, authors?.entries) };
  }
  if (authors && authors.candidate !== pair.head)
    throw new CliRefusal('authors_unbound', 'the author declaration must name the current head');
  if ((target.profile === null && record?.kind !== 'verdict') || 'cause' in planned.read) return;
  requireReadRole(config, target.role);
  const declaration =
    authors ?? (record && { candidate: pair.head, entries: record.binding.authors });
  if (!declaration) {
    if (
      target.operation === 'review' &&
      !reviewSettings(config).familyPolicy.some((entry) => entry.role === target.role)
    )
      throw new CliRefusal('role_without_policy', 'review assignment refused');
    // Without a declaration a new round can check only the lists of the role.
    if (!target.profile || !listedProfiles(config, target.role).includes(target.profile))
      ineligible();
    return;
  }
  const assign = await assignmentFor(planned, target, declaration, firstRole);
  const assignment = assign(planned.read);
  if (assignment.status !== 'assigned')
    throw new CliRefusal(assignment.reason.code, 'review assignment refused');
  const chosen = jobProfiles(
    assignment.eligible,
    target.profile ?? record?.profile.used.id ?? null,
  )[0]!;
  const used = record?.profile.used;
  if (
    used &&
    (used.provider !== chosen.provider ||
      used.model !== chosen.model ||
      used.family !== chosen.family ||
      used.effort !== chosen.effort)
  )
    throw new CliRefusal('record_mismatch', 'the selected profile has changed since this review');
}

// `status`: the role's records, the newest one's standing and the next round; no job, no write.
async function status(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, REVIEW_STATUS_OPTIONS);
  const place = await readPlace(host, options);
  const named = authorOptions(host, options);
  const places = placesOf(host.home);
  const chosen = await reviewAt(host, places, place, options);
  if (chosen === null) {
    host.write(JSON.stringify({ ...NOT_REQUIRED, subcommand: 'status' }));
    return EXIT.passed;
  }
  const { target, planned, roles } = chosen;
  const { plan, newest, config } = planned;
  const declared = declaredAuthors(named, target, planned);
  const known = isHere(place) ? await authorsHere(host, place, declared, planned) : null;
  if (known !== null) await checkWriters(chosen, known, null);
  const roleMissing =
    known !== null &&
    plan?.status === 'review' &&
    target.operation === 'review' &&
    !reviewSettings(config).familyPolicy.some((entry) => entry.role === target.role);
  if (roleMissing) {
    const { role, operation, number: pullRequest } = target;
    const fields = {
      command: 'review',
      subcommand: 'status',
      role,
      operation,
      pullRequest,
      roles,
    };
    const answer = {
      ...fields,
      exit: EXIT.refused,
      status: 'blocked',
      reason: { code: 'role_without_policy' as const },
      ...(known.open ? {} : { authors: authorship(known) }),
    };
    host.write(JSON.stringify(answer));
    return EXIT.refused;
  }
  if (known === null || plan?.status !== 'current')
    await checkSelection(planned, target, declared?.authors ?? null, null);
  // Where \`run\` would refuse before any call, this says the same.
  let setupCue: string | null = null;
  if (known !== null && plan?.status === 'review' && !('cause' in planned.read)) {
    if (known.open) throw known.open;
    const assign = await assignmentFor(planned, target, known.authors, null);
    const first = assign(planned.read);
    if (first.status !== 'assigned') {
      const { role, operation, number: pullRequest } = target;
      const fields = {
        command: 'review',
        subcommand: 'status',
        role,
        operation,
        pullRequest,
        roles,
      };
      const answer = { ...fields, exit: EXIT.refused, ...notAssigned(first.reason, known) };
      host.write(JSON.stringify(answer));
      return EXIT.refused;
    }
    const profiles = jobProfiles(first.eligible, target.profile);
    setupCue = readinessCure(host, places, config, profiles[0], !!planned.bound);
  }
  const spent = isUsedUp(planned)
    ? moreRounds(
        config,
        isHere(place) ? hereWays(!!planned.bound) : namedWays(host, options, !!planned.bound),
        plan?.status === 'current',
      )
    : null;
  const step =
    spent ??
    (plan === null
      ? null
      : plan.status === 'current'
        ? nextStep(chosen, recordAnswer(newest!.record, config), null, !!planned.bound)
        : setupCue !== null
          ? `${setupCue}${otherRolesNote(chosen)}`
          : firstStep(chosen));
  const exit = planned.cause === null ? EXIT.passed : EXIT.jobBlocked;
  const qa = await qaPlans(host, target, planned);
  const hint = known === null ? spent : step;
  const rounds = reviewSettings(config).rounds;
  const progress =
    target.operation !== 'review' || planned.roundsUsed === undefined
      ? // A role names no counts of its own, only what another pull request used of its limit.
        spent === null
        ? {}
        : { hint: withLinkedRounds(planned, spent) }
      : plan?.status === 'current' || planned.linkedRounds?.size
        ? roundSummary(
            planned.roundsUsed,
            rounds,
            plan?.status === 'current' && asksForChanges(newest!.record, config),
            hint ?? undefined,
            planned.linkedRounds,
          )
        : roundCounts(planned.roundsUsed, rounds);
  host.write(
    JSON.stringify({
      command: 'review',
      subcommand: 'status',
      exit,
      role: target.role,
      operation: target.operation,
      pullRequest: target.number,
      base: planned.pull.base,
      head: planned.pull.head,
      reviewBase: planned.pair.base,
      ...(qa.length ? { qa: qa.map(({ role, status }) => ({ role, status })) } : {}),
      records: planned.records.map((stored) => ({
        round: stored.record.binding.assignment.round,
        digest: stored.digest,
      })),
      ...(planned.newest === null
        ? {}
        : recordSummary(planned.newest.digest, planned.newest.record, planned.config)),
      plan: planned.plan,
      ...(planned.cause === null ? {} : { cause: planned.cause }),
      ...(known === null ? {} : { roles, authors: authorship(known) }),
      ...(spent === null ? {} : await lastFindings(target, planned)),
      ...(hint === null ? {} : { hint }),
      ...progress,
    }),
  );
  return exit;
}

const isHere = (place: Here | PullTarget): place is Here => 'branch' in place;

/** The review that the options or the checkout name. */
async function reviewAt(
  host: Host,
  places: Places,
  place: Here | PullTarget,
  options: ParsedOptions,
  request?: Pick<RunRequest, 'override' | 'confinement' | 'words'>,
): Promise<Chosen | null> {
  if (isHere(place)) return chooseReview(host, places, place, options, request);
  const planned = await planReview(host, places, place, request);
  return { target: place, planned, roles: [place.role], isNamed: true, passed: [] };
}

interface Declared {
  readonly from: 'file' | 'option' | 'sessions';
  readonly authors: AuthorDeclaration;
  /** Sessions of the change that only planned. */
  readonly planning?: number;
  /** What the marks leave open. A new review starts only without it. */
  readonly open?: CliRefusal | null;
}

/** What the caller says about the authors, checked before anything is read. */
function authorOptions(host: Host, options: ParsedOptions) {
  const file = options.value('--authors');
  const named = options.values('--author');
  if (file !== undefined && named.length > 0)
    throw new CliRefusal('invalid_option', 'give the authors with --author or with --authors');
  return { file: file === undefined ? null : hostPath(host, file, '--authors'), named };
}

/** The authors the caller declares, or `null` when it names none. */
function declaredAuthors(
  { file, named }: ReturnType<typeof authorOptions>,
  { role }: PullTarget,
  { config, pull }: Planned,
): Declared | null {
  if (file !== null) return { from: 'file', authors: parseAuthors(utf8File(file)) };
  if (named.length === 0) return null;
  const isSingleFamily = reviewSettings(config).familyMode === 'single-family';
  const entries = namedAuthors(named, config, { role, isSingleFamily });
  return { from: 'option', authors: { candidate: pull.head, entries } };
}

interface RunRequest {
  readonly authors: ReturnType<typeof authorOptions>;
  /** `null`: the text of the pull request is the order. */
  readonly prompt: string | null;
  readonly words: ReturnType<typeof reviewWords> | null;
  /** `null`: only the private folder keeps the result. */
  readonly resultFile: string | null;
  readonly answerFile: string | null;
  readonly probeRecordFile: string | null;
  readonly firstRole: string | null;
  readonly locale: Locale;
  readonly confinement: ReadConfinement | null;
  readonly override: string | undefined;
  readonly callerProvider: string | null;
}

function runRequest(host: Host, options: ParsedOptions, repository: string): RunRequest {
  const file = options.value('--request-file');
  const words =
    file === undefined ? null : reviewWords(hostPath(host, file, '--request-file'), repository);
  const result = options.value('--result');
  const resultFile = result === undefined ? null : hostPath(host, result, '--result');
  const answer = options.value('--answer');
  const answerFile = answer === undefined ? null : hostPath(host, answer, '--answer');
  const probeRecord = options.value('--probe-record');
  const probeRecordFile =
    probeRecord === undefined ? null : hostPath(host, probeRecord, '--probe-record');
  if (resultFile === null && probeRecordFile !== null)
    throw new CliRefusal('missing_option', 'option --probe-record needs --result');
  checkOutputFiles(host, [resultFile, answerFile, probeRecordFile]);
  const promptFile = options.value('--prompt-file');
  const prompt =
    promptFile === undefined ? null : utf8File(hostPath(host, promptFile, '--prompt-file'));
  if (promptFile !== undefined && prompt === null)
    throw new CliRefusal('prompt_unreadable', 'the prompt file is not readable UTF-8 text');
  const route = options.value('--route');
  if (route !== undefined && !(ROUTES as readonly string[]).includes(route))
    throw new CliRefusal('invalid_option', `option --route takes one of ${ROUTES.join(', ')}`);
  const confinement =
    options.value('--read-confinement') === undefined
      ? null
      : choice(options, '--read-confinement', READ_CONFINEMENTS, 'strict');
  const caller = options.value('--caller-provider');
  if (caller !== undefined && !PROVIDER.test(caller))
    throw new CliRefusal('invalid_option', 'option --caller-provider takes a provider name');
  const firstRole = options.value('--first-role');
  return {
    authors: authorOptions(host, options),
    words,
    prompt,
    resultFile,
    answerFile,
    probeRecordFile,
    firstRole: firstRole === undefined ? null : identifier(firstRole, '--first-role'),
    locale: choice(options, '--locale', LOCALES, 'en'),
    confinement,
    override: overrideText(
      route as Route | undefined,
      confinement === 'non-strict' ? null : confinement,
    ),
    callerProvider: caller ?? null,
  };
}

// The per-run layer, as in `route`: only the router's route and read confinement.
function overrideText(
  route: Route | undefined,
  confinement: ReadConfinement | null,
): string | undefined {
  if (route === undefined && confinement === null) return undefined;
  return JSON.stringify({
    schemaVersion: confinement === null ? 1 : 4,
    router: {
      ...(route === undefined ? {} : { route }),
      ...(confinement === null ? {} : { readConfinement: confinement }),
    },
  });
}

// The first review an `other-model` role differs from: the newest verdict of `--first-role`, or of
// the one `other-family` role with a verdict on the pull request.
async function firstReview(
  request: Pick<RunRequest, 'firstRole'> & { readonly target: PullTarget },
  config: EffectiveConfig,
  preloadedVerdicts: readonly StoredGovernanceRecord<'verdict'>[] | null = null,
): Promise<{ family: string; model: string } | null> {
  const settings = reviewSettings(config);
  const policy = settings.familyPolicy.find((entry) => entry.role === request.target.role)?.policy;
  if (policy !== 'other-model') return null;
  let verdicts: readonly StoredGovernanceRecord<'verdict'>[];
  if (preloadedVerdicts !== null) {
    verdicts = preloadedVerdicts;
  } else {
    const read = await readVerdicts(gitGovernanceStore(git(request.target), 'verdict'), {
      repository: request.target.name,
      pullRequest: request.target.number,
    });
    if (read.status !== 'read')
      throw new CliRefusal(
        'store_refused',
        read.reason.detail['refusal'] === 'unsupported_version'
          ? NEWER_RECORD
          : `the record store was refused: ${read.reason.code}`,
      );
    verdicts = read.verdicts;
  }
  const firstFamily = new Set(
    settings.familyPolicy.filter((entry) => entry.policy === 'other-family').map((e) => e.role),
  );
  const roles = new Set(
    verdicts
      .map((stored) => stored.record.binding.assignment.role)
      .filter((role) =>
        request.firstRole === null ? firstFamily.has(role) : role === request.firstRole,
      ),
  );
  if (roles.size > 1)
    throw new CliRefusal(
      'first_review_ambiguous',
      'several first-review roles have a verdict; name one with --first-role',
    );
  const [role] = roles;
  const newest = verdicts.filter((stored) => stored.record.binding.assignment.role === role).at(-1);
  if (newest && operationSettings(config).mode === 'team' && reviewAccount(newest.record) === null)
    throw new CliRefusal('account_missing', 'the first review has no team attestation');
  return newest === undefined
    ? null
    : { family: newest.record.profile.used.family, model: newest.record.profile.used.model };
}

// A selection runs alone. The default may fall back within one provider.
export function jobProfiles(
  eligible: readonly { readonly profile: ModelProfile }[],
  selected: string | null,
): ModelProfile[] {
  if (selected !== null) {
    const chosen = eligible.find((entry) => entry.profile.id === selected);
    if (!chosen) ineligible();
    return [chosen.profile];
  }
  const [first, ...rest] = eligible.map((entry) => entry.profile);
  if (first === undefined) return [];
  const fallback = rest.find((profile) => profile.provider === first.provider);
  return fallback === undefined ? [first] : [first, fallback];
}

// The result and the answer; it answers the result's text, which the job record's digest names.
/** Only the text we show is filtered. The job keeps its original verdict and counts. */
function reviewOutput(text: string | null, words: RunRequest['words']) {
  if (!words || text === null) return text;
  const lines = new Set(words.text.split('\n').map((line) => line.trim()));
  let output = text;
  for (const line of [...lines].sort((a, b) => b.length - a.length)) {
    if (Array.from(line).length >= 20) output = output.replaceAll(line, "[the user's own words]");
  }
  return output;
}

function writeEvidence(
  request: RunRequest,
  result: Result,
  text: string | null,
): { readonly resultText: string; readonly answerWritten: boolean } {
  const resultText =
    request.resultFile === null
      ? textOfResult(result)
      : writeResultFile(request.resultFile, result);
  if (request.answerFile === null || text === null) return { resultText, answerWritten: false };
  writeFileSync(request.answerFile, text, { flag: 'wx' });
  return { resultText, answerWritten: true };
}

// The job record of a job that ran, written as `route` writes it: to `--probe-record` when given,
// else beside the result. It comes after the result and answer files and before the record store; a
// record that cannot be written changes neither the store nor the exit. A round without a job (a
// current record, a blocked plan or assignment, a plan that could not be made) writes none.
async function writeProbeRecord(
  host: Host,
  target: PullTarget,
  request: RunRequest,
  job: JobRun,
  resultText: string,
  readConfinement: ReadConfinement,
) {
  return writeJobRecordOf(
    await keeperFor(host, target, target.name),
    job.result.job,
    request.resultFile,
    resultText,
    request.probeRecordFile,
    job,
    readConfinement,
  );
}

// QA reads the base tree, including unchanged files outside the review's own view.
function qaRelease(config: EffectiveConfig, provider: string | undefined) {
  if (!provider) return null;
  const choice = releaseFor(providerDataOf(config.security), provider, 'review');
  if (!choice.released || !choice.release.sides.includes('base')) return null;
  const rules = releaseRules({
    exclude: [...config.security.exclude, ...(choice.release.exclude ?? [])],
    secretPatterns: config.security.secretPatterns,
  });
  return rules.excluded;
}

async function qaPlans(host: Host, target: PullTarget, planned: Planned) {
  const { config, fork, pull } = planned;
  if (target.operation !== 'review' || !fromVersion8(config) || !config.qa?.required.length)
    return [];
  const repo = git(target);
  const changed = planned.authored ?? (await changedPaths(repo, fork, pull.head));
  const roles = deriveRequired({ contract: null, changed, config }).assignments.filter(
    (item) => item.qa,
  );
  if (!roles.length) return [];
  const order = await orderReader(
    host,
    target.adapter,
    target.name,
    planned.vcs,
    repo,
  )(target.number).catch(() => null);
  const stored = await readRoleResults(gitGovernanceStore(repo, 'role-result'), {
    repository: target.name,
    pullRequest: target.number,
  });
  const results =
    order && stored.status === 'read'
      ? await qaResults(repo, pull, config, order, stored.results)
      : [];
  return roles.map(({ role }) => {
    const records = results.filter((item) => item.record.binding.assignment.role === role);
    const current = records.find((item) => item.validity.status !== 'stale');
    if (!order || stored.status !== 'read') return { role, status: 'unknown' };
    if (!current) return { role, status: records.length ? 'stale' : 'missing' };
    if (operationSettings(config).mode === 'team' && reviewAccount(current.record) === null)
      return { role, status: 'binding_mismatch' };
    if (current.validity.status !== 'effective') return { role, status: 'unknown' };
    if (!current.standing.counts) return { role, status: 'non_strict_review' };
    if (current.record.state !== 'finished') return { role, status: current.record.state };
    return { role, status: 'effective', current };
  });
}

async function withQa(
  host: Host,
  target: PullTarget,
  planned: Planned,
  prompt: string,
  provider: string | undefined,
) {
  const requiredPlans = await qaPlans(host, target, planned);
  const plans: PlacedPlan[] = [];
  if (!requiredPlans.length) return { text: prompt, plans };
  const parts = [
    prompt,
    'An obligation of the QA plan without a check that fails when the obligation breaks is a major finding.',
    'A test that deviates from the QA plan is a finding.',
  ];
  const missing = 'No current QA plan.';
  const excluded = qaRelease(planned.config, provider);
  for (const { role, current } of requiredPlans) {
    const body =
      current && excluded !== null && !current.record.binding.view.paths.some(excluded)
        ? await localReport(await commonFolder(git(target)), target.number, current.digest).catch(
            () => null,
          )
        : null;
    parts.push(planHeading(role));
    const plan = body && sha256(body) === current?.record.binding.diff ? body : null;
    parts.push(plan ?? missing);
    plans.push({ role, body: plan });
  }
  return { text: parts.join('\n\n'), plans };
}

function gitFound(host: Host, options: ParsedOptions): boolean {
  try {
    gitExecutable(host, options);
    return true;
  } catch {
    return false;
  }
}

/** The client the reviewer needs, from where its installer puts it, unless the caller names one. */
function withClient(
  host: Host,
  target: PullTarget,
  config: EffectiveConfig,
  settings: ClientSettings,
  profiles: readonly ModelProfile[],
): ClientSettings {
  const providers = new Set(profiles.map(({ provider }) => provider));
  const program = providers.has('anthropic')
    ? 'claude'
    : providers.has('openai')
      ? 'codex'
      : providers.has('google')
        ? 'agy'
        : null;
  if (program === null || settings[program] !== undefined || settings.launcher === 'wsl')
    return settings;
  const found = findClient(host, target.repository, program);
  if (found !== null) return { ...settings, [program]: found };
  // With a key an OpenAI and a Google model answer over the API. Claude always runs in its client.
  if (program !== 'claude' && config.router.route !== 'subscription-only') return settings;
  throw missingClient(host, program, true);
}

/**
 * The authors for a call from a checkout: those the caller names, else those the marks and records on
 * this computer show, and with either those of the earlier verdicts on this pull request. What stays
 * open is returned beside them: a review that is there already needs no answer to it, but whoever is
 * known to have written counts against it.
 */
async function authorsHere(
  host: Host,
  { branch, target, pull }: Here,
  given: Declared | null,
  { all, config }: Planned,
): Promise<Declared> {
  let known = given;
  if (known === null) {
    const change = { repo: git(target), name: target.name, number: target.number, branch, ...pull };
    const { entries, planning, open } = await changeAuthors(host, change, config);
    known = { from: 'sessions', authors: { candidate: pull.head, entries }, planning, open };
  }
  const { candidate, entries } = known.authors;
  const has = ({ family, model }: DeclaredAuthor) =>
    entries.some((own) => own.family === family && own.model === model);
  const earlier = all
    .flatMap(({ record }) => (record.kind === 'verdict' ? record.binding.authors : []))
    .filter((author) => !has(author));
  return { ...known, authors: { candidate, entries: [...entries, ...earlier] } };
}

// The gate judges a stored review by the authors stored with it. Whoever wrote since then shows here.
async function checkStored(
  { target, planned }: Pick<Chosen, 'target' | 'planned'>,
  authors: AuthorDeclaration,
  firstRole: string | null,
): Promise<void> {
  try {
    await checkSelection(planned, target, authors, firstRole);
  } catch (error) {
    const codes = ['no_eligible_profile', 'profile_not_eligible'];
    if (!(error instanceof CliRefusal) || !codes.includes(error.code)) throw error;
    const { family } = planned.newest!.record.profile.used;
    throw new CliRefusal(
      'profile_not_eligible',
      `The review of the role "${target.role}" came from the family ${family}, which also wrote in this change. If it wrote nothing, name the writers with --author <family>. If it did, the change needs a review by another family: ${reviewRunHint(!!planned.bound)} starts it after the next commit to the reviewed files.`,
    );
  }
}

/**
 * The first role behind the one just reviewed that the next call would not pass over, `null` when none
 * is left. One that cannot be read counts as open: the next call says why.
 */
async function openRole(
  host: Host,
  places: Places,
  here: Here,
  { target, roles }: Chosen,
  request: RunRequest,
  authors: AuthorDeclaration,
): Promise<string | null> {
  const historyCache: HistoryCache = new Map();
  for (const role of roles.slice(roles.indexOf(target.role) + 1)) {
    const own = { ...here.target, role, profile: null };
    try {
      const planned = await planReview(host, places, own, request, historyCache);
      if (!passes(planned)) return role;
      await checkStored({ target: own, planned }, authors, request.firstRole);
    } catch {
      return role;
    }
  }
  return null;
}

/** Checks every stored review that passes, the one of this call included, against who wrote. */
async function checkWriters(
  chosen: Chosen,
  { authors, open = null }: Declared,
  firstRole: string | null,
): Promise<void> {
  const { plan, newest } = chosen.planned;
  // The authors of a role result have to be the same ones, which an open question cannot show.
  const counts = open === null || newest?.record.kind === 'verdict';
  for (const review of [
    ...chosen.passed,
    ...(plan?.status === 'current' && counts ? [chosen] : []),
  ])
    await checkStored(review, authors, firstRole);
}

async function readOrder(host: Host, { gh, githubHost, target }: Here): Promise<string> {
  const runner = host.github?.(gh) ?? ghCommand({ program: gh });
  const order = await githubOrder(runner, target.name, target.number, githubHost);
  if (order === null)
    throw new CliRefusal('order_unreadable', 'Cannot read the text of the pull request.');
  return order;
}

// One refusal names every missing option, so a caller does not learn them one attempt at a time.
// Some are required only by what else was given: `--gh` without a GitHub App, an app's two options,
// and the four of the WSL launcher on the host that has it.
function requireRunOptions(host: Host, options: ParsedOptions): void {
  const given = (name: string): boolean => options.value(name) !== undefined;
  const appOptions = Object.keys(APP_OPTIONS);
  const app = appOptions.some(given);
  const wsl =
    host.platform === 'win32' && (options.value('--launcher') === 'wsl' || WSL_OPTIONS.some(given));
  const missing = [
    ...RUN_REQUIRED.filter((name) => name !== '--authors' || !options.values('--author').length),
    ...(options.value('--vcs') === 'github' && !app ? ['--gh'] : []),
    ...(app ? appOptions : []),
    ...(wsl ? WSL_OPTIONS : []),
  ].filter((name) => !given(name));
  if (missing.length === 0) return;
  // A lone missing `--git` keeps its own refusal, which names the places looked at.
  if (!given('--git') && !gitFound(host, options)) missing.push('--git');
  throw new CliRefusal(
    'missing_option',
    `required options are missing: ${missing.join(', ')}; see temrax review run --help`,
  );
}

// `run`: the planned round of the role; a current record answers without a job.
async function run(argv: readonly string[], host: Host, delivered?: Here): Promise<ExitCode> {
  const options = parseOptions(argv, REVIEW_RUN_OPTIONS);
  const named = PLACE_OPTIONS.some((name) => options.value(name) !== undefined);
  if (named) requireRunOptions(host, options);
  const place = delivered ?? (await readPlace(host, options));
  const here = isHere(place) ? place : null;
  const request = runRequest(
    host,
    options,
    isHere(place) ? place.target.repository : place.repository,
  );
  const settings = clientSettings(host, options);
  const places = placesOf(host.home);
  if (place.operation === 'role' && request.prompt === null)
    throw new CliRefusal('missing_option', 'option --prompt-file is required for --operation role');
  const chosen = await reviewAt(host, places, place, options, request);
  if (chosen === null) {
    host.write(JSON.stringify({ ...NOT_REQUIRED, subcommand: 'run' }));
    return EXIT.passed;
  }
  const { target, planned, roles } = chosen;
  const { vcs, pull, pair, config, plan, read } = planned;
  const review = reviewSettings(config);
  const effect = mergeGovernanceSettings(config).verdict.effectLevel;
  const base = {
    command: 'review',
    subcommand: 'run',
    role: target.role,
    operation: target.operation,
    pullRequest: target.number,
    ...(here === null ? {} : { roles }),
  };
  const spent = (uncorrected: boolean) =>
    moreRounds(
      config,
      here === null ? namedWays(host, options, !!request.words) : hereWays(!!request.words),
      uncorrected,
    );
  const exhaustedHint = () => withLinkedRounds(planned, spent(false));
  const next = (answer: DomainAnswer, open: string | null = null) => {
    const hint = here === null ? '' : nextStep(chosen, answer, open, !!request.words);
    const advice =
      planned.bound && !request.words && !planned.reviewedWords
        ? "This review did not read the user's own words, so the delivery cannot be called Verified. Put them into a file outside the project and add --request-file <file>."
        : '';
    return [hint, advice].filter(Boolean).join(' ');
  };
  const progress = (answer: DomainAnswer, hint: string) => {
    if (target.operation !== 'review') return hint ? { hint } : {};
    const used = plan?.status === 'current' ? planned.roundsUsed! : planned.units!;
    return roundSummary(
      used,
      review.rounds,
      answer.reasons.includes('changes_required'),
      hint,
      planned.linkedRounds,
    );
  };
  const head: ResultHead = {
    job: randomUUID(),
    operation: target.operation,
    route: config.router.route,
  };
  const out = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(JSON.stringify({ ...base, exit, ...fields }));
    return exit;
  };
  if (plan === null || 'cause' in read) {
    const result = refusedResult(head, null, planned.cause ?? 'git_read_failed');
    writeEvidence(request, result, null);
    const cause = result.status === 'blocked' ? result.cause : null;
    const message = 'cause' in read ? (read.message ?? null) : null;
    return out(EXIT.jobBlocked, {
      status: 'job_blocked',
      cause,
      ...(message === null ? {} : { message }),
      ...(cause === 'slot_occupied' && (here !== null || request.words !== null)
        ? { hint: occupiedRetry(!!request.words) }
        : {}),
      result: request.resultFile,
    });
  }
  if (plan.status === 'blocked') {
    const answer = domainAnswer([plan.reason.code as DomainBlockCode], effect);
    return out(answerExit(answer), {
      status: 'blocked',
      reason: plan.reason,
      ...answerSummary(answer),
      ...(await lastFindings(target, planned)),
      hint: exhaustedHint(),
    });
  }
  const given = declaredAuthors(request.authors, target, planned);
  const known = here === null ? given! : await authorsHere(host, here, given, planned);
  if (here !== null) await checkWriters(chosen, known, request.firstRole);
  const { authors, open = null } = known;
  if (plan.status === 'current') {
    if (here === null) await checkSelection(planned, target, given!.authors, request.firstRole);
    // No job: the effective record answers, and is reported from the record alone.
    const stored = planned.newest!;
    const answer = recordAnswer(stored.record, config);
    const body = reportBody(stored.digest, stored.record, null, answer, config, request.locale);
    const reported = await report(planned, stored, body);
    const kept = await localReport(
      await commonFolder(git(target)),
      target.number,
      stored.digest,
    ).catch(() => null);
    return out(reported.status === 'failed' ? EXIT.jobBlocked : answerExit(answer), {
      status: 'current',
      ...recordSummary(stored.digest, stored.record, config),
      // The report puts every line of the answer into a list item of its own, the worst first.
      ...reportedFindings(stored.record, kept?.replace(/^- /gmu, '') ?? null),
      ...answerSummary(answer),
      report: reported,
      ...(here === null ? {} : { authors: authorship(known) }),
      ...(isUsedUp(planned)
        ? { ...(await lastFindings(target, planned)), ...progress(answer, spent(true)) }
        : progress(answer, next(answer))),
    });
  }

  if (
    here !== null &&
    target.operation === 'review' &&
    !reviewSettings(config).familyPolicy.some((entry) => entry.role === target.role)
  )
    return out(EXIT.refused, {
      status: 'blocked',
      reason: { code: 'role_without_policy' },
      ...(open === null ? { authors: authorship(known) } : {}),
    });
  if (open !== null) throw open;
  const refused = (reason: Blocked['reason']) =>
    out(EXIT.refused, notAssigned(reason, known, here !== null));
  const assign = await assignmentFor(planned, target, authors, request.firstRole);
  const first = assign(read);
  if (first.status !== 'assigned') return refused(first.reason);
  // The job sends what its provider may receive: where that provider's release narrows the global
  // rules (a side, or exclusions of its own), the view is read again under it, and the assignment
  // is made again on it, so the assignment, the job and the verdict hold one view. Eligibility does
  // not depend on the view; were the provider another, dispatch would refuse the view as unbound.
  const provider = jobProfiles(first.eligible, target.profile)[0]?.provider ?? null;
  const jobRead =
    rulesDigest(jobSecurity(config, provider)) === rulesDigest(config.security)
      ? read
      : await readJobView(
          host,
          places,
          {
            repository: target.repository,
            base: pair.base,
            candidate: pair.head,
            git: target.git,
            authored: planned.authored,
          },
          config,
          Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
          provider,
        );
  if ('cause' in jobRead)
    return out(EXIT.jobBlocked, {
      status: 'job_blocked',
      cause: jobRead.cause,
      ...(jobRead.message ? { message: jobRead.message } : {}),
      ...(jobRead.cause === 'slot_occupied' && (here !== null || request.words !== null)
        ? { hint: occupiedRetry(!!request.words) }
        : {}),
      round: plan.round,
    });
  const assigned = jobRead === read ? first : assign(jobRead);
  if (assigned.status !== 'assigned') return refused(assigned.reason);

  const eligible = jobProfiles(assigned.eligible, target.profile);
  const profiles = planned.exception?.grant ? eligible.slice(0, 1) : eligible;
  const usual = clientsFor(host, target.repository, settings);
  const client = here === null ? usual : withClient(host, target, config, usual, profiles);
  const order = request.prompt === null ? await readOrder(host, here!) : null;
  const task = reviewPrompt(
    order ?? '',
    planned.reading?.criteria,
    request.words?.text ?? null,
    request.prompt ?? undefined,
  );
  const facts = reviewFacts(jobRead.view, config, await verifyEnforcing(), planned.authored);
  let brief = task + '\n\n' + factsBlock(facts);
  if (planned.authored !== null) {
    brief +=
      '\n\nThe head is unchanged. Read the PR edits on top of the current base. ' +
      'Other differences are changes on the base branch. PR paths in this view (JSON)\n' +
      JSON.stringify(facts.changes.map(({ path }) => path));
  }
  const withPlans = await withQa(host, target, planned, brief, profiles[0]?.provider);
  // Only a review has findings. What was kept of the last round goes along, so that it can be checked;
  // the findings of an approval need no cure. The last round is the one the delta starts from, never
  // a newer review of another pull request that shares a file.
  const follows = target.operation === 'review' && plan.round > 1;
  const last = planned.newest;
  const before: { readonly findingLines?: ReturnType<typeof findingLines> | null } =
    follows && last && asksForChanges(last.record, config) ? await findingsOf(target, last) : {};
  const ask = (found?: readonly string[]) =>
    scopedPrompt(
      scopedPrompt(withPlans.text, scopeBlock(target.role, plan, review.rounds, found)),
      target.operation === 'review' ? ANSWER_FORMAT : STATE_FORMAT,
    );
  const prompt = follows
    ? askWithFindings(
        jobRead.view,
        routerLimits(config.router).limits.promptBytes,
        before.findingLines ?? [],
        ask,
      )
    : ask();
  const bound = bindJobRequest(head, jobRead, {
    operation: target.operation,
    prompt,
    required: assigned.required,
  });
  if (
    bound.bound &&
    planned.exception?.grant &&
    !(await recordPermission(git(target), planned.exception.grant, 'claim'))
  ) {
    const answer = domainAnswer(['rounds_exhausted'], effect);
    return out(answerExit(answer), {
      status: 'blocked',
      reason: planned.exception.reason,
      ...answerSummary(answer),
      ...(await lastFindings(target, planned)),
      hint: exhaustedHint(),
    });
  }
  const job = await runBoundJob(host, places, client, config, {
    head,
    operation: target.operation,
    commits: {
      repository: target.repository,
      base: pair.base,
      candidate: pair.head,
      git: target.git,
    },
    profiles,
    prompt,
    bound,
    callerProvider: request.callerProvider,
    configDir: null,
    personalHost: readPersonalHost(personalHostPlace(host)),
  });
  const outputText = reviewOutput(job.text, request.words);
  const { resultText, answerWritten } = writeEvidence(request, job.result, outputText);
  const probeRecord = await writeProbeRecord(
    host,
    target,
    request,
    job,
    resultText,
    codexJobSettings(config, host.home, places, client).confinement.kind,
  );
  // The job's files, and its deny paths that did not exist, by role: the output line is the only
  // place for them when no probe record is asked for.
  const warnings = [...(job.job?.warnings ?? []), ...probeRecord.warnings];
  const files = {
    authors: authorship(known),
    result: request.resultFile,
    answer: answerWritten ? request.answerFile : null,
    probeRecord: probeRecord.file,
    deny: job.deny,
    ...(warnings.length ? { warnings } : {}),
  };
  // Who names a reviewer wants this one. A vendor that gets nothing of the project cannot review it.
  const mayReceive = ({ provider }: ModelProfile) =>
    releaseFor(providerDataOf(config.security), provider, target.operation).released;
  const allowed =
    target.profile === null
      ? assigned.eligible.map(({ profile }) => profile).filter(mayReceive)
      : [];
  const isNamed = options.value('--role') !== undefined;
  const role = isNamed ? target.role : null;
  const setup = setupWithReview(config);
  const check = await checkFailure(
    job,
    places,
    allowed,
    role,
    setup,
    checkDays(config),
    !!request.words,
  );
  if (job.result.status === 'blocked' || job.job === null || bound.bound === undefined) {
    const cause = job.result.status === 'blocked' ? job.result.cause : null;
    const cure =
      cause === null
        ? null
        : here === null
          ? cause === 'slot_occupied' && request.words !== null
            ? occupiedRetry(true)
            : null
          : jobCure(
              cause,
              profiles[0]!.provider,
              credentialName(config, profiles[0]!),
              !!request.words,
            );
    return out(EXIT.jobBlocked, {
      status: 'job_blocked',
      cause,
      // The router's message for a job it refused before any call, such as the missing key; for
      // a request it refused to bind, where the refused text stands (never the text).
      ...(job.message !== null
        ? { message: job.message, ...(cure === null ? {} : { hint: cure }) }
        : job.result.status === 'blocked' && job.result.cause === 'request_refused'
          ? {
              message: (() => {
                if (
                  request.words &&
                  reviewRefusal(jobRead.view, prompt, request.words.text, [])?.startsWith(
                    'The prompt file ',
                  )
                )
                  return 'The request file holds text the review cannot send. Remove it from that file.';
                const source = request.prompt ?? order!.replace(/^/gmu, '> ');
                const diagnosed = reviewRefusal(jobRead.view, prompt, source, withPlans.plans);
                if (diagnosed === null) return undefined;
                return request.prompt === null && diagnosed.startsWith('The prompt file ')
                  ? diagnosed
                      .replace(/^The prompt file /u, 'The pull request text ')
                      .replace(
                        /, (?:line \d+|several lines together)\. Remove it from that file\.$/u,
                        '. Remove it from the pull request text.',
                      )
                  : diagnosed;
              })(),
            }
          : check !== null
            ? { message: check.message, ...(here === null ? {} : { hint: check.hint }) }
            : here === null
              ? {}
              : { hint: cure ?? unfinished(!!request.words) }),
      round: plan.round,
      ...files,
    });
  }

  const input = {
    vcs,
    assigned,
    request: bound.bound.binding,
    job: job.job,
    chain: { requested: profiles[0]!.id, switches: job.job.switches },
    readProfile: job.readProfile,
    repository: target.name,
    pullRequest: target.number,
    round: plan.round,
    content: reviewContent(
      jobRead.view,
      config,
      target.role,
      target.contract,
      planned.authored,
      planned.bound,
    ),
  };
  const written =
    target.operation === 'review'
      ? await writeVerdict(gitGovernanceStore(git(target), 'verdict'), input, config)
      : await writeRoleResult(
          gitGovernanceStore(git(target), 'role-result'),
          { ...input, operation: target.operation },
          config,
        );
  if (written.status !== 'written')
    return out(EXIT.jobBlocked, {
      status: 'refused',
      reason: written.reason,
      round: plan.round,
      ...files,
    });

  const record: Recorded = written.record;
  const answer = recordAnswer(record, config);
  const body = reportBody(written.digest, record, outputText, answer, config, request.locale);
  const reported = await report(planned, written, body);
  const noteFailed =
    request.words && !rememberWords(host, places, written.digest, request.words.digest);
  // This review is stored already, and nothing about another role takes it back.
  const other =
    here === null || chosen.isNamed || answer.reasons.length > 0
      ? null
      : await openRole(host, places, here, chosen, request, authors);
  return out(reported.status === 'failed' ? EXIT.jobBlocked : answerExit(answer), {
    status: 'written',
    repeated: written.repeated,
    ...recordSummary(written.digest, record, config),
    ...reportedFindings(record, outputText),
    ...answerSummary(answer),
    report: reported,
    ...files,
    // This review may have been the last one: then its findings go to the user, not into a correction.
    ...progress(
      answer,
      answer.reasons.includes('changes_required') && planned.units! >= review.rounds
        ? spent(true)
        : next(answer, other),
    ),
    ...(noteFailed && {
      message: 'The local request note could not be saved, so the next run may need a new review.',
    }),
  });
}

const VENDORS: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
};

/** The checkout and pull request that `deliver` is about. */
export interface DeliveredPull {
  readonly repository: string;
  readonly git: string;
  readonly name: string;
  readonly number: number;
  readonly gh: string;
  readonly githubHost: string;
  readonly branch: string;
  readonly base: string;
  readonly head: string;
  /** The user's words, where `deliver` was given them for its review. */
  readonly requestFile?: string | undefined;
}

/**
 * The role whose review `deliver` may start now, with what it says before. `null` wherever starting
 * would spend money of its own, need the user's word or end without a review.
 */
async function dueReview(host: Host, here: Here, argv: readonly string[]) {
  const options = parseOptions(argv, REVIEW_RUN_OPTIONS);
  const request = runRequest(host, options, here.target.repository);
  const places = placesOf(host.home);
  const chosen = await reviewAt(host, places, here, options, request);
  if (chosen === null) return null;
  const { target, planned } = chosen;
  const { config, plan, read } = planned;
  // A paid call is the owner's word, and so are the words of the user that a review reads.
  const needsQa = fromVersion8(config) && !!config.qa?.required.length;
  if (config.router.route !== 'subscription-only' || needsQa) return null;
  if (plan?.status !== 'review' || 'cause' in read) return null;
  if (!reviewSettings(config).familyPolicy.some((entry) => entry.role === target.role)) return null;
  const known = await authorsHere(host, here, null, planned);
  if (known.open) return null;
  await checkWriters(chosen, known, null);
  const assigned = (await assignmentFor(planned, target, known.authors, null))(read);
  if (assigned.status !== 'assigned') return null;
  const profile = jobProfiles(assigned.eligible, target.profile)[0];
  if (!profile) return null;
  const { provider, model, effort } = profile;
  if (!releaseFor(providerDataOf(config.security), provider, 'review').released) return null;
  if (readinessCure(host, places, config, profile, !!request.words) !== null) return null;
  // Throws where the client of this provider is not installed.
  withClient(host, target, config, clientSettings(host, options), [profile]);
  // Where the change names results, a review without the user's words leaves them unverified.
  if (planned.bound && !request.words) return { role: target.role, announcement: null };
  return {
    role: target.role,
    announcement: `Starting the review of the role "${target.role}": ${model} at effort ${effort} reads the change on your ${VENDORS[provider] ?? provider} subscription, with no API charge. It can take several minutes.`,
  };
}

/**
 * For `deliver` (V1.502): runs the reviews that this change still needs, one after another, each as
 * `review run` does with all its checks. It judges nothing: the gate reads what was stored.
 */
export async function startDueReviews(
  host: Host,
  pull: DeliveredPull,
  say: (line: string) => void,
): Promise<Record<string, unknown>[]> {
  const { repository, git, name, number, gh, githubHost, branch, base, head, requestFile } = pull;
  const argv = requestFile === undefined ? [] : ['--request-file', requestFile];
  const options = parseOptions(argv, REVIEW_RUN_OPTIONS);
  const adapter = { vcs: 'github', gh } as const;
  const target = { ...commonTarget(host, options), repository, git, name, number, adapter };
  const here: Here = {
    branch,
    gh,
    githubHost,
    operation: 'review',
    target,
    pull: { base, head },
  };
  const done: Record<string, unknown>[] = [];
  const started = new Set<string>();
  try {
    for (;;) {
      const due = await dueReview(host, here, argv);
      if (due === null || started.has(due.role)) return done;
      if (due.announcement === null) {
        const message =
          'temrax deliver --request-file <file> starts this review itself. Put the words of the user, word for word, into that file outside the project.';
        return [...done, { role: due.role, status: 'not_started', message }];
      }
      started.add(due.role);
      say(due.announcement);
      let line = '{}';
      const exit = await run(argv, { ...host, write: (answer) => (line = answer) }, here);
      const answer = JSON.parse(line) as Record<string, unknown>;
      const { role, status, reason, cause, message, hint, findingLines } = answer;
      done.push({ role, status, reason, cause, message, hint, findingLines });
      if (exit !== EXIT.passed) return done;
    }
  } catch (error) {
    // Without a review the gate stops as it does, and what stood in the way is said with it.
    if (!(error instanceof CliRefusal)) throw error;
    return [...done, { status: 'not_started', reason: error.code, message: error.message }];
  }
}

// A permission names this exact refused delta. This command can never dispatch a job.
async function authorize(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, { ...REVIEW_STATUS_OPTIONS, '--request-file': 'value' });
  const terminal = host.terminal?.();
  if (!terminal)
    throw new CliRefusal('terminal_required', 'review authorize requires an interactive terminal');
  const place = await readPlace(host, options);
  if (!isHere(place) && 'appId' in place.adapter)
    throw new CliRefusal('invalid_option', 'an app cannot authorize a review');
  const request =
    options.value('--request-file') === undefined
      ? undefined
      : runRequest(host, options, isHere(place) ? place.target.repository : place.repository);
  const chosen = await reviewAt(host, placesOf(host.home), place, options, request);
  if (chosen === null) {
    host.write(JSON.stringify({ ...NOT_REQUIRED, subcommand: 'authorize' }));
    return EXIT.passed;
  }
  const { target, planned } = chosen;
  const { exception, plan, config, vcs } = planned;
  const out = (exit: ExitCode, fields: Record<string, unknown>) => {
    host.write(
      JSON.stringify({
        command: 'review',
        subcommand: 'authorize',
        pullRequest: target.number,
        exit,
        ...fields,
      }),
    );
    return exit;
  };
  if (!exception || exception.grant || plan?.status !== 'blocked')
    return out(EXIT.domainBlocked, {
      status: 'blocked',
      reason: {
        code:
          plan?.status === 'blocked' || exception
            ? 'rounds_exhausted'
            : 'authorization_unavailable',
      },
    });
  const consent = await confirmGrant(
    terminal,
    vcs,
    config,
    exception.permission,
    target.number,
    exception.delta,
    host.now ?? (() => new Date()),
  );
  if (typeof consent === 'string')
    return out(EXIT.domainBlocked, { status: 'blocked', reason: { code: consent } });
  const digest = await recordPermission(git(target), consent, 'authorize');
  if (!digest) return out(EXIT.domainBlocked, { status: 'blocked', reason: plan.reason });
  return out(EXIT.passed, { status: 'authorized', digest });
}

/** `temrax review status|run|authorize`. */
export async function reviewCommand(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'authorize') return authorize(rest, host);
  if (subcommand === 'status') return status(rest, host);
  if (subcommand === 'run') return run(rest, host);
  throw new CliRefusal(
    'invalid_option',
    'temrax review needs one of three words: run starts the review, status shows where it stands, authorize allows one more. Most often it is temrax review run.',
  );
}
