import { spawnSync } from 'node:child_process';
import { ConfigRefusal, operationSettings, type EffectiveConfig } from '@temrax/core/config';
import { queueGateStage } from '@temrax/gate';
import { isBranchName } from '@temrax/vcs-github';
import {
  baseConfiguration,
  fileBlob,
  gitEnvironment,
  githubRemote,
  gitSettings,
  isGithubHost,
  refTips,
  resolveCommit,
  type GitRepository,
} from '@temrax/verify';
import { baseCure } from './cures.ts';
import { CliRefusal } from './outcome.ts';

/** Explicit configuration and an enclosing checkout must agree before doctor asks GitHub. */
export function doctorHost(configs: readonly EffectiveConfig[], checkout?: string) {
  const pins = new Set<string>();
  if (checkout !== undefined) pins.add(checkout);
  for (const config of configs)
    if (config.schemaVersion === 10 && config.githubHost !== undefined) pins.add(config.githubHost);
  if (pins.size > 1)
    throw new CliRefusal(
      'github_host_mismatch',
      'The checkout and settings must name the same GitHub host.',
    );
  return pins.values().next().value ?? publicHost;
}

export function queueServer(remote: string) {
  if (remote.startsWith('https://'))
    singleUserOnly(new URL(remote).hostname, 'The queue server check');
  return publicHost;
}

export const publicHost = 'github.com';
export const teamHostMessage =
  'The team check works on github.com only. Remove `teamCheck`, or use Temrax there without it.';

export function refuseTeamHost(): never {
  throw new CliRefusal('team_check_host', teamHostMessage);
}

export function singleUserOnly(
  host: string,
  feature: 'Team mode' | 'The GitHub App' | 'The queue server check',
) {
  if (host !== publicHost)
    throw new CliRefusal(
      'enterprise_unsupported',
      feature + ' is unavailable on GitHub Enterprise.',
    );
}

async function hostAt(repo: GitRepository, commit: string) {
  if (!(await fileBlob(repo, commit, 'temrax.config.json'))) return undefined;
  return configuredHost((await baseConfiguration(repo, commit)).config);
}

async function rawPinnedHost(repo: GitRepository, commit: string): Promise<string | null> {
  try {
    if (!(await fileBlob(repo, commit, 'temrax.config.json'))) return null;
    const { config } = await baseConfiguration(repo, commit);
    if (
      config.schemaVersion === 10 &&
      config.githubHost !== undefined &&
      config.githubHost !== publicHost
    )
      return config.githubHost;
    return null;
  } catch {
    return null;
  }
}

/**
 * Single owner for checking whether a repository already pins a GitHub Enterprise host
 * (`githubHost`). When `origin/HEAD` resolves validly to a remote branch, its pin is decisive
 * (preventing unrelated feature branches from hijacking non-GitHub checkouts). Otherwise checks
 * `origin/main`, `main`, and fetched `refs/remotes/origin/*` tips (such as an Enterprise `trunk`
 * checkout). Never reads HEAD or the working tree.
 */
export async function pinnedGithubHost(repo: GitRepository): Promise<string | null> {
  return (await findPinnedOriginRef(repo))?.host ?? null;
}

async function findPinnedOriginRef(
  repo: GitRepository,
): Promise<{ readonly name: string; readonly commit: string; readonly host: string } | null> {
  try {
    const [originHead] = await refTips(repo, ['refs/remotes/origin/HEAD']);
    if (originHead !== undefined) {
      const [, commit, target] = originHead.split('\0');
      const prefix = 'refs/remotes/origin/';
      if (commit && target?.startsWith(prefix) && isBranchName(target.slice(prefix.length))) {
        const host = await rawPinnedHost(repo, commit);
        return host !== null ? { name: target.slice(prefix.length), commit, host } : null;
      }
    }
  } catch {
    // Fall through to remote/local main and fetched origin tips below.
  }
  const originMain = await resolveCommit(repo, 'refs/remotes/origin/main').catch(() => null);
  if (originMain) {
    const host = await rawPinnedHost(repo, originMain);
    if (host !== null) return { name: 'main', commit: originMain, host };
    // Never fall through to local refs/heads/main (which may be HEAD) when origin/main exists,
    // while still checking other fetched refs/remotes/origin/* (such as an Enterprise trunk).
  } else {
    const localMain = await resolveCommit(repo, 'refs/heads/main').catch(() => null);
    if (localMain) {
      const host = await rawPinnedHost(repo, localMain);
      if (host !== null) return { name: 'main', commit: localMain, host };
    }
  }
  try {
    const result = spawnSync(
      repo.git,
      [
        ...gitSettings,
        '-C',
        repo.repository,
        'for-each-ref',
        '--format=%(refname)%00%(objectname)',
        '--',
        'refs/remotes/origin/',
      ],
      { env: gitEnvironment(), encoding: 'utf8', windowsHide: true, timeout: 10_000 },
    );
    if (result.status !== 0 || !result.stdout) return null;
    const prefix = 'refs/remotes/origin/';
    const seen = new Set<string>();
    for (const raw of result.stdout.split(/\r?\n/u)) {
      const [refName, tip] = raw.split('\0');
      if (!refName || refName === 'refs/remotes/origin/HEAD' || !tip || seen.has(tip)) continue;
      if (!refName.startsWith(prefix)) continue;
      const branchName = refName.slice(prefix.length);
      if (!branchName) continue;
      seen.add(tip);
      const host = await rawPinnedHost(repo, tip);
      if (host !== null) return { name: branchName, commit: tip, host };
    }
  } catch {
    // Non-Git or unreadable repositories have no Enterprise pin.
  }
  return null;
}

