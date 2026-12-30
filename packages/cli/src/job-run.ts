// One router job from the command line, shared by `route` and `review`: the view of both commits,
// the bound request, and the job on the configured adapters with its probes and the native slot.
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { routerReadDefaults } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import type { ReviewTiming } from '@temrax/schema/router-job-record';
import { bundledCatalog } from '@temrax/pricing';
import {
  billingRoute,
  bindRequest,
  buildView,
  denyEntryMissing,
  denyPathMissing,
  PathResolutionStopped,
  PROBE_MESSAGE_LIMIT,
  providerDataOf,
  ProviderRegistry,
  releasedSecurity,
  redactor,
  refusedResult,
  RouterRefusal,
  routerLimits,
  runJob,
  Secret,
  underControls,
} from '@temrax/router';
import type { SecurityRules } from '@temrax/router';
import type {
  Binding,
  CodexConfinement,
  JobResult,
  Launcher,
  ModelProfile,
  PathControls,
  PersonalHostAllowance,
  ProbeException,
  ProviderAdapter,
  ResultHead,
  ReviewView,
} from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { ReadProfile } from '@temrax/schema/governance';
import type { FailureReport } from '@temrax/gate';
import { SlotOccupied, UnconfirmedEnd } from '@temrax/supervisor/execution';
import { readGitBlobs, readGitMetadata } from './git-objects.ts';
import type { Host } from './host.ts';
import { cliCredentials, configuredKeyNames } from './keys.ts';
import type { Places } from './places.ts';
import { nativeSlotSeams, waitForNativeSlot } from './native-slot.ts';
import { probeFolders } from './probe.ts';
import {
  codexQualificationAnswer,
  hostInstallationDigest,
  qualifiedProbe,
} from './qualification.ts';
import type { JobProbeEntry, PartsSource } from './qualification.ts';
import { cliBaseEnvironment, jobAdapters, launcherPaths, linuxEnvironment } from './providers.ts';
import type { ClientSettings } from './providers.ts';
import { viewFailureOf, type ViewCause } from './view-failure.ts';

// A job uses only these resolved sections. Its settings and its release may come from
// configurations of different versions.
export type JobConfig = Pick<EffectiveConfig, 'router' | 'models' | 'credentials' | 'security'>;

/** The commits of one job and where they are read from. */
export interface JobCommits {
  readonly authored?: readonly string[] | null;
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly git: string;
}

export type JobView =
  | { readonly view: ReviewView; readonly diffSha256: string }
  | {
      readonly cause: ViewCause;
      readonly failure: FailureReport;
      readonly message?: string | null;
    };

/**
 * The release rules a job's view is built under: the release of the job's provider (its sides and
 * extra exclusions on top of the global rules) when the project's data release names it, else the
 * global rules; the router refuses to send for a provider the release does not name. Without a
 * provider, the global rules for planning.
 */
export function jobSecurity(config: JobConfig, provider: string | null): SecurityRules {
  const release =
    provider === null
      ? undefined
      : providerDataOf(config.security)?.find((entry) => entry.provider === provider);
  return release === undefined ? config.security : releasedSecurity(config.security, release);
}

// Reads both commits through the supervisor and builds the view, under the release of the job's
// provider when one is named. A failure is a cause with its failure in closed fields
// (`viewFailureOf`); nothing has been sent.
export function readJobView(
  host: Host,
  places: Places,
  commits: JobCommits,
  config: JobConfig,
  deadline: number,
  provider: string | null = null,
): Promise<JobView> {
  return readView(host, places, commits, jobSecurity(config, provider), deadline);
}

