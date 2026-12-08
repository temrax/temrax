// `temrax gate`: the merge path of single-user mode (REQ-GATE-001, -009, REQ-CORE-005), and
// `temrax gate accept`, the only way an acceptance is made (REQ-GATE-004, -005): interactive, at a
// terminal, by an approver who types the account. The pull request comes from the local VCS
// adapter, every rule from the base configuration in Git, every record from its store's reader.
// Merging happens only in `runMergeStep`; no option of either command skips a check
// (REQ-GATE-007). `docs/design/gate-command.md` is the note.
import { mkdirSync, realpathSync } from 'node:fs';
import { AdapterRefusal } from '@temrax/core/vcs';
import type { PullRequest, Vcs } from '@temrax/core/vcs';
import { judgeGate, snapshotRefs, surfaceImages, writeAcceptance } from '@temrax/gate';
import type { GateAnswer, GateInput, PairView } from '@temrax/gate';
import { releasedPaths } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import type { ContractHead } from '@temrax/schema/verify';
import { openLocalVcs } from '@temrax/vcs-local';
import {
  commonDirectory,
  gitGovernanceStore,
  isAncestor,
  isWorkingTreeClean,
  localEvidenceStore,
  recordDigest,
  refTips,
  resolveCommit,
  treeOf,
  VerifyRefusal,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { runMergeStep, type MergeRun } from './gate-merge.ts';
import type { Host, Terminal } from './host.ts';
import { readJobView } from './job-run.ts';
import { parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import { pullRequestNumber, repositoryName } from './review-input.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { stackAdapterProgram } from './stacks.ts';
import { readContract } from './verify.ts';
import { journalFolder } from './verify-marker.ts';
import {
  checkedBase,
  installedAdapter,
  PlanStopped,
  readBase,
  stepEnvironment,
  verifyPlaces,
} from './verify-plan.ts';

const PULL_OPTIONS = {
  '--repository': 'value',
  '--repository-name': 'value',
  '--pull-request': 'value',
  '--contract': 'value',
  '--git': 'value',
} as const;

/** The options of `temrax gate`. None of them answers for a check. */
export const GATE_OPTIONS = { ...PULL_OPTIONS, '--green': 'value', '--checkout': 'value' } as const;

/** The options of `temrax gate accept`: no account, no answer; the approver types at a terminal. */
export const GATE_ACCEPT_OPTIONS = { ...PULL_OPTIONS, '--surface': 'list' } as const;

const DIGEST = /^[0-9a-f]{64}$/u;
const SURFACE = /^[a-z][a-z0-9_-]{0,63}$/u;

/** The question `gate accept` asks; the typed account is the acceptance. */
export const ACCEPT_QUESTION =
  'Type your approver account to accept these surfaces at this head, or press Enter to cancel: ';

/** The delivery the command is about: the pull request, where it lives, and its contract. */
interface Delivery {
  /** The local VCS adapter's bare repository: pull requests, objects and every store. */
  readonly repository: GitRepository;
  readonly name: string;
  readonly number: number;
  readonly contract: ContractHead;
  /** The record digest of the contract head: the delivery's contract. */
  readonly digest: string;
}

function deliveryOf(host: Host, options: ParsedOptions): Delivery {
  const repository = hostPath(host, requiredValue(options, '--repository'), '--repository');
  const name = repositoryName(requiredValue(options, '--repository-name'));
  const number = pullRequestNumber(requiredValue(options, '--pull-request'));
  const contract = readContract(hostPath(host, requiredValue(options, '--contract'), '--contract'));
  return {
    repository: { repository, git: gitExecutable(host, options) },
    name,
    number,
    contract,
    digest: recordDigest(contract),
  };
}

// The pull request as the adapter holds it now; the local adapter is the only one of this phase.
async function readPull(delivery: Delivery): Promise<{ vcs: Vcs; pull: PullRequest }> {
  try {
    const vcs = await openLocalVcs(delivery.repository.repository);
    return { vcs, pull: await vcs.read(delivery.number) };
  } catch (error) {
    if (error instanceof AdapterRefusal)
      throw new CliRefusal('vcs_refused', `the pull request could not be read: ${error.reason}`);
    throw error;
  }
}

/** A stop of the base checks as a refusal of the command line. */
function stopped(error: unknown): never {
  if (error instanceof PlanStopped)
    throw new CliRefusal(error.stop, `the base was refused: ${error.stop}`);
  if (error instanceof VerifyRefusal)
    throw new CliRefusal('git_failed', `the repository could not be read: ${error.code}`);
  throw error;
}

const unusable = (message: string) => new CliRefusal('checkout_unusable', message);

/** The real path of a repository's common Git directory, where its refs live. */
async function commonFolder(target: GitRepository): Promise<string> {
  return realpathSync.native(await commonDirectory(target));
}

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
  try {
    return await checkedBase(checkout, base);
  } catch (error) {
    return stopped(error);
  }
}

/** The checkout's files must be exactly the merge commit's: the stack adapter answers for them. */
async function checkCheckout(checkout: GitRepository, merge: string): Promise<void> {
  try {
    if ((await resolveCommit(checkout, 'HEAD')) !== merge)
      throw unusable('the checkout is not at the head of the pull request');
    if (!(await isWorkingTreeClean(checkout, merge))) throw unusable('the checkout is not clean');
  } catch (error) {
    if (error instanceof VerifyRefusal) throw unusable('the checkout cannot be read');
    throw error;
  }
}

/** The router's view of a pair under today's release rules; a cause throws. */
function pairViews(
  host: Host,
  places: Places,
  repository: GitRepository,
  configuration: BaseConfiguration,
): GateInput['viewOf'] {
  const { config } = configuration;
  const limit = routerLimits(config.router).limits.jobTimeoutMs;
  return async ({ base, head }): Promise<PairView> => {
    const deadline = Date.now() + limit;
    const read = await readJobView(
      host,
      places,
      { repository: repository.repository, base, candidate: head, git: repository.git },
      config,
      deadline,
    );
    if ('cause' in read) throw new Error(read.cause);
    return { sha256: read.view.sha256, paths: releasedPaths(read.view) };
  };
}

/** Everything one judgement reads beside the stores: verify's recheck sources and the views. */
async function gateInput(
  host: Host,
  delivery: Delivery,
  checkout: GitRepository,
  configuration: BaseConfiguration,
  pull: PullRequest,
  green: string,
): Promise<{ readonly input: GateInput; readonly tree: string }> {
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const verifying = verifyPlaces(places.state);
  for (const folder of [verifying.root, verifying.evidence, verifying.journal, verifying.jobs])
    mkdirSync(folder, { recursive: true });
  const environment = stepEnvironment(host.platform, host.environment);
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  let journal: string;
  let tree: string;
  try {
    journal = await journalFolder(checkout, configuration.settings.git.approvalRef, verifying);
    tree = await treeOf(checkout, pull.head);
  } catch (error) {
    return stopped(error);
  }
  // `vcs-local` merges fast-forward only: the merge commit is the head, its tree what lands.
  const adapter = installedAdapter(host, checkout, configuration, tree, {
    profile: { environment },
    places: verifying,
  });
  const input: GateInput = {
    git: delivery.repository,
    subject: {
      repository: delivery.name,
      pullRequest: delivery.number,
      base: pull.base,
      head: pull.head,
      merge: pull.head,
    },
    contract: delivery.digest,
    green,
    verification: {
      evidence: localEvidenceStore(verifying.evidence),
      journal,
      adapter,
      checkers: [{ role: 'adapter', location: stackAdapterProgram() }],
    },
    viewOf: pairViews(host, places, delivery.repository, configuration),
  };
  return { input, tree };
}

type Decided = Extract<GateAnswer, { status: 'decided' }>;

function decisionSummary(answer: Decided) {
  const { decision } = answer;
  return {
    decision: decision.decision,
    effectLevel: decision.effectLevel,
    digest: answer.digest,
    repeated: answer.repeated,
    current: answer.current,
    reasons: decision.reasons,
    disclosures: decision.disclosures,
    required: decision.required,
  };
}

function mergeSummary(run: MergeRun) {
  if (run.outcome === 'merged' || run.outcome === 'enqueued')
    return { outcome: run.merge.outcome, state: run.merge.pull.state };
  if (run.outcome === 'merge_refused') return { refused: run.reason };
  return null;
}

/** `temrax gate`: judge, report, and merge an open decision of a required gate. */
async function decide(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, GATE_OPTIONS);
  const delivery = deliveryOf(host, options);
  const green = requiredValue(options, '--green');
  if (!DIGEST.test(green))
    throw new CliRefusal('invalid_option', 'option --green takes a green record digest');
  const checkout = {
    repository: hostPath(host, requiredValue(options, '--checkout'), '--checkout'),
    git: delivery.repository.git,
  };
  const { vcs, pull } = await readPull(delivery);
  const out = (exit: ExitCode, fields: Record<string, unknown>): ExitCode => {
    host.write(
      JSON.stringify({
        command: 'gate',
        exit,
        pullRequest: delivery.number,
        base: pull.base,
        head: pull.head,
        contract: { package: delivery.contract.package, digest: delivery.digest },
        green,
        ...fields,
      }),
    );
    return exit;
  };
  const configuration = await recheckBase(checkout, delivery, pull.base);
  let fastForward: boolean;
  try {
    fastForward = await isAncestor(delivery.repository, pull.base, pull.head);
  } catch (error) {
    return stopped(error);
  }
  // Nothing can land: the adapter publishes only a head that descends from the base.
  if (!fastForward)
    return out(EXIT.domainBlocked, {
      outcome: 'merge_refused',
      decision: null,
      report: null,
      merge: { refused: 'non_fast_forward' },
      judgements: 0,
    });
  await checkCheckout(checkout, pull.head);
  const { input, tree } = await gateInput(host, delivery, checkout, configuration, pull, green);
  const refs = snapshotRefs(configuration.config);
  const run = await runMergeStep({
    pull,
    vcs,
    tips: () => refTips(delivery.repository, refs),
    judge: () => judgeGate(input),
  });
  return out(run.exit, {
    outcome: run.outcome,
    tree,
    decision: 'answer' in run ? decisionSummary(run.answer) : null,
    report: 'report' in run ? run.report : null,
    merge: mergeSummary(run),
    ...(run.outcome === 'refused' ? { reason: run.reason } : {}),
    judgements: run.judgements,
  });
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
    'The account you type accepts exactly these surfaces at this head, as that approver.',
  ].join('\n');
}

