export type EnvironmentProbe = {
  readonly id: string;
  readonly context: string;
  /** The adapter owns deadlines and process cleanup. Version metadata is not a probe input. */
  readonly run: () => Promise<boolean>;
} & (
  | { readonly client?: never; readonly observeVersion?: never }
  | {
      readonly client: string;
      /** The adapter validates any process response before returning. */
      readonly observeVersion: () => Promise<string | null>;
    }
);
export interface ClientCapability {
  readonly client: string;
  readonly version: string;
}
export type ProbeReason = 'version_observation_failed' | 'probe_failed' | 'probe_exception';
interface ProbeIdentity {
  readonly id: string;
  readonly context: string;
  readonly client: string | null;
  readonly version: string | null;
  /** Exact matrix membership for information only. Null when no version was observed. */
  readonly qualified: boolean | null;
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

async function runProbe(probe: EnvironmentProbe): Promise<ProbeOutcome> {
  let version: string | null = null;
  if (probe.observeVersion) {
    try {
      version = await probe.observeVersion();
      if (typeof version !== 'string' || version.length === 0)
        return { version: null, reason: 'version_observation_failed' };
    } catch {
      return { version: null, reason: 'version_observation_failed' };
    }
  }
  try {
    return { version, reason: (await probe.run()) === true ? null : 'probe_failed' };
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
    const outcome = await runProbe(probe);
    const identity = {
      id: probe.id,
      context: probe.context,
      client: probe.client ?? null,
      version: outcome.version,
      qualified:
        outcome.version === null
          ? null
          : capabilities.some(
              (entry) => entry.client === probe.client && entry.version === outcome.version,
            ),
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
