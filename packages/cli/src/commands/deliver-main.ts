import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { ghCommand } from '@temrax/core';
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
import { isBranchName, readPersonalTarget } from '@temrax/vcs-github';
import {
  changedPaths,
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
import type { checkoutPull, project } from '../deliver.ts';
import { checkTipHost } from '../github-site.ts';
import type { Host } from '../host.ts';
import { CliRefusal } from '../outcome.ts';
import { readPull } from '../pull-vcs.ts';
import { fetchCommit, FetchRefusal } from '../records-fetch.ts';
import { languageRunners } from '../stacks.ts';
import { checkedBase } from '../verify-plan.ts';

type Project = Awaited<ReturnType<typeof project>>;
type Pull = Awaited<ReturnType<typeof checkoutPull>>;
type ReadPull = typeof checkoutPull;

export const localMergeHint =
  'Check the local merge and the PR branch. Fix any failures, verify, then push any unpublished work before running "temrax deliver" again.';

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
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.replace(/\r?\n$/u, '') : null;
}

export function supportsRefresh(target: Project, pull: Pull, configuration: BaseConfiguration) {
  const { config, settings } = configuration;
  const queue = queueGateStage(config);
  return (
    target.githubHost === 'github.com' &&
    pull.main === 'main' &&
    target.branch !== pull.main &&
    isBranchName(target.branch) &&
    pull.pullBase === pull.base &&
    settings.stack.adapter === 'node' &&
    operationSettings(config).mode === 'single-user' &&
    mergeGovernanceSettings(config).approvers.length === 0 &&
    queue.status === 'read' &&
    queue.stage === 'absent'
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

const remote = (target: Project) => 'https://github.com/' + target.name + '.git';

export async function fetchMovedMain(target: Project, pull: Pull) {
  const { repo, head } = target;
  if (await resolveCommit(repo, pull.base)) return;
  const known = await checkedBase(repo, head).catch(() => null);
  if (!known || !supportsRefresh(target, pull, known) || !(await installed(target, known))) return;
  try {
    await fetchCommit(repo, remote(target), pull.base);
  } catch (error) {
    if (error instanceof FetchRefusal) return; // Keep the usual missing-base advice.
    throw error;
  }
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
    stop('Check the Git settings and update this PR branch manually.');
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
    stop('Check the branch, index and working files before continuing.');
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
      stop('Finish the current Git operation first.');
  }
  checkDestination(git, target);
}

async function checkRemote(host: Host, target: Project, pull: Pull, read: ReadPull) {
  const now = await read(host, target, 'deliver');
  if (
    now.number !== pull.number ||
    now.main !== pull.main ||
    now.base !== pull.base ||
    now.pullBase !== pull.base
  )
    stop('The pull request or main moved.');
  const { capabilities, pull: current } = await readPull(
    host,
    { vcs: 'github', gh: target.gh },
    target.repo,
    target.name,
    pull.number,
    pull.main,
  );
  if (
    capabilities.queue !== 'blocked' ||
    current.state !== 'ready' ||
    current.head !== target.head ||
    current.base !== pull.base
  )
    stop('Check the pull request and its merge path before continuing.');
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
    configuration: BaseConfiguration;
  },
  read: ReadPull,
  git: BranchGit,
): Promise<Refresh | null> {
  const { repo, head, branch } = target;
  const { base, moved, tree } = change;
  if (!(await installed(target, change.configuration))) return null;
  const previous = await resolveCommit(repo, 'refs/remotes/origin/main');
  if (!previous || !(await isAncestor(repo, previous, pull.base))) return null;
  const authored = await changedPaths(repo, base, head);
  if (!(await ordinary(repo, base, head, authored))) return null;
  if (moved.some((path) => path === 'package-lock.json' || path === 'package.json'))
    stop(
      `Run "git merge --no-edit --no-overwrite-ignore ${pull.base}" and only after a clean merge with a matching npm lock run "npm ci". Then verify, push and run "temrax deliver" again.`,
    );
  if (!(await ordinary(repo, base, pull.base, moved))) return null;
  const path = await readPersonalTarget({
    repository: target.name,
    runner: host.github?.(target.gh) ?? ghCommand({ program: target.gh }),
  });
  if (path.path !== 'fast-forward' || path.target !== pull.main) return null;
  await checkRemote(host, target, pull, read);
  await checkCheckout(target, git);
  const notice = `Merging main once, verifying here and pushing this PR branch if green. To check only, use "temrax verify run --repository . --base ${base}".`;
  const terminal = host.terminal?.();
  if (terminal) terminal.show(notice);
  else host.output('stderr', Buffer.from(notice + '\n'));
  if (
    git(repo, ['merge', '--no-edit', '--no-autostash', '--no-overwrite-ignore', pull.base]) === null
  )
    stop('The merge stopped. ' + localMergeHint);
  const merged = await resolveCommit(repo, 'HEAD');
  if (
    !merged ||
    git(repo, ['show', '-s', '--format=%P', merged]) !== head + ' ' + pull.base ||
    (await treeOf(repo, merged)) !== tree
  )
    stop(localMergeHint);
  const updated = { ...target, head: merged };
  await checkCheckout(updated, git);
  return {
    head: merged,
    async publish() {
      try {
        await checkRemote(host, target, pull, read);
        await checkCheckout(updated, git);
      } catch (error) {
        if (error instanceof CliRefusal)
          throw new CliRefusal(error.code, error.message + ' ' + localMergeHint);
        throw error;
      }
      if (
        git(repo, [
          'push',
          '--no-follow-tags',
          '--recurse-submodules=no',
          'origin',
          merged + ':refs/heads/' + branch,
        ]) === null
      )
        stop('The branch push was refused or unconfirmed. ' + localMergeHint);
      try {
        await checkRemote(host, updated, pull, read);
      } catch (error) {
        if (error instanceof CliRefusal)
          throw new CliRefusal(
            error.code,
            'The push completed but the PR could not be confirmed. Check the remote branch and run "temrax deliver" again once both heads agree.',
          );
        throw error;
      }
    },
  };
}
