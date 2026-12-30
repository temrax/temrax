import { orderReader } from './qa-order.ts';
import { temraxCommand } from './cli-name.ts';
// `temrax gate`: the merge path (REQ-GATE-001, -009, -017, REQ-CORE-005), and
// `temrax gate accept`, the only way an acceptance is made (REQ-GATE-004, -005): interactive, at a
// terminal, by an approver. The pull request comes from the VCS adapter (the
// local one, or GitHub's with records and reports kept locally), every rule from the base
// configuration in Git, every record from its store's reader. Merging happens only in
// the merge step; no option of either command skips a check (REQ-GATE-007).
// `docs/design/gate-command.md` and `docs/design/vcs-github.md` are the notes.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  AdapterRefusal,
  teamMergePath,
  type HandOver,
  type PullRequest,
  type RevisionPair,
  type Vcs,
  type WithMergeLock,
} from '@temrax/core/vcs';
import {
  judgeGate,
  judgePreliminary,
  preliminaryAnswer,
  queueGateStage,
  snapshotRefs,
  surfaceImages,
  writeAcceptance,
} from '@temrax/gate';
import type {
  GateAnswer,
  GateInput,
  PreliminaryAnswer,
  PreliminaryJudged,
  PreliminaryRefusal,
} from '@temrax/gate';
import {
  fromVersion10,
  operationSettings,
  ownerMerges,
  type EffectiveConfig,
} from '@temrax/core/config';
import type { ContractHead } from '@temrax/schema/verify';
import {
  addCheckout,
  githubTarget,
  LocalGitFailure,
  mergeCommit,
  PlatformUnavailable,
  removeCheckout,
} from '@temrax/vcs-github';
import {
  gitGovernanceStore,
  isAncestor,
  checkSubmodules,
  isWorkingTreeClean,
  localEvidenceStore,
  pathsOutsideScope,
  recordDigest,
  repositoryHead,
  refTips,
  resolveCommit,
  readCommandChange,
  treeOf,
  VerifyRefusal,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { readRoleResults } from '@temrax/review';
import {
  allowsMerge,
  runMergeStep,
  runSerializedStep,
  type MergeRun,
  type MergeStep,
} from './gate-merge.ts';
import {
  roleResultTipOf,
  type ImageBinding,
  type ImageDeliveryBlocked,
  type ImageDeliveryDecision,
  type ImageDeliveryPassed,
} from './commands/image-delivery.ts';
import { gateQueueRun } from './gate-queue-run.ts';
import { gateQueuePlan } from './gate-queue-plan.ts';
import { gateRecords } from './gate-records.ts';
import { pairViews } from './gate-views.ts';
import { cures, untrackedCure } from './cures.ts';
import type { Host, Terminal } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { printedPath } from './printed-path.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { ownCheckout } from './checkout-owner.ts';
import { forgetMaker, newCheckout } from './gate-checkouts.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import {
  APP_OPTIONS,
  commonFolder,
  readPull as readAdapterPull,
  VCS_OPTIONS,
  pullVcsChoice,
} from './pull-vcs.ts';
import type { PullVcsChoice } from './pull-vcs.ts';
import { checkCi, ciChoice, type CiChoice } from './ci.ts';
import {
  parseAuthors,
  utf8File,
  pullRequestNumber,
  repositoryName,
  partialHistoryHint,
} from './review-input.ts';
import { gitCure, isGitFailure, mergeRefused } from './git-version.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { shellWord } from './shell-word.ts';
import { stackAdapterProgram } from './stacks.ts';
import { readContract, verifyMerge } from './verify.ts';
import { journalFolder } from './verify-marker.ts';
import {
  checkedBase,
  installedAdapter,
  type OwnedPlaces,
  PlanStopped,
  readBase,
  knownEnvironment,
} from './verify-plan.ts';

const PULL_OPTIONS = {
  '--repository': 'value',
  '--repository-name': 'value',
  '--pull-request': 'value',
  '--contract': 'value',
  '--git': 'value',
  ...VCS_OPTIONS,
} as const;

export { VCS_ADAPTERS } from './pull-vcs.ts';

/** The options of `temrax gate`. None of them answers for a check. */
export const GATE_OPTIONS = {
  ...PULL_OPTIONS,
  '--authors': 'value',
  '--green': 'value',
  '--checkout': 'value',
} as const;

/**
 * The options of `temrax gate --preliminary` (row M7.7a): the pull request's, without a green record
 * or a checkout, so `--green` and `--checkout` are refused as unknown options.
 */
export const GATE_PRELIMINARY_OPTIONS = {
  ...PULL_OPTIONS,
  ...APP_OPTIONS,
  '--preliminary': 'flag',
  '--authors': 'value',
} as const;

/** The options of `temrax gate accept`: no account, no answer; the approver types at a terminal. */
export const GATE_ACCEPT_OPTIONS = {
  ...PULL_OPTIONS,
  ...APP_OPTIONS,
  '--surface': 'list',
} as const;

const DIGEST = /^[0-9a-f]{64}$/u;
const SURFACE = /^[a-z][a-z0-9_-]{0,63}$/u;

/** In single-user mode the typed account is the acceptance. */
export const ACCEPT_QUESTION =
  'Type your approver account to accept these surfaces at this head, or press Enter to cancel: ';

/** The delivery the command is about: the pull request, where it lives, and its contract. */
interface Delivery {
  readonly authors: ReturnType<typeof parseAuthors> | undefined;
  /**
   * The repository of the records: with the local adapter its bare repository (pull requests,
   * objects and every store), with GitHub's a local repository of the platform's (objects, every
   * store and the reports).
   */
  readonly repository: GitRepository;
  readonly name: string;
  readonly number: number;
  readonly contract: ContractHead;
  /** The record digest of the contract head: the delivery's contract. */
  readonly digest: string;
  readonly adapter: PullVcsChoice;
  readonly ci: CiChoice;
}

