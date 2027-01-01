// The verify checks of `temrax doctor` (REQ-CORE-010): the configuration verify takes from a
// commit of the repository, the installed stack adapter's own answers through the supervisor and
// the runners' qualification of the whole suite, and the reuse grants. Each check reports what it
// read; one that could not run is `not_run` with its cause, never `passed`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { identifyStep, type StackAdapter } from '@temrax/core/evidence';
import { verifyExecutionSettings } from '@temrax/core/execution';
import {
  baseConfiguration,
  canonicalJson,
  resolveCommit,
  treeOf,
  treePaths,
  untrustedConfigurationKeys,
  VerifyRefusal,
  type BaseConfiguration,
  type GitRepository,
} from '@temrax/verify';
import { ConfigRefusal, type EffectiveConfig } from '@temrax/core/config';
import type { Check, CheckStatus } from './doctor.ts';
import { roleListCheck } from './doctor-review.ts';
import { ownCheckout, unconfirmedCure } from './checkout-owner.ts';
import { settingsProblem } from './commands/settings.ts';
import type { Host } from './host.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { gitExecutable, hostPath } from './settings.ts';
import { isInstalledStack } from './stacks.ts';
import { installedAdapter, stepEnvironment } from './verify-plan.ts';

export const VERIFY_DOCTOR_OPTIONS = {
  '--verify-repository': 'value',
  '--verify-base': 'value',
} as const;

/** The reason a check gives when the adapter gave no answer whose end the supervisor confirmed. */
export const ADAPTER_NO_ANSWER = 'adapter_no_answer';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const check = (
  id: string,
  status: CheckStatus,
  reason: string | null,
  detail: Record<string, unknown> = {},
): Check => ({ id, status, reason, detail });

export interface VerifyDoctorRequest {
  readonly candidate: GitRepository;
  readonly base: string | null;
}

/** The verify part of the doctor's command line, or `null` when it was not asked for. */
export function verifyDoctorRequest(
  host: Host,
  options: ParsedOptions,
): VerifyDoctorRequest | null {
  const repository = options.value('--verify-repository');
  const base = options.value('--verify-base') ?? null;
  if (repository === undefined) {
    if (base !== null)
      throw new CliRefusal(
        'missing_option',
        'option --verify-base needs --verify-repository. Add --verify-repository followed by the full path to the checkout.',
      );
    return null;
  }
  if (base !== null && !OBJECT_ID.test(base))
    throw new CliRefusal(
      'invalid_option',
      'option --verify-base takes a full object ID. Run git rev-parse --verify "main^{commit}" in the checkout, replacing main with your base ref, and pass the resulting ID.',
    );
  return {
    candidate: {
      repository: hostPath(host, repository, '--verify-repository'),
      git: gitExecutable(host, options),
    },
    base,
  };
}

const refusalCode = (error: unknown) =>
  error instanceof VerifyRefusal || error instanceof ConfigRefusal ? error.code : null;

// `configuration` is what verify may plan with; `read` is the configuration read at the commit even
// when verify refuses it for a reason of its own (store, adapter, check kinds), so the review check
// still reports its role lists.
export async function configurationCheck(request: VerifyDoctorRequest): Promise<{
  check: Check;
  configuration: BaseConfiguration | null;
  read: BaseConfiguration | null;
  commit: string | null;
}> {
  const id = 'verify.configuration';
  const failed = (reason: string, detail: Record<string, unknown> = {}) => ({
    check: check(id, 'blocked', reason, detail),
    configuration: null,
    read: null,
    commit: null,
  });
  try {
    const keys = await untrustedConfigurationKeys(request.candidate);
    if (keys.length > 0) return failed('unsafe_git_configuration', { keys });
    const commit = await resolveCommit(request.candidate, request.base ?? 'HEAD');
    if (commit === null || (request.base !== null && commit !== request.base))
      return failed('commit_unresolved');
    const configuration = await baseConfiguration(request.candidate, commit);
    const { settings, config } = configuration;
    const detail = {
      commit,
      version: config.schemaVersion,
      evidence: config.schemaVersion >= 4 ? 'configured' : 'defaults',
      adapter: settings.stack.adapter,
      checks: settings.stack.checks ?? [],
      effectLevel: settings.verify.effectLevel,
      unknown: settings.verify.unknown,
      store: settings.store.destination,
      approvalRef: settings.git.approvalRef,
      // The slot state folder verify runs take from this commit.
      slotStateDir: verifyExecutionSettings(config).slots.stateDir,
    };
    const unusable = (reason: string) => ({
      ...failed(reason, detail),
      read: configuration,
      commit,
    });
    if (settings.store.destination !== 'local') return unusable('store_unsupported');
    if (!isInstalledStack(settings.stack.adapter)) return unusable('adapter_unknown');
    // Only the `node` adapter has build and static parts; required kinds of another are refused.
    if (settings.stack.adapter !== 'node' && (settings.stack.checks ?? []).length > 0)
      return unusable('checks_unsupported');
    const commands = settingsProblem(settings.stack);
    if (commands) return unusable(commands.stop);
    return {
      check: check(id, 'passed', null, detail),
      configuration,
      read: configuration,
      commit,
    };
  } catch (error) {
    const code = refusalCode(error);
    if (code === null) throw error;
    return failed('configuration_refused', {
      code,
      ...(error instanceof ConfigRefusal ? error.issue : undefined),
    });
  }
}

