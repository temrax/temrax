// The VCS adapter a command reads its pull request through, shared by `temrax review` and
// `temrax gate`: the local one (a bare repository that holds the pull requests, objects and every
// store), or GitHub's, which reaches the platform through `gh` or an app and keeps records and reports
// in a local repository of the platform's. `docs/design/vcs-github.md` is the note.
import { realpathSync } from 'node:fs';
import { ghCommand } from '@temrax/core';
import { AdapterRefusal } from '@temrax/core/vcs';
import type { AccountReader, PullRequest, PullTarget, Vcs } from '@temrax/core/vcs';
import {
  githubAccount,
  githubAppVcs,
  githubDefaultBranch,
  githubVcs,
  PlatformUnavailable,
} from '@temrax/vcs-github';
import { localAccount, localReportStore, openLocalVcs } from '@temrax/vcs-local';
import { commonDirectory } from '@temrax/verify';
import type { GitRepository } from '@temrax/verify';
import { checkTipHost, githubSite, singleUserOnly } from './github-site.ts';
import { CI_OPTIONS } from './ci.ts';
import { cures } from './cures.ts';
import type { Host } from './host.ts';
import { choice, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { hostPath } from './settings.ts';

/** The options that choose the adapter. */
export const VCS_OPTIONS = { '--vcs': 'value', '--gh': 'value', ...CI_OPTIONS } as const;
export const APP_OPTIONS = { '--github-app-id': 'value', '--github-app-key': 'value' } as const;

/** The VCS adapters the commands compose: `local` unless `--vcs` names `github`. */
export const VCS_ADAPTERS = ['local', 'github'] as const;
export type VcsAdapter = (typeof VCS_ADAPTERS)[number];

/** The adapter a command line chose, and the `gh` executable of GitHub's (`null` with the local). */
export interface VcsChoice {
  readonly vcs: VcsAdapter;
  readonly gh: string | null;
}

export type PullVcsChoice =
  | VcsChoice
  | {
      readonly vcs: 'github';
      readonly appId: number;
      readonly privateKeyPath: string;
    };

/** App credentials select a single identity. Never fall back to a personal session. */
export function pullVcsChoice(host: Host, options: ParsedOptions): PullVcsChoice {
  if (
    options.value('--github-app-id') === undefined &&
    options.value('--github-app-key') === undefined
  )
    return vcsChoice(host, options);
  if (options.value('--vcs') !== 'github' || options.value('--gh') !== undefined)
    throw new CliRefusal('invalid_option', 'a GitHub App needs --vcs github without --gh');
  const id = requiredValue(options, '--github-app-id');
  if (!/^[1-9][0-9]*$/u.test(id) || !Number.isSafeInteger(Number(id)))
    throw new CliRefusal('invalid_option', 'option --github-app-id needs a positive integer');
  const privateKeyPath = hostPath(
    host,
    requiredValue(options, '--github-app-key'),
    '--github-app-key',
  );
  return { vcs: 'github', appId: Number(id), privateKeyPath };
}

/** `--vcs` and `--gh`: `--gh` is taken with GitHub's adapter only, and required there. */
export function vcsChoice(host: Host, options: ParsedOptions): VcsChoice {
  const vcs = choice(options, '--vcs', VCS_ADAPTERS, 'local');
  if (vcs === 'local' && options.value('--gh') !== undefined)
    throw new CliRefusal('invalid_option', 'option --gh is taken with --vcs github only');
  const gh = vcs === 'github' ? hostPath(host, requiredValue(options, '--gh'), '--gh') : null;
  return { vcs, gh };
}

/** Verification needs only the adapter's account read, even in a non-bare checkout. */
export function approvalAccount(
  host: Host,
  chosen: VcsChoice,
  target: GitRepository,
): AccountReader {
  if (chosen.vcs === 'local')
    return { currentAccount: async () => localAccount(await commonFolder(target)) };
  const gh = chosen.gh!;
  return {
    currentAccount: async () =>
      githubAccount(
        host.github?.(gh) ?? ghCommand({ program: gh }),
        (await githubSite(target)).host,
      ),
  };
}

/** The real path of a repository's common Git directory, where its refs live. */
export async function commonFolder(target: GitRepository): Promise<string> {
  return realpathSync.native(await commonDirectory(target));
}

/**
 * The adapter. GitHub's keeps its reports in the records repository's common Git directory and
 * computes merge trees there. `main` is the default branch a delivery was bound to.
 */
export async function openVcs(
  host: Host,
  chosen: PullVcsChoice,
  records: GitRepository,
  name: string,
  main?: string,
): Promise<Vcs> {
  if (chosen.vcs === 'local') return openLocalVcs(records.repository);
  let common: string;
  try {
    common = await commonFolder(records);
  } catch {
    throw new CliRefusal('vcs_refused', 'the records repository cannot be read');
  }
  const site = await githubSite(records);
  if ('appId' in chosen) singleUserOnly(site.host, 'The GitHub App');
  if (main !== undefined && site.hostBranch !== undefined && site.hostBranch !== main)
    throw new CliRefusal('wrong_target', 'Refresh origin/HEAD to match the default branch.');
  const options = {
    host: site.host,
    repository: name,
    local: records,
    reports: localReportStore(common),
    target: main ?? site.hostBranch,
  };
  if ('appId' in chosen)
    return githubAppVcs({
      ...options,
      appId: chosen.appId,
      privateKeyPath: chosen.privateKeyPath,
      transport: host.transport,
      now: host.now,
    });
  const gh = chosen.gh!;
  const runner = host.github?.(gh) ?? ghCommand({ program: gh });
  // Delivery already checked the tip when it bound the default branch.
  if (main === undefined && site.hostBranch !== undefined) {
    const branch = await githubDefaultBranch({ repository: name, host: site.host, runner });
    if (branch.repository.toLowerCase() !== name.toLowerCase())
      throw new AdapterRefusal('invalid_repository');
    if (branch.name !== site.hostBranch) throw new AdapterRefusal('wrong_target');
    await checkTipHost(records, branch.tip, site.host);
  }
  return githubVcs({ ...options, runner });
}

/** The pull request as the adapter holds it now; a refusal or an unreadable platform refuses. */
export async function readPull(
  host: Host,
  chosen: PullVcsChoice,
  records: GitRepository,
  name: string,
  number: number,
  main?: string,
): Promise<PullTarget & { vcs: Vcs }> {
  try {
    const vcs = await openVcs(host, chosen, records, name, main);
    return { vcs, ...(await vcs.readTarget(number)) };
  } catch (error) {
    if (error instanceof AdapterRefusal) {
      const hint =
        chosen.vcs === 'local' && error.reason === 'invalid_repository'
          ? '. The local adapter needs a bare repository. For a GitHub checkout, pass --vcs github --gh <absolute-path-to-gh>.'
          : error.reason === 'wrong_target'
            ? '. The default branch of the repository changed. Start delivery again.'
            : '';
      throw new CliRefusal(
        'vcs_refused',
        `the pull request could not be read: ${error.reason}${hint}`,
      );
    }
    if (error instanceof PlatformUnavailable)
      throw new CliRefusal(
        'vcs_unavailable',
        error.failure === 'rate_limit'
          ? cures.rateLimited(error.retryAfter)
          : 'the platform could not be read',
      );
    throw error;
  }
}