interface GateDelivery extends Delivery {
  readonly qaOrder: ReturnType<typeof orderReader>;
}

function deliveryOf(host: Host, options: ParsedOptions): Delivery {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const name = repositoryName(requiredValue(options, '--repository-name'));
  const number = pullRequestNumber(requiredValue(options, '--pull-request'));
  const adapter = pullVcsChoice(host, options);
  const ci = ciChoice(options);
  const path = options.value('--contract');
  const contract =
    path === undefined ? repositoryHead() : readContract(hostPath(host, path, '--contract'));
  return {
    authors:
      options.value('--authors') === undefined
        ? undefined
        : parseAuthors(utf8File(hostPath(host, requiredValue(options, '--authors'), '--authors'))),
    repository: { repository, git: gitExecutable(host, options) },
    name,
    number,
    contract,
    digest: recordDigest(contract),
    adapter,
    ci,
  };
}

// The pull request as the adapter holds it now.
function readPull(host: Host, delivery: Delivery, main?: string) {
  return readAdapterPull(
    host,
    delivery.adapter,
    delivery.repository,
    delivery.name,
    delivery.number,
    main,
  );
}

/** A stop of the base checks as a refusal of the command line. */
function stopped(error: unknown, { git }: GitRepository): never {
  if (error instanceof PlanStopped)
    throw new CliRefusal(error.stop, `the base was refused: ${error.stop}`);
  if (error instanceof VerifyRefusal)
    throw new CliRefusal(
      'git_failed',
      `the repository could not be read: ${isGitFailure(error) ? gitCure(git) : error.code}`,
    );
  throw error;
}

const unusable = (message: string) => new CliRefusal('checkout_unusable', message);

/**
 * The checkout the recheck reads: a worktree of the repository, so it shares its refs and the
 * journal of its runs, and the base configuration read there as every recheck reads it.
 */
async function recheckBase(
  checkout: GitRepository,
  delivery: Delivery,
  base: string,
): Promise<BaseConfiguration> {
  let same: boolean;
  try {
    same = (await commonFolder(checkout)) === (await commonFolder(delivery.repository));
  } catch {
    throw unusable('the checkout or the repository cannot be read');
  }
  if (!same) throw unusable('the checkout is no worktree of the repository');
  return baseForGate(checkout, base);
}

async function baseForGate(repository: GitRepository, base: string): Promise<BaseConfiguration> {
  try {
    return await checkedBase(repository, base);
  } catch (error) {
    return stopped(error, repository);
  }
}

/**
 * The checkout's files must be exactly the merge commit's: the stack adapter answers for them.
 * The merge commit is the head for a fast-forward, otherwise the computed merge.
 */
async function checkCheckout(checkout: GitRepository, merge: string): Promise<void> {
  try {
    if ((await resolveCommit(checkout, 'HEAD')) !== merge)
      throw unusable('the checkout is not at the merge commit of the pull request');
    if (!(await isWorkingTreeClean(checkout, merge))) throw unusable('the checkout is not clean');
  } catch (error) {
    if (error instanceof VerifyRefusal) throw unusable('the checkout cannot be read');
    throw error;
  }
}

/** Everything one judgement reads beside the stores: verify's recheck sources and the views. */
async function gateInput(
  verifying: OwnedPlaces,
  host: Host,
  delivery: GateDelivery,
  checkout: GitRepository,
  configuration: BaseConfiguration,
  pull: RevisionPair,
  green: string,
  merge: string,
  requiredTree?: string,
  initialBase?: string,
): Promise<{ readonly input: GateInput; readonly tree: string }> {
  const places = placesOf(host.home);
  for (const folder of [verifying.evidence, verifying.journal])
    mkdirSync(folder, { recursive: true });
  const environment = knownEnvironment(host);
  let journal: string;
  let tree: string;
  let commands;
  try {
    journal = await journalFolder(checkout, configuration.settings.git.approvalRef, verifying);
    tree = await treeOf(checkout, merge);
    // A serialized recheck plans the current merge against its current base.
    const { stack } = configuration.settings;
    if (initialBase !== undefined && stack.adapter === 'command')
      commands = (await readCommandChange(checkout, pull.base, merge, stack)).commands;
  } catch (error) {
    return stopped(error, checkout);
  }
  // The stack adapter answers for the merge commit's tree: what lands when nothing is ahead.
  const adapter = installedAdapter(host, checkout, configuration, tree, {
    profile: { environment },
    ...(commands ? { commands } : {}),
    places: verifying,
  });
  const input: GateInput = {
    git: checkout,
    subject: {
      repository: delivery.name,
      pullRequest: delivery.number,
      base: pull.base,
      head: pull.head,
      merge,
    },
    contract: delivery.digest,
    green,
    verification: {
      evidence: localEvidenceStore(verifying.evidence),
      requiredTree,
      initialBase,
      journal,
      adapter,
      checkers: [{ role: 'adapter', location: stackAdapterProgram() }],
    },
    viewOf: pairViews(host, places, delivery.repository),
    authors: delivery.authors,
    qaOrder: delivery.qaOrder,
  };
  return { input, tree };
}

type Decided = Extract<GateAnswer, { status: 'decided' }>;

const BASE_MOVED_REASONS: ReadonlySet<string> = new Set([
  'base_not_ancestor',
  'moved_own_path',
  'rule_path_moved',
  'configuration_changed',
  'test_impact',
]);

