import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { isInside } from '@temrax/core/project-files';
import {
  addCheckout,
  githubDefaultBranch,
  isBranchName,
  LocalGitFailure,
  mergeCommit,
  PlatformUnavailable,
  readPersonalTarget,
  removeCheckout,
} from '@temrax/vcs-github';
import { classifyGhFailure, ghCommand, type GhFailure } from '@temrax/core';
import {
  fromVersion8,
  mergeGovernanceSettings,
  operationSettings,
  reviewSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import { otherOrigin } from '@temrax/observer';
import {
  baseChangeImpact,
  checkProvenance,
  gitEnvironment,
  githubCheckout,
  gitSettings,
  changedPaths,
  mergeBase,
  repositoryHead,
  untrustedConfigurationKeys,
  verifierLocation,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { rememberDefaultBranch, startCollection } from './collection.ts';
import { commandsOf } from './commands/settings.ts';
import { ownCheckout } from './checkout-owner.ts';
import { baseCure, cures, deliveryMergedMessage, gateCure } from './cures.ts';
import { gateVerified, staleBaseHint } from './gate.ts';
import type { Host } from './host.ts';
import { parseOptions } from './options.ts';
import type { VerifiedCases } from './red-steps.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import { gitCure, isGitFailure, mergeRefused } from './git-version.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { checkedPythonEnvironment } from './python-env.ts';
import { gitExecutable } from './settings.ts';
import { checkedBase, installedAdapter, PlanStopped, stepEnvironment } from './verify-plan.ts';
import { verifyMerge } from './verify.ts';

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
export function pythonProgram(host: Host, root: string) {
  const { TEMRAX_PYTHON, VIRTUAL_ENV } = host.environment;
  const program =
    TEMRAX_PYTHON ??
    (VIRTUAL_ENV &&
      join(VIRTUAL_ENV, host.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'));
  return checkedPythonEnvironment(root, program, host.platform).executable;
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

// Use the account directory supplied by the OS, never a search path or a project setting.
function extraLocations(
  platform: NodeJS.Platform,
  home: () => string | undefined,
): [string, string][] {
  if (platform === 'linux') {
    const brew = posix.join('/home', 'linuxbrew', '.linuxbrew');
    return [
      [brew + '/bin/gh', brew],
      ['/run/current-system/sw/bin/gh', '/nix/store'],
      ['/nix/var/nix/profiles/default/bin/gh', '/nix/store'],
    ];
  }
  if (platform !== 'win32') return [];
  const folder = home();
  if (!folder || !/^[a-z]:[\\/]/iu.test(folder)) return [];
  const scoop = win32.join(folder, 'scoop', 'apps', 'gh');
  return [[win32.join(scoop, 'current', 'bin', 'gh.exe'), scoop]];
}

/** GitHub CLI at one of its usual places. `installed` looks for the file; tests replace it. */
export function githubProgram(
  { platform }: Pick<Host, 'platform'>,
  installed = installedProgram,
  root = process.cwd(),
  home = accountHome,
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
  const inCheckout = (file: string) =>
    paths.relative(root, file) === '' || isInside(root, file, paths);
  for (const [name, prefix] of extraLocations(platform, home)) {
    places.push(platform === 'win32' ? 'Scoop in your account' : name);
    if (inCheckout(name)) continue;
    const target = installed([name]);
    if (
      target &&
      paths.isAbsolute(target) &&
      isInside(prefix, target, paths) &&
      !inCheckout(target)
    )
      return target;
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

async function checkoutRefusalMessage(repo: GitRepository): Promise<string> {
  const top = readCheckedGit(repo, ['rev-parse', '--show-toplevel']);
  if (top === null)
    return 'This folder is not a Git repository. Clone your GitHub repository first, then run "temrax deliver" in its root folder.';
  try {
    if (realpathSync.native(top.trim()) !== realpathSync.native(repo.repository))
      return 'Run "temrax deliver" from the root folder of your Git repository, not a subfolder.';
  } catch {
    /* Fall through to configuration and remote checks. */
  }
  try {
    const untrusted = await untrustedConfigurationKeys(repo);
    if (untrusted.length > 0) return cures.gitSettings(untrusted);
  } catch {
    /* Fall through to remote and branch checks. */
  }
  const urls = (readCheckedGit(repo, ['config', '--local', '--get-all', 'remote.origin.url']) ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  // Never echo the remote URL itself in case it contains credentials.
  if (urls.length === 0)
    return 'This repository has no "origin" remote. Connect it to GitHub with "git remote add origin https://github.com/<owner>/<repo>.git" and run "temrax deliver" again.';
  if (urls.length > 1)
    return 'The "origin" remote has multiple URLs; temrax deliver needs one GitHub repository URL on "origin", or run "temrax verify run" locally.';
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/iu.test(urls[0]!))
    return 'The "origin" remote is not a GitHub repository. temrax deliver works only with repositories on github.com; run "temrax verify run" locally.';
  if (readCheckedGit(repo, ['symbolic-ref', '--short', 'HEAD']) === null)
    return 'This checkout is on a detached HEAD, not a branch. Run "git switch <branch>" or "git switch -c <branch>", then run "temrax deliver" again.';
  return 'Deliver from the root of a Git checkout on a branch whose "origin" remote names one GitHub repository, or run "temrax verify run" locally.';
}

export async function project(
  host: Host,
  root: string,
  gh = githubProgram(host, installedProgram, root),
) {
  const git = gitExecutable(host, parseOptions([], {}));
  const repo = { repository: root, git };
  let keys: readonly string[] = [];
  try {
    checkProvenance(root, [
      { role: 'verifier', location: verifierLocation },
      { role: 'git', location: git },
      { role: 'git', location: gh },
    ]);
  } catch {
    throw new CliRefusal(
      'checkout_refused',
      'Temrax, git, and gh must be installed outside the repository checkout. Move the tools outside the checkout and run "temrax deliver" again.',
    );
  }
  try {
    keys = await untrustedConfigurationKeys(repo);
    const checkout = keys.length > 0 ? null : await githubCheckout(repo);
    if (checkout) return { ...checkout, repo, gh };
  } catch {
    /* Neither remote strings nor local paths belong in a refusal. */
  }
  // The name of the server is the only part of the address that is shown.
  const other = await otherOrigin(root, git);
  if (other !== null) throw new CliRefusal('checkout_refused', cures.otherHost(other.host));
  throw new CliRefusal(
    'checkout_refused',
    keys.length > 0 ? cures.gitSettings(keys) : await checkoutRefusalMessage(repo),
  );
}

type Project = Awaited<ReturnType<typeof project>>;

const COMMIT_ID = /^[a-f0-9]{40}$/u;
const PULLS_PER_PAGE = 10;

const safeBranch = (value: unknown): string | null =>
  typeof value === 'string' && isBranchName(value) ? value : null;

const isPullNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 1;

const githubUnavailable = (failure?: GhFailure) => {
  const message =
    failure === 'auth'
      ? 'GitHub CLI is not signed in or its token is no longer accepted. Run "gh auth login".'
      : failure === 'network'
        ? 'Cannot reach GitHub over the network. Check your internet connection and try again.'
        : 'Cannot reach GitHub. Check your internet connection, GitHub CLI sign-in, and repository access.';
  return new CliRefusal('github_unavailable', message);
};

async function readGithub(
  host: Host,
  target: Project,
  resource: string,
  select: string,
): Promise<unknown> {
  let failure: GhFailure | undefined;
  try {
    const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
    const answer = await runner.run(
      ['api', '--hostname', 'github.com', 'repos/' + target.name + '/' + resource, '--jq', select],
      null,
      16384,
    );
    if (answer.exit === 0)
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(answer.stdout));
    failure = answer.failure ?? classifyGhFailure(answer.exit, answer.stdout);
  } catch {
    /* Use a fixed diagnostic below; never print raw gh output. */
  }
  throw githubUnavailable(failure);
}

/** The only branch a delivery can land on: the default branch GitHub reports for the repository. */
async function defaultBranch(host: Host, target: Project) {
  const runner = host.github?.(target.gh) ?? ghCommand({ program: target.gh });
  let branch;
  try {
    branch = await githubDefaultBranch({ repository: target.name, runner });
  } catch (error) {
    throw githubUnavailable(error instanceof PlatformUnavailable ? error.failure : undefined);
  }
  if (!isBranchName(branch.name))
    throw new CliRefusal(
      'branch_unsupported',
      'Temrax accepts a default branch name of ASCII letters, digits, ".", "_", "-" and "/".',
    );
  return branch;
}

export async function checkDefaultBranch(host: Host, target: Project) {
  const { name, tip } = await defaultBranch(host, target);
  if (target.branch !== name || tip !== target.head)
    throw new CliRefusal(
      'base_changed',
      `Start on the current ${name} branch of the GitHub project.`,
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

function genericPullRefusal(purpose: 'deliver' | 'qa' | 'review', main: string) {
  return new CliRefusal(
    'pull_refused',
    purpose === 'deliver'
      ? `Push this branch and make exactly one same-repository pull request to ${main} ready.`
      : `Push this branch and open one pull request to ${main} in the same repository.`,
  );
}
export async function checkoutPull(
  host: Host,
  target: Project,
  purpose: 'deliver' | 'qa' | 'review',
) {
  const { name, branch, head } = target;
  // Bound before the pull request is read, so the pull request cannot choose where it lands.
  const { name: main, tip } = await defaultBranch(host, target);
  const selector = encodeURIComponent(name.split('/')[0] + ':' + branch);
  const rows = await readGithub(
    host,
    target,
    `pulls?state=open&per_page=${PULLS_PER_PAGE}&head=` + selector,
    '[.[] | {number,state,draft,branch:.head.ref,source:.head.repo.full_name,head:.head.sha,target:.base.repo.full_name,ref:.base.ref,base:.base.sha}]',
  );
  if (!Array.isArray(rows)) throw genericPullRefusal(purpose, main);
  const branchLabel = safeBranch(branch) ? `branch ${branch}` : 'this branch';

  if (rows.length === 0) {
    // Only look for a merged closed PR when no open PR exists, strictly within the same repository.
    const closedRows = await readGithub(
      host,
      target,
      `pulls?state=closed&per_page=${PULLS_PER_PAGE}&head=` + selector,
      '[.[] | {number,state,merged:.merged_at,branch:.head.ref,source:.head.repo.full_name,head:.head.sha,target:.base.repo.full_name,ref:.base.ref,commit:.merge_commit_sha}]',
    ).catch(() => null);
    if (Array.isArray(closedRows)) {
      const mergedRows = closedRows.filter(
        (entry): entry is ClosedPullRow & { number: number; commit: string } =>
          isRecord(entry) &&
          isPullNumber(entry.number) &&
          entry.state === 'closed' &&
          typeof entry.merged === 'string' &&
          entry.merged.length > 0 &&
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
      const mergedElsewhere = mergedRows[0];
      if (mergedElsewhere) {
        const other = safeBranch(mergedElsewhere.ref);
        throw new CliRefusal(
          'pull_refused',
          `Pull request #${mergedElsewhere.number} was merged into ${other ?? 'another branch'}, not the default branch ${main} (commit ${mergedElsewhere.commit}). Nothing reached ${main} yet; deliver from ${other ?? 'that branch'} or open a pull request to ${main}.`,
        );
      }
    }
    if (branch === main) {
      throw new CliRefusal(
        'pull_refused',
        `This checkout is on the default branch ${main}. Create a branch for your change, push it, and open a pull request to ${main} in the same repository.`,
      );
    }
    throw new CliRefusal(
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
      `Pull request #${pull.number} to ${main} is still a draft. Mark it ready for review and run "temrax deliver" again.`,
    );
  if (
    typeof pull.base !== 'string' ||
    !COMMIT_ID.test(pull.base) ||
    (purpose === 'deliver' && (pull.base === head || tip === head))
  )
    throw genericPullRefusal(purpose, main);
  if (pull.head !== head)
    throw new CliRefusal(
      'pull_refused',
      'GitHub shows another commit for this pull request than this checkout has. Push your commit. Right after a push wait a few seconds and start again.',
    );
  return { number: pull.number, base: tip, pullBase: pull.base, head, main };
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
  const folder = mkdtempSync(join(parent, 'recheck-'));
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
  }
}

export async function deliver(argv: readonly string[], host: Host) {
  parseOptions(argv, {});
  return deliverProject(host, await project(host, process.cwd()));
}

export async function deliverProject(host: Host, target: Project) {
  const delivered: { readonly pullRequest: number; readonly main: string }[] = [];
  const exit = await decide(host, target, (config, pullRequest, main) => {
    if (collectsAfterDelivery(config)) delivered.push({ pullRequest, main });
  });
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

async function decide(
  host: Host,
  target: Project,
  configured: (config: EffectiveConfig, pullRequest: number, main: string) => void,
) {
  const { repo, name, gh, head } = target;
  const pull = await checkoutPull(host, target, 'deliver');
  let unusable: string | null = null;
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
    if (error instanceof PlanStopped && error.stop !== 'base_unresolved')
      unusable = baseCure(error.stop, error.detail);
    return null;
  });
  const base = configuration ? await mergeBase(repo, pull.base, head) : null;
  if (!configuration || !base)
    throw new CliRefusal('base_changed', unusable ?? staleBaseHint(pull.main));
  if (base === head)
    throw new CliRefusal(
      'base_changed',
      `This branch has no commits ahead of ${pull.main}. Commit your changes and run "temrax deliver" again.`,
    );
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
  const merged = await mergeCommit(repo, pull.base, head).catch((error: unknown) => {
    throw error instanceof LocalGitFailure ? mergeRefused(error, repo.git) : error;
  });
  if (base !== pull.base) {
    if ('conflict' in merged) {
      host.write(
        JSON.stringify({
          command: 'deliver',
          exit: EXIT.domainBlocked,
          outcome: 'merge_refused',
          merge: { refused: 'merge_conflict' },
          judgements: 0,
          decision: null,
          report: null,
        }),
      );
      return EXIT.domainBlocked;
    }
    const authored = new Set(await changedPaths(repo, base, head));
    const moved = await changedPaths(repo, base, pull.base);
    if (moved.some((path) => authored.has(path)))
      throw new CliRefusal(
        'base_changed',
        `Include overlapping changes from ${pull.main} before delivery.`,
      );
    const impact = await baseImpactBeforeVerify(
      host,
      repo,
      configuration,
      pull.base,
      merged,
      moved,
    );
    if (impact !== null) throw new CliRefusal('base_changed', staleBaseHint(pull.main));
    if (pull.pullBase !== pull.base)
      throw new CliRefusal(
        'base_changed',
        `GitHub still records an older base for pull request #${pull.number} while ${pull.main} moved. Run "git fetch origin", then "git merge origin/${pull.main}", push the branch, and run "temrax deliver" again.`,
      );
  } else if (pull.pullBase !== pull.base) {
    throw new CliRefusal(
      'base_changed',
      `GitHub still records an older base for pull request #${pull.number} than ${pull.main}. Push or wait a few seconds for GitHub to refresh the pull request, then run "temrax deliver" again.`,
    );
  }
  configured(configuration.config, pull.number, pull.main);
  const python =
    configuration.settings.stack.adapter === 'python'
      ? pythonProgram(host, repo.repository)
      : undefined;
  host.terminal?.()?.show(cures.deliveryStartNotice);
  // Verify against the branch point. Only the gate can accept the actual merge
  // after checking every path moved by the current base for test impact.
  let original: string | null = null;
  let originalCases: VerifiedCases | null = null;
  let line = '{}';
  const verification = await verifyMerge(
    host,
    repo,
    base,
    repositoryHead(),
    python,
    (digest, cases) => {
      original = digest;
      originalCases = cases;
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
    environmentHint,
    failures,
    commands,
    retried,
    skippedCommands,
  } =
    JSON.parse(line);
  const found = {
    ...(commands === undefined ? {} : { commands }),
    ...(retried === undefined ? {} : { retried }),
    ...(skippedCommands === undefined ? {} : { skippedCommands }),
  };
  const green =
    original ??
    (verification?.result.mode === 'required' && verification.result.verdict === 'passed'
      ? verification.green
      : null);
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
        hint,
        ...(environmentHint === undefined ? {} : { environmentHint }),
        failures,
        ...found,
      }),
    );
    return EXIT.domainBlocked;
  }
  if (verification && verification.result.candidate !== head)
    throw new CliRefusal('head_changed', 'The verified checkout moved. Start delivery again.');
  const { config } = configuration;
  const rolesOf = (entries: readonly { readonly role: string }[]) =>
    entries.map(({ role }) => role);
  const duties = {
    planners: fromVersion8(config) ? rolesOf(config.qa?.required ?? []) : [],
    reviewers: rolesOf(reviewSettings(config).required),
  };
  let verifiedCases: VerifiedCases | null = originalCases;
  if (verifiedCases === null && verification?.execution?.outcome === 'executed') {
    let passed = 0;
    let skipped = 0;
    let counted = false;
    for (const entry of verification.execution.obligations) {
      if ('cases' in entry && entry.cases !== null) {
        passed += entry.cases.passed;
        skipped += entry.cases.skipped;
        counted = true;
      }
    }
    if (counted) verifiedCases = { passed, skipped };
  }
  const answering: Host = {
    ...host,
    write: (answer) => {
      const parsed = JSON.parse(answer) as Record<string, unknown>;
      const cure = parsed['decision']
        ? gateCure(parsed['decision'] as Parameters<typeof gateCure>[0], duties)
        : null;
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
      host.write(
        JSON.stringify({
          ...(message === undefined ? {} : { message }),
          ...parsed,
          ...(rawReport === undefined ? {} : { report }),
          ...found,
          ...(cure === null ? {} : { hint: cure }),
        }),
      );
    },
  };
  return gateVerified(answering, repo, name, gh, pull, green);
}
