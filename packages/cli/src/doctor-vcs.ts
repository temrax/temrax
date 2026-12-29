// Read-only platform checks for doctor (REQ-VCS-005, REQ-TEAM-003). GitHub supplies active
// branch rules. The single-user local bench emulates a team with a specific pull target.
import { classifyGhResult, ghCommand } from '@temrax/core';
import { doctorHost, publicHost, singleUserOnly, teamHostMessage } from './github-site.ts';
import { queueGateStage } from '@temrax/gate';
import { operationSettings, type EffectiveConfig } from '@temrax/core/config';
import { AdapterRefusal, teamMergePath, type VcsCapabilities } from '@temrax/core/vcs';
import {
  githubCapabilities,
  PlatformUnavailable,
  readPersonalTarget,
  readQueueSettings,
  type QueueSettingsFinding,
  type QueueSettingsReport,
} from '@temrax/vcs-github';
import { openLocalVcs } from '@temrax/vcs-local';
import { otherOrigin } from '@temrax/observer';
import { teamCiRequired, type CiChoice } from './ci.ts';
import { cures } from './cures.ts';
import { TEAM_CHECK, teamCheckOf, teamNotAsked, teamRulesCheck } from './doctor-team.ts';
import type { Check } from './doctor.ts';
import type { Host } from './host.ts';
import { hostPath, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { VCS_OPTIONS, vcsChoice } from './pull-vcs.ts';
import { pullRequestNumber, repositoryName } from './review-input.ts';

export const VCS_DOCTOR_OPTIONS = {
  ...VCS_OPTIONS,
  '--repository-name': 'value',
  '--repository': 'value',
  '--pull-request': 'value',
} as const;

/** The check's ID in the doctor report. */
export const VCS_SETTINGS_CHECK = 'vcs.github.settings';

export type VcsDoctorRequest =
  | { readonly gh: string; readonly repository: string }
  | { readonly localTarget: () => Promise<VcsCapabilities> };

/** The default local adapter alone supplies no platform evidence. */
export function vcsDoctorRequest(host: Host, options: ParsedOptions): VcsDoctorRequest | null {
  const chosen = vcsChoice(host, options);
  const localTarget =
    options.value('--repository') !== undefined || options.value('--pull-request') !== undefined;
  if (localTarget && options.value('--vcs') !== 'local')
    throw new CliRefusal(
      'invalid_option',
      'options --repository and --pull-request need --vcs local. For a local check, use --vcs local --repository <absolute-path> --pull-request <number>.',
    );
  if (chosen.vcs === 'local') {
    if (options.value('--repository-name') !== undefined)
      throw new CliRefusal(
        'invalid_option',
        'option --repository-name is taken with --vcs github only. For GitHub, use --vcs github --gh <absolute-path-to-gh> --repository-name <owner/repo>.',
      );
    if (!localTarget) return null;
    const directory = hostPath(host, requiredValue(options, '--repository'), '--repository');
    const id = pullRequestNumber(requiredValue(options, '--pull-request'));
    return {
      localTarget: async () => {
        const vcs = await openLocalVcs(directory);
        return (await vcs.readTarget(id)).capabilities;
      },
    };
  }
  return {
    gh: chosen.gh!,
    repository: repositoryName(requiredValue(options, '--repository-name')),
  };
}

function finding(id: string, reason: string | null, detail: Check['detail']): Check {
  return {
    id,
    status: reason === null ? 'passed' : 'blocked',
    reason,
    detail,
  };
}

export function ciCheck(ci: CiChoice, configurations: readonly EffectiveConfig[]): Check {
  const blocked = configurations.some((config) => teamCiRequired(ci, config));
  return finding('ci.adapter', blocked ? 'team_ci_required' : null, { provider: ci });
}

/** The first problem gives the reason. The detail retains all findings in order. */
function settingsCheck(report: QueueSettingsReport): Check {
  return finding(VCS_SETTINGS_CHECK, report.problems[0]?.code ?? null, { ...report });
}

/** The gate's choice of merge path, including the substitute on the local bench. */
function teamMergeCheck(capabilities: VcsCapabilities): Check {
  const path = teamMergePath(capabilities);
  return finding('team.merge-path', path === 'blocked' ? 'queue_missing' : null, {
    path,
    queue: capabilities.queue,
    soleWriter: capabilities.soleWriter,
    conditionalUpdate: capabilities.conditionalUpdate,
  });
}

// The local substitutes apply only to the bench. They make no claim about a hosted repository.
async function localChecks(read: () => Promise<VcsCapabilities>): Promise<Check[]> {
  let target: VcsCapabilities;
  try {
    target = await read();
  } catch (error) {
    const reason = error instanceof AdapterRefusal ? error.reason : 'platform_unavailable';
    return [finding('vcs.local.target', reason, {})];
  }
  const detail = {
    emulation: 'vcs-local',
    requiredCheck: target.requiredCheck,
    soleWriter: target.soleWriter,
  };
  return [
    finding(
      'team.required-check',
      target.requiredCheck === 'local-gate' ? null : 'required_check_missing',
      detail,
    ),
    finding(
      'team.direct-path',
      target.soleWriter === 'single-user-repository' ? null : 'direct_path',
      detail,
    ),
    teamMergeCheck(target),
  ];
}

/** Neither configuration can turn off a team check requested by the other. */
export async function platformChecks(
  host: Host,
  request: VcsDoctorRequest | null,
  configurations: readonly EffectiveConfig[],
  /** The origin of the current folder, when it is on another server than GitHub's. */
  other: Awaited<ReturnType<typeof otherOrigin>> = null,
  checkoutHost?: string,
): Promise<Check[]> {
  const team = configurations.some((config) => operationSettings(config).mode === 'team');
  const teamCheck = teamCheckOf(configurations);
  const githubHost = doctorHost(configurations, checkoutHost);
  if (teamCheck !== null) {
    if (team) return [finding(TEAM_CHECK, 'team_check_mode_conflict', { teamCheck })];
    if (githubHost !== publicHost)
      return [
        finding(TEAM_CHECK, 'team_check_host', {
          teamCheck,
          githubHost,
          message: teamHostMessage,
        }),
      ];
    if (request === null || 'localTarget' in request) return [teamNotAsked(teamCheck)];
  }
  if (request === null) return team ? [finding('team.settings', 'settings_required', {})] : [];
  if ('localTarget' in request) return team ? localChecks(request.localTarget) : [];

  if (team) singleUserOnly(githubHost, 'Team mode');
  if (configurations.some((config) => queueGateStage(config).stage !== 'absent'))
    singleUserOnly(githubHost, 'The queue server check');
  const site = githubHost === publicHost ? {} : { githubHost, actionsApp: 'unknown' };
  // The path a single user delivers on says nothing about a team, so its check stands instead.
  const settings = teamCheck === null ? VCS_SETTINGS_CHECK : TEAM_CHECK;

  // The same name on github.com would be another project.
  if (
    githubHost === publicHost &&
    other !== null &&
    other.path.toLowerCase() === request.repository.toLowerCase()
  )
    return [finding(settings, 'host_unsupported', { message: cures.otherHost(other.host) })];
  let needsServer = team;
  let expectedTarget: string | null = null;
  let report: QueueSettingsReport;
  try {
    const runner = host.github?.(request.gh) ?? ghCommand({ program: request.gh });
    if (!team) {
      // A public repository read alone does not establish sign-in. Keep `--silent` so the user
      // response body is discarded at source, and `--include` so rate-limit headers are classified.
      const auth = await runner.run(
        ['api', '--hostname', githubHost, '-X', 'GET', '/user', '--silent', '--include'],
        null,
        4096,
      );
      if (auth.exit === null) return [finding(settings, 'platform_unavailable', {})];
      const authDiagnosis = classifyGhResult(auth.exit, auth.stdout);
      const authFailure = auth.failure ?? authDiagnosis.failure;
      const authRetryAfter = auth.retryAfter ?? authDiagnosis.retryAfter;
      if (authFailure === 'rate_limit')
        return [
          finding(settings, 'rate_limited', {
            ...(authRetryAfter === undefined ? {} : { retryAfter: authRetryAfter }),
          }),
        ];
      if (authFailure === 'proxy_auth')
        return [
          finding(settings, 'proxy_auth_required', {
            action: 'Configure proxy credentials for the GitHub CLI (for example HTTPS_PROXY)',
          }),
        ];
      if (auth.exit !== 0)
        return [
          finding(settings, 'gh_sign_in_required', {
            action:
              githubHost === publicHost
                ? 'gh auth login'
                : 'gh auth login --hostname ' + githubHost,
          }),
        ];
      if (teamCheck !== null)
        return [await teamRulesCheck(request.repository, runner, teamCheck, githubHost)];
      for (const config of configurations) {
        const stage = queueGateStage(config);
        if (stage.status === 'refused')
          return [finding(VCS_SETTINGS_CHECK, 'queue_gate_stage_refused', {})];
        if (stage.stage === 'required') needsServer = true;
      }
      if (!needsServer) {
        const { path, target } = await readPersonalTarget({
          repository: request.repository,
          runner,
          host: githubHost,
        });
        if (path !== 'queue') {
          // On both ways a change is checked. They differ in who lands it, Temrax or GitHub.
          const available = path === 'fast-forward' || path === 'hand-over';
          return [
            finding(VCS_SETTINGS_CHECK, available ? null : path, {
              repository: request.repository,
              target,
              ...site,
              path: available ? path : 'blocked',
            }),
          ];
        }
        expectedTarget = target;
      }
    }
    report = await readQueueSettings({ repository: request.repository, runner, host: githubHost });
  } catch (error) {
    if (!(error instanceof PlatformUnavailable || error instanceof AdapterRefusal)) throw error;
    if (error instanceof PlatformUnavailable && error.failure === 'rate_limit') {
      return [
        finding(settings, 'rate_limited', {
          ...(needsServer || teamCheck !== null ? {} : { path: 'blocked' }),
          ...(error.retryAfter === undefined ? {} : { retryAfter: error.retryAfter }),
        }),
      ];
    }
    const reason = error instanceof AdapterRefusal ? error.reason : 'platform_unavailable';
    return [
      finding(settings, reason, needsServer || teamCheck !== null ? {} : { path: 'blocked' }),
    ];
  }
  if (!team) {
    if (expectedTarget !== null && report.target !== null && report.target !== expectedTarget) {
      return [
        finding(VCS_SETTINGS_CHECK, 'wrong_target', {
          ...report,
          expectedTarget,
          path: 'blocked',
        }),
      ];
    }
    const problems = needsServer
      ? report.problems
      : report.problems.filter(({ code }) => code !== 'required_workflow_missing');
    const path = problems.length ? 'blocked' : 'queue';
    return [
      finding(VCS_SETTINGS_CHECK, problems[0]?.code ?? null, {
        ...report,
        ...site,
        problems,
        path,
      }),
    ];
  }

  // A failed read gives no evidence about the queue or either protection.
  if (report.problems.some(({ code }) => code === 'settings_unreadable'))
    return [settingsCheck(report)];
  // In team mode the merge-path check owns queue_missing. Keep every other finding in order.
  const queue = !report.problems.some(({ code }) => code === 'queue_missing');
  const problems = report.problems.filter(({ code }) => code !== 'queue_missing');
  const condition = (id: string, codes: readonly QueueSettingsFinding['code'][]): Check => {
    const problem = problems.find(({ code }) => codes.includes(code));
    return finding(id, problem?.code ?? null, { repository: request.repository });
  };
  return [
    settingsCheck({ ...report, problems }),
    condition('team.required-check', [
      'required_workflow_missing',
      'required_workflow_exempt',
      'required_workflow_unbound',
      'check_unbound',
    ]),
    condition('team.direct-path', ['direct_path', 'bypass', 'bypass_unreadable']),
    teamMergeCheck(githubCapabilities({ queue })),
  ];
}