/** Recovery sentence when the branch is behind the default branch on changes that affect verification. */
export function staleBaseHint(main?: string): string {
  const deliver = temraxCommand('deliver');
  if (main !== undefined)
    return `The branch is behind ${main} on changes that affect verification. Run "git fetch origin", then "git merge origin/${main}", push the branch, and run "${deliver}" again.`;
  return `The branch is behind the default branch on changes that affect verification. Fetch the default branch, merge it into this branch, push, and run "${deliver}" again.`;
}

export function decisionSummary(answer: Decided, main?: string) {
  const { decision } = answer;
  const qaMessage = answer.judgement.required.assignments.some(
    (assignment) =>
      assignment.qa && decision.reasons.some((reason) => reason.role === assignment.role),
  )
    ? decision.reasons.some(
        (reason) =>
          (reason.code === 'record_stale' || reason.code === 'assignment_missing') &&
          answer.judgement.required.assignments.some(
            (assignment) => assignment.qa && assignment.role === reason.role,
          ),
      )
      ? 'Merge the default branch first if the base moved. Run temrax qa for the current order before delivering.'
      : 'Run temrax qa for the current order before delivering.'
    : undefined;
  const staleMessage =
    qaMessage === undefined &&
    decision.reasons.some((reason) => reason.code === 'verify_stale') &&
    answer.recheckReason !== undefined &&
    BASE_MOVED_REASONS.has(answer.recheckReason)
      ? staleBaseHint(main)
      : undefined;
  const message = answer.unknownValidity?.some((v) => v.incompleteHistory)
    ? partialHistoryHint
    : (qaMessage ?? staleMessage);
  return {
    // Each record whose validity is unknown, with the step that failed and its own message.
    views: answer.unknownValidity ?? [],
    decision: decision.decision,
    effectLevel: decision.effectLevel,
    digest: answer.digest,
    repeated: answer.repeated,
    current: answer.current,
    reasons: decision.reasons,
    ...(message === undefined ? {} : { message }),
    disclosures: decision.disclosures,
    required: decision.required,
    ...answer.review,
  };
}

/**
 * What is left when the rules of the branch or the settings of the repository keep the landing for GitHub: the command that merges the
 * pull request at the checked head in a way the rules allow, and the one that collects what landed.
 * `folder` is the project when the caller need not be in it.
 */
export function handOver(
  repository: string,
  { pull, target, methods: [method], asks, shape }: HandOver,
  folder: string | null,
  platform: NodeJS.Platform,
) {
  const { id, base, head } = pull;
  const printed = folder === null ? null : printedPath(folder, platform);
  const merge = method
    ? `gh pr merge ${id} --repo ${repository} --${method} --match-head-commit ${head}`
    : null;
  return {
    hint: cures.verified({
      ...{ repository, id, target, base, head, merge, asks, shape },
      folder: printed === null ? folder : null,
    }),
    next: {
      merge,
      // As the collection in the background does: without its name the main line would be guessed.
      collect: `temrax observe ${printed === null ? '' : `--repository ${printed} `}--fetch --main refs/remotes/origin/${target} --github-repository ${repository} --github-pull-request ${id}`,
    },
  };
}

function forOwner(config: EffectiveConfig, repository: string, { pull, target, asks }: HandOver) {
  const site = (fromVersion10(config) && config.githubHost) || 'github.com';
  const url = 'https://' + site + '/' + repository + '/pull/' + pull.id;
  return {
    hint: cures.ownerMerge(
      target,
      pull.base,
      pull.head,
      'Merge it on GitHub at ' + url + '.',
      asks,
    ),
    target,
    url,
    asks,
    next: { merge: null, collect: null },
  };
}

export function mergeSummary(run: MergeRun) {
  if (run.outcome === 'merged' || run.outcome === 'enqueued' || run.outcome === 'verified')
    return { outcome: run.merge.outcome, state: run.merge.pull.state };
  if (run.outcome === 'merge_refused') return { refused: run.reason };
  return null;
}

/** Writes the one output line of `temrax gate` and answers its exit code. */
type GateOut = (exit: ExitCode, fields: Record<string, unknown>) => ExitCode;

/** Nothing can land: refused before any judgement, nothing written. */
const notLanding = (out: GateOut, refused: string) =>
  out(EXIT.domainBlocked, {
    outcome: 'merge_refused',
    decision: null,
    report: null,
    merge: { refused },
    judgements: 0,
  });

export interface ImageGateControl {
  binding: ImageBinding;
  recheck(
    pull: PullRequest,
    config: EffectiveConfig,
    merge: string,
    order?: string | null,
  ): Promise<ImageDeliveryDecision>;
  onUpdate?(decision: ImageDeliveryPassed): void;
}

class ImageGateBlocked extends Error {
  readonly stop: ImageDeliveryBlocked;

  constructor(stop: ImageDeliveryBlocked) {
    super(stop.reason);
    this.stop = stop;
  }
}