/**
 * The verify checks for the repository the request names: the configuration at its commit, the
 * installed adapter's `describe`, the runners' qualification of the whole suite and the reuse
 * grants. The adapter works in the checkout, so it runs only when the native launcher passed and
 * nothing else owns the checkout (`checkout-owner.ts`). The role lists of the configuration read at
 * the commit are checked as `review.roles.base`, also when verify refuses that configuration for a
 * reason of its own; without a configuration read the check is not run, with the reason of
 * `verify.configuration`. Its operator steps go to `steps`.
 */
export async function verifyChecks(
  host: Host,
  request: VerifyDoctorRequest,
  launcherPassed: boolean,
  steps: string[],
  base?: Awaited<ReturnType<typeof configurationCheck>>,
): Promise<{ checks: Check[]; config: EffectiveConfig | null }> {
  const {
    check: configured,
    configuration,
    read,
    commit,
  } = base ?? (await configurationCheck(request));
  const checks: Check[] = [
    configured,
    read === null
      ? check('review.roles.base', 'not_run', configured.reason)
      : roleListCheck('review.roles.base', read.config, steps),
  ];
  if (
    configured.reason === 'configuration_refused' &&
    configured.detail['code'] === 'source_unavailable'
  ) {
    steps.push(
      'The base commit has no temrax.config.json. Run "temrax init" and commit its files to the default branch.',
    );
  }
  if (
    configured.reason === 'configuration_refused' &&
    typeof configured.detail.message === 'string'
  )
    steps.push(configured.detail.message);
  const result = () => ({ checks: [...checks, reuseCheck()], config: read?.config ?? null });
  const notRun = (reason: string) => [
    check('verify.adapter', 'not_run', reason),
    check('verify.runners', 'not_run', reason),
  ];
  const environment = stepEnvironment(host.platform, host.environment);
  if (configuration === null || commit === null) checks.push(...notRun('configuration_refused'));
  else if (!launcherPassed) checks.push(...notRun('launcher_unqualified'));
  else if (environment === null) checks.push(...notRun('environment_ambiguous'));
  else {
    let tree: string;
    let paths: string[];
    try {
      tree = await treeOf(request.candidate, commit);
      paths = await treePaths(request.candidate, commit);
    } catch (error) {
      if (refusalCode(error) === null) throw error;
      checks.push(...notRun('git_failed'));
      return result();
    }
    let jobs = '';
    try {
      checks.push(
        ...(await ownCheckout(host, request.candidate.repository, (places) => {
          jobs = join(places.jobs, 'adapter');
          return adapterChecks(
            installedAdapter(host, request.candidate, configuration, tree, {
              profile: { environment },
              places,
            }),
            paths,
          );
        })),
      );
    } catch (error) {
      if (!(error instanceof CliRefusal)) throw error;
      if (error.code === 'checkout_busy') checks.push(...notRun(error.code));
      else {
        // What stops the next verification of this checkout as well.
        steps.push(error.message);
        checks.push(
          check('verify.adapter', 'blocked', error.code),
          check('verify.runners', 'not_run', error.code),
        );
      }
    }
    if (existsSync(jobs))
      steps.push(`The stack adapter has no confirmed end. ${unconfirmedCure(jobs)}`);
  }
  return result();
}

/** What the adapter says about itself and about the runners of the whole tree. */
async function adapterChecks(adapter: StackAdapter, paths: readonly string[]): Promise<Check[]> {
  const described = await adapter.describe();
  if (described.outcome !== 'answered')
    return [
      check('verify.adapter', 'blocked', answerReason(described), {
        outcome: described.outcome,
        cause: described.reason,
      }),
      check('verify.runners', 'not_run', 'adapter_refused'),
    ];
  const output = described.output;
  return [
    check('verify.adapter', 'passed', null, {
      adapter: output.adapter,
      adapterVersion: output.adapterVersion,
      runners: output.runners,
      fixed: output.fixed.length,
    }),
    await runnersCheck(adapter, paths),
  ];
}

