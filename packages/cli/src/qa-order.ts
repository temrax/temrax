import { createHash } from 'node:crypto';
import type { GitRepository } from '@temrax/verify';
import { githubSite } from './github-site.ts';
import type { Vcs } from '@temrax/core/vcs';
import { ghCommand } from '@temrax/core';
import { githubOrder, type GitHubRunner } from '@temrax/vcs-github';
import type { Host } from './host.ts';
import type { PullVcsChoice } from './pull-vcs.ts';

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

export function orderReader(
  host: Host,
  adapter: PullVcsChoice,
  repository: string,
  vcs: Vcs,
  repo: GitRepository,
) {
  return async (number: number) => {
    // Bare local pull requests have no platform text. Never consult a personal account.
    if (adapter.vcs === 'local') return null;
    if ('appId' in adapter)
      return orderDigest(vcs, repository, number, (await githubSite(repo)).host);
    const gh = adapter.gh;
    if (!gh) return null;
    return orderDigest(
      host.github?.(gh) ?? ghCommand({ program: gh }),
      repository,
      number,
      (await githubSite(repo)).host,
    );
  };
}

export async function orderDigest(
  runner: GitHubRunner | Vcs,
  repository: string,
  number: number,
  host: string,
) {
  const text = await githubOrder(runner, repository, number, host);
  return text === null ? null : sha256(text);
}
