// The VCS adapter a command reads its pull request through, shared by `temrax review` and
// `temrax gate`: the local one (a bare repository that holds the pull requests, objects and every
// store), or GitHub's, which reaches the platform through `gh` alone and keeps records and reports
// in a local repository of the platform's. `docs/design/vcs-github.md` is the note.
import { realpathSync } from 'node:fs';
import { ghCommand } from '@temrax/core';
import { AdapterRefusal } from '@temrax/core/vcs';
import type { AccountReader, PullRequest, PullTarget, Vcs } from '@temrax/core/vcs';
import { githubAccount, githubVcs, PlatformUnavailable } from '@temrax/vcs-github';
import { localAccount, localReportStore, openLocalVcs } from '@temrax/vcs-local';
import { commonDirectory } from '@temrax/verify';
import type { GitRepository } from '@temrax/verify';
import { CI_OPTIONS } from './ci.ts';
import type { Host } from './host.ts';
import { choice, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { hostPath } from './settings.ts';

/** The options that choose the adapter. */
export const VCS_OPTIONS = { '--vcs': 'value', '--gh': 'value', ...CI_OPTIONS } as const;

/** The VCS adapters the commands compose: `local` unless `--vcs` names `github`. */
export const VCS_ADAPTERS = ['local', 'github'] as const;
export type VcsAdapter = (typeof VCS_ADAPTERS)[number];

/** The adapter a command line chose, and the `gh` executable of GitHub's (`null` with the local). */
export interface VcsChoice {
  readonly vcs: VcsAdapter;
  readonly gh: string | null;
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
  return { currentAccount: () => githubAccount(host.github?.(gh) ?? ghCommand({ program: gh })) };
}

/** The real path of a repository's common Git directory, where its refs live. */
export async function commonFolder(target: GitRepository): Promise<string> {
  return realpathSync.native(await commonDirectory(target));
}

/**
 * The adapter. GitHub's keeps its reports in the records repository's common Git directory and
 * computes merge trees there; it reaches GitHub through `gh` alone.
 */
export async function openVcs(
  host: Host,
  chosen: VcsChoice,
  records: GitRepository,
  name: string,
): Promise<Vcs> {
  if (chosen.vcs === 'local') return openLocalVcs(records.repository);
  let common: string;
  try {
    common = await commonFolder(records);
  } catch {
    throw new CliRefusal('vcs_refused', 'the records repository cannot be read');
  }
  const gh = chosen.gh!;
  return githubVcs({
    repository: name,
    runner: host.github?.(gh) ?? ghCommand({ program: gh }),
    local: records,
    reports: localReportStore(common),
  });
}

/** The pull request as the adapter holds it now; a refusal or an unreadable platform refuses. */
export async function readPull(
  host: Host,
  chosen: VcsChoice,
  records: GitRepository,
  name: string,
  number: number,
): Promise<PullTarget & { vcs: Vcs }> {
  try {
    const vcs = await openVcs(host, chosen, records, name);
    return { vcs, ...(await vcs.readTarget(number)) };
  } catch (error) {
    if (error instanceof AdapterRefusal)
      throw new CliRefusal('vcs_refused', `the pull request could not be read: ${error.reason}`);
    if (error instanceof PlatformUnavailable)
      throw new CliRefusal('vcs_unavailable', 'the platform could not be read');
    throw error;
  }
}
