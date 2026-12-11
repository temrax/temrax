// `temrax review`: the review on one seat (REQ-CORE-005, REQ-PROD-002). `status` reads the role's
// records on a pull request and plans its next round; `run` reviews the round, writes the bound
// record, reports it through the VCS adapter and answers under the verdict's effect level.
// `docs/design/review-command.md` is the note.
import { fromVersion5 } from '@temrax/core/config';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import {
  ConfigRefusal,
  loadConfig,
  mergeGovernanceSettings,
  reviewSettings,
} from '@temrax/core/config';
import type { EffectiveConfig, ReadConfinement } from '@temrax/core/config';
import type { StoredGovernanceRecord } from '@temrax/core/governance-store';
import { AdapterRefusal } from '@temrax/core/vcs';
import type { PullRequest, Vcs } from '@temrax/core/vcs';
import type { ReviewView } from '@temrax/router';
import { rulesDigest } from '@temrax/router';
import {
  assignReview,
  domainAnswer,
  planRound,
  readProfileStanding,
  readRoleResults,
  readVerdicts,
  recordDisclosures,
  recordReasons,
  releasedPaths,
  renderReport,
  scopeBlock,
  scopedPrompt,
  verdictOutcome,
  verdictValidity,
  writeRoleResult,
  writeVerdict,
} from '@temrax/review';
import type { DomainAnswer, DomainBlockCode, Locale, RoundPlan } from '@temrax/review';
import {
  findingLines,
  readPersonalHost,
  refusedResult,
  ROUTES,
  routerLimits,
  writeResultFile,
} from '@temrax/router';
import type { ModelProfile, ResultHead, Route } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { changedPaths, gitGovernanceStore, mergeBase } from '@temrax/verify';
import type { GitRepository } from '@temrax/verify';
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
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import { readPull as readAdapterPull, VCS_OPTIONS, vcsChoice } from './pull-vcs.ts';
import type { VcsChoice } from './pull-vcs.ts';
import {
  identifier,
  parseAuthors,
  pullRequestNumber,
  repositoryName,
  utf8File,
} from './review-input.ts';
import { checkOutputFiles, writeJobRecordOf } from './route.ts';
import { CLIENT_OPTIONS, clientSettings, gitExecutable, hostPath } from './settings.ts';

const PULL_OPTIONS = {
  '--git': 'value',
  '--repository': 'value',
  '--pull-request': 'value',
  '--repository-name': 'value',
  '--role': 'value',
  '--operation': 'value',
  ...VCS_OPTIONS,
} as const;

export const REVIEW_STATUS_OPTIONS = PULL_OPTIONS;

export const REVIEW_RUN_OPTIONS = {
  ...CLIENT_OPTIONS,
  ...PULL_OPTIONS,
  '--authors': 'value',
  '--prompt-file': 'value',
  '--result': 'value',
  '--answer': 'value',
  '--probe-record': 'value',
  '--first-role': 'value',
  '--locale': 'value',
  '--route': 'value',
  '--read-confinement': 'value',
  '--caller-provider': 'value',
} as const;

const OPERATIONS = ['review', 'role', 'qa'] as const;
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
  readonly repository: string;
  readonly git: string;
  readonly name: string;
  readonly number: number;
  readonly role: string;
  readonly operation: 'review' | 'role';
  readonly adapter: VcsChoice;
}

function pullTarget(host: Host, options: ParsedOptions): PullTarget {
  const operation = choice(options, '--operation', OPERATIONS, 'review');
  if (operation === 'qa')
    throw new CliRefusal(
      'qa_not_available',
      'the qa writing job is not available through the CLI in this phase',
    );
  return {
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    git: gitExecutable(host, options),
    name: repositoryName(requiredValue(options, '--repository-name')),
    number: pullRequestNumber(requiredValue(options, '--pull-request')),
    role: identifier(requiredValue(options, '--role'), '--role'),
    operation,
    adapter: vcsChoice(host, options),
  };
}

const kindOf = (target: PullTarget): Kind =>
  target.operation === 'review' ? 'verdict' : 'role-result';

