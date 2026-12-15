import { runEnvironmentProbes, type EnvironmentProbe } from '@temrax/core';
import { fromVersion2, fromVersion4, type EffectiveConfig } from '@temrax/core/config';
import { observationNamespace } from '@temrax/core/observation';
import type { Check } from './doctor.ts';
import { EXIT } from './outcome.ts';
import { isInstalledStack } from './stacks.ts';

export interface EnvironmentResult {
  readonly id: string;
  readonly context: string;
  readonly status: 'passed' | 'failed';
  readonly reason: string | null;
  readonly client?: string;
  readonly version?: string | null;
}

// Use the observations already made under the supervisor. Never repeat a launch or a settings read.
function contextProbe(check: Check): EnvironmentProbe {
  const { id } = check;
  const run = async () => check.status === 'passed';
  if (id === 'client.claude' || id === 'client.codex')
    return {
      id,
      context: 'routing',
      client: id === 'client.claude' ? 'claude-cli' : 'codex-cli',
      observeVersion: async () =>
        typeof check.detail.version === 'string' ? check.detail.version : null,
      run,
    };
  const context = id.split('.')[0]!;
  switch (context) {
    case 'team':
    case 'ci':
    case 'vcs':
      return { id, context: 'mergeGovernance', run };
    case 'verify':
      return { id, context: 'evidence', run };
    case 'review':
      return { id, context: 'review', run };
    case 'host':
    case 'profile':
    case 'qualifications':
      return { id, context: 'routing', run };
    default:
      return { id, context: 'execution', run };
  }
}

/** The configured contexts, including the local checks available without a verification tree. */
export async function doctorOutcome(
  checks: readonly Check[],
  configurations: readonly EffectiveConfig[],
) {
  const reasons = new Map(checks.map(({ id, reason }) => [id, reason]));
  const probes = checks
    .filter((check) => check.status !== 'not_run' || check.reason === 'launcher_unqualified')
    .map(contextProbe);
  const observers = configurations.filter(fromVersion2);
  if (observers.length)
    probes.push({
      id: 'observation.namespace',
      context: 'observation',
      run: async () =>
        observers.every(
          ({ observation }) => observationNamespace(observation).name === observation.namespace,
        ),
    });
  const projects = configurations.filter(fromVersion4);
  if (projects.length)
    probes.push({
      id: 'evidence.stack',
      context: 'evidence',
      run: async () => projects.every(({ evidence }) => isInstalledStack(evidence.stack.adapter)),
    });

  const reports = await runEnvironmentProbes(probes, Date.now);
  const environmentProbes = reports.map<EnvironmentResult>(
    ({ id, context, status, reason, client, version }) => ({
      id,
      context,
      status: status === 'passed' ? 'passed' : 'failed',
      reason: reasons.get(id) ?? reason,
      ...(client === null ? {} : { client, version }),
    }),
  );
  const exit = environmentProbes.some((probe) => probe.status === 'failed')
    ? EXIT.domainBlocked
    : EXIT.passed;
  return { exit, environmentProbes };
}
