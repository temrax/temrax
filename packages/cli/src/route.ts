import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { ConfigRefusal, loadConfig, routerReadDefaults } from '@temrax/core/config';
import type { EffectiveConfig, ReadConfinement } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import {
  bindRequest,
  buildView,
  PROBE_MESSAGE_LIMIT,
  ProviderRegistry,
  redactor,
  refusedResult,
  RouterRefusal,
  ROUTES,
  routerLimits,
  runJob,
  Secret,
  writeResultFile,
} from '@temrax/router';
import type {
  Binding,
  CodexConfinement,
  Launcher,
  ModelProfile,
  ProbeException,
  ProviderAdapter,
  ResultHead,
  Route,
} from '@temrax/router';
import type { Result } from '@temrax/schema';
import { UnconfirmedEnd } from '@temrax/supervisor/execution';
import { readGitObjects } from './git-objects.ts';
import type { Host } from './host.ts';
import { cliCredentials, configuredKeyNames } from './keys.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { Places } from './places.ts';
import { nativeSlotSeams, waitForNativeSlot } from './native-slot.ts';
import { probeFolders, probeRecordText } from './probe.ts';
import { codexQualificationAnswer, qualifiedProbe } from './qualification.ts';
import type { PartsSource } from './qualification.ts';
import type { JobProbeEntry } from './qualification.ts';
import { cliBaseEnvironment, jobAdapters, launcherPaths, linuxEnvironment } from './providers.ts';
import type { ClientSettings } from './providers.ts';
import { CLIENT_OPTIONS, clientSettings, gitExecutable, hostPath } from './settings.ts';

export const ROUTE_OPTIONS = {
  ...CLIENT_OPTIONS,
  '--repository': 'value',
  '--base': 'value',
  '--candidate': 'value',
  '--operation': 'value',
  '--role': 'value',
  '--prompt-file': 'value',
  '--result': 'value',
  '--answer': 'value',
  '--probe-record': 'value',
  '--config-dir': 'value',
  '--route': 'value',
  '--read-confinement': 'value',
  '--caller-provider': 'value',
} as const;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/u;

// The identifier of the price catalog the attempts are priced with: the bundled catalog's digest.
export const PRICE_CATALOG = `temrax-bundled-${createHash('sha256')
  .update(JSON.stringify(bundledCatalog))
  .digest('hex')
  .slice(0, 16)}`;