/** Judges at `merge` read in `checkout`, reports, and merges an open decision of a required gate. */
async function judgeAndMerge(
  host: Host,
  delivery: GateDelivery,
  checkout: GitRepository,
  configuration: BaseConfiguration,
  run: {
    readonly vcs: MergeStep['vcs'];
    readonly pull: PullRequest;
    readonly green: string;
  },
  merge: string,
  out: GateOut,
  main?: string,
  images?: ImageGateControl,
): Promise<ExitCode> {
  await checkCheckout(checkout, merge);
  return ownCheckout(host, checkout.repository, async (verifying) => {
    const { input, tree } = await gateInput(
      verifying,
      host,
      delivery,
      checkout,
      configuration,
      run.pull,
      run.green,
      merge,
    );
    const refs = snapshotRefs(configuration.config);
    let step: MergeRun;
    try {
      step = await runMergeStep({
        pull: run.pull,
        vcs: run.vcs,
        tips: () => refTips(delivery.repository, refs),
        judge: async () => {
          if (images !== undefined) {
            const currentTip = await roleResultTipOf(delivery.repository);
            // `images.binding.base` is the pull subject base (`pull.base`), distinct from the
            // verification merge-base checked inside `imageDelivery`; recheck only if the subject
            // base or `refs/temrax/role-result` moved since `imageDelivery` ran.
            if (
              run.pull.base !== images.binding.base ||
              currentTip !== images.binding.roleResultTip
            ) {
              const rechecked = await images.recheck(
                run.pull,
                configuration.config,
                merge,
                run.pull.base === images.binding.base ? images.binding.order : undefined,
              );
              if (rechecked.blocked) throw new ImageGateBlocked(rechecked);
              images.binding = rechecked.binding;
              images.onUpdate?.(rechecked);
            }
          }
          const answer = await judgeGate(input);
          if (images !== undefined && answer.status === 'decided' && allowsMerge(answer)) {
            if (run.pull.base !== images.binding.base)
              throw new ImageGateBlocked({
                blocked: true,
                reason: 'image_batch_missing',
                next: 'temrax verify run',
              });
            if (answer.judgement.required.assignments.some((assignment) => assignment.qa)) {
              const unverified = answer.judgement.counted.results.filter(
                (digest) => !images.binding.qaDigests.has(digest),
              );
              if (unverified.length > 0) {
                const stored = await readRoleResults(
                  gitGovernanceStore(delivery.repository, 'role-result'),
                  { repository: delivery.name, pullRequest: delivery.number },
                );
                const byDigest =
                  stored.status === 'read'
                    ? new Map(stored.results.map((entry) => [entry.digest, entry.record]))
                    : null;
                if (
                  !byDigest ||
                  unverified.some((digest) => byDigest.get(digest)?.operation !== 'role')
                )
                  throw new ImageGateBlocked({
                    blocked: true,
                    reason: 'image_demand_unreadable',
                    next: 'temrax qa',
                  });
              }
            }
          }
          return answer;
        },
      });
    } catch (error) {
      if (error instanceof ImageGateBlocked) {
        const { blocked: _blocked, ...stop } = error.stop;
        host.write(
          JSON.stringify({
            command: 'deliver',
            exit: EXIT.domainBlocked,
            outcome: 'blocked',
            ...stop,
          }),
        );
        return EXIT.domainBlocked;
      }
      throw error;
    }
    return writeMerge(out, step, run.pull, tree, main);
  });
}

function staleBaseMergeMessage(main?: string): string {
  const deliver = temraxCommand('deliver');
  if (main !== undefined)
    return `GitHub's recorded pull request base is behind ${main}. Run "git fetch origin", then "git merge origin/${main}", push the branch, and run "${deliver}" again.`;
  return `GitHub's recorded pull request base is behind the default branch. Fetch the default branch, merge it into this branch, push, and run "${deliver}" again.`;
}

/** Recovery sentence when GitHub did not confirm the direct branch update. */
export function updateUnconfirmedMergeMessage(main?: string): string {
  const deliver = temraxCommand('deliver');
  if (
    main !== undefined &&
    main.length > 0 &&
    !main.startsWith('/') &&
    !main.endsWith('/') &&
    shellWord(`origin/${main}`) === `origin/${main}`
  )
    return `GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, run "git fetch origin", "git merge origin/${main}", push the branch, and run "${deliver}" again.`;
  return `GitHub did not confirm the update because the target may have moved; check whether the pull request is merged, and if it is still open, fetch the default branch, merge it into this branch, push the branch, and run "${deliver}" again.`;
}

function mergeRefusedMessage(reason: string, main?: string): string | undefined {
  if (reason === 'stale_base') return staleBaseMergeMessage(main);
  if (reason === 'update_unconfirmed') return updateUnconfirmedMergeMessage(main);
  return undefined;
}

function writeMerge(
  out: GateOut,
  step: MergeRun,
  pull: PullRequest,
  tree: string | null,
  main?: string,
): ExitCode {
  const message =
    step.outcome === 'merge_refused' ? mergeRefusedMessage(step.reason, main) : undefined;
  return out(step.exit, {
    outcome: step.outcome,
    ...(step.outcome === 'verified' ? { landing: step.merge } : {}),
    base: pull.base,
    head: pull.head,
    tree,
    decision: 'answer' in step && step.answer ? decisionSummary(step.answer, main) : null,
    report: 'report' in step ? (step.report ?? null) : null,
    merge: mergeSummary(step),
    ...(message === undefined ? {} : { message }),
    ...(step.outcome === 'refused' ? { reason: step.reason } : {}),
    judgements: step.judgements,
  });
}

/**
 * The platform path: the merge commit of base and head, computed in the records repository after
 * its configuration passed the base checks, judged in a worktree of it that the command adds and
 * removes. A conflict is refused before any judgement.
 */
