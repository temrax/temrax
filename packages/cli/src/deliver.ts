import { spawnSync } from 'node:child_process';
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { isInside } from '@temrax/core/project-files';
import {
  addCheckout,
  githubDefaultBranch,
  githubHeadRedChecks,
  isBranchName,
  LocalGitFailure,
  mergeCommit,
  PlatformUnavailable,
  removeCheckout,
} from '@temrax/vcs-github';
import { classifyGhResult, ghCommand, type GhFailure } from '@temrax/core';
import { AdapterRefusal } from '@temrax/core/vcs';
import {
  fromVersion8,
  fromVersion10,
  mergeGovernanceSettings,
  operationSettings,
  ownerMerges,
  reviewSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { evidenceSettings } from '@temrax/core/evidence';
import { collectsAfterDelivery } from '@temrax/core/observation';
import { queueGateStage } from '@temrax/gate';
import { otherOrigin } from '@temrax/observer';
import { withFolderChecks } from '@temrax/supervisor/host';
import {
  baseChangeImpact,
  checkProvenance,
  gitEnvironment,
  gitGovernanceStore,
  treeOf,
  githubCheckout,
  gitSettings,
  isAncestor,
  workingTreeDifference,
  changedPaths,
  mergeBase,
  repositoryHead,
  resolveCommit,
  untrustedConfigurationKeys,
  verifierLocation,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { rememberDefaultBranch, startCollection } from './collection.ts';
import { temraxCommand } from './cli-name.ts';
import { checkTipHost, githubSite, pinnedGithubHost, type InitSite } from './github-site.ts';
import { commandsOf, isCheckFormat } from './commands/settings.ts';
import { imageDelivery } from './commands/image-delivery.ts';
import { gateVerified, staleBaseHint } from './gate.ts';
import { forgetMaker, newCheckout } from './gate-checkouts.ts';
import {
  advanceOriginTrackingRef,
  inspectRemoteBranches,
  githubSshName,
  parsePushOrigin,
  pushConditionally,
  resolveSshConfigHost,
  type PushOrigin,
} from './git-push.ts';
import type { Host } from './host.ts';
import { rememberChecks, sayEarlierRun } from './last-run.ts';
import { GITHUB_WAIT_SECONDS, waitForNetwork } from './network-wait.ts';
import { parseOptions } from './options.ts';
import {
  baseCure,
  branchProtectedMessage,
  cures,
  deliveryDuties,
  deliveryGitHostMergedMessage,
  deliveryMergedMessage,
  gateCure,
  nonRequiredRedChecksNote,
  pushBranchFirstMessage,
  targetBranchMovedMessage,
  untrackedCure,
} from './cures.ts';
import type { VerifiedCases } from './red-steps.ts';
import { baseBranchMessage } from './init-advice.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { ownCheckout } from './checkout-owner.ts';
import { gitCure, isGitFailure, mergeRefused } from './git-version.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { resolvePythonEnvironment } from './python-env.ts';
import { gitExecutable } from './settings.ts';
import { projectOwnerAdvice } from './project-owner.ts';
import { checkedBase, installedAdapter, PlanStopped, stepEnvironment } from './verify-plan.ts';
import { safeDirtyTreeStatus, treeDifferenceHint, verifyMerge } from './verify.ts';
import { postMergeNext } from './deliver-next.ts';
import {
  prepareProof,
  withGateProof,
  type DeliveryAnswer,
  type PreparedProof,
} from './delivery-proof.ts';
import type { OwnedPlaces } from './verify-plan.ts';
import {
  branchGit,
  fetchMovedMain,
  supportsRefresh,
  localMergeHint,
  mergeMain,
  type Refresh,
} from './commands/deliver-main.ts';

// Never select a project executable through PATH, including a package manager's bin directory.
export function installedProgram(paths: readonly string[]) {
  for (const path of paths) {
    try {
      const program = realpathSync(path);
      accessSync(program, constants.X_OK);
      if (statSync(program).isFile()) return program;
    } catch {
      /* Try the next installation location. */
    }
  }
}

// Keep the virtual environment's own interpreter path so PEP 405 argv[0] selects its packages.
export function pythonProgram(
  host: Host,
  root: string | { readonly repository: string; readonly git: string },
): string {
  const candidate =
    typeof root === 'string'
      ? { repository: root, git: gitExecutable(host, parseOptions([], {})) }
      : root;
  return resolvePythonEnvironment(candidate, host.environment, host.platform, {
    allowFlagHint: false,
  }).executable;
}

/** Every program that snap installed is a link to `snap`, which starts the one that it is called by. */
const SNAP_GH = '/snap/bin/gh';

function accountHome(): string | undefined {
  try {
    return userInfo().homedir;
  } catch {
    return undefined;
  }
}

function realPath(file: string): string | undefined {
  try {
    return realpathSync(file);
  } catch {
    return undefined;
  }
}

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/u;

function isPlatformAbsolute(
  file: string,
  platform: NodeJS.Platform,
  paths: typeof posix | typeof win32,
): boolean {
  return platform === 'win32' ? WINDOWS_DRIVE_ROOT.test(file) : paths.isAbsolute(file);
}

// Use the account directory supplied by the OS, never a search path or an environment setting.
function extraLocations(
  platform: NodeJS.Platform,
  home: () => string | undefined,
): readonly (readonly [string, string])[] {
  if (platform === 'linux') {
    const brew = posix.join('/home', 'linuxbrew', '.linuxbrew');
    return [
      [`${brew}/bin/gh`, brew],
      ['/run/current-system/sw/bin/gh', '/nix/store'],
      ['/nix/var/nix/profiles/default/bin/gh', '/nix/store'],
    ];
  }
  if (platform !== 'win32') return [];
  let folder: string | undefined;
  try {
    folder = home();
  } catch {
    return [];
  }
  if (!folder || !WINDOWS_DRIVE_ROOT.test(folder)) return [];
  const scoop = win32.join(folder, 'scoop', 'apps', 'gh');
  return [[win32.join(scoop, 'current', 'bin', 'gh.exe'), scoop]];
}

/** GitHub CLI at one of its usual places. `installed` looks for the file; tests replace it. */
export function githubProgram(
  { platform }: Pick<Host, 'platform'>,
  installed = installedProgram,
  root = process.cwd(),
  home = accountHome,
  resolvePath = realPath,
) {
  const places =
    platform === 'win32'
      ? ['C:\\Program Files\\GitHub CLI\\gh.exe']
      : ['/usr/bin/gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh'];
  const gh = installed(places);
  if (gh !== undefined) return gh;
  if (platform !== 'win32') {
    if (installed([SNAP_GH]) !== undefined) return SNAP_GH;
    places.push(SNAP_GH);
  }
  const paths = platform === 'win32' ? win32 : posix;
  const display =
    platform === 'linux'
      ? [
          posix.join('/home', 'linuxbrew', '.linuxbrew', 'bin', 'gh'),
          '/run/current-system/sw/bin/gh',
          '/nix/var/nix/profiles/default/bin/gh',
        ]
      : platform === 'win32'
        ? ['Scoop in your account']
        : [];
  places.push(...display);
  if (display.length > 0 && isPlatformAbsolute(root, platform, paths)) {
    const realRoot = resolvePath(root);
    if (realRoot !== undefined && isPlatformAbsolute(realRoot, platform, paths)) {
      const roots = realRoot === root ? [root] : [root, realRoot];
      const inCheckout = (file: string) =>
        roots.some(
          (boundary) => paths.relative(boundary, file) === '' || isInside(boundary, file, paths),
        );
      for (const [name, prefix] of extraLocations(platform, home)) {
        if (inCheckout(name)) continue;
        const target = installed([name]);
        if (!target || !isPlatformAbsolute(target, platform, paths)) continue;
        const dir = resolvePath(paths.dirname(name));
        if (!dir || !isPlatformAbsolute(dir, platform, paths)) continue;
        if (isInside(prefix, target, paths) && !inCheckout(dir) && !inCheckout(target))
          return target;
      }
    }
  }
  throw new CliRefusal(
    'missing_gh',
    `Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at ${places.join(', ')}.`,
  );
}

function readCheckedGit(repo: GitRepository, args: readonly string[]): string | null {
  const result = spawnSync(repo.git, ['-C', repo.repository, ...gitSettings, ...args], {
    env: gitEnvironment(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : null;
}

function notCheckoutMessage(repo: GitRepository): string {
  const advice = projectOwnerAdvice(repo);
  if (advice) return advice;
  const deliver = temraxCommand('deliver');
  return readCheckedGit(repo, ['rev-parse', '--is-bare-repository'])?.trim() === 'true'
    ? `This folder is a bare Git repository, not a working checkout. Clone it first, then run "${deliver}" in the clone's root folder.`
    : `This folder is not a Git repository. Clone your repository first, then run "${deliver}" in its root folder.`;
}

async function checkoutRefusalMessage(
  repo: GitRepository,
  matchedOrigin = false,
  home = '',
): Promise<string> {
  const deliver = temraxCommand('deliver');
  const verifyRun = temraxCommand('verify run');
  const top = readCheckedGit(repo, ['rev-parse', '--show-toplevel']);
  if (top === null) return notCheckoutMessage(repo);
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(repo.repository))
      return `Run "${deliver}" from the root folder of your Git repository, not a subfolder.`;
  } catch {
    /* Fall through to configuration and remote checks. */
  }
  try {
    const untrusted = await untrustedConfigurationKeys(repo);
    if (untrusted.length > 0) return cures.gitSettings(untrusted);
  } catch {
    /* Fall through to remote and branch checks. */
  }
  const urls = (
    readCheckedGit(repo, ['config', '--no-includes', '--get-all', 'remote.origin.url']) ?? ''
  )
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  // Never echo the remote URL itself in case it contains credentials.
  if (urls.length === 0)
    return `This repository has no "origin" remote. Connect it with "git remote add origin <repository-url>" and run "${deliver}" again.`;
  if (urls.length > 1)
    return `The "origin" remote has multiple URLs; ${deliver} needs one repository URL on "origin", or run "${verifyRun}" locally.`;
  if (
    !matchedOrigin &&
    !/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/iu.test(urls[0]!)
  ) {
    const named = githubSshName(home, urls[0]!);
    if (named) return cures.sshName(named);
    return `The "origin" remote is not a GitHub repository. Check the origin and configured host, or run "${verifyRun}" locally.`;
  }
  if (readCheckedGit(repo, ['symbolic-ref', '--short', 'HEAD']) === null)
    return `This checkout is not on a branch (detached HEAD). Run "git switch -c <name>" to create a branch from where you stand without losing your work, then run "${deliver}" again.`;
  if (readCheckedGit(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null)
    return `This branch has no commits yet. Add your project files and make the first commit before running "${deliver}" again.`;
  return `Deliver from the root of a Git checkout on a branch whose "origin" remote names one GitHub repository, or run "${verifyRun}" locally.`;
}

export async function project(host: Host, root: string, providedGh?: string, init?: InitSite) {
  let git: string;
  try {
    git = gitExecutable(host, parseOptions([], {}));
  } catch (error) {
    // Preserve missing_gh precedence when git cannot be located on the simulated platform.
    if (providedGh === undefined) githubProgram(host, installedProgram, root);
    throw error;
  }
  const repo = { repository: root, git };
  let keys: readonly string[] = [];
  let matchedOrigin = false;
  const checkTools = (
    tools: readonly { readonly role: 'verifier' | 'git'; readonly location: string }[],
  ) => {
    try {
      checkProvenance(root, tools);
    } catch {
      throw new CliRefusal(
        'checkout_refused',
        `Temrax, git, and gh must be installed outside the repository checkout. Move the tools outside the checkout and run "${temraxCommand('deliver')}" again.`,
      );
    }
  };
  checkTools([
    { role: 'verifier', location: verifierLocation },
    { role: 'git', location: git },
    ...(providedGh === undefined ? [] : [{ role: 'git' as const, location: providedGh }]),
  ]);
  const resolveGh = () => {
    const gh = providedGh ?? githubProgram(host, installedProgram, root);
    if (providedGh === undefined)
      checkTools([
        { role: 'verifier', location: verifierLocation },
        { role: 'git', location: git },
        { role: 'git', location: gh },
      ]);
    return gh;
  };
  try {
    keys = await untrustedConfigurationKeys(repo);
    if (keys.length === 0) {
      const address = readSingleOriginUrl(repo);
      const isGithubOrigin =
        address !== null &&
        parsePushOrigin(address, (alias) => resolveSshConfigHost(host.home, alias)).kind ===
          'github';
      const resolvedGh = isGithubOrigin ? resolveGh() : undefined;
      const { host: githubHost, hostBranch, name } = await githubSite(repo, init ?? 'checkout');
      matchedOrigin = name !== null;
      const gh = matchedOrigin ? (resolvedGh ?? resolveGh()) : undefined;
      const checkout = await githubCheckout(repo, githubHost);
      if (checkout) return { ...checkout, repo, gh: gh ?? resolveGh(), githubHost, hostBranch };
    }
  } catch (error) {
    // A name with a dot reads as another host: the same command helps.
    const named =
      error instanceof CliRefusal && error.code === 'github_host_mismatch'
        ? githubSshName(host.home, readSingleOriginUrl(repo) ?? '')
        : null;
    if (named) throw new CliRefusal('checkout_refused', cures.sshName(named));
    if (
      error instanceof CliRefusal &&
      error.code === 'github_host_unavailable' &&
      readCheckedGit(repo, ['rev-parse', '--show-toplevel']) === null
    )
      throw new CliRefusal('checkout_refused', await checkoutRefusalMessage(repo));
    if (error instanceof CliRefusal) throw error;
    /* Neither remote strings nor local paths belong in a refusal. */
  }
  if (keys.length > 0) throw new CliRefusal('checkout_refused', cures.gitSettings(keys));
  // The name of the server is the only part of the address that is shown.
  const other = matchedOrigin ? null : await otherOrigin(root, git);
  if (other !== null) throw new CliRefusal('checkout_refused', cures.otherHost(other.host));
  throw new CliRefusal(
    'checkout_refused',
    await checkoutRefusalMessage(repo, matchedOrigin, host.home),
  );
}

type Project = Awaited<ReturnType<typeof project>> & {
  readonly requestFile?: string | undefined;
};

const COMMIT_ID = /^[a-f0-9]{40}$/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const PULLS_PER_PAGE = 10;
const CLOSED_PULLS_MAX_PAGES = 10;
/** The reasons of the gate after which the next step is a review. */
const REVIEW_DUE = new Set(['assignment_missing', 'record_stale', 'changes_requested']);

const safeBranch = (value: unknown): string | null =>
  typeof value === 'string' && isBranchName(value) ? value : null;

const isPullNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

class GithubReadError extends CliRefusal {
  readonly failure?: GhFailure;
  readonly retryAfter?: string;
  constructor(message: string, failure?: GhFailure, retryAfter?: string) {
    super('github_unavailable', message);
    if (failure !== undefined) this.failure = failure;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

// GitHub CLI takes the first of these that is set in place of its own sign-in.
const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN'] as const;
const tokenVariable = (host: Host) => TOKEN_VARIABLES.find((name) => host.environment[name]);

const githubUnavailable = (
  host: Host,
  failure?: GhFailure,
  retryAfter?: string,
  repository?: string,
) => {
  const variable = tokenVariable(host);
  const view = repository ? `gh repo view ${repository}` : 'gh repo view';
  const message =
    failure === 'rate_limit'
      ? cures.rateLimited(retryAfter)
      : failure === 'proxy_auth'
        ? 'Cannot reach GitHub over the network because the network proxy requires authentication (HTTP 407). Configure proxy credentials for the GitHub CLI (for example HTTPS_PROXY) and try again.'
        : failure === 'sso'
          ? `GitHub refused access to ${repository ?? 'this repository'} because the organization requires single sign-on (SSO) authorization for your GitHub CLI token. Run "${view}" to see GitHub's reason and the link to authorize your token, then try again.`
          : failure === 'auth' && variable !== undefined
            ? cures.tokenRefused(variable)
            : failure === 'auth'
              ? 'GitHub CLI is not signed in or its token is no longer accepted. Run "gh auth login".'
              : failure === 'network'
                ? 'Cannot reach GitHub over the network. Check your internet connection and try again.'
                : `Cannot reach GitHub. Check your internet connection, GitHub CLI sign-in, and repository access, or run "${view}" to see GitHub's response.`;
  return new GithubReadError(message, failure, retryAfter);
};

async function readGithub(
  host: Host,
  target: Project,
  resource: string,
  select: string,
): Promise<unknown> {
  let failure: GhFailure | undefined;
  let retryAfter: string | undefined;
  try {
    const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
    const answer = await waitForNetwork(host, target.githubHost, GITHUB_WAIT_SECONDS, () =>
      runner.run(
        [
          'api',
          '--hostname',
          target.githubHost,
          'repos/' + target.name + '/' + resource,
          '--include',
          '--jq',
          select,
        ],
        null,
        16384,
      ),
    );
    const classified = classifyGhResult(answer.exit, answer.stdout);
    failure = answer.failure ?? classified.failure;
    retryAfter = answer.retryAfter ?? classified.retryAfter;
    if (failure !== 'rate_limit' && answer.exit === 0)
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.stdout));
  } catch {
    /* Use a fixed diagnostic below; never print raw gh output. */
  }
  throw githubUnavailable(host, failure, retryAfter, target.name);
}

/**
 * What to do when the pull request stands at another commit than the checkout. An editor that fetches by
 * itself has the commit already, so only the history says which of the two is behind.
 */
async function otherHead(repo: GitRepository, own: string, theirs: string): Promise<string> {
  if ((await resolveCommit(repo, theirs)) === null) return cures.behindGithub;
  const shared = await mergeBase(repo, own, theirs);
  if (shared === theirs) return cures.aheadOfGithub;
  return shared === own ? cures.behindGithub : cures.bothMoved;
}

/** The origin with this name in place of its own, when nothing but the two names can stand in it. */
function renamedOrigin(repo: GitRepository, name: string): string | null {
  const url = readCheckedGit(repo, ['config', '--local', '--get', 'remote.origin.url'])?.trim();
  const form =
    /^(https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)[^/]+\/[^/]+$/u;
  const [, server] = form.exec(url ?? '') ?? [];
  return server === undefined ? null : `${server}${name}.git`;
}

/** The only branch a delivery can land on: the default branch GitHub reports for the repository. */
async function defaultBranch(host: Host, target: Project) {
  const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
  let branch;
  try {
    branch = await waitForNetwork(host, target.githubHost, GITHUB_WAIT_SECONDS, () =>
      githubDefaultBranch({
        repository: target.name,
        runner,
        host: target.githubHost,
      }),
    );
  } catch (error) {
    if (error instanceof AdapterRefusal && error.reason === 'missing_repository')
      throw new CliRefusal(
        'github_unavailable',
        cures.noSuchRepository(target.name, tokenVariable(host)),
      );
    throw githubUnavailable(
      host,
      error instanceof PlatformUnavailable ? error.failure : undefined,
      error instanceof PlatformUnavailable ? error.retryAfter : undefined,
      target.name,
    );
  }
  // Every later question would get the new name back and take it for another repository.
  if (branch.repository.toLowerCase() !== target.name.toLowerCase())
    throw new CliRefusal(
      'checkout_refused',
      cures.renamed(branch.repository, renamedOrigin(target.repo, branch.repository)),
    );
  if (!isBranchName(branch.name))
    throw new CliRefusal(
      'branch_unsupported',
      'Temrax accepts a default branch name of ASCII letters, digits, ".", "_", "-" and "/".',
    );
  if (target.hostBranch !== undefined && branch.name !== target.hostBranch)
    throw new CliRefusal(
      'wrong_target',
      'The default branch has changed. Fetch it and refresh origin/HEAD before trying again.',
    );
  return branch;
}

export async function checkDefaultBranch(host: Host, target: Project) {
  const { name, tip } = await defaultBranch(host, target);
  if (target.branch !== name || tip !== target.head)
    throw new CliRefusal(
      'base_changed',
      baseBranchMessage(target.branch, name, { host, root: target.repo.repository }),
    );
}

interface OpenPullRow {
  readonly number?: unknown;
  readonly state?: unknown;
  readonly draft?: unknown;
  readonly branch?: unknown;
  readonly source?: unknown;
  readonly head?: unknown;
  readonly target?: unknown;
  readonly ref?: unknown;
  readonly base?: unknown;
}

interface ClosedPullRow {
  readonly number?: unknown;
  readonly state?: unknown;
  readonly merged?: unknown;
  readonly branch?: unknown;
  readonly source?: unknown;
  readonly head?: unknown;
  readonly target?: unknown;
  readonly ref?: unknown;
  readonly commit?: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isSameRepo(row: { readonly source?: unknown; readonly target?: unknown }, name: string) {
  return (
    typeof row.source === 'string' &&
    row.source.toLowerCase() === name.toLowerCase() &&
    row.target === row.source
  );
}

// Only advice to change or publish the branch can be superseded by a dirty checkout.
class BranchAdvice extends CliRefusal {}

function genericPullRefusal(purpose: 'deliver' | 'qa' | 'review', main: string) {
  return new BranchAdvice(
    'pull_refused',
    purpose === 'deliver'
      ? `Push this branch and make exactly one same-repository pull request to ${main} ready.`
      : `Push this branch and open one pull request to ${main} in the same repository.`,
  );
}

async function hasNoOwnCommit(repo: GitRepository, head: string, tip: string) {
  return head === tip || (await isAncestor(repo, head, tip).catch(() => false));
}

export async function checkoutPull(
  host: Host,
  target: Project,
  purpose: 'deliver' | 'qa' | 'review',
  previousHead?: string,
) {
  const { name, branch, head } = target;
  // Bound before the pull request is read, so the pull request cannot choose where it lands.
  const { name: main, tip } = await defaultBranch(host, target);
  await checkTipHost(target.repo, tip, target.githubHost);
  const selector = encodeURIComponent(name.split('/')[0] + ':' + branch);
  const rows = await readGithub(
    host,
    target,
    `pulls?state=open&per_page=${PULLS_PER_PAGE}&head=` + selector,
    'if type == "array" then [.[] | {number,state,draft,branch:.head.ref,source:.head.repo.full_name,head:.head.sha,target:.base.repo.full_name,ref:.base.ref,base:.base.sha}] else . end',
  );
  if (!Array.isArray(rows)) throw genericPullRefusal(purpose, main);
  const branchLabel = safeBranch(branch) ? `branch ${branch}` : 'this branch';

  if (rows.length === 0) {
    // Only look for a merged closed PR when no open PR exists, strictly within the same repository.
    // Paginate through closed PRs for this head so an already-merged PR past the first page is not
    // missed; fail closed if any page is unreadable, malformed, or unexhausted.
    const isClosedRow = (entry: unknown): entry is ClosedPullRow =>
      isRecord(entry) &&
      isPullNumber(entry.number) &&
      entry.state === 'closed' &&
      typeof entry.branch === 'string' &&
      entry.branch.trim().length > 0 &&
      typeof entry.ref === 'string' &&
      entry.ref.trim().length > 0 &&
      typeof entry.head === 'string' &&
      COMMIT_ID.test(entry.head) &&
      (entry.source === null || typeof entry.source === 'string') &&
      (entry.target === null || typeof entry.target === 'string') &&
      (entry.merged === null ||
        (typeof entry.merged === 'string' &&
          ISO_TIMESTAMP.test(entry.merged) &&
          !Number.isNaN(Date.parse(entry.merged)))) &&
      (entry.commit === null ||
        (typeof entry.commit === 'string' && COMMIT_ID.test(entry.commit))) &&
      (entry.merged === null || (typeof entry.commit === 'string' && COMMIT_ID.test(entry.commit)));

    const closedRows: ClosedPullRow[] = [];
    let exhausted = false;
    for (let page = 1; page <= CLOSED_PULLS_MAX_PAGES; page += 1) {
      const endpoint =
        page === 1
          ? `pulls?state=closed&per_page=${PULLS_PER_PAGE}&head=` + selector
          : `pulls?state=closed&per_page=${PULLS_PER_PAGE}&page=${page}&head=` + selector;
      let pageRows: unknown;
      try {
        pageRows = await readGithub(
          host,
          target,
          endpoint,
          'if type == "array" then [.[] | {number,state,merged:.merged_at,branch:.head.ref,source:.head.repo.full_name,head:.head.sha,target:.base.repo.full_name,ref:.base.ref,commit:.merge_commit_sha}] else . end',
        );
      } catch (error) {
        if (error instanceof GithubReadError && error.failure === 'rate_limit') {
          throw new CliRefusal(
            'github_unavailable',
            cures.closedLookupFailed(branchLabel, main, true, error.retryAfter),
          );
        }
        throw new CliRefusal(
          'github_unavailable',
          cures.closedLookupFailed(branchLabel, main, false),
        );
      }
      if (!Array.isArray(pageRows) || !pageRows.every(isClosedRow)) {
        throw new CliRefusal(
          'github_unavailable',
          cures.closedLookupFailed(branchLabel, main, false),
        );
      }
      closedRows.push(...pageRows);
      const matchedOnPage = pageRows.some(
        (entry) =>
          entry.merged !== null &&
          entry.branch === branch &&
          entry.head === head &&
          isSameRepo(entry, name) &&
          entry.ref === main,
      );
      if (matchedOnPage || pageRows.length < PULLS_PER_PAGE) {
        exhausted = true;
        break;
      }
    }
    const mergedRows = closedRows.filter(
      (entry): entry is ClosedPullRow & { number: number; commit: string } =>
        entry.merged !== null &&
        entry.branch === branch &&
        entry.head === head &&
        isSameRepo(entry, name) &&
        typeof entry.commit === 'string' &&
        COMMIT_ID.test(entry.commit),
    );
    const mergedToMain = mergedRows.find((entry) => entry.ref === main);
    if (mergedToMain) {
      throw new CliRefusal(
        'pull_refused',
        `Pull request #${mergedToMain.number} to ${main} is already merged (commit ${mergedToMain.commit}). Nothing left to deliver.`,
      );
    }
    if (!exhausted) {
      throw new CliRefusal(
        'github_unavailable',
        cures.closedLookupFailed(branchLabel, main, false),
      );
    }
    const mergedElsewhere = mergedRows[0];
    if (mergedElsewhere) {
      const other = safeBranch(mergedElsewhere.ref);
      throw new BranchAdvice(
        'pull_refused',
        `Pull request #${mergedElsewhere.number} was merged into ${other ?? 'another branch'}, not the default branch ${main} (commit ${mergedElsewhere.commit}). Nothing reached ${main} yet; deliver from ${other ?? 'that branch'} or open a pull request to ${main}.`,
      );
    }
    if (purpose === 'deliver' && (await hasNoOwnCommit(target.repo, head, tip))) {
      const start =
        branch === main
          ? ' Create a branch for your change first with "git switch -c <name>".'
          : '';
      throw new BranchAdvice(
        'pull_refused',
        `Nothing to deliver yet.${start} Commit your changes and run "${temraxCommand('deliver')}" again.`,
      );
    }
    if (branch === main) {
      throw new BranchAdvice(
        'pull_refused',
        `This checkout is on the default branch ${main}. Create a branch for your change, push it, and open a pull request to ${main} in the same repository.`,
      );
    }
    throw new BranchAdvice(
      'pull_refused',
      `No open pull request found for ${branchLabel} to ${main}. Push this branch and open one pull request to ${main} in the same repository.`,
    );
  }

  const sameRepo = rows.filter(
    (entry): entry is OpenPullRow & { number: number } =>
      isRecord(entry) &&
      isPullNumber(entry.number) &&
      entry.state === 'open' &&
      entry.branch === branch &&
      isSameRepo(entry, name),
  );
  if (rows.length > 1) {
    if (sameRepo.length > 1) {
      const listed = sameRepo
        .map((entry) => `#${entry.number} (to ${safeBranch(entry.ref) ?? 'another branch'})`)
        .join(', ');
      throw new CliRefusal(
        'pull_refused',
        `Found ${sameRepo.length}${sameRepo.length >= PULLS_PER_PAGE ? '+' : ''} open pull requests for ${branchLabel}: ${listed}. Keep only one open pull request to ${main} in the same repository and try again.`,
      );
    }
    throw genericPullRefusal(purpose, main);
  }
  if (sameRepo.length !== 1) throw genericPullRefusal(purpose, main);

  const pull = sameRepo[0]!;
  if (pull.ref !== main) {
    const other = safeBranch(pull.ref);
    throw new CliRefusal(
      'pull_refused',
      `Pull request #${pull.number} targets ${other ?? 'another branch'}, not the default branch ${main}. Retarget pull request #${pull.number} to ${main} in this repository.`,
    );
  }
  if (typeof pull.draft !== 'boolean') throw genericPullRefusal(purpose, main);
  if (purpose === 'deliver' && pull.draft)
    throw new CliRefusal(
      'pull_refused',
      `Pull request #${pull.number} to ${main} is still a draft. Mark it ready for review and run "${temraxCommand('deliver')}" again.`,
    );
  if (typeof pull.base !== 'string' || !COMMIT_ID.test(pull.base))
    throw genericPullRefusal(purpose, main);
  // Only the post-push confirmation may observe the previous head. Return the
  // actual value so that it cannot be mistaken for the verified head.
  if (typeof pull.head !== 'string' || (pull.head !== head && pull.head !== previousHead)) {
    const advice =
      typeof pull.head === 'string' && COMMIT_ID.test(pull.head)
        ? await otherHead(target.repo, head, pull.head)
        : cures.aheadOfGithub;
    if (advice === cures.behindGithub) throw new CliRefusal('pull_refused', advice);
    throw new BranchAdvice('pull_refused', advice);
  }
  if (purpose === 'deliver' && (pull.base === head || tip === head))
    throw genericPullRefusal(purpose, main);
  return { number: pull.number, base: tip, pullBase: pull.base, head: pull.head, main };
}

/**
 * Evaluates `baseChangeImpact` from `@temrax/verify` on the predicted merge commit before running
 * tests, reusing the exact recheck rule and checkout lifecycle of `gate.ts`.
 */
export async function baseImpactBeforeVerify(
  host: Host,
  repo: GitRepository,
  configuration: BaseConfiguration,
  pullBase: string,
  merge: { readonly commit: string; readonly tree: string },
  moved: readonly string[],
) {
  if (moved.length === 0) return null;
  const environment = stepEnvironment(
    host.platform,
    host.environment,
    configuration.settings.stack.environment,
  );
  if (environment === null)
    throw new CliRefusal(
      'environment_ambiguous',
      'a variable of the step environment is given twice',
    );
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  const parent = join(places.state, 'gate', 'checkouts');
  mkdirSync(parent, { recursive: true });
  const folder = newCheckout(parent, 'recheck');
  try {
    try {
      await addCheckout(repo, merge.commit, folder);
    } catch (error) {
      if (error instanceof LocalGitFailure)
        throw new CliRefusal('checkout_unusable', 'the checkout of the merge commit failed');
      throw error;
    }
    const checkout = { repository: folder, git: repo.git };
    return await ownCheckout(host, folder, async (verifying) => {
      const adapter = installedAdapter(host, checkout, configuration, merge.tree, {
        profile: { environment },
        places: verifying,
      });
      return await baseChangeImpact(
        { repository: repo, base: pullBase, adapter },
        moved,
        configuration.digest,
      );
    });
  } finally {
    await removeCheckout(repo, folder);
    forgetMaker(folder);
  }
}

function readSingleOriginUrl(repo: GitRepository): string | null {
  const raw = readCheckedGit(repo, [
    'config',
    '--no-includes',
    '--null',
    '--get-all',
    'remote.origin.url',
  ]);
  if (!raw) return null;
  const match = /^([^\0\r\n]+)\0$/u.exec(raw);
  return match ? match[1]! : null;
}

/**
 * Resolves a single non-GitHub origin for conditional Git push delivery, or `null` when the
 * checkout belongs on the GitHub path (including `github.com`, `ssh.github.com`, GitHub SSH
 * aliases, configured GitHub Enterprise `githubHost`, missing/multiple origins, or
 * non-repositories).
 */
async function nonGithubOrigin(host: Host, root: string): Promise<PushOrigin | null> {
  let git: string;
  try {
    git = gitExecutable(host, parseOptions([], {}));
  } catch {
    return null;
  }
  try {
    checkProvenance(root, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: git },
    ]);
  } catch {
    throw new CliRefusal(
      'checkout_refused',
      `Temrax and git must be installed outside the repository checkout. Move the tools outside the checkout and run "${temraxCommand('deliver')}" again.`,
    );
  }
  const repo = { repository: root, git };
  const address = readSingleOriginUrl(repo);
  if (address === null) {
    const top = readCheckedGit(repo, ['rev-parse', '--show-toplevel']);
    const urls =
      top === null
        ? []
        : (
            readCheckedGit(repo, ['config', '--no-includes', '--get-all', 'remote.origin.url']) ??
            ''
          )
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter(Boolean);
    if (top === null || urls.length !== 1)
      throw new CliRefusal('checkout_refused', await checkoutRefusalMessage(repo));
    return null;
  }
  const parsed = parsePushOrigin(address, (alias) => resolveSshConfigHost(host.home, alias));
  if (parsed.kind === 'github') return null;
  // Never steal a configured GitHub Enterprise checkout from the GitHub path.
  if ((await pinnedGithubHost(repo)) !== null) return null;
  if (parsed.kind === 'refused') {
    const deliver = temraxCommand('deliver');
    const top = readCheckedGit(repo, ['rev-parse', '--show-toplevel']);
    if (top === null) throw new CliRefusal('checkout_refused', await checkoutRefusalMessage(repo));
    try {
      if (realpathSync.native(top.trim()) !== realpathSync.native(root))
        throw new CliRefusal(
          'checkout_refused',
          `Run "${deliver}" from the root folder of your Git repository, not a subfolder.`,
        );
    } catch (error) {
      if (error instanceof CliRefusal) throw error;
      throw new CliRefusal(
        'checkout_refused',
        `Run "${deliver}" from the root folder of your Git repository, not a subfolder.`,
      );
    }
    const untrusted = await untrustedConfigurationKeys(repo);
    if (untrusted.length > 0)
      throw new CliRefusal('checkout_refused', cures.gitSettings(untrusted));
    throw new CliRefusal(
      'checkout_refused',
      parsed.reason === 'credentials_in_url'
        ? `The "origin" remote contains a password in its URL. Remove the password from "origin" and use a Git credential helper or SSH, then run "${deliver}" again.`
        : `This delivery target is not supported in this version: Temrax delivers over HTTPS or SSH only. Nothing was changed. Change the "origin" remote to an https:// or SSH address, or run "${temraxCommand('verify run')}" locally.`,
    );
  }
  return parsed.origin;
}

export async function deliver(argv: readonly string[], host: Host) {
  const requestFile = parseOptions(argv, { '--request-file': 'value' }).value('--request-file');
  const root = process.cwd();
  const origin = await nonGithubOrigin(host, root);
  if (origin === null) return deliverProject(host, { ...(await project(host, root)), requestFile });
  if (requestFile !== undefined)
    throw new CliRefusal('invalid_option', 'option --request-file is for a delivery on GitHub');
  return deliverGitHost(host, root, origin);
}

function checkCommandNames(stack: BaseConfiguration['settings']['stack']): ReadonlySet<string> {
  return new Set(
    commandsOf(stack)
      .filter(({ format }) => isCheckFormat(format))
      .map(({ name }) => name),
  );
}

function collectVerifiedCases(
  originalCases: VerifiedCases | null,
  verification: Awaited<ReturnType<typeof verifyMerge>>,
  checkNames: ReadonlySet<string>,
  obligations: unknown,
): VerifiedCases | null {
  if (originalCases !== null) return originalCases;
  if (verification?.execution?.outcome !== 'executed') return null;
  const labels = new Map<string, string>();
  if (Array.isArray(obligations)) {
    for (const item of obligations) {
      if (
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { step?: unknown }).step === 'string' &&
        typeof (item as { label?: unknown }).label === 'string'
      ) {
        labels.set((item as { step: string }).step, (item as { label: string }).label);
      }
    }
  }
  let passed = 0;
  let skipped = 0;
  let checks = 0;
  let counted = false;
  for (const entry of verification.execution.obligations) {
    if ('cases' in entry && entry.cases !== null) {
      const label = labels.get(entry.step);
      if (label !== undefined && checkNames.has(label)) checks += entry.cases.passed;
      else {
        passed += entry.cases.passed;
        skipped += entry.cases.skipped;
      }
      counted = true;
    }
  }
  return counted ? { passed, skipped, ...(checks > 0 ? { checks } : {}) } : null;
}

function writeBlockedVerification(
  host: Host,
  line: string,
  verification: Awaited<ReturnType<typeof verifyMerge>>,
) {
  const {
    stage,
    stopped,
    reason,
    detail,
    hint,
    environmentHint,
    failures,
    commands,
    skippedCommands,
    retried,
  } = JSON.parse(line);
  const found = {
    ...(commands === undefined ? {} : { commands }),
    ...(skippedCommands === undefined ? {} : { skippedCommands }),
    ...(retried === undefined ? {} : { retried }),
  };
  host.write(
    JSON.stringify({
      command: 'deliver',
      exit: EXIT.domainBlocked,
      outcome: 'blocked',
      stage: stage ?? stopped ?? 'execution',
      reason:
        verification?.admission?.outcome === 'refused'
          ? verification.admission.reason
          : (reason ?? verification?.result.reason ?? 'verification_failed'),
      detail,
      hint,
      ...(environmentHint === undefined ? {} : { environmentHint }),
      failures,
      ...found,
    }),
  );
  return EXIT.domainBlocked;
}

function missingBaseRefusal(repo: GitRepository, target: string, host: string) {
  if (readCheckedGit(repo, ['rev-parse', '--is-shallow-repository'])?.trim() === 'true')
    return new CliRefusal(
      'base_changed',
      `This clone holds only part of the branch history. Run "git fetch --unshallow", then "${temraxCommand('deliver')}" again.`,
    );
  return new BranchAdvice('base_changed', targetBranchMovedMessage(target, host));
}

async function handleBranchAdvice(host: Host, repo: GitRepository, head: string, error: unknown) {
  if (!(error instanceof BranchAdvice)) throw error;
  if (await blockDirtyTree(host, repo, head)) return EXIT.domainBlocked;
  if (error.code !== 'merge_conflict') throw error;
  host.write(
    JSON.stringify({
      command: 'deliver',
      exit: EXIT.domainBlocked,
      outcome: 'merge_refused',
      merge: { refused: 'merge_conflict' },
      message: error.message,
      judgements: 0,
      decision: null,
      report: null,
    }),
  );
  return EXIT.domainBlocked;
}

/** Refine an existing stop only. A failed lookup must leave the original refusal intact. */
async function blockDirtyTree(host: Host, repo: GitRepository, head: string): Promise<boolean> {
  const difference = await workingTreeDifference(repo, head).catch(() => null);
  if (difference === null) return false;
  let hint: string;
  if (difference === 'dirty_tree_line_endings') {
    hint = treeDifferenceHint(difference, null);
  } else {
    const dirty = await safeDirtyTreeStatus(repo);
    const onlyUntracked = (dirty?.trackedOrStaged.length ?? 0) === 0;
    hint =
      (onlyUntracked ? await untrackedCure(repo, head, host) : null) ??
      treeDifferenceHint(difference, dirty);
  }
  host.write(
    JSON.stringify({
      command: 'deliver',
      exit: EXIT.domainBlocked,
      outcome: 'blocked',
      stage: 'admission',
      reason: difference,
      hint,
    }),
  );
  return true;
}

/**
 * Single-user delivery to any non-GitHub Git host (GitLab, Bitbucket, Gitea, self-hosted).
 * Verifies the exact commit locally, requires that the commit is already pushed to the user's
 * remote branch (so local hooks and server rules ran), and advances the remote default branch
 * from its exact verified base via an isolated conditional push.
 */
export async function deliverGitHost(host: Host, root: string, origin: PushOrigin) {
  const deliver = temraxCommand('deliver');
  const git = gitExecutable(host, parseOptions([], {}));
  const repo = { repository: root, git };
  try {
    checkProvenance(root, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: git },
    ]);
  } catch {
    throw new CliRefusal(
      'checkout_refused',
      `Temrax and git must be installed outside the repository checkout. Move the tools outside the checkout and run "${deliver}" again.`,
    );
  }
  const top = readCheckedGit(repo, ['rev-parse', '--show-toplevel']);
  if (top === null) throw new CliRefusal('checkout_refused', notCheckoutMessage(repo));
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(repo.repository))
      throw new CliRefusal(
        'checkout_refused',
        `Run "${deliver}" from the root folder of your Git repository, not a subfolder.`,
      );
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal(
      'checkout_refused',
      `Run "${deliver}" from the root folder of your Git repository, not a subfolder.`,
    );
  }
  const untrusted = await untrustedConfigurationKeys(repo);
  if (untrusted.length > 0) throw new CliRefusal('checkout_refused', cures.gitSettings(untrusted));

  const symref = readCheckedGit(repo, ['symbolic-ref', '--quiet', 'HEAD']);
  const branchMatch = symref ? /^refs\/heads\/([^\r\n]+)\r?\n$/u.exec(symref) : null;
  const branch = branchMatch?.[1] ?? null;
  if (branch === null)
    throw new CliRefusal(
      'checkout_refused',
      `This checkout is on a detached HEAD, not a branch. Run "git switch <branch>" or "git switch -c <branch>", then run "${deliver}" again.`,
    );
  if (!isBranchName(branch))
    throw new CliRefusal(
      'branch_unsupported',
      'Temrax accepts a branch name of ASCII letters, digits, ".", "_", "-" and "/".',
    );
  const head = await resolveCommit(repo, 'HEAD');
  if (head === null)
    throw new CliRefusal(
      'checkout_refused',
      `This branch has no commits yet. Commit your changes, push your branch, and run "${deliver}" again.`,
    );

  sayEarlierRun(host, head);
  return deliverToRemote(host, repo, origin, branch, head).catch((error: unknown) =>
    handleBranchAdvice(host, repo, head, error),
  );
}