// A failed transport is an answer the supervisor did not confirm; anything else the adapter refused.
const answerReason = (result: { outcome: string; reason: string }) =>
  result.outcome === 'invalid' && result.reason === 'transport_failed'
    ? ADAPTER_NO_ANSWER
    : 'adapter_refused';

/**
 * The runners' qualification of every step the adapter plans for the whole tree: each runner with
 * its qualified and blocked steps. Blocked when any step is not qualified, or the adapter cannot
 * plan the whole tree: its `steps` answer must name only requested groups, and the test steps of
 * each group must hold every member of the group and every affected test the group holds; an
 * affected test no group holds blocks too. A test the answer leaves out is never qualified by
 * omission.
 */
export async function runnersCheck(
  adapter: StackAdapter,
  paths: readonly string[],
): Promise<Check> {
  const id = 'verify.runners';
  const affected = await adapter.affected(paths);
  if (affected.outcome !== 'answered')
    return check(id, 'blocked', answerReason(affected), {
      stage: 'affected',
      outcome: affected.outcome,
      cause: affected.reason,
    });
  const answer = await adapter.steps(affected.output.groups);
  if (answer.outcome !== 'answered')
    return check(id, 'blocked', answerReason(answer), {
      stage: 'steps',
      outcome: answer.outcome,
      cause: answer.reason,
    });
  const requested = new Map(
    affected.output.groups.map((group) => [group.group, new Set(group.members)]),
  );
  const covered = new Map<string, Set<string>>();
  for (const entry of answer.output.steps) {
    const members = covered.get(entry.group) ?? new Set<string>();
    covered.set(entry.group, members);
    if (entry.step.class === 'test') for (const member of entry.step.members) members.add(member);
  }
  const held = new Set([...requested.values()].flatMap((members) => [...members]));
  const uncovered = [
    ...[...requested].flatMap(([group, members]) =>
      [...members].filter((member) => !(covered.get(group)?.has(member) ?? false)),
    ),
    ...affected.output.tests.map((test) => test.path).filter((path) => !held.has(path)),
  ];
  const foreign = [...covered.keys()].filter((group) => !requested.has(group));
  if (uncovered.length > 0 || foreign.length > 0)
    return check(id, 'blocked', 'steps_incomplete', {
      uncovered: [...new Set(uncovered)].sort(),
      foreignGroups: foreign.sort(),
    });
  const runners = new Map<string, { qualified: number; blocked: Map<string, number> }>();
  // One step named in several groups is one obligation: its qualifications must agree.
  const seen = new Map<string, string>();
  for (const entry of answer.output.steps) {
    const step = identifyStep(entry.step);
    if (step.class !== 'test') continue;
    const qualification = canonicalJson(entry.qualification);
    const known = seen.get(step.id);
    if (known !== undefined) {
      if (known !== qualification)
        return check(id, 'blocked', 'steps_conflicting', { step: step.id });
      continue;
    }
    seen.set(step.id, qualification);
    const runner = step.runner!;
    const counts = runners.get(runner) ?? { qualified: 0, blocked: new Map<string, number>() };
    runners.set(runner, counts);
    if (entry.qualification.outcome === 'qualified') counts.qualified += 1;
    else
      counts.blocked.set(
        entry.qualification.reason,
        (counts.blocked.get(entry.qualification.reason) ?? 0) + 1,
      );
  }
  const detail = {
    unknown: affected.output.unknown.length,
    runners: [...runners]
      .sort(([one], [other]) => (one < other ? -1 : 1))
      .map(([runner, counts]) => ({
        runner,
        qualified: counts.qualified,
        blocked: Object.fromEntries([...counts.blocked].sort()),
      })),
  };
  const blocked = [...runners.values()].some((counts) => counts.blocked.size > 0);
  if (blocked) return check(id, 'blocked', 'runner_unqualified', detail);
  if (runners.size === 0) return check(id, 'blocked', 'no_test_steps', detail);
  return check(id, 'passed', null, detail);
}

/** Reuse needs a tier-3 grant from protected installation configuration; none exists yet. */
function reuseCheck(): Check {
  return check('verify.reuse', 'not_run', 'no_grant', { grants: 0, reuse: 'tier_unqualified' });
}