async function decideOnPlatform(
  host: Host,
  delivery: GateDelivery,
  run: {
    readonly vcs: MergeStep['vcs'];
    readonly pull: PullRequest;
    readonly green: string | null;
  },
  configuration: BaseConfiguration,
  out: GateOut,
  main?: string,
  images?: ImageGateControl,
): Promise<ExitCode> {
  let merged: Awaited<ReturnType<typeof mergeCommit>>;
  try {
    merged = await mergeCommit(delivery.repository, run.pull.base, run.pull.head);
  } catch (error) {
    if (error instanceof LocalGitFailure) throw mergeRefused(error, delivery.repository.git);
    throw error;
  }
  if ('conflict' in merged) return notLanding(out, 'merge_conflict');
  return withCheckout(host, delivery, merged.commit, run.pull.base, async (checkout) => {
    let green = run.green;
    if (green === null) {
      if (run.pull.state !== 'ready') return notLanding(out, 'not_ready');
      await checkCheckout(checkout, merged.commit);
      const verification = await verifyMerge(host, checkout, run.pull.base, delivery.contract);
      if (
        verification?.result.mode !== 'required' ||
        verification.result.verdict !== 'passed' ||
        !verification.green
      )
        return out(EXIT.domainBlocked, {
          outcome: 'blocked',
          reason: 'verification_failed',
          verification:
            verification?.result.reason ?? (verification ? 'verify_observing' : 'plan_failed'),
          decision: null,
          report: null,
          merge: null,
          judgements: 0,
        });
      green = verification.green;
    }
    try {
      return await judgeAndMerge(
        host,
        delivery,
        checkout,
        configuration,
        { ...run, green },
        merged.commit,
        (exit, fields) => out(exit, { ...fields, green }),
        main,
        images,
      );
    } catch (error) {
      if (error instanceof PlatformUnavailable && error.failure === 'rate_limit')
        throw new CliRefusal(
          'vcs_unavailable',
          error.afterWrite
            ? cures.rateLimitedAfterWrite(error.retryAfter)
            : cures.rateLimited(error.retryAfter),
        );
      throw error;
    }
  });
}

async function withCheckout<T>(
  host: Host,
  delivery: Delivery,
  commit: string,
  base: string,
  run: (checkout: GitRepository) => Promise<T>,
): Promise<T> {
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const parent = join(places.state, 'gate', 'checkouts');
  mkdirSync(parent, { recursive: true });
  // What a command left that was ended from outside goes first; the prune below forgets it.
  const folder = newCheckout(parent, 'merge');
  try {
    try {
      await addCheckout(delivery.repository, commit, folder);
    } catch (error) {
      if (error instanceof LocalGitFailure)
        throw new CliRefusal('checkout_unusable', 'the checkout of the merge commit failed');
      throw error;
    }
    const { issue } = await checkSubmodules(delivery.repository, commit, base, { output: folder });
    if (issue) throw new CliRefusal('unsupported_submodule', issue.hint);
    return await run({
      repository: folder,
      git: delivery.repository.git,
      moduleSource: delivery.repository.repository,
    });
  } finally {
    await removeCheckout(delivery.repository, folder);
    forgetMaker(folder);
  }
}

/** The lock spans the checkout, green recheck, judgement, report and conditional publication. */
async function decideSerialized(
  host: Host,
  delivery: GateDelivery,
  run: { vcs: Vcs; pull: PullRequest; green: string; withMergeLock: WithMergeLock },
  initial: BaseConfiguration,
  out: GateOut,
): Promise<ExitCode> {
  const { result, pull, tree } = await runSerializedStep({
    ...run,
    async prepare(candidate) {
      let configuration = initial;
      if (candidate.base !== run.pull.base) {
        configuration = await baseForGate(delivery.repository, candidate.base);
        if (operationSettings(configuration.config).mode !== 'team')
          throw new AdapterRefusal('wrong_state');
      }
      const refs = [...snapshotRefs(configuration.config), configuration.settings.git.approvalRef];
      return {
        tips: () => refTips(delivery.repository, refs),
        judge: () =>
          withCheckout(host, delivery, candidate.commit, candidate.base, async (checkout) => {
            await checkCheckout(checkout, candidate.commit);
            return ownCheckout(host, checkout.repository, async (verifying) => {
              const { input, tree } = await gateInput(
                verifying,
                host,
                delivery,
                checkout,
                configuration,
                candidate,
                run.green,
                candidate.commit,
                candidate.tree,
                run.pull.base,
              );
              if (tree !== candidate.tree) throw new AdapterRefusal('tree_mismatch');
              return judgeGate(input);
            });
          }),
      };
    },
  });
  return writeMerge(out, result, pull, tree);
}

/** The queue gate's stage at the base; a stage that is not one of the queue gate's refuses. */
function stageAtBase(config: EffectiveConfig): 'absent' | 'observing' | 'required' {
  const stage = queueGateStage(config);
  if (stage.status === 'refused')
    throw new CliRefusal(
      'queue_gate_stage_refused',
      "the base's stage plan names the queue gate in a stage that is not one of its own",
    );
  return stage.stage;
}

/**
 * The merge path under a required queue gate (row M7.7a): only the queue run's decision lets a
 * delivery land, so plain `temrax gate` refuses before it judges; it reports, merges and enqueues
 * nothing.
 */
function refuseUnderRequiredQueueGate(config: EffectiveConfig): void {
  if (stageAtBase(config) === 'required')
    throw new CliRefusal(
      'queue_gate_selected',
      'the queue gate is required at the base, so only its run decides: run temrax gate --preliminary --repository <dir> --repository-name <owner/name> --pull-request <n> (with the same contract and VCS options, without --green or --checkout)',
    );
}

/**
 * `temrax gate --preliminary` (row M7.7a): the preliminary judgement of the pull request, read only.
 * It forms the merge the gate would judge, judges it with `judgePreliminary`, reads the paths
 * outside the contract's scope over that merge, and answers `evidence_pending`, `stopped` or
 * `refused`. It never reports, merges or enqueues, and writes into no store.
 */