export async function readView(
  host: Host,
  places: Places,
  commits: JobCommits,
  security: SecurityRules,
  deadline: number,
  baseOnly = false,
): Promise<JobView> {
  const environment: Readonly<Record<string, string>> =
    host.platform === 'win32' ? { SystemRoot: host.environment.SystemRoot ?? '' } : {};
  const execution = host.execution(places.gitJobDirectory);
  const onWait = (line: string) =>
    host.output?.(
      'stderr',
      new TextEncoder().encode(`${scrubHome(line, host.home ?? '', host.platform)}\n`),
    );
  let metadata;
  try {
    metadata = await readGitMetadata({
      execution,
      node: host.node,
      git: commits.git,
      repository: commits.repository,
      workingFolder: places.state,
      base: commits.base,
      candidate: commits.candidate,
      baseOnly,
      environment,
      deadline,
      onWait,
    });
  } catch (error) {
    if (error instanceof SlotOccupied)
      return {
        cause: 'slot_occupied',
        failure: viewFailureOf(error, 'slot_occupied'),
        message: scrubHome(error.message, host.home ?? '', host.platform),
      };
    const cause = error instanceof UnconfirmedEnd ? 'end_unconfirmed' : 'git_read_failed';
    return { cause, failure: viewFailureOf(error, cause) };
  }
  let readError: unknown = null;
  try {
    const view = await buildView({
      streamed: {
        base: metadata.base,
        candidate: metadata.candidate,
        readBlobs: async (ids) => {
          try {
            const batch = await readGitBlobs({
              execution,
              node: host.node,
              git: commits.git,
              repository: commits.repository,
              workingFolder: places.state,
              ids,
              environment,
              deadline,
              onWait,
            });
            const loaded = new Map<string, Uint8Array>();
            for (const [id, object] of batch.loaded) loaded.set(id, object.bytes);
            return { loaded, oversized: batch.oversized };
          } catch (error) {
            readError = error;
            throw error;
          }
        },
      },
      baseOnly,
      authored: commits.authored ?? null,
      base: commits.base,
      candidate: commits.candidate,
      security,
    });
    return { view, diffSha256: metadata.diffSha256 };
  } catch (error) {
    const source = readError ?? error;
    if (source instanceof SlotOccupied)
      return {
        cause: 'slot_occupied',
        failure: viewFailureOf(source, 'slot_occupied'),
        message: scrubHome(source.message, host.home ?? '', host.platform),
      };
    if (source instanceof UnconfirmedEnd)
      return { cause: 'end_unconfirmed', failure: viewFailureOf(source, 'end_unconfirmed') };
    if (readError !== null)
      return { cause: 'git_read_failed', failure: viewFailureOf(readError, 'git_read_failed') };
    return { cause: 'view_refused', failure: viewFailureOf(error, 'view_refused') };
  }
}

export interface Bound {
  readonly result?: Result;
  readonly binding?: Binding;
  readonly bound?: ReturnType<typeof bindRequest>;
  readonly message?: string | null;
}

// Binds the request to the view, with the items the operation requires. A refusal is a blocked
// result with its cause and, where the router bound it, the binding.
export function bindJobRequest(
  head: ResultHead,
  read: JobView,
  request: {
    readonly operation: 'review' | 'role' | 'qa';
    readonly imageCheck?: { readonly pictures: readonly Uint8Array[]; readonly count: number };
    readonly prompt: string;
    readonly required?: readonly string[];
    readonly systemLength?: number;
  },
): Bound {
  const blocked = (
    cause: string,
    binding: Binding | null = null,
    message: string | null = null,
  ): Bound => ({
    result: refusedResult(head, binding, cause),
    ...(message === null ? {} : { message }),
  });
  if ('cause' in read) return blocked(read.cause, null, read.message ?? null);
  try {
    const bound = bindRequest(read.view, {
      ...(request.imageCheck ? { imageCheck: request.imageCheck } : {}),
      operation: request.operation,
      ...(request.systemLength === undefined ? {} : { systemLength: request.systemLength }),
      prompt: request.prompt,
      ...(request.required === undefined ? {} : { required: request.required }),
    });
    return { bound, binding: { ...bound.binding, diffSha256: read.diffSha256 } };
  } catch (error) {
    if (!(error instanceof RouterRefusal)) throw error;
    const incomplete = (error as RouterRefusal & { binding?: Omit<Binding, 'diffSha256'> }).binding;
    return blocked(error.code, incomplete ? { ...incomplete, diffSha256: read.diffSha256 } : null);
  }
}