async function deliverToRemote(
  host: Host,
  repo: GitRepository,
  origin: PushOrigin,
  branch: string,
  head: string,
) {
  const deliver = temraxCommand('deliver');
  const objectFormat = head.length === 64 ? 'sha256' : 'sha1';
  const remote = await inspectRemoteBranches(host, repo, origin, branch, objectFormat);
  if (branch === remote.target) {
    throw new BranchAdvice(
      'pull_refused',
      `This checkout is on the default branch ${remote.target}. Create a branch for your change, push it, and run "${deliver}" again.`,
    );
  }
  // The isolated push runs no local hooks, so require that the user already pushed this exact commit.
  if (remote.branchTip !== head) {
    const first = (await hasNoOwnCommit(repo, head, remote.targetTip)) ? 'commit' : 'push';
    throw new BranchAdvice('branch_unpushed', pushBranchFirstMessage(branch, first));
  }

  rememberDefaultBranch(host, repo.repository, `refs/remotes/origin/${remote.target}`);

  const localTarget = await resolveCommit(repo, remote.targetTip);
  if (localTarget === null) throw missingBaseRefusal(repo, remote.target, origin.displayHost);

  const configuration = await checkedBase(repo, remote.targetTip).catch((error: unknown) => {
    if (isGitFailure(error)) throw new CliRefusal('git_failed', gitCure(repo.git));
    if (
      error instanceof PlanStopped &&
      (error.stop === 'commands_unsupported' || error.stop === 'format_unknown')
    )
      throw new CliRefusal(
        error.stop,
        `The configuration on ${remote.target} cannot be used: ${JSON.stringify(error.detail)}`,
      );
    if (error instanceof PlanStopped && error.stop !== 'base_unresolved') {
      const message = baseCure(error.stop, error.detail);
      if (message !== null) throw new CliRefusal('base_changed', message, error.issue);
    }
    return null;
  });
  if (!configuration) {
    throw new BranchAdvice(
      'base_changed',
      targetBranchMovedMessage(remote.target, origin.displayHost),
    );
  }

  const { config } = configuration;
  // Defense-in-depth: never push on the non-GitHub path if the discovered base pins Enterprise.
  if (fromVersion10(config) && config.githubHost !== undefined)
    throw new CliRefusal(
      'github_host_mismatch',
      `The default branch pins GitHub host ${config.githubHost}, so ${deliver} requires a single origin on ${config.githubHost} (origin points to ${origin.displayHost}). Check "git remote -v" or update githubHost on the default branch.`,
    );
  const governance = mergeGovernanceSettings(config);
  if (
    operationSettings(config).mode !== 'single-user' ||
    (fromVersion10(config) && config.teamCheck !== undefined)
  )
    throw new CliRefusal(
      'delivery_mode',
      `Team mode is not supported on ${origin.displayHost} yet. Use single-user mode with required verification and gate here, or use GitHub for team mode.`,
    );
  if (
    configuration.settings.verify.effectLevel !== 'required' ||
    governance.gate.effectLevel !== 'required'
  )
    throw new CliRefusal(
      'delivery_mode',
      'Use a single-user base with required verification and gate.',
    );
  const hasRequiredReviews = reviewSettings(config).required.length > 0;
  const hasRequiredQa = fromVersion8(config) && (config.qa?.required ?? []).length > 0;
  const hasApprovers = governance.approvers.length > 0;
  const hasQueue = queueGateStage(config).stage !== 'absent';
  if (hasRequiredReviews || hasRequiredQa || hasApprovers || hasQueue)
    throw new CliRefusal(
      'delivery_mode',
      `Required reviews, QA plans, approvals, and merge queues are not supported on ${origin.displayHost} yet.`,
    );

  if (remote.targetTip === head) {
    throw new BranchAdvice(
      'base_changed',
      `This branch has no commits ahead of ${remote.target}. Commit your changes, push your branch, and run "${deliver}" again.`,
    );
  }
  if (!(await isAncestor(repo, remote.targetTip, head)))
    throw missingBaseRefusal(repo, remote.target, origin.displayHost);

  const checkedPython =
    configuration.settings.stack.adapter === 'python'
      ? resolvePythonEnvironment(repo, host.environment, host.platform, { allowFlagHint: false })
      : undefined;
  const python =
    checkedPython !== undefined && checkedPython.projectEnvironment === undefined
      ? checkedPython.executable
      : undefined;
  const proof = await prepareProof(host, {
    repo,
    config,
    base: remote.targetTip,
    head,
    site: origin.displayHost,
    repository: origin.path,
    branch,
  });
  if (!proof) return EXIT.domainBlocked;
  host.terminal?.()?.show(cures.deliveryStartNotice);

  let original: string | null = null;
  let originalCases: VerifiedCases | null = null;
  let originalCandidate: string | null = null;
  let line = '{}';
  const verification = await verifyMerge(
    host,
    { ...repo, reusable: proof.reusable },
    remote.targetTip,
    repositoryHead(),
    python,
    (digest, cases, candidate) => {
      original = digest;
      originalCases = cases;
      originalCandidate = candidate;
    },
    (written) => {
      line = written;
    },
  );
  const { commands, skippedCommands, retried, pythonEnvironment, obligations } = JSON.parse(line);
  const found = {
    ...(commands === undefined ? {} : { commands }),
    ...(skippedCommands === undefined ? {} : { skippedCommands }),
    ...(retried === undefined ? {} : { retried }),
    ...(pythonEnvironment === undefined ? {} : { pythonEnvironment }),
  };
  const green =
    original ??
    (verification?.result.mode === 'required' && verification.result.verdict === 'passed'
      ? verification.green
      : null);
  if ((await resolveCommit(repo, 'HEAD')) !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
  const checked = { verification, original: originalCandidate, passed: !!green, line };
  await rememberChecks(host, repo, head, checked);
  if (!green) return writeBlockedVerification(host, line, verification);

  const verifiedCandidate = verification ? verification.result.candidate : originalCandidate;
  if (verifiedCandidate !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');

  const finish = await proof.compare(green, head);
  if (!finish) return EXIT.domainBlocked;
  const tree = await treeOf(repo, head);
  if (ownerMerges(config)) {
    const current = await inspectRemoteBranches(host, repo, origin, branch, objectFormat);
    if (current.target !== remote.target || current.targetTip !== remote.targetTip)
      throw new BranchAdvice(
        'stale_base',
        targetBranchMovedMessage(remote.target, origin.displayHost),
      );
    if (current.branchTip !== head || (await resolveCommit(repo, 'HEAD')) !== head)
      throw new CliRefusal('head_changed', 'The verified branch moved. Start delivery again.');
    const base = remote.targetTip;
    const recorded = await finish({
      subject: { base, head, tree },
      review: null,
      landed: false,
      decisionStored: true,
    });
    host.write(
      JSON.stringify({
        command: 'deliver',
        exit: EXIT.passed,
        hint: cures.ownerMerge(
          remote.target,
          base,
          head,
          'Merge on ' + origin.displayHost + ' as you normally do.',
        ),
        ...(recorded.sentence && { message: recorded.sentence }),
        outcome: 'verified',
        next: { merge: null, collect: null },
        proof: recorded.proof,
        host: origin.displayHost,
        target: remote.target,
        base,
        head,
        tree,
        green,
        ...found,
      }),
    );
    return EXIT.passed;
  }
  const push = await pushConditionally(host, repo, origin, {
    target: remote.target,
    base: remote.targetTip,
    head,
  });
  if (push.outcome === 'refused') {
    if (push.kind === 'stale_base')
      throw new BranchAdvice(
        'stale_base',
        targetBranchMovedMessage(remote.target, origin.displayHost),
      );
    if (push.kind === 'branch_protected')
      throw new CliRefusal(
        'branch_protected',
        branchProtectedMessage(remote.target, origin.displayHost, head),
      );
    if (push.kind === 'auth_required')
      throw new CliRefusal(
        'auth_required',
        `Git could not sign in to ${origin.displayHost} non-interactively. Sign in with your Git credential helper or SSH agent, then run "${deliver}" again.`,
      );
    const reason = push.reason ?? 'unknown';
    const pushMessage =
      reason === 'not_allowed'
        ? `The push to ${remote.target} on ${origin.displayHost} failed (not allowed: write access was refused). Check your push permissions on ${origin.displayHost}, then run "${deliver}" again.`
        : reason === 'hook_refused'
          ? `The push to ${remote.target} on ${origin.displayHost} failed (hook refused by the remote). Run "git fetch origin" and check the repository hooks or commit rules on ${origin.displayHost} before running "${deliver}" again.`
          : reason === 'protected'
            ? `The push to ${remote.target} on ${origin.displayHost} failed (protected by remote rules). Run "git fetch origin" and check the branch protection rules for ${remote.target} on ${origin.displayHost} before running "${deliver}" again.`
            : `The push to ${remote.target} on ${origin.displayHost} failed (reason unknown). Run "git fetch origin" to check whether ${remote.target} moved, is protected, or rejected the push on ${origin.displayHost} before running "${deliver}" again.`;
    throw new CliRefusal('push_failed', pushMessage);
  }
  if (push.outcome === 'unconfirmed')
    throw new CliRefusal(
      'update_unconfirmed',
      `The push to ${remote.target} on ${origin.displayHost} exited without error, but Temrax could not confirm that ${remote.target} now points to ${head.slice(0, 7)}. Check ${remote.target} on ${origin.displayHost} before retrying.`,
    );

  // Best-effort forward-only refresh of local origin/<target> so immediate observe/ui see the
  // confirmed delivery without requiring a manual `git fetch`.
  await advanceOriginTrackingRef(repo, remote.target, head);

  const verifiedCases = collectVerifiedCases(
    originalCases,
    verification,
    checkCommandNames(configuration.settings.stack),
    obligations,
  );
  // A confirmed update cannot be undone by a local recording failure. Never ask for a second push.
  let warning = '';
  try {
    await gitGovernanceStore(repo, 'gate-decision').add({
      schemaVersion: 2,
      kind: 'gate-decision',
      decision: 'merge',
      effectLevel: 'required',
      subject: {
        host: origin.host,
        port: origin.port,
        path: origin.path,
        target: remote.target,
        base: remote.targetTip,
        head,
        tree,
      },
      inputs: { verify: green },
    });
  } catch {
    warning =
      ' The push succeeded, but Temrax could not record it for local observation. Do not push again.';
  }
  const recorded = await finish({
    subject: { base: remote.targetTip, head, tree },
    review: null,
    landed: true,
    decisionStored: warning === '',
  });
  const message =
    (recorded.sentence ? recorded.sentence + ' ' : '') +
    deliveryGitHostMergedMessage({
      cases: verifiedCases,
      head,
      base: remote.targetTip,
      target: remote.target,
      host: origin.displayHost,
    }) +
    warning;
  const cleanup = postMergeNext(repo, remote.target, host.platform);
  host.write(
    JSON.stringify({
      message,
      command: 'deliver',
      exit: EXIT.passed,
      outcome: 'merged',
      transport: 'git-push',
      ...cleanup,
      proof: recorded.proof,
      host: origin.displayHost,
      target: remote.target,
      base: remote.targetTip,
      head,
      green,
      ...found,
    }),
  );
  return EXIT.passed;
}

export async function deliverProject(host: Host, target: Project, git = branchGit) {
  const delivered: { readonly pullRequest: number; readonly main: string }[] = [];
  sayEarlierRun(host, target.head);
  // A caller with an already resolved project can enter here without the CLI dispatcher.
  const exit = await withFolderChecks(() =>
    decide(host, target, git, (config, pullRequest, main) => {
      if (!ownerMerges(config) && collectsAfterDelivery(config))
        delivered.push({ pullRequest, main });
    }).catch((error: unknown) => handleBranchAdvice(host, target.repo, target.head, error)),
  );
  const { repo, name, gh } = target;
  const completed = delivered[0];
  if (completed !== undefined)
    startCollection(host, {
      checkout: repo.repository,
      name,
      pullRequest: completed.pullRequest,
      main: `refs/remotes/origin/${completed.main}`,
      git: repo.git,
      gh,
    });
  return exit;
}

function conflictMessage(files: readonly string[], main: string): string {
  const names = files.slice(0, 5).join(', ');
  const more = files.length > 5 ? ` and ${files.length - 5} more` : '';
  const conflict = names ? `Merge conflict in ${names}${more}.` : 'Merge conflict.';
  return (
    `${conflict} Run "git fetch origin", then "git merge origin/${main}". ` +
    'Resolve the conflicts, run "git add -- <file>" for each resolved file, then "git commit" and "git push". ' +
    `Run "${temraxCommand('deliver')}" again.`
  );
}

async function decide(
  host: Host,
  target: Project,
  git: typeof branchGit,
  configured: (config: EffectiveConfig, pullRequest: number, main: string) => void,
) {
  const { repo, head } = target;
  const pull = await checkoutPull(host, target, 'deliver');
  await fetchMovedMain(target, pull);
  rememberDefaultBranch(host, repo.repository, `refs/remotes/origin/${pull.main}`);
  const configuration = await checkedBase(repo, pull.base).catch((error: unknown) => {
    if (isGitFailure(error)) throw new CliRefusal('git_failed', gitCure(repo.git));
    // Fetching the base again does not cure what it says about test commands.
    if (
      error instanceof PlanStopped &&
      (error.stop === 'commands_unsupported' || error.stop === 'format_unknown')
    )
      throw new CliRefusal(
        error.stop,
        `The configuration on ${pull.main} cannot be used: ${JSON.stringify(error.detail)}`,
      );
    // A base that is not here yet has the sentence below. Every other stop names its own cause.
    if (error instanceof PlanStopped && error.stop !== 'base_unresolved') {
      const message = baseCure(error.stop, error.detail);
      if (message !== null) throw new CliRefusal('base_changed', message, error.issue);
    }
    return null;
  });
  const base = configuration ? await mergeBase(repo, pull.base, head) : null;
  if (!configuration || !base) {
    throw new BranchAdvice('base_changed', staleBaseHint(pull.main));
  }
  if (base === head) {
    throw new BranchAdvice(
      'base_changed',
      `This branch has no commits ahead of ${pull.main}. Commit your changes and run "${temraxCommand('deliver')}" again.`,
    );
  }
  if (
    operationSettings(configuration.config).mode !== 'single-user' ||
    configuration.settings.verify.effectLevel !== 'required' ||
    mergeGovernanceSettings(configuration.config).gate.effectLevel !== 'required'
  )
    throw new CliRefusal(
      'delivery_mode',
      'Use a single-user base with required verification and gate.',
    );
  if (base !== pull.base) {
    const previous = await checkedBase(repo, base).catch(() => null);
    if (!previous || previous.digest !== configuration.digest)
      throw new CliRefusal(
        'base_changed',
        `Include the current configuration of ${pull.main} before delivery.`,
      );
  }
  // The gate needs this merge in any case. What keeps Git from it is said before the tests.
  let conflicts: readonly string[] = [];
  const merged = await mergeCommit(repo, pull.base, head, (files) => {
    conflicts = files;
  }).catch((error: unknown) => {
    throw error instanceof LocalGitFailure ? mergeRefused(error, repo.git) : error;
  });
  let moved: readonly string[] = [];
  if (base !== pull.base) {
    if ('conflict' in merged)
      throw new BranchAdvice('merge_conflict', conflictMessage(conflicts, pull.main));
    const authored = new Set(await changedPaths(repo, base, head));
    moved = await changedPaths(repo, base, pull.base);
    if (moved.some((path) => authored.has(path)))
      throw new CliRefusal(
        'base_changed',
        `Include overlapping changes from ${pull.main} before delivery.`,
      );
  }
  const checkedPython =
    configuration.settings.stack.adapter === 'python'
      ? resolvePythonEnvironment(repo, host.environment, host.platform, { allowFlagHint: false })
      : undefined;
  // Pass --python only for external interpreters; an in-project venv is resolved directly by
  // verifyMerge under the same gitignored/untracked/external-home checks.
  const python =
    checkedPython !== undefined && checkedPython.projectEnvironment === undefined
      ? checkedPython.executable
      : undefined;
  const proof = await prepareProof(host, {
    repo,
    config: configuration.config,
    base: pull.base,
    head,
    site: target.githubHost,
    repository: target.name.toLowerCase(),
    branch: target.branch,
    reviewRequired: async () => {
      if ('conflict' in merged) return false;
      const paths = await changedPaths(repo, pull.base, merged.commit);
      return deliveryDuties(configuration.config, paths).reviewers.length > 0;
    },
  });
  if (!proof) return EXIT.domainBlocked;
  let noticed = false;
  const showStartNotice = () => {
    if (noticed) return;
    noticed = true;
    host.terminal?.()?.show(cures.deliveryStartNotice);
  };
  if (base !== pull.base && !('conflict' in merged)) {
    if (moved.length > 0) showStartNotice();
    const impact = await baseImpactBeforeVerify(
      host,
      repo,
      configuration,
      pull.base,
      merged,
      moved,
    );
    const older = pull.pullBase !== pull.base;
    const update =
      impact?.reason === 'test_impact' || (impact === null && older && moved.length > 0);
    if (update && (await supportsRefresh(target, pull, configuration))) {
      return ownCheckout(host, repo.repository, async (places) => {
        const refresh = await mergeMain(
          host,
          target,
          pull,
          { base, tree: merged.tree, moved },
          checkoutPull,
          git,
        );
        configured(configuration.config, pull.number, pull.main);
        const updated = { ...pull, head: refresh.head };
        return verifyAndDeliver(
          host,
          { ...target, head: refresh.head },
          {
            pull: updated,
            proof,
            base: pull.base,
            configuration,
            python,
            merged: await mergeCommit(repo, pull.base, refresh.head),
            refresh: { ...refresh, places },
          },
        );
      });
    }
    if (impact !== null) throw new BranchAdvice('base_changed', staleBaseHint(pull.main));
    if (older)
      throw new BranchAdvice(
        'base_changed',
        `GitHub still records an older base for pull request #${pull.number} while ${pull.main} moved. Run "git fetch origin", then "git merge origin/${pull.main}", push the branch, and run "${temraxCommand('deliver')}" again.`,
      );
  } else if (pull.pullBase !== pull.base) {
    throw new BranchAdvice(
      'base_changed',
      `GitHub still records an older base for pull request #${pull.number} than ${pull.main}. Push or wait a few seconds for GitHub to refresh the pull request, then run "${temraxCommand('deliver')}" again.`,
    );
  }
  configured(configuration.config, pull.number, pull.main);
  showStartNotice();
  return verifyAndDeliver(host, target, { pull, base, configuration, merged, python, proof });
}

async function verifyAndDeliver(
  host: Host,
  target: Project,
  {
    pull,
    base,
    configuration,
    merged,
    python,
    proof,
    refresh,
  }: {
    proof: PreparedProof;
    pull: Awaited<ReturnType<typeof checkoutPull>>;
    base: string;
    configuration: BaseConfiguration;
    merged: Awaited<ReturnType<typeof mergeCommit>>;
    python: string | undefined;
    refresh?: Refresh & { places: OwnedPlaces };
  },
) {
  const { repo, name, gh, head } = target;
  // Verify against the branch point. Only the gate can accept the actual merge
  // after checking every path moved by the current base for test impact.
  let original: string | null = null;
  let originalCases: VerifiedCases | null = null;
  let originalCandidate: string | null = null;
  let line = '{}';
  const verification = await verifyMerge(
    host,
    { ...repo, ...(refresh && { places: refresh.places }), reusable: proof.reusable },
    base,
    repositoryHead(),
    python,
    (digest, cases, candidate) => {
      original = digest;
      originalCases = cases;
      originalCandidate = candidate;
    },
    (written) => {
      line = written;
    },
  );
  // The user sees what verification knows: where it stopped, why, what failed and what to do next.
  const {
    stage,
    stopped,
    reason,
    detail,
    hint,
    failures,
    commands,
    skippedCommands,
    retried,
    submodules,
    pythonEnvironment,
    obligations,
  } = JSON.parse(line);
  const found = {
    ...(submodules ? { submodules } : {}),
    ...(commands === undefined ? {} : { commands }),
    ...(skippedCommands === undefined ? {} : { skippedCommands }),
    ...(retried === undefined ? {} : { retried }),
    ...(pythonEnvironment === undefined ? {} : { pythonEnvironment }),
  };
  const green =
    original ??
    (verification?.result.mode === 'required' && verification.result.verdict === 'passed'
      ? verification.green
      : null);
  const checked = { verification, original: originalCandidate, passed: !!green, line };
  await rememberChecks(host, repo, head, checked);
  if (!green) {
    host.write(
      JSON.stringify({
        command: 'deliver',
        exit: EXIT.domainBlocked,
        outcome: 'blocked',
        stage: stage ?? stopped ?? 'execution',
        reason:
          verification?.admission?.outcome === 'refused'
            ? verification.admission.reason
            : (reason ?? verification?.result.reason ?? 'verification_failed'),
        // JSON leaves out what verification did not say.
        detail,
        hint: refresh ? [hint, localMergeHint()].filter(Boolean).join(' ') : hint,
        failures,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  if ((verification ? verification.result.candidate : originalCandidate) !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
  const finish = await proof.compare(green, head, refresh ? localMergeHint() : undefined);
  if (!finish) return EXIT.domainBlocked;
  const verifiedCases = collectVerifiedCases(
    originalCases,
    verification,
    checkCommandNames(configuration.settings.stack),
    obligations,
  );
  const own = commandsOf(configuration.settings.stack).length > 0;
  const merge = 'conflict' in merged ? pull.head : merged.commit;
  const images = await imageDelivery(host, target, pull, base, configuration.config, green, own, {
    merge,
  });
  if (images.blocked) {
    const { blocked: _blocked, ...stop } = images;
    host.write(
      JSON.stringify({
        command: 'deliver',
        exit: EXIT.domainBlocked,
        outcome: 'blocked',
        ...stop,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  const changed = 'conflict' in merged ? [] : await changedPaths(repo, pull.base, merged.commit);
  let duties = deliveryDuties(configuration.config, changed);
  let dutiesBase = pull.base;
  let suggestRequest = proof.suggestRequest;
  let currentImageChecks = images.imageChecks;
  let gateAnswer: DeliveryAnswer | undefined;
  const answering: Host = {
    ...host,
    write: (answer) => {
      const parsed = JSON.parse(answer) as DeliveryAnswer;
      const imageBlocked =
        parsed['outcome'] === 'blocked' &&
        typeof parsed['reason'] === 'string' &&
        parsed['reason'].startsWith('image_');
      const extra = {
        ...found,
        ...(reviews.length > 0 ? { reviews } : {}),
        ...(imageBlocked || !currentImageChecks ? {} : { imageChecks: currentImageChecks }),
      };
      const message =
        parsed['outcome'] === 'merged'
          ? deliveryMergedMessage({
              cases: verifiedCases,
              head,
              pullRequest: pull.number,
              branch: pull.main,
            })
          : undefined;
      const rawReport = parsed['report'];
      const report =
        rawReport !== null &&
        typeof rawReport === 'object' &&
        !Array.isArray(rawReport) &&
        'status' in rawReport &&
        (rawReport.status === 'reported' || rawReport.status === 'repeated')
          ? {
              ...rawReport,
              where: `local Git ref refs/temrax/reports/${pull.number} (not a pull request comment)`,
            }
          : rawReport;
      const cleanup =
        parsed['outcome'] === 'merged' ? postMergeNext(repo, pull.main, host.platform) : {};
      const cure =
        parsed.decision != null ? gateCure(parsed.decision, duties, suggestRequest) : null;
      gateAnswer = {
        ...(message === undefined ? {} : { message }),
        ...parsed,
        ...cleanup,
        ...(rawReport === undefined ? {} : { report }),
        ...extra,
        ...(cure === null ? {} : { hint: cure }),
      };
    },
  };
  await refresh?.publish();
  // The review module loads here: it imports this one, and a load from the top closes a cycle.
  let reviews: Record<string, unknown>[] = [];
  if (
    operationSettings(configuration.config).mode === 'single-user' &&
    reviewSettings(configuration.config).required.length > 0
  ) {
    const { startDueReviews } = await import('./review.ts');
    reviews = await startDueReviews(
      host,
      {
        ...repo,
        name,
        gh,
        number: pull.number,
        githubHost: target.githubHost,
        branch: target.branch,
        base: pull.base,
        head,
        requestFile: target.requestFile,
      },
      (sentence) => {
        const terminal = host.terminal?.();
        if (terminal) terminal.show(sentence);
        else host.output('stderr', Buffer.from(`${sentence}\n`));
      },
    );
  }
  const expected = { ...pull, owner: ownerMerges(configuration.config), fixedBase: !!refresh };
  try {
    return await gateVerified(answering, repo, name, gh, expected, green, {
      binding: images.binding,
      recheck: async (freshPull, freshConfig, freshMerge, knownOrder) => {
        if (freshPull.base !== dutiesBase) {
          duties = deliveryDuties(
            freshConfig,
            await changedPaths(repo, freshPull.base, freshMerge),
          );
          suggestRequest = await proof.suggestOn(freshPull.base);
          dutiesBase = freshPull.base;
        }
        return imageDelivery(
          host,
          target,
          { base: freshPull.base, head: freshPull.head, number: freshPull.id },
          (await mergeBase(repo, freshPull.base, freshPull.head).catch(() => null)) ?? '',
          freshConfig,
          green,
          commandsOf(evidenceSettings(freshConfig).stack).length > 0,
          {
            merge: freshMerge,
            ...(knownOrder === undefined ? {} : { order: knownOrder }),
          },
        );
      },
      onUpdate: (updated) => {
        currentImageChecks = updated.imageChecks;
      },
    });
  } finally {
    if (gateAnswer) {
      const { decision, outcome } = gateAnswer;
      // A step that asks for a review is no help once the user's limit refuses it. The review module
      // loads here: it imports this one, and a load from the top closes a cycle that stops the program.
      const { usedRounds } = await import('./review.ts');
      const limit =
        outcome === 'blocked' && decision && gateCure(decision, duties)
          ? await usedRounds(
              host,
              {
                repository: repo.repository,
                git: repo.git,
                name,
                number: pull.number,
                adapter: { vcs: 'github', gh },
              },
              [
                ...new Set(
                  decision.reasons.flatMap(({ role, code }) =>
                    role !== null && REVIEW_DUE.has(code) ? [role] : [],
                  ),
                ),
              ],
            )
          : null;
      const answer = limit === null ? gateAnswer : { ...gateAnswer, hint: limit };
      const withProof = await withGateProof(answer, finish, duties).catch(() => answer);
      const redChecks =
        outcome === 'merged' || outcome === 'enqueued' || outcome === 'verified'
          ? await githubHeadRedChecks({
              repository: name,
              head,
              runner: host.github?.(gh) ?? ghCommand({ program: gh }),
              host: target.githubHost,
            })
          : [];
      const checkNote = nonRequiredRedChecksNote(redChecks);
      const result =
        checkNote === null
          ? withProof
          : {
              ...withProof,
              message: withProof.message ? `${withProof.message} ${checkNote}` : checkNote,
            };
      host.write(JSON.stringify(result));
    }
  }
}
