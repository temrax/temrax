import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { dropLive, ghCommand } from '@temrax/core';
import { mergeGovernanceSettings, operationSettings } from '@temrax/core/config';
import { queueGateStage } from '@temrax/gate';
import { readVitestSuites, vitestRunnerName } from '@temrax/runner-vitest';
import {
  bindLaunchers,
  checkSteps,
  launcherIdentity,
  projectLockfile,
  projectTools,
  projectWorkspaces,
} from '@temrax/stack-node';
import { withoutCheckoutPath } from '@temrax/supervisor/host';
import { isBranchName, readPersonalTarget } from '@temrax/vcs-github';
import {
  fileBlob,
  githubCheckout,
  isAncestor,
  isWorkingTreeClean,
  parseGithubOrigin,
  resolveCommit,
  ruleKindOf,
  treeOf,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { temraxCommand } from '../cli-name.ts';
import { fetchGithubCommit } from '../collection.ts';
import type { checkoutPull, project } from '../deliver.ts';
import { checkTipHost } from '../github-site.ts';
import type { Host } from '../host.ts';
import { CliRefusal } from '../outcome.ts';
import { readPull } from '../pull-vcs.ts';
import { languageRunners } from '../stacks.ts';
import { checkedBase } from '../verify-plan.ts';

type Project = Awaited<ReturnType<typeof project>>;
type Pull = Awaited<ReturnType<typeof checkoutPull>>;
type ReadPull = typeof checkoutPull;

export const localMergeHint = () =>
  `Check the local merge and the PR branch. Fix any failures, verify, then push any unpublished work before running "${temraxCommand('deliver')}" again.`;

function stop(message: string): never {
  throw new CliRefusal('base_changed', message);
}

// Unlike verification plumbing, a branch update belongs to the user. Keep their
// identity, hooks and authentication, but never inherit a different index or repo.
export function branchGit(repo: GitRepository, args: string[]): string | null {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)),
  );
  const result = spawnSync(repo.git, ['-C', repo.repository, ...args], {
    env: {
      ...(args[0] === 'push' ? withoutCheckoutPath(env, repo.repository) : env),
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.replace(/\r?\n$/u, '') : null;
}

export async function supportsRefresh(
  target: Project,
  pull: Pull,
  configuration: BaseConfiguration,
) {
  const { config, settings } = configuration;
  const queue = queueGateStage(config);
  return (
    target.githubHost === 'github.com' &&
    pull.main === 'main' &&
    target.branch !== pull.main &&
    isBranchName(target.branch) &&
    settings.stack.adapter === 'node' &&
    operationSettings(config).mode === 'single-user' &&
    mergeGovernanceSettings(config).approvers.length === 0 &&
    queue.status === 'read' &&
    queue.stage === 'absent' &&
    installed(target, configuration)
  );
}

async function installed({ repo, head }: Project, { settings }: BaseConfiguration) {
  if (
    !(await fileBlob(repo, head, 'package-lock.json')) ||
    !(await fileBlob(repo, head, 'package.json'))
  )
    return false;
  const lock = projectLockfile(repo.repository);
  if (lock.outcome !== 'read' || !lock.lockfile.npmPaths || lock.lockfile.importers.size !== 1)
    return false;
  const tool = launcherIdentity(lock.lockfile, '.', projectTools.vitest);
  if (tool.outcome !== 'found') return false;
  const root = repo.repository;
  // Use the same fixed checks as verification, including implicit TypeScript checks.
  const checks = checkSteps({
    root,
    required: settings.stack.checks ?? [],
    workspaces: projectWorkspaces(root),
  });
  if (checks.outcome !== 'found') return false;
  const tools = [tool.tool, ...checks.steps.map((step) => step.command.tool)];
  if (bindLaunchers(root, tools).some((binding) => binding.outcome !== 'bound')) return false;
  // The automatic merge only supports a single Vitest suite.
  for (const runner of languageRunners('node', root)) {
    if (runner.runner === vitestRunnerName) continue;
    const tests = runner.tests();
    if (tests.outcome !== 'found' || tests.files.length > 0) return false;
  }
  const reading = readVitestSuites(root);
  return (
    reading.outcome === 'suites' &&
    reading.suites.length === 1 &&
    reading.suites[0]!.folder === undefined
  );
}

export async function fetchMovedMain(target: Project, pull: Pull) {
  const { repo, head } = target;
  if (await resolveCommit(repo, pull.base)) return;
  const known = await checkedBase(repo, head).catch(() => null);
  if (!known || !(await supportsRefresh(target, pull, known))) return;
  const fetched = await fetchGithubCommit(
    repo.repository,
    pull.base,
    { git: repo.git, gh: target.gh },
    target.name,
  );
  if (!fetched || (await resolveCommit(repo, pull.base)) !== pull.base)
    stop(
      `Git could not fetch the current main commit with GitHub CLI. Check repository access, run "git fetch origin" and retry "${temraxCommand('deliver')}".`,
    );
  await checkTipHost(repo, pull.base, target.githubHost);
}

// No additions, removals or links. This keeps ignored installs out of the
// incoming tree and limits the first delivery to ordinary disjoint edits.
async function ordinary(repo: GitRepository, from: string, to: string, paths: readonly string[]) {
  for (const path of paths) {
    if (
      !/^(?:src\/(?:[\w-]+\/)*[\w-]+(?:\.(?:test|spec))?\.[cm]?[jt]sx?|docs\/(?:[\w-]+\/)*[\w-]+\.md)$/u.test(
        path,
      ) ||
      ruleKindOf(path) !== null ||
      !(await fileBlob(repo, from, path)) ||
      !(await fileBlob(repo, to, path))
    )
      return false;
  }
  return paths.length > 0;
}

type BranchGit = typeof branchGit;

function checkDestination(git: BranchGit, target: Project) {
  const read = (...args: string[]) => git(target.repo, args);
  const destination = parseGithubOrigin(
    read('remote', 'get-url', '--push', '--all', 'origin') ?? '',
  );
  if (
    destination?.host !== target.githubHost ||
    destination.name !== target.name ||
    read('config', '--get', 'remote.origin.mirror') !== null ||
    read('config', '--get-all', 'push.pushOption') !== null ||
    read('config', '--get', 'branch.' + target.branch + '.mergeOptions') !== null
  )
    stop(
      'The push destination or branch settings do not permit an automatic update. Check the Git settings and update this PR branch manually.',
    );
}

async function checkCheckout(target: Project, git: BranchGit) {
  const { repo, head } = target;
  const now = await githubCheckout(repo, target.githubHost);
  if (
    now?.branch !== target.branch ||
    now.name !== target.name ||
    now.head !== head ||
    git(repo, ['status', '--porcelain=v1', '--untracked-files=normal']) !== '' ||
    !(await isWorkingTreeClean(repo, head))
  )
    stop('The checkout changed. Check the branch, index and working files before continuing.');
  for (const marker of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
    'BISECT_START',
  ]) {
    const path = git(repo, ['rev-parse', '--path-format=absolute', '--git-path', marker]);
    if (!path || lstatSync(path, { throwIfNoEntry: false }))
      stop('Git could not confirm an idle checkout. Finish the current Git operation first.');
  }
  checkDestination(git, target);
}

async function checkBase(repo: GitRepository, recorded: string, tip: string) {
  if (recorded !== tip && !(await isAncestor(repo, recorded, tip).catch(() => false)))
    stop(
      'The recorded pull request base is not a known ancestor of main. Fetch and check the branch history before continuing.',
    );
}

async function checkRemote(
  host: Host,
  target: Project,
  pull: Pull,
  read: ReadPull,
  previousHead?: string,
) {
  const now = await read(host, target, 'deliver', previousHead);
  if (now.number !== pull.number || now.main !== pull.main || now.base !== pull.base)
    stop('The pull request or main moved. Check the new tips before continuing.');
  await checkBase(target.repo, now.pullBase, pull.base);
  if (previousHead !== undefined && now.head === previousHead) return false;
  const { capabilities, pull: current } = await readPull(
    host,
    { vcs: 'github', gh: target.gh },
    target.repo,
    target.name,
    pull.number,
    pull.main,
  );
  if (current.base !== pull.base) stop('Main moved. Check the new tip before continuing.');
  if (capabilities.queue !== 'blocked' || current.state !== 'ready')
    stop(
      'The pull request is no longer ready for direct delivery. Check its state and merge rules.',
    );
  if (previousHead !== undefined && current.head === previousHead) return false;
  if (now.head !== target.head || current.head !== target.head)
    stop('The pull request head changed. Check the branch before continuing.');
  return true;
}

/** Right before a merge or a push: rests on nothing that the command found out earlier. */
async function lastLook(
  host: Host,
  target: Project,
  pull: Pull,
  read: ReadPull,
  git: BranchGit,
  checkedOut = target,
) {
  dropLive();
  await checkRemote(host, target, pull, read);
  await checkCheckout(checkedOut, git);
}

function progress(host: Host, message: string) {
  const terminal = host.terminal?.();
  if (terminal) terminal.show(message);
  else host.output('stderr', Buffer.from(message + '\n'));
}

// Only a read of our previous head is transient. Never retry the branch push.
async function confirmPush(host: Host, updated: Project, pull: Pull, read: ReadPull) {
  const until = performance.now() + 60_000;
  let delay = 1000;
  try {
    do {
      if (await checkRemote(host, updated, pull, read, pull.head)) return;
      const remaining = until - performance.now();
      if (remaining <= 0) break;
      progress(
        host,
        'The branch push completed. Waiting for GitHub to show the new pull request head.',
      );
      await pause(Math.min(delay, remaining));
      delay = Math.min(delay * 2, 5000);
    } while (performance.now() < until);
  } catch (error) {
    if (error instanceof CliRefusal)
      throw new CliRefusal(error.code, 'The branch push completed. ' + error.message);
    throw error;
  }
  throw new CliRefusal(
    'update_unconfirmed',
    `The branch push completed, but GitHub still showed the previous pull request head. Check the remote branch and run "${temraxCommand('deliver')}" again once both heads agree.`,
  );
}

export interface Refresh {
  readonly head: string;
  readonly publish: () => Promise<void>;
}

export async function mergeMain(
  host: Host,
  target: Project,
  pull: Pull,
  change: {
    base: string;
    tree: string;
    moved: readonly string[];
  },
  read: ReadPull,
  git: BranchGit,
): Promise<Refresh> {
  const { repo, head, branch } = target;
  const { base, moved, tree } = change;
  await checkBase(repo, pull.pullBase, pull.base);
  const previous = await resolveCommit(repo, 'refs/remotes/origin/main');
  if (!previous || !(await isAncestor(repo, previous, pull.base)))
    stop(
      'The local origin/main is missing or outside the current main history. Fetch and check the branch history before continuing.',
    );
  if (moved.some((path) => path === 'package-lock.json' || path === 'package.json'))
    stop(
      `Main changed the npm manifest or lockfile. Run "git merge --no-edit --no-overwrite-ignore ${pull.base}" and only after a clean merge with a matching npm lock run "npm ci". Then verify, push and run "${temraxCommand('deliver')}" again.`,
    );
  if (!(await ordinary(repo, base, pull.base, moved)))
    stop(
      'Main includes changes outside the supported edits to existing source files in src/ or Markdown files in docs/. Merge main manually before delivery.',
    );
  const path = await readPersonalTarget({
    repository: target.name,
    runner: host.github?.(target.gh) ?? ghCommand({ program: target.gh }),
  });
  if (path.path !== 'fast-forward' || path.target !== pull.main)
    stop('GitHub did not confirm direct updates to main. Check the branch rules and your access.');
  await lastLook(host, target, pull, read, git);
  progress(
    host,
    `Merging main once, verifying here and pushing this PR branch if green. To check only, use ${temraxCommand('verify run')} --repository "${repo.repository}" --base ${base}`,
  );
  const result = git(repo, [
    'merge',
    '--no-edit',
    '--no-autostash',
    '--no-overwrite-ignore',
    pull.base,
  ]);
  dropLive();
  if (result === null) stop('The merge stopped. ' + localMergeHint());
  const merged = await resolveCommit(repo, 'HEAD');
  if (
    !merged ||
    git(repo, ['show', '-s', '--format=%P', merged]) !== head + ' ' + pull.base ||
    (await treeOf(repo, merged)) !== tree
  )
    stop('The local merge does not match the expected parents and tree. ' + localMergeHint());
  const updated = { ...target, head: merged };
  await checkCheckout(updated, git);
  return {
    head: merged,
    async publish() {
      try {
        await lastLook(host, target, pull, read, git, updated);
      } catch (error) {
        if (error instanceof CliRefusal)
          throw new CliRefusal(error.code, error.message + ' ' + localMergeHint());
        throw error;
      }
      const pushed = git(repo, [
        'push',
        '--no-follow-tags',
        '--recurse-submodules=no',
        'origin',
        merged + ':refs/heads/' + branch,
      ]);
      dropLive();
      if (pushed === null) stop('The branch push was refused or unconfirmed. ' + localMergeHint());
      await confirmPush(host, updated, pull, read);
    },
  };
}
