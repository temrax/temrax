import { ConfigRefusal, operationSettings, type EffectiveConfig } from '@temrax/core/config';
import { queueGateStage } from '@temrax/gate';
import {
  baseConfiguration,
  fileBlob,
  githubRemote,
  resolveCommit,
  type GitRepository,
} from '@temrax/verify';
import { CliRefusal } from './outcome.ts';

export function queueServer(remote: string) {
  if (remote.startsWith('https://'))
    singleUserOnly(new URL(remote).hostname, 'The queue server check');
}

export const publicHost = 'github.com';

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

function configuredHost(config: EffectiveConfig) {
  const host = config.schemaVersion === 10 ? (config.githubHost ?? publicHost) : publicHost;
  if (operationSettings(config).mode === 'team') singleUserOnly(host, 'Team mode');
  const gate = queueGateStage(config);
  if (gate.stage !== 'absent') singleUserOnly(host, 'The queue server check');
  return host;
}

// Single-user delivery targets main. Never take a host from HEAD, the working tree,
// a caller's proposed base or an installation override.
export async function githubSite(
  repo: GitRepository,
  purpose: 'api' | 'checkout' | 'local' | { confirm?: string } = 'api',
) {
  const init = typeof purpose === 'object' ? purpose : undefined;
  try {
    const main =
      (await resolveCommit(repo, 'refs/remotes/origin/main')) ??
      (await resolveCommit(repo, 'refs/heads/main'));
    const configured =
      main && (await fileBlob(repo, main, 'temrax.config.json'))
        ? configuredHost((await baseConfiguration(repo, main)).config)
        : undefined;
    const remote = await githubRemote(repo);
    if (init && !configured && remote && remote.host !== publicHost && init.confirm === undefined)
      throw new CliRefusal(
        'github_host_confirmation',
        `Found ${remote.host} on origin. If you trust it, run temrax init --github-host ${remote.host}.`,
      );
    const expected = configured ?? init?.confirm ?? publicHost;
    // Explicit adapters also work with a local records repository without a remote.
    // A malformed or repeated origin must never silently select the public service.
    if (
      (remote === null && purpose === 'api') ||
      (remote && remote.host !== expected) ||
      (!remote && expected !== publicHost) ||
      (init?.confirm !== undefined && (init.confirm !== expected || !remote))
    )
      throw new CliRefusal(
        'github_host_mismatch',
        `Expected a single origin on ${configured ?? (init ? remote?.host : undefined) ?? publicHost}.`,
      );
    return { host: expected, name: remote?.name ?? null };
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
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
      'Check the configuration on main and the origin of this repository.',
    );
  }
}