function objectIdOption(options: ParsedOptions, name: string): string {
  const value = requiredValue(options, name);
  if (!OBJECT_ID.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes a full commit id`);
  return value;
}

interface RouteRequest {
  readonly operation: 'review' | 'role';
  readonly repository: string;
  readonly base: string;
  readonly candidate: string;
  readonly role: string;
  readonly prompt: string;
  readonly resultFile: string;
  readonly answerFile: string | null;
  readonly probeRecordFile: string | null;
  readonly configDir: string | null;
  readonly routeOverride: Route | null;
  readonly confinementOverride: ReadConfinement | null;
  readonly callerProvider: string | null;
  readonly git: string;
}

// The output files of a job, checked before it starts, so that no write after a paid job fails for
// a reason known before: each is a new file in an existing folder, and no two name the same file.
function checkOutputFiles(host: Host, files: readonly (string | null)[]): void {
  const path = host.platform === 'win32' ? win32 : posix;
  const named = files.filter((file): file is string => file !== null);
  const identity = (file: string) =>
    host.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  if (new Set(named.map(identity)).size !== named.length)
    throw new CliRefusal(
      'invalid_option',
      'the result, answer and probe record files must be different files',
    );
  for (const file of named) {
    if (existsSync(file))
      throw new CliRefusal(
        'output_exists',
        'the result, answer and probe record files must be new',
      );
    if (statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() !== true)
      throw new CliRefusal(
        'output_folder_missing',
        'the folder of the result, answer and probe record files must exist',
      );
  }
}

// Reads the request from the command line. Every refusal here happens before any job exists.
function routeRequest(host: Host, options: ParsedOptions): RouteRequest {
  const operation = choice(options, '--operation', ['review', 'role', 'qa'] as const, 'review');
  if (operation === 'qa')
    throw new CliRefusal(
      'qa_not_available',
      'the qa writing job is not available through the CLI in this phase',
    );
  const resultFile = hostPath(host, requiredValue(options, '--result'), '--result');
  const answer = options.value('--answer');
  const answerFile = answer === undefined ? null : hostPath(host, answer, '--answer');
  const probeRecord = options.value('--probe-record');
  const probeRecordFile =
    probeRecord === undefined ? null : hostPath(host, probeRecord, '--probe-record');
  checkOutputFiles(host, [resultFile, answerFile, probeRecordFile]);
  const promptFile = hostPath(host, requiredValue(options, '--prompt-file'), '--prompt-file');
  let prompt: string;
  try {
    prompt = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(promptFile));
  } catch {
    throw new CliRefusal('prompt_unreadable', 'the prompt file is not readable UTF-8 text');
  }
  const configDir = options.value('--config-dir');
  const route = options.value('--route');
  if (route !== undefined && !(ROUTES as readonly string[]).includes(route))
    throw new CliRefusal('invalid_option', `option --route takes one of ${ROUTES.join(', ')}`);
  const caller = options.value('--caller-provider');
  if (caller !== undefined && !PROVIDER.test(caller))
    throw new CliRefusal('invalid_option', 'option --caller-provider takes a provider name');
  return {
    operation,
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    base: objectIdOption(options, '--base'),
    candidate: objectIdOption(options, '--candidate'),
    role: requiredValue(options, '--role'),
    prompt,
    resultFile,
    answerFile,
    probeRecordFile,
    configDir: configDir === undefined ? null : hostPath(host, configDir, '--config-dir'),
    routeOverride: (route as Route | undefined) ?? null,
    confinementOverride:
      options.value('--read-confinement') === undefined
        ? null
        : choice(options, '--read-confinement', READ_CONFINEMENTS, 'strict'),
    callerProvider: caller ?? null,
    git: gitExecutable(host, options),
  };
}

const READ_CONFINEMENTS = ['strict', 'non-strict'] as const;

// The per-run layer: the route, and the read confinement, which only configuration version 4 knows,
// so an override that names it is a version-4 layer (a project layer of an older version refuses it).
function overrideText(request: RouteRequest): string | undefined {
  if (request.routeOverride === null && request.confinementOverride === null) return undefined;
  return JSON.stringify({
    schemaVersion: request.confinementOverride === null ? 1 : 4,
    router: {
      ...(request.routeOverride === null ? {} : { route: request.routeOverride }),
      ...(request.confinementOverride === null
        ? {}
        : { readConfinement: request.confinementOverride }),
    },
  });
}

// The configuration from the installation folder, or from the base commit of the repository;
// never from the candidate or the working tree. A route given on the command line is the per-run
// layer.
async function routeConfig(request: RouteRequest): Promise<EffectiveConfig> {
  try {
    return await loadConfig({
      source:
        request.configDir !== null
          ? { kind: 'installation', directory: request.configDir }
          : {
              kind: 'base',
              repository: request.repository,
              commit: request.base,
              gitExecutable: request.git,
            },
      override: overrideText(request),
    });
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        `the configuration was refused: ${error.code}${error.layer ? ` (${error.layer})` : ''}`,
      );
    throw error;
  }
}

function assignedProfiles(config: EffectiveConfig, role: string): ModelProfile[] {
  const assignment = config.router.assignments.find((entry) => entry.role === role);
  if (!assignment)
    throw new CliRefusal('role_unassigned', `the configuration assigns no profiles to ${role}`);
  return assignment.profiles.map((id) => config.models.find((model) => model.id === id)!);
}

// The exit code of a written result: a blocked job, or a finished one whose domain answer allows
// or blocks.
export function resultExit(result: Result): ExitCode {
  if (result.status === 'blocked') return EXIT.jobBlocked;
  if (result.operation === 'review')
    return result.verdictLine === 'VERDICT: APPROVE' ? EXIT.passed : EXIT.domainBlocked;
  return result.reportState === 'finished' ? EXIT.passed : EXIT.domainBlocked;
}

function summary(
  result: Result,
  request: RouteRequest,
  answerWritten: boolean,
  probes: readonly JobProbeEntry[],
  probeExceptions: readonly ProbeException[],
) {
  return {
    command: 'route',
    exit: resultExit(result),
    job: result.job,
    status: result.status,
    ...(result.status === 'blocked' ? { cause: result.cause } : {}),
    ...(result.status === 'finished' && result.operation === 'review'
      ? { verdictLine: result.verdictLine, findings: result.findings }
      : {}),
    ...(result.status === 'finished' && result.operation !== 'review'
      ? { reportState: result.reportState }
      : {}),
    result: request.resultFile,
    answer: answerWritten ? request.answerFile : null,
    probeRecord: request.probeRecordFile,
    probes,
    probeExceptions,
  };
}

interface Bound {
  readonly result?: Result;
  readonly binding?: Binding;
  readonly bound?: ReturnType<typeof bindRequest>;
}

// Reads both commits through the supervisor, builds the view and binds the request. A failure is
// a blocked result with its cause; nothing has been sent.
async function bindJob(
  host: Host,
  places: Places,
  request: RouteRequest,
  config: EffectiveConfig,
  head: ResultHead,
  deadline: number,
): Promise<Bound> {
  const blocked = (cause: string, binding: Binding | null = null): Bound => ({
    result: refusedResult(head, binding, cause),
  });
  let read;
  try {
    read = await readGitObjects({
      execution: host.execution(places.gitJobDirectory),
      node: host.node,
      git: request.git,
      repository: request.repository,
      workingFolder: places.state,
      base: request.base,
      candidate: request.candidate,
      environment:
        host.platform === 'win32' ? { SystemRoot: host.environment.SystemRoot ?? '' } : {},
      deadline,
    });
  } catch (error) {
    return blocked(error instanceof UnconfirmedEnd ? 'end_unconfirmed' : 'git_read_failed');
  }
  let view;
  try {
    view = await buildView({
      objects: read.objects,
      base: request.base,
      candidate: request.candidate,
      security: config.security,
    });
  } catch {
    return blocked('view_refused');
  }
  try {
    const bound = bindRequest(view, { operation: request.operation, prompt: request.prompt });
    return { bound, binding: { ...bound.binding, diffSha256: read.diffSha256 } };
  } catch (error) {
    if (!(error instanceof RouterRefusal)) throw error;
    const incomplete = (error as RouterRefusal & { binding?: Omit<Binding, 'diffSha256'> }).binding;
    return blocked(error.code, incomplete ? { ...incomplete, diffSha256: read.diffSha256 } : null);
  }
}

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

// The probe record of a job: the probe record of `probeRecordText` with every probe that threw
// instead of answering, with its message, after the probes.
export function jobProbeRecordText(
  probes: readonly JobProbeEntry[],
  readConfinement: ReadConfinement,
  probeExceptions: readonly ProbeException[],
): string {
  const record = JSON.parse(probeRecordText(probes, readConfinement)) as Record<string, unknown>;
  return `${JSON.stringify({ ...record, probeExceptions }, null, 2)}\n`;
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

// Runs one router job standalone and writes its `result.json`.
export async function route(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, ROUTE_OPTIONS);
  const request = routeRequest(host, options);
  const settings = clientSettings(host, options);
  const config = await routeConfig(request);
  const profiles = assignedProfiles(config, request.role);
  const places = placesOf(host.home);
  createPrivateFolder(places.state, host.platform, host.environment);
  mkdirSync(places.checkouts, { recursive: true });
  const head: ResultHead = {
    job: randomUUID(),
    operation: request.operation,
    route: config.router.route,
  };
  const limits = routerLimits(config.router);
  const bound = await bindJob(
    host,
    places,
    request,
    config,
    head,
    Date.now() + limits.limits.jobTimeoutMs,
  );
  let result: Result;
  let text: string | null = null;
  const probes: JobProbeEntry[] = [];
  let probeExceptions: readonly ProbeException[] = [];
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
  if (bound.result) result = bound.result;
  else {
    const credentials = cliCredentials({
      environment: host.environment,
      keyFile: places.keyFile,
      names: configuredKeyNames(config),
    });
    const { adapters, launchers } = jobAdapters({
      profiles,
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
      result = refusedResult(head, bound.binding!, 'native_slot_occupied');
    else {
      const probeRoot = mkdtempSync(join(places.checkouts, 'probe-'));
      const folders = probeFolders(probeRoot);
      try {
        const job = await runJob(
          {
            job: head.job,
            operation: request.operation,
            configuredRoute: config.router.route,
            callerProvider: request.callerProvider,
            profiles,
            prompt: request.prompt,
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
                    profiles,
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
                request.repository,
                places.keyFile,
                folders.denied,
                ...(request.configDir === null ? [] : [request.configDir]),
              ],
            },
          },
        );
        result = job.result;
        text = job.text;
        probeExceptions = job.probeExceptions.map((entry) => ({
          ...entry,
          message: scrub(entry.message),
        }));
      } finally {
        rmSync(probeRoot, { recursive: true, force: true });
      }
    }
  }
  writeResultFile(request.resultFile, result);
  let answerWritten = false;
  if (request.answerFile !== null && text !== null) {
    writeFileSync(request.answerFile, text, { flag: 'wx' });
    answerWritten = true;
  }
  if (request.probeRecordFile !== null)
    writeFileSync(
      request.probeRecordFile,
      jobProbeRecordText(probes, codexJob.confinement.kind, probeExceptions),
      { flag: 'wx' },
    );
  host.write(JSON.stringify(summary(result, request, answerWritten, probes, probeExceptions)));
  return resultExit(result);
}
