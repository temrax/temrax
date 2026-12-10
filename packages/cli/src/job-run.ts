// One router job from the command line, shared by `route` and `review`: the view of both commits,
// the bound request, and the job on the configured adapters with its probes and the native slot.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { routerReadDefaults } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import {
  bindRequest,
  buildView,
  PROBE_MESSAGE_LIMIT,
  ProviderRegistry,
  redactor,
  refusedResult,
  RouterRefusal,
  routerLimits,
  runJob,
  Secret,
} from '@temrax/router';
import type {
  Binding,
  CodexConfinement,
  JobResult,
  Launcher,
  ModelProfile,
  ProbeException,
  ProviderAdapter,
  ResultHead,
  ReviewView,
} from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { ReadProfile } from '@temrax/schema/governance';
import { HelperFailure, UnconfirmedEnd } from '@temrax/supervisor/execution';
import type { HelperFailureRecord } from '@temrax/supervisor/execution';
import { GitReadFailure, readGitObjects } from './git-objects.ts';
import type { Host } from './host.ts';
import { cliCredentials, configuredKeyNames } from './keys.ts';
import type { Places } from './places.ts';
import { nativeSlotSeams, waitForNativeSlot } from './native-slot.ts';
import { probeFolders } from './probe.ts';
import { codexQualificationAnswer, qualifiedProbe } from './qualification.ts';
import type { JobProbeEntry, PartsSource } from './qualification.ts';
import { cliBaseEnvironment, jobAdapters, launcherPaths, linuxEnvironment } from './providers.ts';
import type { ClientSettings } from './providers.ts';

/** The commits of one job and where they are read from. */
export interface JobCommits {
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly git: string;
}

export type JobView =
  | { readonly view: ReviewView; readonly diffSha256: string }
  | { readonly cause: string; readonly detail: string };

// A wide bound: whoever publishes a detail (`publicDetail`) makes it public first, then shortens it.
const DETAIL_LENGTH = 4096;

/** Bounded text without control or format characters. */
function bounded(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, DETAIL_LENGTH);
}

/** A helper failure as the step, the program's name, Node's code or the status, and its detail. */
function helperText(record: HelperFailureRecord): string {
  const { cause } = record;
  const program = cause.executable.split(/[\\/]/u).at(-1) ?? '';
  const how = [
    cause.code === null ? null : `code ${cause.code}`,
    cause.status === null ? null : `status ${cause.status}`,
    cause.signal === null ? null : `signal ${cause.signal}`,
  ].filter((part) => part !== null);
  return `${record.outcome} at ${cause.call} of ${program}${how.length === 0 ? '' : ` (${how.join(', ')})`}${cause.detail === null ? '' : `: ${cause.detail}`}`;
}

/**
 * What made reading the pair or building its view fail, as a short text for reports: the reader's
 * own account, the supervisor's helper failure, or the error's name and message. It holds no
 * environment value: the reader runs without one, and a helper failure names its program by name.
 */
export function viewFailureDetail(error: unknown): string {
  if (error instanceof GitReadFailure) return bounded(error.detail);
  if (error instanceof HelperFailure) return bounded(helperText(error.record));
  if (error instanceof UnconfirmedEnd)
    return bounded(error.helper === null ? 'end unconfirmed' : helperText(error.helper));
  if (error instanceof Error) return bounded(`${error.name}: ${error.message}`);
  return 'unknown';
}

// Reads both commits through the supervisor and builds the view. A failure is a cause with its
// detail; nothing has been sent.
export async function readJobView(
  host: Host,
  places: Places,
  commits: JobCommits,
  config: EffectiveConfig,
  deadline: number,
): Promise<JobView> {
  let read;
  try {
    read = await readGitObjects({
      execution: host.execution(places.gitJobDirectory),
      node: host.node,
      git: commits.git,
      repository: commits.repository,
      workingFolder: places.state,
      base: commits.base,
      candidate: commits.candidate,
      environment:
        host.platform === 'win32' ? { SystemRoot: host.environment.SystemRoot ?? '' } : {},
      deadline,
    });
  } catch (error) {
    return {
      cause: error instanceof UnconfirmedEnd ? 'end_unconfirmed' : 'git_read_failed',
      detail: viewFailureDetail(error),
    };
  }
  try {
    const view = await buildView({
      objects: read.objects,
      base: commits.base,
      candidate: commits.candidate,
      security: config.security,
    });
    return { view, diffSha256: read.diffSha256 };
  } catch (error) {
    return { cause: 'view_refused', detail: viewFailureDetail(error) };
  }
}

export interface Bound {
  readonly result?: Result;
  readonly binding?: Binding;
  readonly bound?: ReturnType<typeof bindRequest>;
}