/**
 * The read confinement a job ran under: `non-strict` when any of its attempts ran on an adapter
 * whose confinement is non-strict (an adapter without one is strict), else `strict`.
 */
export function jobReadProfile(
  result: Pick<Result, 'attempts'>,
  adapters: readonly Pick<ProviderAdapter, 'id' | 'confinement'>[],
): ReadProfile {
  const nonStrict = new Set(
    adapters
      .filter((adapter) => adapter.confinement?.kind === 'non-strict')
      .map((adapter) => adapter.id),
  );
  return result.attempts.some((attempt) => nonStrict.has(attempt.channel))
    ? 'non-strict'
    : 'strict';
}

/** What a host path a job's Codex client is told to deny is to the job. */
export type DenyRole =
  'repository' | 'key-file' | 'probe-folder' | 'config-folder' | 'configured' | 'credential';

/**
 * The deny paths of a job that may start the Codex CLI that did not exist when the job started,
 * by role, never by path: `leftOut` were left out of the profile (a missing key file; under
 * `non-strict` a missing credential file), `missing` refused the job (`deny_path_missing`).
 */
export interface DenyEvidence {
  readonly leftOut: readonly DenyRole[];
  readonly missing: readonly DenyRole[];
}

export interface JobRun {
  readonly timing?: ReviewTiming | undefined;
  readonly result: Result;
  readonly text: string | null;
  /** The router's job answer; `null` when the job was refused before dispatch. */
  readonly job: JobResult | null;
  readonly probes: readonly JobProbeEntry[];
  readonly probeExceptions: readonly ProbeException[];
  readonly deny: DenyEvidence;
  /** `non-strict` when any attempt ran on an adapter with non-strict confinement. */
  readonly readProfile: ReadProfile;
  /** The router's message for a job it refused before any call, redacted; null otherwise. */
  readonly message: string | null;
}

/** One deny path as the job judges it before any attempt, with its role. */
export interface NamedDeny {
  readonly path: string;
  readonly role: DenyRole;
  /** Whether the job may leave it out when it names nothing at all (the key file, credentials). */
  readonly omissible: boolean;
}

/** The two look-ups of the precheck, each answering whether the host shows the path missing. */
export interface DenyLookups {
  /** The path with links followed, as the Codex adapter judges it. */
  readonly target: (path: string) => Promise<boolean>;
  /** The path's own entry: a link, also one whose target is missing, is present. */
  readonly entry: (path: string) => Promise<boolean>;
}

/** The look-ups of the host for a launcher. */
export function hostDenyLookups(location: 'native' | 'wsl'): DenyLookups {
  return {
    target: (path) => denyPathMissing(path, location),
    entry: (path) => denyEntryMissing(path, location),
  };
}

// Judges the named deny paths before any attempt, each look-up under the job's controls. An
// omissible path is left out only when its own entry is missing; a link, also a dangling one,
// counts as present, so a key file that is a link to a missing target is not left out but refuses
// the job. Any other path whose target is missing refuses the job (`missing`). A look-up that the
// controls stop throws `PathResolutionStopped`.
export async function checkDeny(
  named: readonly NamedDeny[],
  controls: PathControls,
  lookups: DenyLookups,
): Promise<{
  readonly kept: string[];
  readonly leftOut: DenyRole[];
  readonly missing: DenyRole[];
}> {
  const kept: string[] = [];
  const leftOut: DenyRole[] = [];
  const missing: DenyRole[] = [];
  for (const { path, role, omissible } of named)
    if (omissible && (await underControls(controls, () => lookups.entry(path)))) leftOut.push(role);
    else if (await underControls(controls, () => lookups.target(path))) missing.push(role);
    else kept.push(path);
  return { kept, leftOut, missing };
}

// The cause of a job whose precheck its controls stopped.
export function denyCheckCause(error: PathResolutionStopped): string {
  return `deny_check_${error.reason}`;
}