async function preliminary(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_PRELIMINARY_OPTIONS);
  if (!options.flag('--preliminary'))
    throw new CliRefusal('missing_option', 'option --preliminary is required');
  const delivery = deliveryOf(host, options);
  const { pull, vcs } = await readPull(host, delivery);
  let configuration: BaseConfiguration;
  try {
    configuration = await readBase(delivery.repository, pull.base);
  } catch (error) {
    return stopped(error, delivery.repository);
  }
  checkCi(delivery.ci, configuration.config);
  const queueGate = stageAtBase(configuration.config);
  const out = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(
      JSON.stringify({
        command: 'gate',
        mode: 'preliminary',
        exit,
        pullRequest: delivery.number,
        base: pull.base,
        head: pull.head,
        contract: { package: delivery.contract.package, digest: delivery.digest },
        queueGate,
        ...fields,
      }),
    );
    return exit;
  };
  const refusedWith = (code: string): ExitCode => {
    const refusal: PreliminaryRefusal = { status: 'refused', reason: { code, detail: {} } };
    const answer = preliminaryAnswer(refusal, []);
    return out(EXIT.jobBlocked, { ...answer, tree: null });
  };
  const repository = delivery.repository;
  // The merge the gate would judge: the head with the local adapter, which merges fast-forward only;
  // on GitHub the merge commit of base and head, formed in the records repository and never pushed.
  let merge: string;
  if (delivery.adapter.vcs === 'local') {
    let fastForward: boolean;
    try {
      fastForward = await isAncestor(repository, pull.base, pull.head);
    } catch (error) {
      return stopped(error, repository);
    }
    if (!fastForward) return refusedWith('non_fast_forward');
    merge = pull.head;
  } else {
    let merged: Awaited<ReturnType<typeof mergeCommit>>;
    try {
      merged = await mergeCommit(repository, pull.base, pull.head);
    } catch (error) {
      if (error instanceof LocalGitFailure) throw mergeRefused(error, repository.git);
      throw error;
    }
    if ('conflict' in merged) return refusedWith('merge_conflict');
    merge = merged.commit;
  }
  const places = placesOf(host.home);
  const judged = await judgePreliminary({
    git: repository,
    subject: {
      repository: delivery.name,
      pullRequest: delivery.number,
      base: pull.base,
      head: pull.head,
      merge,
    },
    contract: delivery.digest,
    green: null,
    verification: null,
    viewOf: pairViews(host, places, repository),
    authors: delivery.authors,
    qaOrder: orderReader(host, delivery.adapter, delivery.name, vcs, delivery.repository),
  });
  const { answer, exit } = await preliminaryOutcome(judged, (tree) =>
    pathsOutsideScope(
      repository,
      { base: pull.base, head: pull.head, tree, commit: merge },
      delivery.contract,
    ),
  );
  return out(exit, { ...answer, tree: judged.status === 'judged' ? judged.subject.tree : null });
}

/**
 * The preliminary answer and its exit, with the paths outside the contract's scope read after the
 * judgement (row M7.7a). A Git failure in that read comes after the judgement, so it is the answer
 * `refused` with `git_failed` and exit 2, as the composition's own refusals are; exit 3 stays for
 * refusals before any judgement. Any other failure is unexpected and propagates.
 */
export async function preliminaryOutcome(
  judged: PreliminaryJudged,
  readScope: (tree: string) => Promise<string[]>,
): Promise<{ readonly answer: PreliminaryAnswer; readonly exit: ExitCode }> {
  let outside: string[] = [];
  if (judged.status === 'judged') {
    try {
      outside = await readScope(judged.subject.tree);
    } catch (error) {
      if (!(error instanceof VerifyRefusal) && !(error instanceof LocalGitFailure)) throw error;
      const refusal: PreliminaryRefusal = {
        status: 'refused',
        reason: { code: 'git_failed', detail: { step: 'scope' } },
      };
      return { answer: preliminaryAnswer(refusal, []), exit: EXIT.jobBlocked };
    }
  }
  const answer = preliminaryAnswer(judged, outside);
  const exit =
    answer.state === 'evidence_pending'
      ? EXIT.passed
      : answer.state === 'stopped'
        ? EXIT.domainBlocked
        : EXIT.jobBlocked;
  return { answer, exit };
}

/** `main` is the default branch the delivery was bound to before it was verified. */
type ExpectedPull = {
  number: number;
  base: string;
  head: string;
  main: string;
  fixedBase?: boolean;
  owner?: boolean;
};

/** A delivery has already verified this head. Bind the fresh platform read before any report or merge. */
export function gateVerified(
  host: Host,
  repo: GitRepository,
  name: string,
  gh: string,
  pull: ExpectedPull,
  green: string,
  images?: ImageGateControl,
) {
  return decide(
    [
      '--vcs',
      'github',
      '--repository',
      repo.repository,
      '--repository-name',
      name,
      '--pull-request',
      String(pull.number),
      '--gh',
      gh,
      '--git',
      repo.git,
      '--green',
      green,
    ],
    host,
    pull,
    images,
  );
}

