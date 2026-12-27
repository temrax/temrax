import {
  fromVersion5,
  fromVersion8,
  reviewSettings,
  mergeGovernanceSettings,
  operationSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { actingAccount, isListedPerson, type Vcs } from '@temrax/core/vcs';
import {
  roundBudget,
  planRound,
  type RoundInput,
  type RoundPlan,
  type RoundBudget,
  type RoundWork,
} from '@temrax/review';
import { refsCollide } from '@temrax/schema/config';
import type { RoundGrant } from '@temrax/schema/governance';
import {
  canonicalJson,
  findRoundGrant,
  roundGrantRef,
  sha256,
  writeRoundGrant,
  type GitRepository,
} from '@temrax/verify';
import type { Terminal } from './host.ts';

export type Permission = Omit<RoundGrant, 'account' | 'authorizedAt' | 'claim'>;

export function permissionFor(
  work: RoundWork,
  budget: RoundBudget,
  rounds: number,
  team: boolean,
  dependencies: unknown,
): Permission {
  const { repository, order, role, operation } = work;
  return {
    schemaVersion: 1,
    kind: 'review-round-grant',
    repository,
    order,
    role,
    operation,
    links: budget.links,
    subject: sha256(canonicalJson({ work, budget, rounds, dependencies })),
    provenance: team ? 'interactive-vcs-account' : 'interactive-text-rule',
  };
}

export function matchesGrant(
  grant: RoundGrant,
  permission: Permission,
  approvers: readonly string[],
) {
  const { account, authorizedAt: _, claim, ...bound } = grant;
  return (
    claim === null &&
    isListedPerson(account, approvers) &&
    canonicalJson(bound) === canonicalJson(permission)
  );
}

// A broken or ambiguous store can never lift a limit or issue a replacement grant.
export async function availableGrant(
  repo: GitRepository,
  config: EffectiveConfig,
  permission: Permission,
) {
  if (!fromVersion5(config)) return null;
  const { approvalRef, markerRef, contractRef } = config.evidence.git;
  const refs = [approvalRef, markerRef, contractRef, 'refs/temrax/' + config.observation.namespace];
  if (refs.some((ref) => ref !== undefined && refsCollide(roundGrantRef, ref))) return null;
  try {
    const found = await findRoundGrant(repo, permission.links);
    if (!found) return { permission, grant: null };
    if (
      found === 'unavailable' ||
      !matchesGrant(found, permission, mergeGovernanceSettings(config).approvers)
    )
      return null;
    return { permission, grant: found };
  } catch {
    return null;
  }
}

export async function confirmGrant(
  terminal: Terminal,
  vcs: Vcs,
  config: EffectiveConfig,
  permission: Permission,
  number: number,
  paths: readonly string[],
  now: () => Date,
) {
  const team = operationSettings(config).mode === 'team';
  terminal.show(
    [
      'Authorize one additional review of this delta. Starting it spends the permission even if the job fails.',
      permission.repository +
        ' #' +
        number +
        ' · ' +
        permission.operation +
        ' · ' +
        permission.role,
      'Subject ' + permission.subject,
      ...paths.map((path) => JSON.stringify(path)),
    ].join('\n'),
  );
  const answer = (
    (await terminal.ask(
      team
        ? 'Type yes to authorize or press Enter to cancel: '
        : 'Type your approver account to authorize or press Enter to cancel: ',
    )) ?? ''
  ).trim();
  if (!answer || (team && answer !== 'yes')) return 'not_authorized';
  const account = team ? await actingAccount(vcs) : answer;
  if (!account || !isListedPerson(account, mergeGovernanceSettings(config).approvers))
    return 'approver_unlisted';
  return { ...permission, account, authorizedAt: now().toISOString(), claim: null };
}

export async function recordPermission(
  repo: GitRepository,
  grant: RoundGrant,
  action: 'authorize' | 'claim',
) {
  try {
    return await writeRoundGrant(repo, grant, action);
  } catch {
    return null;
  }
}

// Only exhaustion consults the permission store. A grant cannot start a current
// review, relax an ordinary scope, or silently replace a lost claim.
export async function budgetedPlan(
  repo: GitRepository,
  config: EffectiveConfig,
  input: RoundInput,
  work: RoundWork,
  history: readonly (RoundWork & { digest: string })[],
  dependencies: unknown,
): Promise<{ plan: RoundPlan; exception?: RoundException }> {
  const budget = roundBudget(work, history);
  const ordinary = planRound({ ...input, budget });
  if (ordinary.status !== 'blocked') return { plan: ordinary };
  const narrow = planRound({ ...input, budget, authorized: true });
  if (narrow.status !== 'review' || !narrow.shortCheck) return { plan: ordinary };
  const permission = permissionFor(
    work,
    budget,
    input.rounds,
    operationSettings(config).mode === 'team',
    {
      dependencies,
      review: reviewSettings(config).required,
      qa: fromVersion8(config) ? (config.qa?.required ?? []) : [],
    },
  );
  const offered = await availableGrant(repo, config, permission);
  if (!offered) return { plan: ordinary };
  return {
    plan: offered.grant ? narrow : ordinary,
    exception: { ...offered, delta: budget.delta, reason: ordinary.reason },
  };
}

export interface RoundException {
  readonly permission: Permission;
  readonly grant: RoundGrant | null;
  readonly delta: readonly string[];
  readonly reason: Extract<RoundPlan, { status: 'blocked' }>['reason'];
}