export interface JobRunInput {
  readonly head: ResultHead;
  readonly operation: 'review' | 'role' | 'qa';
  readonly commits: JobCommits;
  readonly profiles: readonly ModelProfile[];
  readonly prompt: string;
  readonly bound: Bound;
  readonly callerProvider: string | null;
  /** A folder of configuration files the job's clients must not read. */
  readonly configDir: string | null;
  /** The host's allowance, read once by the command (`readPersonalHost`). */
  readonly personalHost: PersonalHostAllowance | null;
}

const CODEX_SIGN_IN_MESSAGE =
  'The Codex CLI subscription sign-in has expired or is missing; sign in again with codex login.';

// The operator-facing message for a blocked job: preserves any message supplied by the router, and
// adds the Codex sign-in cure ONLY when a Codex CLI subscription probe or attempt failed with
// `authentication_failed` (leaving read failures such as `view_unread` distinct).
export function jobFailureMessage(
  job: {
    readonly result: { readonly status: string; readonly cause?: string | null };
    readonly attempts?: JobResult['attempts'];
    readonly message?: string | null;
  },
  probes: readonly Pick<JobProbeEntry, 'channel' | 'passed' | 'outcome'>[],
): string | null {
  if (job.message != null) return job.message;
  if (job.result.status !== 'blocked') return null;
  if (job.result.cause === 'probe_failed') {
    const failed = probes.at(-1);
    if (
      failed !== undefined &&
      !failed.passed &&
      failed.channel === 'codex-cli' &&
      failed.outcome === 'authentication_failed'
    )
      return CODEX_SIGN_IN_MESSAGE;
  }
  if (job.result.cause === 'authentication_failed' && job.attempts?.at(-1)?.channel === 'codex-cli')
    return CODEX_SIGN_IN_MESSAGE;
  return null;
}

