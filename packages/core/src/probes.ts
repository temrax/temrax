export interface EnvironmentProbe {
  readonly id: string;
  readonly context: string;
  readonly client: string;
  /** Observe the installed client. The adapter validates any process response before returning. */
  readonly observeVersion: () => Promise<string>;
  /** The adapter owns deadlines and process cleanup. */
  readonly run: (observedVersion: string) => Promise<boolean>;
}
export interface ClientCapability {
  readonly client: string;
  readonly version: string;
}
export type ProbeReason =
  'version_observation_failed' | 'unqualified_client' | 'probe_failed' | 'probe_exception';
interface ProbeIdentity {
  readonly id: string;
  readonly context: string;
  readonly client: string;
  readonly version: string | null;
  readonly startedAt: number;
  readonly endedAt: number;
}
export type ProbeReport = ProbeIdentity &
  (
    | { readonly status: 'passed'; readonly reason: null }
    | { readonly status: 'blocked'; readonly reason: ProbeReason }
  );
interface ProbeOutcome {
  readonly version: string | null;
  readonly reason: ProbeReason | null;
}

async function runQualifiedProbe(
  probe: EnvironmentProbe,
  capabilities: readonly ClientCapability[],
): Promise<ProbeOutcome> {
  let version: string;
  try {
    version = await probe.observeVersion();
    if (typeof version !== 'string' || version.length === 0)
      return { version: null, reason: 'version_observation_failed' };
  } catch {
    return { version: null, reason: 'version_observation_failed' };
  }
  if (!capabilities.some((entry) => entry.client === probe.client && entry.version === version))
    return { version, reason: 'unqualified_client' };
  try {
    return { version, reason: (await probe.run(version)) === true ? null : 'probe_failed' };
  } catch {
    return { version, reason: 'probe_exception' };
  }
}

export async function runEnvironmentProbes(
  probes: readonly EnvironmentProbe[],
  capabilities: readonly ClientCapability[],
  clock: () => number,
): Promise<readonly ProbeReport[]> {
  const reports: ProbeReport[] = [];
  for (const probe of probes) {
    const startedAt = clock();
    const outcome = await runQualifiedProbe(probe, capabilities);
    const identity = {
      id: probe.id,
      context: probe.context,
      client: probe.client,
      version: outcome.version,
      startedAt,
      endedAt: clock(),
    };
    reports.push(
      outcome.reason === null
        ? { ...identity, status: 'passed', reason: null }
        : { ...identity, status: 'blocked', reason: outcome.reason },
    );
  }
  return reports;
}