/** `temrax gate accept`: shows what is accepted, takes the typed account, writes the record. */
async function accept(argv: readonly string[], host: Host): Promise<ExitCode> {
  const terminal: Terminal | null = host.terminal?.() ?? null;
  if (terminal === null)
    throw new CliRefusal(
      'terminal_required',
      'gate accept runs only at a terminal, where the approver types the account',
    );
  const options = parseOptions(argv, GATE_ACCEPT_OPTIONS);
  const delivery = deliveryOf(host, options);
  const surfaces = namedSurfaces(options, delivery.contract);
  const { pull } = await readPull(delivery);
  let configuration: BaseConfiguration;
  let tree: string;
  let images: Awaited<ReturnType<typeof surfaceImages>>;
  try {
    configuration = await readBase(delivery.repository, pull.base);
    tree = await treeOf(delivery.repository, pull.head);
    images = await surfaceImages(delivery.repository, pull.head, surfaces);
  } catch (error) {
    return stopped(error);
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
  terminal.show(
    acceptanceText(
      delivery,
      pull.head,
      tree,
      surfaces.map((surface, index) => ({ ...surface, image: images[index]!.image })),
    ),
  );
  const account = ((await terminal.ask(ACCEPT_QUESTION)) ?? '').trim();
  if (account === '') return out(EXIT.domainBlocked, { outcome: 'not_accepted' });
  const written = await writeAcceptance(
    gitGovernanceStore(delivery.repository, 'acceptance'),
    {
      git: delivery.repository,
      repository: delivery.name,
      account,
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
  return decide(argv, host);
}