/** `temrax gate`: judge, report, and merge an open decision of a required gate. */
async function decide(
  argv: readonly string[],
  host: Host,
  expected?: ExpectedPull,
  images?: ImageGateControl,
): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_OPTIONS);
  const source = deliveryOf(host, options);
  const green =
    source.adapter.vcs === 'github'
      ? (options.value('--green') ?? null)
      : requiredValue(options, '--green');
  if (green !== null && !DIGEST.test(green))
    throw new CliRefusal('invalid_option', 'option --green takes a green record digest');
  if (source.adapter.vcs === 'github' && options.value('--checkout') !== undefined)
    throw new CliRefusal(
      'invalid_option',
      'option --checkout is not taken with --vcs github: the gate checks out the merge commit',
    );
  const checkout =
    source.adapter.vcs === 'local' && options.value('--checkout') !== undefined
      ? {
          repository: hostPath(host, requiredValue(options, '--checkout'), '--checkout'),
          git: source.repository.git,
        }
      : null;
  const { vcs, pull, capabilities } = await readPull(host, source, expected?.main);
  const targetBranch = expected?.main ?? githubTarget(vcs) ?? 'main';
  const delivery: GateDelivery = {
    ...source,
    qaOrder:
      images !== undefined
        ? async () => images.binding.order
        : orderReader(host, source.adapter, source.name, vcs, source.repository),
  };
  if (expected) {
    if (pull.state !== 'ready' || pull.head !== expected.head)
      throw new CliRefusal(
        'pull_changed',
        'The verified pull request changed. Start delivery again.',
      );
    if (pull.base !== expected.base) {
      if (expected.fixedBase)
        throw new CliRefusal(
          'pull_changed',
          `Main moved after the branch push. Run "${temraxCommand('deliver')}" again.`,
        );
      const knownBase =
        (await resolveCommit(delivery.repository, pull.base).catch(() => null)) === pull.base;
      if (!knownBase)
        throw new CliRefusal(
          'pull_changed',
          `The default branch ${expected.main} moved during verification. Run "git fetch origin", then "git merge origin/${expected.main}" if needed, push the branch, and run "${temraxCommand('deliver')}" again.`,
        );
    }
    if ((await resolveCommit(delivery.repository, 'HEAD')) !== expected.head)
      throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
    if (!(await isWorkingTreeClean(delivery.repository, expected.head))) {
      const cure = await untrackedCure(delivery.repository, expected.head);
      const changed = 'The checkout changed after verification.';
      throw new CliRefusal('dirty_tree', cure === null ? changed : `${changed} ${cure}`);
    }
  }
  const out = (
    exit: ExitCode,
    { landing, ...fields }: Record<string, unknown> & { readonly landing?: HandOver },
  ): ExitCode => {
    host.write(
      JSON.stringify({
        command: expected ? 'deliver' : 'gate',
        exit,
        // Before everything else: this exit of 0 is no landing.
        ...(landing
          ? owner
            ? forOwner(configuration.config, delivery.name, landing)
            : handOver(
                delivery.name,
                landing,
                expected ? null : delivery.repository.repository,
                host.platform,
              )
          : {}),
        pullRequest: delivery.number,
        base: pull.base,
        head: pull.head,
        contract: { package: delivery.contract.package, digest: delivery.digest },
        green,
        ...fields,
        ...((fields['merge'] as { refused?: string } | null)?.refused === 'queue_required'
          ? { hint: cures.queueRequired }
          : {}),
      }),
    );
    return exit;
  };
  const configuration =
    checkout === null
      ? await baseForGate(delivery.repository, pull.base)
      : await recheckBase(checkout, delivery, pull.base);
  checkCi(delivery.ci, configuration.config);
  // A valid team base requires the server gate. Without a queue the locked job runs it.
  const team = operationSettings(configuration.config).mode === 'team';
  const owner = ownerMerges(configuration.config);
  if (expected && (expected.owner ?? false) !== owner)
    throw new CliRefusal('base_changed', 'The target changed who merges. Start delivery again.');
  const land = owner ? vcs.handOver : vcs.fastForward;
  if (owner && (delivery.adapter.vcs !== 'github' || !land))
    throw new CliRefusal(
      'delivery_mode',
      `The project reserves the merge for its owner. Use ${temraxCommand('deliver')}.`,
    );
  if (
    expected &&
    (team || capabilities.queue !== 'blocked' || !land) &&
    !(await isAncestor(delivery.repository, pull.base, pull.head))
  )
    throw new CliRefusal(
      'base_changed',
      'Include the current base before delivery through this merge path.',
    );
  if (team) {
    if (green === null) throw new CliRefusal('missing_option', 'option --green is required');
    const path = teamMergePath(capabilities);
    if (path === 'serialized' && vcs.withMergeLock)
      return decideSerialized(
        host,
        delivery,
        { vcs, pull, green, withMergeLock: vcs.withMergeLock },
        configuration,
        out,
      );
    if (path !== 'queue')
      return out(EXIT.domainBlocked, {
        outcome: 'blocked',
        decision: null,
        report: null,
        merge: { refused: 'queue_required' },
        judgements: 0,
      });
  }
  refuseUnderRequiredQueueGate(configuration.config);
  if (delivery.adapter.vcs === 'github') {
    if (!team && (owner || capabilities.queue === 'blocked') && land) {
      try {
        if (
          pull.base === pull.head ||
          (!expected && !(await isAncestor(delivery.repository, pull.base, pull.head)))
        )
          return notLanding(out, 'non_fast_forward');
      } catch (error) {
        return stopped(error, delivery.repository);
      }
      const direct = { report: vcs.report.bind(vcs), merge: land };
      return decideOnPlatform(
        host,
        delivery,
        { vcs: direct, pull, green },
        configuration,
        out,
        expected?.main,
        images,
      );
    }
    return decideOnPlatform(
      host,
      delivery,
      { vcs, pull, green },
      configuration,
      out,
      expected?.main,
      images,
    );
  }
  if (green === null) throw new CliRefusal('missing_option', 'option --green is required');
  if (checkout === null) throw new CliRefusal('missing_option', 'option --checkout is required');
  let fastForward: boolean;
  try {
    fastForward = await isAncestor(delivery.repository, pull.base, pull.head);
  } catch (error) {
    return stopped(error, delivery.repository);
  }
  // A local single-user merge or emulated queue lands the head itself.
  if (!fastForward) return notLanding(out, 'non_fast_forward');
  return judgeAndMerge(
    host,
    delivery,
    checkout,
    configuration,
    { vcs, pull, green },
    pull.head,
    out,
  );
}