// Binds the request to the view, with the items the operation requires. A refusal is a blocked
// result with its cause and, where the router bound it, the binding.
export function bindJobRequest(
  head: ResultHead,
  read: JobView,
  request: {
    readonly operation: 'review' | 'role';
    readonly prompt: string;
    readonly required?: readonly string[];
  },
): Bound {
  const blocked = (cause: string, binding: Binding | null = null): Bound => ({
    result: refusedResult(head, binding, cause),
  });
  if ('cause' in read) return blocked(read.cause);
  try {
    const bound = bindRequest(read.view, {
      operation: request.operation,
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

export interface JobRun {
  readonly result: Result;
  readonly text: string | null;
  /** The router's job answer; `null` when the job was refused before dispatch. */
  readonly job: JobResult | null;
  readonly probes: readonly JobProbeEntry[];
  readonly probeExceptions: readonly ProbeException[];
  /** `non-strict` when any attempt ran on an adapter with non-strict confinement. */
  readonly readProfile: ReadProfile;
}

export interface JobRunInput {
  readonly head: ResultHead;
  readonly operation: 'review' | 'role';
  readonly commits: JobCommits;
  readonly profiles: readonly ModelProfile[];
  readonly prompt: string;
  readonly bound: Bound;
  readonly callerProvider: string | null;
  /** A folder of configuration files the job's clients must not read. */
  readonly configDir: string | null;
}

// Runs the bound job on the configured adapters: the credentials, the native slot, the profile
// probes and the job itself. A refused binding is its blocked result; nothing is sent.
export async function runBoundJob(
  host: Host,
  places: Places,
  settings: ClientSettings,
  config: EffectiveConfig,
  input: JobRunInput,
): Promise<JobRun> {
  const { head, bound } = input;
  const limits = routerLimits(config.router);
  const probes: JobProbeEntry[] = [];
  // A thrown message may name a key or a host path: redacted, the home folder written as `~`. The
  // keys are read only when there is a message to record.
  const scrub = (message: string) =>
    recordedMessage(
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
  const strict = { readProfile: 'strict' as const, probes, probeExceptions: [] };
  if (bound.result) return { result: bound.result, text: null, job: null, ...strict };
  const credentials = cliCredentials({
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
    maxBudgetUsd: config.router.maxBudgetUsd,
    codexConfinement: codexJob.confinement,
  });
  // A job that may start a native CLI waits, at most one job timeout of its configuration, for an
  // earlier native job of the host to end, instead of being refused as `occupied` on its start.
  const native = [...launchers.values()].some((binding) => binding.location === 'native');
  const slot = native
    ? await waitForNativeSlot(
        places.nativeJobDirectory,
        limits.limits.jobTimeoutMs,
        host.nativeSlot ?? nativeSlotSeams(host.platform),
        (line) => host.output('stderr', new TextEncoder().encode(`${line}\n`)),
      )
    : null;
  if (slot?.outcome === 'occupied')
    return {
      result: refusedResult(head, bound.binding!, 'native_slot_occupied'),
      text: null,
      job: null,
      ...strict,
    };
  const probeRoot = mkdtempSync(join(places.checkouts, 'probe-'));
  const folders = probeFolders(probeRoot);
  try {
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
        cli: {
          checkoutRoot: places.checkouts,
          probe: qualifiedProbe(
            {
              probe: {
                adapters,
                profiles: input.profiles,
                config,
                credentials,
                checkoutRoot: places.checkouts,
                folders,
                resolvePath: launcherPaths(launchers),
              },
              folder: places.qualifications,
              maxAgeDays: codexJob.maxAgeDays,
              now: Date.now,
              parts: (adapter, profile) =>
                codexQualificationAnswer(
                  partsSource(host, places, settings, launchers, adapter),
                  profile,
                ),
            },
            (entry) =>
              probes.push(
                entry.gap?.message
                  ? { ...entry, gap: { ...entry.gap, message: scrub(entry.gap.message) } }
                  : entry,
              ),
          ),
          hostDeny: [
            input.commits.repository,
            places.keyFile,
            folders.denied,
            ...(input.configDir === null ? [] : [input.configDir]),
          ],
        },
      },
    );
    return {
      result: job.result,
      text: job.text,
      job,
      probes,
      probeExceptions: job.probeExceptions.map((entry) => ({
        ...entry,
        message: scrub(entry.message),
      })),
      readProfile: jobReadProfile(job.result, adapters),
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
// Codex home's login and the home's Claude login when it exists. Named, never read.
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
    ...(defaultLogin !== codexLogin && existsSync(defaultLogin) ? [defaultLogin] : []),
    ...(existsSync(claudeLogin) ? [claudeLogin] : []),
  ];
}

// The read confinement of the Codex CLI in a job and how long a remembered pass holds: from the
// resolved configuration (the base commit's, or the installation folder's, with the per-run layer).
export function codexJobSettings(
  config: EffectiveConfig,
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
    run: async (executable, args) => {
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
        deadline: Date.now() + 60_000,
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