// The pull request as the adapter holds it now.
function readPull(host: Host, target: PullTarget): Promise<{ vcs: Vcs; pull: PullRequest }> {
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
 * The pair a round reviews. With the local adapter it is the request's base and head. With
 * GitHub's it is the merge base of the platform's base tip and the head, and the head: exactly
 * what the pull request introduces, since the platform's queue does not need branches that contain
 * the tip. Validity is still judged against the base tip, as the gate judges it.
 */
async function reviewPair(target: PullTarget, pull: PullRequest): Promise<Pair> {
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

/**
 * A pair whose base lies behind the base tip, where the base branch changed a path of the pair's
 * view since: every record of that pair is stale at the gate (`base_moved_in_view`), so no round
 * runs. The base branch is merged into the pull request first.
 */
async function refuseMovedBase(
  target: PullTarget,
  pull: PullRequest,
  pair: Pair,
  view: ReviewView,
): Promise<void> {
  if (pair.base === pull.base) return;
  let changed: string[];
  try {
    changed = await changedPaths(git(target), pair.base, pull.base);
  } catch {
    throw new CliRefusal('git_failed', 'the changes of the base branch could not be read');
  }
  const viewed = new Set(releasedPaths(view));
  if (changed.some((path) => viewed.has(path)))
    throw new CliRefusal(
      'base_moved_in_view',
      'the base branch changed a path of this review since the merge base; merge it first',
    );
}

// The configuration of the base commit only, as the assignment reads it; a per-run layer may set
// only the router fields `route` and `readConfinement`.
async function baseConfig(
  target: PullTarget,
  base: string,
  override: string | undefined,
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
        `the configuration was refused: ${error.code}${error.layer ? ` (${error.layer})` : ''}`,
      );
    throw error;
  }
  if (!fromVersion5(config))
    throw new CliRefusal('review_unconfigured', 'the base configuration has no review section');
  return config;
}

const git = (target: PullTarget): GitRepository => ({
  repository: target.repository,
  git: target.git,
});

// The role's records on the pull request, in round order; a store that cannot be read refuses.
async function roleRecords(target: PullTarget): Promise<StoredGovernanceRecord<Kind>[]> {
  const pullRequest = { repository: target.name, pullRequest: target.number };
  const read =
    kindOf(target) === 'verdict'
      ? await readVerdicts(gitGovernanceStore(git(target), 'verdict'), pullRequest)
      : await readRoleResults(gitGovernanceStore(git(target), 'role-result'), pullRequest);
  if (read.status !== 'read')
    throw new CliRefusal('store_refused', `the record store was refused: ${read.reason.code}`);
  const records: readonly StoredGovernanceRecord<Kind>[] =
    'verdicts' in read ? read.verdicts : read.results;
  return records.filter((stored) => stored.record.binding.assignment.role === target.role);
}

/**
 * The validity of a stored record for the pull request now (REQ-REVIEW-006), judged as the gate
 * judges it: against the request's base and head. `current` is the view of `pair`.
 */
async function validityOf(
  host: Host,
  places: Places,
  target: PullTarget,
  config: EffectiveConfig,
  record: Recorded,
  pull: PullRequest,
  current: { readonly pair: Pair; readonly read: JobView },
  deadline: number,
) {
  const { binding } = record;
  // The view of the record's own pair, built again under today's release rules of the provider that
  // gave it; the current read is the global rules' view, so it stands in only where they are equal.
  const provider = record.profile.used.provider;
  const own =
    binding.base === current.pair.base &&
    binding.head === current.pair.head &&
    rulesDigest(jobSecurity(config, provider)) === rulesDigest(config.security)
      ? current.read
      : await readJobView(
          host,
          places,
          {
            repository: target.repository,
            base: binding.base,
            candidate: binding.head,
            git: target.git,
          },
          config,
          deadline,
          provider,
        );
  if ('cause' in own) return { cause: own.cause } as const;
  try {
    const [baseChanges, headChanges] = await Promise.all([
      changedPaths(git(target), binding.base, pull.base),
      changedPaths(git(target), binding.head, pull.head),
    ]);
    return verdictValidity(record, {
      head: pull.head,
      base: pull.base,
      view: { sha256: own.view.sha256, paths: releasedPaths(own.view) },
      baseChanges,
      headChanges,
    });
  } catch {
    return { cause: 'git_read_failed' } as const;
  }
}

