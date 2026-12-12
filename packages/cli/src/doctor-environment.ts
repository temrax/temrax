import { runEnvironmentProbes, type ClientCapability, type EnvironmentProbe } from '@temrax/core';
import { fromVersion2, fromVersion4, type EffectiveConfig } from '@temrax/core/config';
import { observationNamespace } from '@temrax/core/observation';
import type { Check } from './doctor.ts';
import { EXIT } from './outcome.ts';
import type { ClientSettings } from './providers.ts';
import type { QualificationListing } from './qualification.ts';
import { isInstalledStack } from './stacks.ts';

export interface EnvironmentResult {
  readonly id: string;
  readonly context: string;
  readonly status: 'passed' | 'failed';
  readonly reason: string | null;
  readonly client?: string;
  readonly version?: string | null;
  readonly qualified?: boolean | null;
}

// Only a current pass on this launcher counts as a matrix row. A version match alone never
// establishes read confinement. The router still checks the complete qualification key.
function clientMatrix(
  checks: readonly Check[],
  settings: Pick<ClientSettings, 'launcher' | 'wsl'>,
  entries: readonly QualificationListing[],
): ClientCapability[] {
  const distribution = settings.launcher === 'wsl' ? settings.wsl?.distribution : null;
  const matrix: ClientCapability[] = entries.flatMap(({ state, parts }) =>
    state === 'valid' &&
    parts?.launcher === settings.launcher &&
    parts.distribution === distribution
      ? [{ client: parts.client, version: parts.version }]
      : [],
  );
  // A profile that passed in this run also counts, including clients without a saved record.
  for (const client of ['claude', 'codex']) {
    const launcher = client === 'claude' ? 'native' : settings.launcher;
    const passed = checks.some(
      (check) => check.id === `profile.${client}.${launcher}` && check.status === 'passed',
    );
    if (!passed) continue;
    const version = checks.find((check) => check.id === `client.${client}`)?.detail.version;
    if (typeof version === 'string') matrix.push({ client: `${client}-cli`, version });
  }
  return matrix;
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
  settings: Pick<ClientSettings, 'launcher' | 'wsl'>,
  entries: readonly QualificationListing[],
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

  const reports = await runEnvironmentProbes(
    probes,
    clientMatrix(checks, settings, entries),
    Date.now,
  );
  const environmentProbes = reports.map<EnvironmentResult>(
    ({ id, context, status, reason, client, version, qualified }) => ({
      id,
      context,
      status: status === 'passed' ? 'passed' : 'failed',
      reason: reasons.get(id) ?? reason,
      ...(client === null ? {} : { client, version, qualified }),
    }),
  );
  const exit = environmentProbes.some((probe) => probe.status === 'failed')
    ? EXIT.domainBlocked
    : EXIT.passed;
  return { exit, environmentProbes };
}