export async function checkQueueMirror(remote: string, git: string, base: string) {
  if (remote.startsWith('https://')) return; // Checked on the fetched parent by queueSubjectSeams.
  await checkQueueBase({ repository: remote, git }, base);
}

export async function checkQueueBase(repo: GitRepository, base: string) {
  singleUserOnly((await hostAt(repo, base)) ?? publicHost, 'The queue server check');
}

export async function checkTipHost(repo: GitRepository, tip: string, expected: string) {
  // A public checkout may still need to fetch the tip. Never proceed on an unverified Enterprise pin.
  if (!(await resolveCommit(repo, tip))) {
    if (expected === publicHost) return;
    throw new CliRefusal(
      'github_host_unavailable',
      'Fetch the current default branch and refresh origin/HEAD.',
    );
  }
  let pinned;
  try {
    pinned = (await hostAt(repo, tip)) ?? publicHost;
  } catch (error) {
    if (error instanceof ConfigRefusal) {
      const message = baseCure('configuration_refused', { code: error.code });
      if (message) throw new CliRefusal('base_changed', message);
    }
    throw error;
  }
  if (pinned !== expected)
    throw new CliRefusal('github_host_mismatch', `Expected a single origin on ${pinned}.`);
}

function configuredHost(config: EffectiveConfig) {
  const host = config.schemaVersion === 10 ? (config.githubHost ?? publicHost) : publicHost;
  if (operationSettings(config).mode === 'team') singleUserOnly(host, 'Team mode');
  const gate = queueGateStage(config);
  if (gate.stage !== 'absent') singleUserOnly(host, 'The queue server check');
  return host;
}

// Locate the pin before the first platform call. A clone records the default in
// origin/HEAD. A broken or redirected reference must not fall back to another branch.
async function defaultCommit(repo: GitRepository) {
  const [head] = await refTips(repo, ['refs/remotes/origin/HEAD']);
  if (head !== undefined) {
    const [, commit, target] = head.split('\0');
    const prefix = 'refs/remotes/origin/';
    if (!commit || !target?.startsWith(prefix) || !isBranchName(target.slice(prefix.length)))
      throw new CliRefusal(
        'github_host_unavailable',
        'Refresh origin/HEAD and the default branch.',
      );
    return { name: target.slice(prefix.length), commit };
  }
  // Repositories set up without a clone may have no remote HEAD.
  const commit =
    (await resolveCommit(repo, 'refs/remotes/origin/main')) ??
    (await resolveCommit(repo, 'refs/heads/main'));
  if (commit && (await rawPinnedHost(repo, commit)) !== null) return { name: 'main', commit };
  const pinned = await findPinnedOriginRef(repo);
  if (pinned) return { name: pinned.name, commit: pinned.commit };
  return { name: 'main', commit };
}

export interface InitSite {
  readonly confirm?: string;
  readonly team?: boolean;
}

// Never take a host from HEAD, the working tree or a caller's proposed base.
export async function githubSite(
  repo: GitRepository,
  purpose: 'api' | 'checkout' | 'local' | InitSite = 'api',
) {
  const init = typeof purpose === 'object' ? purpose : undefined;
  if (init?.confirm !== undefined && !isGithubHost(init.confirm))
    throw new CliRefusal(
      'invalid_option',
      'Use a lowercase hostname without a scheme, port or path for --github-host.',
    );
  try {
    const { name, commit } = await defaultCommit(repo);
    const configured = commit ? await hostAt(repo, commit) : undefined;
    const remote = await githubRemote(repo);
    if (init?.team && !configured && remote && remote.host !== publicHost) refuseTeamHost();
    if (init && !configured && remote && remote.host !== publicHost && init.confirm === undefined)
      throw new CliRefusal(
        'github_host_confirmation',
        `Found ${remote.host} on origin. If you trust it, run temrax init --github-host ${remote.host}.`,
      );
    const expected = configured ?? init?.confirm ?? publicHost;
    // Local observation on an unpinned non-GitHub host falls back to generic host identity.
    if (purpose === 'local' && expected === publicHost && remote && remote.host !== publicHost) {
      return { host: publicHost, name: null, hostBranch: undefined };
    }
    // Explicit adapters also work with a local records repository without a remote.
    // A malformed or repeated origin must never silently select the public service.
    if (
      (remote === null && purpose === 'api') ||
      (remote && remote.host !== expected) ||
      (!remote && expected !== publicHost) ||
      (init?.confirm !== undefined && (init.confirm !== expected || !remote))
    )
      throw new CliRefusal('github_host_mismatch', `Expected a single origin on ${expected}.`);
    return {
      host: expected,
      name: remote?.name ?? null,
      hostBranch: configured && configured !== publicHost ? name : undefined,
    };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    if (error instanceof ConfigRefusal && error.code === 'team_check_host') refuseTeamHost();
    // Checkout commands report the same base error even when host selection detects it first.
    if (purpose === 'checkout' && error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        baseCure('configuration_refused', { code: error.code }) ?? error.code,
      );
    if (
      init &&
      error instanceof ConfigRefusal &&
      error.code !== 'source_unavailable' &&
      error.code !== 'unsupported_source'
    )
      throw new CliRefusal(
        'init_conflict',
        'Check temrax.config.json on the default branch before running temrax init again.',
      );
    throw new CliRefusal(
      'github_host_unavailable',
      'Check the configuration on the default branch and the origin of this repository.',
    );
  }
}
