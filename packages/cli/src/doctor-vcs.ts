// The narrow `doctor` check of a repository's GitHub settings (claim 12; REQ-VCS-005 and REQ-TEAM-003
// in part). With `--vcs github`, `temrax doctor` reads, read only and through `vcs-github`, whether
// the merge queue is the only path into the target branch and whether the required workflow is
// bound to its source, and reports each problem as an error. It changes no setting.
import { ghCommand } from '@temrax/ci-github-actions';
import { AdapterRefusal } from '@temrax/core/vcs';
import { PlatformUnavailable, readQueueSettings } from '@temrax/vcs-github';
import type { Host } from './host.ts';
import { requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { vcsChoice } from './pull-vcs.ts';
import { repositoryName } from './review-input.ts';

/** The options of the check: `--vcs github` with its `gh` and the repository's name. */
export const VCS_DOCTOR_OPTIONS = {
  '--vcs': 'value',
  '--gh': 'value',
  '--repository-name': 'value',
} as const;

/** The check's ID in the doctor report. */
export const VCS_SETTINGS_CHECK = 'vcs.github.settings';

export interface VcsDoctorRequest {
  readonly gh: string;
  readonly repository: string;
}

/** The check the command line asks for, or `null` without `--vcs github`. */
export function vcsDoctorRequest(host: Host, options: ParsedOptions): VcsDoctorRequest | null {
  const chosen = vcsChoice(host, options);
  if (chosen.vcs === 'local') {
    if (options.value('--repository-name') !== undefined)
      throw new CliRefusal(
        'invalid_option',
        'option --repository-name is taken with --vcs github only',
      );
    return null;
  }
  return {
    gh: chosen.gh!,
    repository: repositoryName(requiredValue(options, '--repository-name')),
  };
}

/** The check in the doctor report's form: `blocked` with the first problem's code, all in `detail`. */
export interface VcsSettingsCheck {
  readonly id: typeof VCS_SETTINGS_CHECK;
  readonly status: 'passed' | 'blocked';
  readonly reason: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
}

/**
 * Reads and judges the settings. Every problem blocks the check; the first one is its reason and all
 * are in its detail, with the required workflows, the required status checks and the rulesets read.
 * A platform that gives no answer blocks it as `platform_unavailable`.
 */
export async function vcsSettingsCheck(
  host: Host,
  request: VcsDoctorRequest,
): Promise<VcsSettingsCheck> {
  const blocked = (reason: string, detail: Record<string, unknown> = {}): VcsSettingsCheck => ({
    id: VCS_SETTINGS_CHECK,
    status: 'blocked',
    reason,
    detail,
  });
  let report;
  try {
    report = await readQueueSettings({
      repository: request.repository,
      runner: host.github?.(request.gh) ?? ghCommand({ program: request.gh }),
    });
  } catch (error) {
    if (error instanceof PlatformUnavailable) return blocked('platform_unavailable');
    if (error instanceof AdapterRefusal) return blocked(error.reason);
    throw error;
  }
  const detail = {
    repository: report.repository,
    target: report.target,
    problems: report.problems,
    workflows: report.workflows,
    checks: report.checks,
    notes: report.notes,
    rulesets: report.rulesets,
  };
  const [first] = report.problems;
  return first === undefined
    ? { id: VCS_SETTINGS_CHECK, status: 'passed', reason: null, detail }
    : blocked(first.code, detail);
}