// Runs the bound job on the configured adapters: the credentials, the native slot, the profile
// probes and the job itself. A refused binding is its blocked result; nothing is sent.
export async function runBoundJob(
  host: Host,
  places: Places,
  settings: ClientSettings,
  config: JobConfig,
  input: JobRunInput,
): Promise<JobRun> {
  const { head, bound } = input;
  const limits = routerLimits(config.router);
  const probes: JobProbeEntry[] = [];
  const planOnly =
    input.profiles[0]?.provider === 'google' &&
    billingRoute({
      configured: config.router.route,
      callerProvider: input.callerProvider,
      modelProvider: input.profiles[0]?.provider ?? '',
    }) === 'subscription-only';
  // A thrown message may name a key or a host path: redacted, the home folder written as `~`. The
  // keys are read only when there is a message to record.
  const scrub = (message: string) =>
    planOnly
      ? 'message withheld on the subscription route'
      : recordedMessage(
          message,
          () => {
            const source = cliCredentials({
              environment: host.environment,
              keyFile: places.keyFile,
              names: configuredKeyNames(config),
            });
            return configuredKeyNames(config)
              .map((name) => source.read(name))
              .filter((value): value is string => typeof value === 'string');
          },
          host.home,
          host.platform,
        );
  const codexJob = codexJobSettings(config, host.home, places, settings);
  const none: DenyEvidence = { leftOut: [], missing: [] };
  const strict = {
    readProfile: 'strict' as const,
    probes,
    probeExceptions: [],
    deny: none,
    message: null,
  };
  if (bound.result)
    return {
      result: bound.result,
      text: null,
      job: null,
      ...strict,
      message: bound.message ? scrubHome(bound.message, host.home, host.platform) : null,
    };
  // A Codex client is handed deny rules on existing paths only; the adapter refuses an attempt
  // with a missing one. Under `non-strict` the credential files are a best effort: a missing one is
  // left out here. The precheck runs under the job's deadline (one job timeout of its
  // configuration), before `runJob` starts its own clock; the CLI job has no abort signal.
  const lookups = host.denyLookups ?? hostDenyLookups(settings.launcher);
  const precheck = (): PathControls => ({ deadline: Date.now() + limits.limits.jobTimeoutMs });
  const stopped = (error: unknown): JobRun => {
    if (!(error instanceof PathResolutionStopped)) throw error;
    return {
      result: refusedResult(head, bound.binding!, denyCheckCause(error)),
      text: null,
      job: null,
      ...strict,
    };
  };
  let credentialsSplit: Awaited<ReturnType<typeof checkDeny>> | null = null;
  if (codexJob.confinement.kind === 'non-strict')
    try {
      credentialsSplit = await checkDeny(
        codexJob.confinement.credentials.map((path) => ({
          path,
          role: path === places.keyFile ? 'key-file' : 'credential',
          omissible: true,
        })),
        precheck(),
        lookups,
      );
    } catch (error) {
      return stopped(error);
    }
  const codexConfinement: CodexConfinement =
    credentialsSplit === null
      ? codexJob.confinement
      : { kind: 'non-strict', credentials: credentialsSplit.kept };
  const credentials = planOnly
    ? { read: () => undefined }
    : cliCredentials({
        environment: host.environment,
        keyFile: places.keyFile,
        names: configuredKeyNames(config),
      });
  const { adapters, launchers } = jobAdapters({
    profiles: input.profiles,
    settings,
    nativeJobDirectory: places.nativeJobDirectory,
    environment: cliBaseEnvironment(host.platform, host.environment),
    transport: host.transport,
    maxBudgetUsd: limits.budgetPolicy === 'warn' ? 'warn' : config.router.maxBudgetUsd,
    codexConfinement,
    personalHost: input.personalHost,
    onWait: (line) =>
      host.output(
        'stderr',
        new TextEncoder().encode(`${scrubHome(line, host.home, host.platform)}\n`),
      ),
  });
  // A job that may start a native CLI waits, at most one job timeout of its configuration, for an
  // earlier native job of the host to end, instead of being refused as `occupied` on its start.
  const native = [...launchers.values()].some((binding) => binding.location === 'native');
  const slotStart = new Date().toISOString();
  const slot = native
    ? await waitForNativeSlot(
        places.nativeJobDirectory,
        limits.limits.jobTimeoutMs,
        host.nativeSlot ?? nativeSlotSeams(host.platform),
        (line) => host.output('stderr', new TextEncoder().encode(`${line}\n`)),
      )
    : null;
  const slotTime = slot ? { startedAt: slotStart, endedAt: new Date().toISOString() } : null;
  if (slot?.outcome === 'occupied') {
    const occupiedMessage = slot.occupation
      ? new SlotOccupied(slot.occupation, null, slot.waitedMs).message
      : `Job directory ${places.nativeJobDirectory} stayed occupied after waiting ${Math.max(1, Math.ceil(slot.waitedMs / 1000))} s; this launch did not start. Wait for the active job to finish or use a separate Temrax state directory, then retry.`;
    return {
      result: refusedResult(head, bound.binding!, 'slot_occupied'),
      text: null,
      job: null,
      ...strict,
      message: scrubHome(occupiedMessage, host.home, host.platform),
    };
  }
  const probeRoot = mkdtempSync(join(places.checkouts, 'probe-'));
  const folders = probeFolders(probeRoot);
  try {
    // Both probe folders exist before any attempt: the denied one is a deny path of every attempt
    // of the job, also of one that starts on a remembered qualification without the probe.
    mkdirSync(folders.denied);
    mkdirSync(folders.outside);
    const named: NamedDeny[] = [
      { path: input.commits.repository, role: 'repository', omissible: false },
      { path: places.keyFile, role: 'key-file', omissible: true },
      { path: folders.denied, role: 'probe-folder', omissible: false },
      ...(input.configDir === null
        ? []
        : [{ path: input.configDir, role: 'config-folder' as const, omissible: false }]),
    ];
    // Under `strict`, for a job that may start the Codex CLI: a missing key file is left out (it
    // lies in the Temrax folder, outside every readable root, and a host on the subscription has
    // none); any other missing deny path, configured ones included, refuses the job.
    const codex = adapters.some((adapter) => adapter.id === 'codex-cli');
    let checked: Awaited<ReturnType<typeof checkDeny>> | null = null;
    if (codex && codexConfinement.kind === 'strict')
      try {
        checked = await checkDeny(
          [
            ...named,
            ...config.security.readProfile.denyPaths.map((path) => ({
              path,
              role: 'configured' as const,
              omissible: false,
            })),
          ],
          precheck(),
          lookups,
        );
      } catch (error) {
        return stopped(error);
      }
    const leftOut = checked?.leftOut ?? [];
    const deny: DenyEvidence = {
      leftOut: [...leftOut, ...(credentialsSplit?.leftOut ?? [])],
      missing: [...(checked?.missing ?? []), ...(credentialsSplit?.missing ?? [])],
    };
    if (deny.missing.length > 0)
      return {
        result: refusedResult(head, bound.binding!, 'deny_path_missing'),
        text: null,
        job: null,
        ...strict,
        deny,
      };
    const hostDeny = named
      .filter(({ role }) => !(role === 'key-file' && leftOut.includes('key-file')))
      .map(({ path }) => path);
    const startedAt = new Date().toISOString();
    const job = await runJob(
      {
        job: head.job,
        operation: input.operation,
        configuredRoute: config.router.route,
        callerProvider: input.callerProvider,
        profiles: input.profiles,
        prompt: input.prompt,
        bound: bound.bound!,
        binding: bound.binding!,
        limits,
      },
      {
        registry: new ProviderRegistry(adapters),
        credentials,
        config,
        catalog: bundledCatalog,
        priceCatalog: PRICE_CATALOG,
        personalHost: input.personalHost,
        cli: {
          checkoutRoot: places.checkouts,
          probe: qualifiedProbe(
            {
              probe: {
                adapters,
                imageCheck: !!bound.bound?.imageCheck,
                config,
                checkoutRoot: places.checkouts,
                folders,
                resolvePath: launcherPaths(launchers),
              },
              folder: places.qualifications,
              maxAgeDays: codexJob.maxAgeDays,
              now: Date.now,
              parts: (adapter, profile, controls) =>
                codexQualificationAnswer(
                  partsSource(host, places, settings, launchers, adapter),
                  profile,
                  hostInstallationDigest,
                  controls,
                  !!bound.bound?.imageCheck,
                ),
            },
            (entry) =>
              probes.push(
                entry.gap?.message
                  ? { ...entry, gap: { ...entry.gap, message: scrub(entry.gap.message) } }
                  : entry,
              ),
          ),
          hostDeny,
        },
      },
    );
    return {
      timing:
        input.operation !== 'role'
          ? { startedAt, endedAt: new Date().toISOString(), slot: slotTime }
          : undefined,
      result: job.result,
      text: job.text,
      job,
      probes,
      probeExceptions: job.probeExceptions.map((entry) => ({
        ...entry,
        message: scrub(entry.message),
      })),
      deny,
      readProfile: jobReadProfile(job.result, adapters),
      message: (() => {
        const text = jobFailureMessage(job, probes);
        if (text === null) return null;
        return job.result.status === 'blocked' && job.result.cause === 'slot_occupied'
          ? scrubHome(text, host.home, host.platform)
          : scrub(text);
      })(),
    };
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

// The identifier of the price catalog the attempts are priced with: the bundled catalog's digest.
export const PRICE_CATALOG = `temrax-bundled-${createHash('sha256')
  .update(JSON.stringify(bundledCatalog))
  .digest('hex')
  .slice(0, 16)}`;

// The credential files the `non-strict` confinement denies as a best effort: Temrax's key file, the
// Codex home's login, the user's own Codex login when the job's Codex home is another folder, and
// the home's Claude login. Named, never read, and never looked up here: the job's precheck
// (`checkDeny`) leaves out one whose own entry is missing and refuses one that is a link to a
// missing target, under the job's deadline.
export function credentialFiles(home: string, places: Places, settings: ClientSettings): string[] {
  const codexLogin =
    settings.launcher === 'wsl' && settings.wsl !== undefined
      ? posix.join(settings.wsl.codexHome, 'auth.json')
      : join(settings.codexHome, 'auth.json');
  // The user's own Codex login, when the job's Codex home is another folder.
  const defaultLogin = join(home, '.codex', 'auth.json');
  const claudeLogin = join(home, '.claude', '.credentials.json');
  return [
    places.keyFile,
    codexLogin,
    ...(defaultLogin !== codexLogin ? [defaultLogin] : []),
    claudeLogin,
  ];
}

// The read confinement of the Codex CLI in a job and how long a remembered pass holds: from the
// resolved configuration (the base commit's, or the installation folder's, with the per-run layer).
export function codexJobSettings(
  config: JobConfig,
  home: string,
  places: Places,
  settings: ClientSettings,
): { readonly confinement: CodexConfinement; readonly maxAgeDays: number } {
  const kind = config.router.readConfinement ?? routerReadDefaults.readConfinement;
  return {
    confinement:
      kind === 'strict'
        ? { kind: 'strict' }
        : { kind: 'non-strict', credentials: credentialFiles(home, places, settings) },
    maxAgeDays: config.router.qualificationMaxAgeDays ?? routerReadDefaults.qualificationMaxAgeDays,
  };
}

// Where the key parts of the Codex adapter come from: its executable, run through its own launcher.
function partsSource(
  host: Host,
  places: Places,
  settings: ClientSettings,
  launchers: ReadonlyMap<ProviderAdapter, Launcher>,
  adapter: ProviderAdapter,
): PartsSource {
  const binding = launchers.get(adapter);
  const wsl = settings.launcher === 'wsl' ? settings.wsl : undefined;
  return {
    executable: settings.codex ?? '',
    launcher: wsl === undefined ? 'native' : 'wsl',
    distribution: wsl?.distribution ?? null,
    platform: host.platform,
    run: async (executable, args, controls) => {
      if (binding === undefined) throw new Error('the Codex adapter has no launcher');
      return binding.launch({
        executable,
        args,
        input: '',
        cwd: wsl === undefined ? places.state : '/',
        env:
          wsl === undefined
            ? cliBaseEnvironment(host.platform, host.environment)
            : linuxEnvironment(wsl.codexHome),
        // The helper's own limit, never past the job's deadline; the job's abort stops it too.
        signal: controls?.signal,
        deadline: Math.min(Date.now() + 60_000, controls?.deadline ?? Number.POSITIVE_INFINITY),
      });
    },
  };
}

const SEPARATOR = /[\\/]/u;

// The user's home folder written as `~`: on Windows in any letter case and with either separator,
// as a thrown message may spell it.
export function scrubHome(text: string, home: string, platform: NodeJS.Platform): string {
  if (home === '') return text;
  const pattern = [...home]
    .map((char) =>
      SEPARATOR.test(char) ? '[\\\\/]' : char.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'),
    )
    .join('');
  return text.replace(new RegExp(pattern, platform === 'win32' ? 'giu' : 'gu'), () => '~');
}

// A thrown message as the probe record and the output line hold it: every configured key
// redacted first, then the home folder written as `~`, then cut to `PROBE_MESSAGE_LIMIT`
// characters. When the keys cannot be read for the redaction, the message is withheld.
export function recordedMessage(
  message: string,
  keys: () => readonly string[],
  home: string,
  platform: NodeJS.Platform,
): string {
  let values: readonly string[];
  try {
    values = keys().filter((value) => value.trim() !== '');
  } catch {
    return 'message withheld: the keys for its redaction could not be read';
  }
  const redacted = redactor(values.map((value) => new Secret(value))).redact(message);
  return scrubHome(redacted, home, platform).slice(0, PROBE_MESSAGE_LIMIT);
}