interface Planned {
  readonly vcs: Vcs;
  readonly pull: PullRequest;
  /** The pair the round reviews; see `reviewPair`. */
  readonly pair: Pair;
  readonly config: EffectiveConfig;
  readonly records: readonly StoredGovernanceRecord<Kind>[];
  readonly newest: StoredGovernanceRecord<Kind> | null;
  readonly read: JobView;
  readonly plan: RoundPlan | null;
  /** Why the plan could not be made: a Git read of a view or of the changes failed. */
  readonly cause: string | null;
}

// Everything both subcommands read before any job: the pull request, the base configuration, the
// role's records, the pair and its view now, and the round plan.
async function planReview(
  host: Host,
  places: Places,
  target: PullTarget,
  override: string | undefined,
): Promise<Planned> {
  const { vcs, pull } = await readPull(host, target);
  const config = await baseConfig(target, pull.base, override);
  const records = await roleRecords(target);
  const newest = records.reduce<StoredGovernanceRecord<Kind> | null>(
    (latest, stored) =>
      latest === null ||
      stored.record.binding.assignment.round > latest.record.binding.assignment.round
        ? stored
        : latest,
    null,
  );
  const pair = await reviewPair(target, pull);
  const deadline = Date.now() + routerLimits(config.router).limits.jobTimeoutMs;
  const read = await readJobView(
    host,
    places,
    { repository: target.repository, base: pair.base, candidate: pair.head, git: target.git },
    config,
    deadline,
  );
  const planned = { vcs, pull, pair, config, records, newest, read };
  if ('cause' in read) return { ...planned, plan: null, cause: read.cause };
  await refuseMovedBase(target, pull, pair, read.view);
  const settings = reviewSettings(config);
  let validity = null;
  if (newest !== null) {
    validity = await validityOf(
      host,
      places,
      target,
      config,
      newest.record,
      pull,
      { pair, read },
      deadline,
    );
    if ('cause' in validity) return { ...planned, plan: null, cause: validity.cause };
  }
  const plan = planRound({
    newest:
      newest === null || validity === null
        ? null
        : { round: newest.record.binding.assignment.round, digest: newest.digest, validity },
    view: read.view,
    rounds: settings.rounds,
    shortCheck: settings.shortCheck,
  });
  return { ...planned, plan, cause: null };
}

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

function recordSummary(digest: string, record: Recorded, config: EffectiveConfig) {
  const settings = reviewSettings(config);
  const standing = readProfileStanding(record.readProfile, settings);
  return {
    record: { kind: record.kind, digest, round: record.binding.assignment.round },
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

// The report of a record through the adapter; a refusal is named, never thrown.
async function report(
  vcs: Vcs,
  pull: PullRequest,
  digest: string,
  body: string,
): Promise<{ readonly status: 'reported' | 'repeated' } | { status: 'failed'; reason: string }> {
  try {
    const receipt = await vcs.report(pull.id, { head: pull.head, record: digest, body });
    return { status: receipt.repeated ? 'repeated' : 'reported' };
  } catch (error) {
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

// `status`: the role's records, the newest one's standing and the next round; no job, no write.
async function status(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, REVIEW_STATUS_OPTIONS);
  const target = pullTarget(host, options);
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const planned = await planReview(host, places, target, undefined);
  const exit = planned.cause === null ? EXIT.passed : EXIT.jobBlocked;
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
      // The base of the pair the round reviews: the base itself, or with GitHub's adapter the
      // merge base of the base tip and the head.
      reviewBase: planned.pair.base,
      records: planned.records.map((stored) => ({
        round: stored.record.binding.assignment.round,
        digest: stored.digest,
      })),
      ...(planned.newest === null
        ? {}
        : recordSummary(planned.newest.digest, planned.newest.record, planned.config)),
      plan: planned.plan,
      ...(planned.cause === null ? {} : { cause: planned.cause }),
    }),
  );
  return exit;
}

interface RunRequest {
  readonly target: PullTarget;
  readonly authorsFile: string;
  readonly prompt: string;
  readonly resultFile: string;
  readonly answerFile: string | null;
  readonly probeRecordFile: string | null;
  readonly firstRole: string | null;
  readonly locale: Locale;
  readonly override: string | undefined;
  readonly callerProvider: string | null;
}