/** The surfaces the owner names, each a surface of the contract head, in ID order. */
function namedSurfaces(options: ParsedOptions, contract: ContractHead) {
  const named = [...new Set(options.values('--surface'))].sort();
  if (named.length === 0) throw new CliRefusal('missing_option', 'option --surface is required');
  if (named.some((id) => !SURFACE.test(id)))
    throw new CliRefusal('invalid_option', 'option --surface takes a surface ID');
  const declared = contract.schemaVersion === 2 ? contract.surfaces : [];
  const surfaces = declared.filter((surface) => named.includes(surface.id));
  if (surfaces.length !== named.length)
    throw new CliRefusal('surface_unknown', 'a named surface is no surface of the contract head');
  return surfaces;
}

/** What the approver accepts, shown before the question. */
function acceptanceText(
  delivery: Delivery,
  team: boolean,
  head: string,
  tree: string,
  surfaces: readonly { readonly id: string; readonly mode: string; readonly image: string }[],
): string {
  return [
    `Acceptance of ${delivery.name} pull request ${delivery.number}`,
    `  head      ${head}`,
    `  tree      ${tree}`,
    `  contract  ${delivery.contract.package} ${delivery.digest}`,
    ...surfaces.map(
      (surface) => `  surface   ${surface.id} (${surface.mode}) image ${surface.image}`,
    ),
    team
      ? 'Your current VCS account will be recorded for this acceptance.'
      : 'The account you type accepts exactly these surfaces at this head, as that approver.',
  ].join('\n');
}

/** `temrax gate accept`: shows the revision and records explicit consent. */
async function accept(argv: readonly string[], host: Host): Promise<ExitCode> {
  const terminal: Terminal | null = host.terminal?.() ?? null;
  if (terminal === null)
    throw new CliRefusal(
      'terminal_required',
      'gate accept runs only at a terminal, where the approver confirms the surfaces',
    );
  const options = parseOptions(argv, GATE_ACCEPT_OPTIONS);
  const delivery = deliveryOf(host, options);
  const surfaces = namedSurfaces(options, delivery.contract);
  const { vcs, pull } = await readPull(host, delivery);
  let configuration: BaseConfiguration;
  let tree: string;
  let images: Awaited<ReturnType<typeof surfaceImages>>;
  try {
    configuration = await readBase(delivery.repository, pull.base);
    checkCi(delivery.ci, configuration.config);
    tree = await treeOf(delivery.repository, pull.head);
    images = await surfaceImages(delivery.repository, pull.head, surfaces);
  } catch (error) {
    return stopped(error, delivery.repository);
  }
  const out = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(
      JSON.stringify({
        command: 'gate',
        subcommand: 'accept',
        exit,
        pullRequest: delivery.number,
        head: pull.head,
        ...fields,
      }),
    );
    return exit;
  };
  const team = operationSettings(configuration.config).mode === 'team';
  if (!team && 'appId' in delivery.adapter)
    throw new CliRefusal('invalid_option', 'a GitHub App cannot supply a typed acceptance');
  terminal.show(
    acceptanceText(
      delivery,
      team,
      pull.head,
      tree,
      surfaces.map((surface, index) => ({ ...surface, image: images[index]!.image })),
    ),
  );
  const question = team
    ? 'Type yes to accept these surfaces at this head, or press Enter to cancel: '
    : ACCEPT_QUESTION;
  const answer = ((await terminal.ask(question)) ?? '').trim();
  if (team ? answer !== 'yes' : answer === '')
    return out(EXIT.domainBlocked, { outcome: 'not_accepted' });
  const written = await writeAcceptance(
    gitGovernanceStore(delivery.repository, 'acceptance'),
    {
      git: delivery.repository,
      repository: delivery.name,
      ...(team ? { vcs } : { account: answer }),
      head: pull.head,
      contract: delivery.digest,
      surfaces: surfaces.map((surface) => surface.id),
      acceptedAt: (host.now?.() ?? new Date()).toISOString(),
    },
    configuration.config,
  );
  if (written.status === 'refused')
    return out(
      written.reason.code === 'approver_unlisted' ? EXIT.domainBlocked : EXIT.jobBlocked,
      // The typed text is repeated only once it was accepted.
      { outcome: 'refused', reason: written.reason },
    );
  const { record } = written;
  return out(EXIT.passed, {
    outcome: 'accepted',
    digest: written.digest,
    repeated: written.repeated,
    account: record.approver.account,
    tree: record.accepted.tree,
    contract: record.contract,
    surfaces: record.accepted.surfaces,
    provenance: record.provenance,
  });
}

/** `temrax gate [options]` and `temrax gate accept [options]`. */
export async function gateCommand(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [first, ...rest] = argv;
  if (first === 'accept') return accept(rest, host);
  if (first === 'records') return gateRecords(rest, host);
  if (first === 'queue-plan') return gateQueuePlan(rest, host);
  if (first === 'queue-run') return gateQueueRun(rest, host);
  if (argv.includes('--preliminary')) return preliminary(argv, host);
  return decide(argv, host);
}