function runRequest(host: Host, options: ParsedOptions): RunRequest {
  const target = pullTarget(host, options);
  const resultFile = hostPath(host, requiredValue(options, '--result'), '--result');
  const answer = options.value('--answer');
  const answerFile = answer === undefined ? null : hostPath(host, answer, '--answer');
  const probeRecord = options.value('--probe-record');
  const probeRecordFile =
    probeRecord === undefined ? null : hostPath(host, probeRecord, '--probe-record');
  checkOutputFiles(host, [resultFile, answerFile, probeRecordFile]);
  const prompt = utf8File(hostPath(host, requiredValue(options, '--prompt-file'), '--prompt-file'));
  if (prompt === null)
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
    target,
    authorsFile: hostPath(host, requiredValue(options, '--authors'), '--authors'),
    prompt,
    resultFile,
    answerFile,
    probeRecordFile,
    firstRole: firstRole === undefined ? null : identifier(firstRole, '--first-role'),
    locale: choice(options, '--locale', LOCALES, 'en'),
    override: overrideText(route as Route | undefined, confinement),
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
  request: RunRequest,
  config: EffectiveConfig,
): Promise<{ family: string; model: string } | null> {
  const settings = reviewSettings(config);
  const policy = settings.familyPolicy.find((entry) => entry.role === request.target.role)?.policy;
  if (policy !== 'other-model') return null;
  const read = await readVerdicts(gitGovernanceStore(git(request.target), 'verdict'), {
    repository: request.target.name,
    pullRequest: request.target.number,
  });
  if (read.status !== 'read')
    throw new CliRefusal('store_refused', `the record store was refused: ${read.reason.code}`);
  const firstFamily = new Set(
    settings.familyPolicy.filter((entry) => entry.policy === 'other-family').map((e) => e.role),
  );
  const roles = new Set(
    read.verdicts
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
  const newest = read.verdicts
    .filter((stored) => stored.record.binding.assignment.role === role)
    .at(-1);
  return newest === undefined
    ? null
    : { family: newest.record.profile.used.family, model: newest.record.profile.used.model };
}

// The role list's profiles the router may run: the first eligible profile and, at most, the next
// eligible one of the same provider as its fallback.
function jobProfiles(eligible: readonly { readonly profile: ModelProfile }[]): ModelProfile[] {
  const [first, ...rest] = eligible.map((entry) => entry.profile);
  if (first === undefined) return [];
  const fallback = rest.find((profile) => profile.provider === first.provider);
  return fallback === undefined ? [first] : [first, fallback];
}

// The result and the answer; it answers the result's text, which the job record's digest names.
function writeEvidence(
  request: RunRequest,
  result: Result,
  text: string | null,
): { readonly resultText: string; readonly answerWritten: boolean } {
  const resultText = writeResultFile(request.resultFile, result);
  if (request.answerFile === null || text === null) return { resultText, answerWritten: false };
  writeFileSync(request.answerFile, text, { flag: 'wx' });
  return { resultText, answerWritten: true };
}

// The job record of a job that ran, written as `route` writes it: to `--probe-record` when given,
// else beside the result. It comes after the result and answer files and before the record store; a
// record that cannot be written changes neither the store nor the exit. A round without a job (a
// current record, a blocked plan or assignment, a plan that could not be made) writes none.
function writeProbeRecord(
  request: RunRequest,
  job: JobRun,
  resultText: string,
  readConfinement: ReadConfinement,
): string | null {
  return writeJobRecordOf(
    job.result.job,
    request.resultFile,
    resultText,
    request.probeRecordFile,
    job,
    readConfinement,
  ).file;
}

// `run`: the planned round of the role; a current record answers without a job.
async function run(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, REVIEW_RUN_OPTIONS);
  const request = runRequest(host, options);
  const settings = clientSettings(host, options);
  const { target } = request;
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  mkdirSync(places.checkouts, { recursive: true });
  const planned = await planReview(host, places, target, request.override);
  const { vcs, pull, pair, config, plan, read } = planned;
  const review = reviewSettings(config);
  const effect = mergeGovernanceSettings(config).verdict.effectLevel;
  const base = {
    command: 'review',
    subcommand: 'run',
    role: target.role,
    operation: target.operation,
    pullRequest: target.number,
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
    return out(EXIT.jobBlocked, {
      status: 'job_blocked',
      cause: result.status === 'blocked' ? result.cause : null,
      result: request.resultFile,
    });
  }
  if (plan.status === 'blocked') {
    const answer = domainAnswer([plan.reason.code as DomainBlockCode], effect);
    return out(answerExit(answer), {
      status: 'blocked',
      reason: plan.reason,
      ...answerSummary(answer),
    });
  }
  if (plan.status === 'current') {
    // No job: the effective record answers, and is reported from the record alone.
    const stored = planned.newest!;
    const answer = recordAnswer(stored.record, config);
    const body = reportBody(stored.digest, stored.record, null, answer, config, request.locale);
    const reported = await report(vcs, pull, stored.digest, body);
    return out(reported.status === 'failed' ? EXIT.jobBlocked : answerExit(answer), {
      status: 'current',
      ...recordSummary(stored.digest, stored.record, config),
      ...answerSummary(answer),
      report: reported,
    });
  }

  const authors = parseAuthors(utf8File(request.authorsFile));
  const firstReviewRecord = await firstReview(request, config);
  const assign = (view: { readonly diffSha256: string; readonly view: ReviewView }) =>
    assignReview(
      {
        role: target.role,
        base: pair.base,
        candidate: pair.head,
        diff: view.diffSha256,
        view: view.view,
        scope: plan.scope,
        authors,
        firstReview: firstReviewRecord,
      },
      config,
    );
  const first = assign(read);
  if (first.status !== 'assigned')
    return out(EXIT.refused, { status: 'blocked', reason: first.reason });
  // The job sends what its provider may receive: where that provider's release narrows the global
  // rules (a side, or exclusions of its own), the view is read again under it, and the assignment
  // is made again on it, so the assignment, the job and the verdict hold one view. Eligibility does
  // not depend on the view; were the provider another, dispatch would refuse the view as unbound.
  const provider = jobProfiles(first.eligible)[0]?.provider ?? null;
  const jobRead =
    rulesDigest(jobSecurity(config, provider)) === rulesDigest(config.security)
      ? read
      : await readJobView(
          host,
          places,
          { repository: target.repository, base: pair.base, candidate: pair.head, git: target.git },
          config,
          Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
          provider,
        );
  if ('cause' in jobRead)
    return out(EXIT.jobBlocked, { status: 'job_blocked', cause: jobRead.cause, round: plan.round });
  const assigned = jobRead === read ? first : assign(jobRead);
  if (assigned.status !== 'assigned')
    return out(EXIT.refused, { status: 'blocked', reason: assigned.reason });

  const profiles = jobProfiles(assigned.eligible);
  const prompt = scopedPrompt(request.prompt, scopeBlock(target.role, plan, review.rounds));
  const bound = bindJobRequest(head, jobRead, {
    operation: target.operation,
    prompt,
    required: assigned.required,
  });
  const job = await runBoundJob(host, places, settings, config, {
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
  const { resultText, answerWritten } = writeEvidence(request, job.result, job.text);
  const probeRecord = writeProbeRecord(
    request,
    job,
    resultText,
    codexJobSettings(config, host.home, places, settings).confinement.kind,
  );
  // The job's files, and its deny paths that did not exist, by role: the output line is the only
  // place for them when no probe record is asked for.
  const files = {
    result: request.resultFile,
    answer: answerWritten ? request.answerFile : null,
    probeRecord,
    deny: job.deny,
  };
  if (job.result.status === 'blocked' || job.job === null || bound.bound === undefined)
    return out(EXIT.jobBlocked, {
      status: 'job_blocked',
      cause: job.result.status === 'blocked' ? job.result.cause : null,
      // The router's message for a job it refused before any call, such as the missing key.
      ...(job.message === null ? {} : { message: job.message }),
      round: plan.round,
      ...files,
    });

  const input = {
    assigned,
    request: bound.bound.binding,
    job: job.job,
    chain: { requested: profiles[0]!.id, switches: job.job.switches },
    readProfile: job.readProfile,
    repository: target.name,
    pullRequest: target.number,
    round: plan.round,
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
  const body = reportBody(written.digest, record, job.text, answer, config, request.locale);
  const reported = await report(vcs, pull, written.digest, body);
  return out(reported.status === 'failed' ? EXIT.jobBlocked : answerExit(answer), {
    status: 'written',
    repeated: written.repeated,
    ...recordSummary(written.digest, record, config),
    ...answerSummary(answer),
    report: reported,
    ...files,
  });
}

/** `temrax review status|run`. */
export async function reviewCommand(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'status') return status(rest, host);
  if (subcommand === 'run') return run(rest, host);
  throw new CliRefusal('invalid_option', 'review takes the subcommand status or run');
}
