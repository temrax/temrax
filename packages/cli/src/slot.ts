// `temrax slot`: the slot API of `@temrax/slots` on this host (REQ-CORE-005, record 0005 decision
// 1). Operations and options are allow-lists; the command `run` starts goes through the supervisor
// with an argument vector, never through a shell. Command-line arguments, the configuration file
// and the slot-state files are the external boundary; calls between Temrax modules are trusted.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import {
  bindResources,
  executionDefaults,
  executionSettings,
  slotStateLocation,
} from '@temrax/core/execution';
import type {
  BoundResource,
  ExecutionSettings,
  ResourceAdapter,
  ResourceProvider,
} from '@temrax/core/execution';
import { observationDefaults, observationSettings } from '@temrax/core/observation';
import type { ObservationSettings } from '@temrax/core/observation';
import { createInbox } from '@temrax/observer';
import { noneAdapter } from '@temrax/resources/none';
import { postgresDockerAdapter } from '@temrax/resources/postgres-docker';
import { openSlots, SlotRefusal } from '@temrax/slots';
import type { HelperFailureRecord } from '@temrax/supervisor/host';
import type {
  AcquireRequest,
  Hold,
  OperatorReleaseEntry,
  QueuedWait,
  RunOutcome,
  Slots,
} from '@temrax/slots';
import type { Host } from './host.ts';
import { insideCheckout, rootState } from './observe-root.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { hostPath } from './settings.ts';
import { withSlotWaitNotice } from './slot-wait.ts';

const CONFIG = { '--config-dir': 'value' } as const;
const RECOVERY = { ...CONFIG, '--state-dir': 'value' } as const;
const DOCKER = { '--docker': 'value' } as const;

/** The operations of `temrax slot` and the options each takes. */
export const SLOT_OPERATIONS: Readonly<Record<string, OptionSpec>> = {
  run: {
    ...CONFIG,
    ...DOCKER,
    '--cwd': 'value',
    '--lanes': 'value',
    '--exclusive': 'flag',
    '--label': 'value',
    '--resource': 'list',
    '--root': 'value',
    '--delivery': 'value',
  },
  status: { ...RECOVERY },
  cancel: { ...RECOVERY, '--acquisition': 'value' },
  reap: { ...RECOVERY, ...DOCKER },
  release: { ...RECOVERY, ...DOCKER, '--operator': 'value', '--reason': 'value' },
};

/** What the operator states when releasing a hold no other path can end. */
export const OPERATOR_REASONS = ['host-restarted', 'processes-ended', 'resource-removed'] as const;
/** The file of operator releases below the CLI's state folder, one JSON line per release. */
export const OPERATOR_LOG = 'operator.jsonl';
/** The source of the wait events the command emits into the observation inbox. */
export const WAIT_SOURCE = {
  adapter: 'temrax-slot',
  adapterVersion: 1,
  formatVersion: '1',
} as const;

const ACQUISITION = /^[0-9a-f]{32}$/u;
const LABEL = /^[a-z][a-z0-9_-]{0,63}$/u;
const LANES = /^[1-9][0-9]{0,2}$/u;
const DELIVERY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const DEFAULT_LABEL = 'run';
// Refusals of the slot API that concern the request itself; every other one blocks the job.
const REQUEST_REFUSALS = new Set(['invalid_request', 'window_not_offered']);

/** The Docker client where Docker installs it; never looked up on the search path. */
export function usualDocker(platform: NodeJS.Platform): string {
  return platform === 'win32'
    ? 'C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'
    : '/usr/bin/docker';
}

interface Configuration {
  readonly settings: ExecutionSettings;
  readonly config: EffectiveConfig | null;
  readonly view: { readonly version: number | null; readonly execution: 'configured' | 'defaults' };
}

// Only `--config-dir` names a configuration; nothing is searched. Version 3 gives its execution
// section; versions 1 and 2, and no configuration, give the documented defaults.
async function configuration(host: Host, options: ParsedOptions): Promise<Configuration> {
  const directory = options.value('--config-dir');
  if (directory === undefined)
    return {
      settings: executionDefaults,
      config: null,
      view: { version: null, execution: 'defaults' },
    };
  let config: EffectiveConfig;
  try {
    config = await loadConfig({
      source: { kind: 'installation', directory: hostPath(host, directory, '--config-dir') },
    });
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        `the configuration was refused: ${error.code}${error.layer ? ` (${error.layer})` : ''}`,
        error.issue,
      );
    throw error;
  }
  return {
    settings: executionSettings(config),
    config,
    view: {
      version: config.schemaVersion,
      execution: config.schemaVersion >= 3 ? 'configured' : 'defaults',
    },
  };
}

// The Docker client when a `postgres-docker` resource is configured: the option, else its usual
// place; `null` when no such resource is configured.
function dockerClient(
  host: Host,
  options: ParsedOptions,
  settings: ExecutionSettings,
): string | null {
  if (!settings.resources.some((resource) => resource.provider === 'postgres-docker')) return null;
  const given = options.value('--docker');
  if (given !== undefined) return hostPath(host, given, '--docker');
  const usual = usualDocker(host.platform);
  if (!existsSync(usual))
    throw new CliRefusal(
      'missing_option',
      'option --docker is required: a postgres-docker resource is configured and Docker is not at its usual place',
    );
  return usual;
}

// The adapters of the configured providers. The calls of `postgres-docker` run through the
// supervisor, one job directory per lane beside the slot state location.
function bindAdapters(
  host: Host,
  docker: string | null,
  settings: ExecutionSettings,
  stateRoot: string,
): ReadonlyMap<string, BoundResource> {
  const adapters = new Map<ResourceProvider, ResourceAdapter>([['none', noneAdapter()]]);
  if (docker !== null) {
    const lanes = `${slotStateLocation(stateRoot, settings.slots.stateDir)}.lanes`;
    mkdirSync(lanes, { recursive: true, mode: 0o700 });
    adapters.set(
      'postgres-docker',
      postgresDockerAdapter({
        docker,
        cwd: lanes,
        environment: host.environment,
        execution: (lane) => host.execution(join(lanes, lane)),
      }),
    );
  }
  try {
    return bindResources(settings, adapters);
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal(
        'config_refused',
        `the configuration was refused: ${error.code}`,
        error.issue,
      );
    throw error;
  }
}

function acquisitionOption(options: ParsedOptions, name: string): string {
  const value = requiredValue(options, name);
  if (!ACQUISITION.test(value))
    throw new CliRefusal('invalid_option', `option ${name} takes an acquisition of 32 hex digits`);
  return value;
}

// A refusal of the slot API: a request outside the configuration is refused (3), everything else
// blocks the job (2). The output names the code, and the cause of a helper failure behind it.
function slotRefusal(
  host: Host,
  head: Record<string, unknown>,
  error: SlotRefusal,
  extra: Record<string, unknown> = {},
): ExitCode {
  const refused = REQUEST_REFUSALS.has(error.code);
  const exit = refused ? EXIT.refused : EXIT.jobBlocked;
  host.write(
    JSON.stringify({
      ...head,
      exit,
      ...extra,
      ...(refused
        ? { refusal: error.code, message: 'the slot request is outside the configuration' }
        : { blocked: error.code }),
      // A helper failure behind the refusal, with its cause unchanged.
      ...(error.helper === null ? {} : { helper: error.helper }),
    }),
  );
  return exit;
}

interface CommandLine {
  readonly options: ParsedOptions;
  readonly command: readonly string[];
}

// `run` takes its command after `--`; every other operation takes options only.
function commandLine(operation: string, argv: readonly string[]): CommandLine {
  const spec = SLOT_OPERATIONS[operation]!;
  if (operation !== 'run') return { options: parseOptions(argv, spec), command: [] };
  const split = argv.indexOf('--');
  if (split < 0) {
    parseOptions(argv, spec);
    throw new CliRefusal('missing_option', 'run needs its command after --');
  }
  return { options: parseOptions(argv.slice(0, split), spec), command: argv.slice(split + 1) };
}

interface WaitEmitter {
  start(wait: QueuedWait, reason: 'slot' | 'host'): string;
  end(): string;
}

// The wait events of one run: `time_span` start and end in the operational stream of the
// observation namespace below `root`, through the inbox, which filters and never throws.
function waitEmitter(
  root: string | null,
  settings: ObservationSettings,
  delivery: string | undefined,
): WaitEmitter {
  if (root === null) return { start: () => 'off', end: () => 'off' };
  const inbox = createInbox({ root, settings });
  let current: { acquisition: string; reason: 'slot' | 'host' } | null = null;
  const emit = (edge: 'start' | 'end') => {
    const at = new Date().toISOString();
    const span = `slot-${current!.acquisition}`;
    return inbox.emit({
      schemaVersion: 1,
      kind: 'time_span',
      eventId: createHash('sha256')
        .update([WAIT_SOURCE.adapter, span, edge].join('\n'))
        .digest('hex'),
      occurredAt: at,
      observedAt: at,
      stream: 'operational',
      source: WAIT_SOURCE,
      context: delivery === undefined ? {} : { delivery },
      payload: { span, edge, phase: 'slot', activity: 'wait', waitReason: current!.reason },
    }).status;
  };
  return {
    start(wait, reason) {
      current = { acquisition: wait.acquisition, reason };
      return emit('start');
    },
    end: () => (current === null ? 'off' : emit('end')),
  };
}

interface RunRequest {
  readonly request: AcquireRequest;
  readonly label: string;
  readonly resources: readonly string[];
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly root: string | null;
  readonly delivery: string | undefined;
}

function runRequest(host: Host, line: CommandLine): RunRequest {
  const { options, command } = line;
  const [executable, ...args] = command;
  if (executable === undefined)
    throw new CliRefusal('missing_option', 'run needs its command after --');
  // The executable is never looked up on the search path, which the caller's folder could steer.
  let program: string;
  try {
    program = hostPath(host, executable, '--');
  } catch {
    throw new CliRefusal('invalid_option', 'the command needs a fully qualified executable');
  }
  if (args.some((argument) => argument.includes('\0')))
    throw new CliRefusal('invalid_option', 'an argument of the command holds a NUL character');
  const cwd = hostPath(host, requiredValue(options, '--cwd'), '--cwd');
  if (!existsSync(cwd) || !statSync(cwd).isDirectory())
    throw new CliRefusal('invalid_option', 'option --cwd needs an existing folder');
  const lanes = options.value('--lanes');
  const exclusive = options.flag('--exclusive');
  if (exclusive && lanes !== undefined)
    throw new CliRefusal('invalid_option', 'options --exclusive and --lanes exclude each other');
  if (lanes !== undefined && !LANES.test(lanes))
    throw new CliRefusal('invalid_option', 'option --lanes takes a whole number from 1');
  const label = options.value('--label') ?? DEFAULT_LABEL;
  if (!LABEL.test(label))
    throw new CliRefusal('invalid_option', 'option --label takes a lowercase identifier');
  const delivery = options.value('--delivery');
  if (delivery !== undefined && !DELIVERY.test(delivery))
    throw new CliRefusal('invalid_option', 'option --delivery takes a delivery identifier');
  const rootGiven = options.value('--root') ?? options.value('--config-dir');
  let root = rootGiven === undefined ? null : hostPath(host, rootGiven, '--root');
  if (root !== null) {
    const state = rootState(host.platform, root);
    if (state === 'absent')
      throw new CliRefusal('source_missing', 'the observation root does not exist');
    if (state === 'refused')
      throw new CliRefusal('source_refused', 'the observation root is a link or no folder');
    if (insideCheckout(root)) {
      if (options.value('--root') !== undefined)
        throw new CliRefusal(
          'root_inside_checkout',
          'Choose an observation root outside every checkout.',
        );
      root = null;
    }
  }
  return {
    request: exclusive
      ? { request: 'exclusive' }
      : { request: 'load', lanes: lanes === undefined ? 1 : Number(lanes) },
    label,
    resources: options.values('--resource'),
    executable: program,
    args,
    cwd,
    root,
    delivery,
  };
}

function runExit(outcome: RunOutcome): ExitCode {
  if (outcome.outcome !== 'ended') return EXIT.jobBlocked;
  return outcome.exitCode === 0 && outcome.cancel === null ? EXIT.passed : EXIT.domainBlocked;
}

// `run`: reap first, then acquire, run the command once in the hold, release.
async function runOperation(
  host: Host,
  request: RunRequest,
  head: Record<string, unknown>,
  setup: Configuration,
  slots: Slots,
): Promise<ExitCode> {
  const observation =
    setup.config === null ? observationDefaults : observationSettings(setup.config);
  const emitter = waitEmitter(request.root, observation, request.delivery);
  const reaped = await slots.reap();
  const reap = { released: reaped.released.length, kept: reaped.kept.length };
  // Set by the queue notice when `acquire` queues the run, before it waits.
  const wait: { current: { reason: 'slot' | 'host'; since: number; start: string } | null } = {
    current: null,
  };
  const waitView = () => {
    const current = wait.current;
    if (current === null) return null;
    return {
      reason: current.reason,
      ms: Date.now() - current.since,
      observation: { start: current.start, end: emitter.end() },
    };
  };
  const watched = withSlotWaitNotice(slots, (line) =>
    host.output('stderr', Buffer.from(line + '\n')),
  );
  let hold: Hold;
  try {
    hold = await watched.acquire(request.request, {
      label: request.label,
      resources: request.resources,
      queued(queued) {
        const reason = queued.window ? 'host' : 'slot';
        wait.current = { reason, since: Date.now(), start: emitter.start(queued, reason) };
      },
    });
  } catch (error) {
    const waitedView = waitView();
    if (error instanceof SlotRefusal)
      return slotRefusal(host, head, error, { reaped: reap, waited: waitedView });
    throw error;
  }
  const held = {
    reaped: reap,
    acquisition: hold.acquisition,
    entry: hold.entry,
    slots: hold.slots,
    waited: waitView(),
  };
  // A signal must not tear down the holder while the supervisor is still proving the end.
  // A second signal shares the request. Only releaseHold can return the capacity.
  let cancellation: Promise<unknown> | undefined;
  const interrupt = () => {
    cancellation ??= slots.cancel(hold.acquisition).catch(() => undefined);
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    let outcome: RunOutcome;
    try {
      outcome = await hold.run(
        { executable: request.executable, cwd: request.cwd, args: request.args },
        { output: (channel, bytes) => host.output(channel, bytes) },
      );
    } catch (error) {
      // Every path after the acquisition tries the release; the slot API refuses it while a run
      // has no confirmed end, so the hold stays exactly when it must.
      const released = await releaseHold(hold);
      if (!(error instanceof SlotRefusal)) throw error;
      return slotRefusal(host, head, error, { ...held, ...released });
    }
    const released = await releaseHold(hold);
    const result = released.released ? runExit(outcome) : EXIT.jobBlocked;
    const exit = cancellation && result === EXIT.passed ? EXIT.domainBlocked : result;
    host.write(
      JSON.stringify({
        ...head,
        exit,
        ...held,
        run: outcome,
        ...released,
        ...(outcome.outcome === 'unconfirmed'
          ? {
              message:
                'Temrax could not confirm that the command ended; the command may still be running.',
            }
          : {}),
      }),
    );
    return exit;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await cancellation;
  }
}

// Releases the hold; a refusal (a run without a confirmed end, a lease not ended) keeps it.
async function releaseHold(
  hold: Hold,
): Promise<
  | { released: true }
  | { released: false; releaseRefused: string; releaseHelper?: HelperFailureRecord }
> {
  try {
    await hold.release();
    return { released: true };
  } catch (error) {
    // A helper failure behind the refusal keeps its cause beside the run's own.
    if (error instanceof SlotRefusal)
      return {
        released: false,
        releaseRefused: error.code,
        ...(error.helper === null ? {} : { releaseHelper: error.helper }),
      };
    throw error;
  }
}

function keptSteps(stateDir: string): Readonly<Record<string, string>> {
  return {
    holder_unknown: `The process of a hold could not be identified; run temrax slot reap --state-dir ${stateDir} again once the host answers identity questions.`,
    run_unconfirmed: `A hold of an ended process keeps a run whose end is not confirmed: end every process it may have left through the operating system (restart the host), then run temrax slot release --state-dir ${stateDir} --operator with the acquisition and --reason host-restarted or processes-ended; it is refused while the supervisor cannot show that the helper of the job ended.`,
    lease_unconfirmed: `A hold of an ended process keeps a resource lease whose end is not confirmed: remove what the lease made (for postgres-docker its database and role), then run temrax slot release --state-dir ${stateDir} --operator with the acquisition and --reason resource-removed.`,
  };
}

/** What one operation needs, read from the command line before anything is written. */
type Prepared =
  | { readonly operation: 'run'; readonly request: RunRequest }
  | { readonly operation: 'status' | 'reap' }
  | { readonly operation: 'cancel'; readonly acquisition: string }
  | {
      readonly operation: 'release';
      readonly acquisition: string;
      readonly reason: (typeof OPERATOR_REASONS)[number];
    };

function prepare(host: Host, operation: string, line: CommandLine): Prepared {
  switch (operation) {
    case 'run':
      return { operation, request: runRequest(host, line) };
    case 'cancel':
      return { operation, acquisition: acquisitionOption(line.options, '--acquisition') };
    case 'release': {
      const acquisition = acquisitionOption(line.options, '--operator');
      if (line.options.value('--reason') === undefined)
        throw new CliRefusal('missing_option', 'option --reason is required');
      return {
        operation,
        acquisition,
        reason: choice(line.options, '--reason', OPERATOR_REASONS, 'host-restarted'),
      };
    }
    default:
      return { operation: operation as 'status' | 'reap' };
  }
}

/** `temrax slot <operation>`: one JSON line on standard output, the command's output on error. */
export async function slot(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [operation, ...rest] = argv;
  if (operation === undefined || !Object.hasOwn(SLOT_OPERATIONS, operation))
    throw new CliRefusal(
      'invalid_option',
      `slot takes one of the operations ${Object.keys(SLOT_OPERATIONS).join(', ')}`,
    );
  // Every refusal of the command line and the configuration comes before anything is written.
  const line = commandLine(operation, rest);
  const configured = await configuration(host, line.options);
  const stateRoot = placesOf(host.home).state;
  const stateDir = line.options.value('--state-dir') ?? configured.settings.slots.stateDir;
  try {
    slotStateLocation(stateRoot, stateDir);
  } catch (error) {
    if (error instanceof ConfigRefusal)
      throw new CliRefusal('invalid_option', 'option --state-dir takes a slot state name');
    throw error;
  }
  const setup = {
    ...configured,
    settings: { ...configured.settings, slots: { ...configured.settings.slots, stateDir } },
  };
  const prepared = prepare(host, operation, line);
  const docker = ['run', 'reap', 'release'].includes(operation)
    ? dockerClient(host, line.options, setup.settings)
    : null;
  const head = {
    command: 'slot',
    operation,
    configuration: setup.view,
    stateDir,
  };
  createPrivateFolder(stateRoot, host.platform, host.environment);
  // Status and cancel ask no resource adapter; the others may end leases.
  const slots = openSlots({
    stateRoot,
    settings: setup.settings,
    resources:
      prepared.operation === 'status' || prepared.operation === 'cancel'
        ? new Map()
        : bindAdapters(host, docker, setup.settings, stateRoot),
  });
  try {
    switch (prepared.operation) {
      case 'run':
        return await runOperation(host, prepared.request, head, setup, slots);
      case 'status': {
        const status = await slots.status();
        host.write(JSON.stringify({ ...head, exit: EXIT.passed, ...status }));
        return EXIT.passed;
      }
      case 'cancel': {
        const { acquisition } = prepared;
        const outcome = await slots.cancel(acquisition);
        const exit =
          outcome.outcome === 'ended'
            ? EXIT.passed
            : outcome.outcome === 'refused'
              ? EXIT.domainBlocked
              : EXIT.jobBlocked;
        host.write(JSON.stringify({ ...head, exit, acquisition, ...outcome }));
        return exit;
      }
      case 'reap': {
        const report = await slots.reap();
        const attention = report.kept.filter((entry) => entry.reason !== 'holder_living');
        const exit = attention.length === 0 ? EXIT.passed : EXIT.domainBlocked;
        const steps = keptSteps(stateDir);
        const operatorSteps = [...new Set(attention.map((entry) => steps[entry.reason]!))];
        host.write(JSON.stringify({ ...head, exit, ...report, operatorSteps }));
        return exit;
      }
      case 'release':
        return await operatorRelease(host, prepared, head, setup, slots, stateRoot);
    }
  } catch (error) {
    if (error instanceof SlotRefusal) return slotRefusal(host, head, error);
    throw error;
  }
}

// `release --operator`: the slot API's operator release, logged to the CLI's operator log first.
async function operatorRelease(
  host: Host,
  prepared: Extract<Prepared, { operation: 'release' }>,
  head: Record<string, unknown>,
  setup: Configuration,
  slots: Slots,
  stateRoot: string,
): Promise<ExitCode> {
  const { acquisition, reason } = prepared;
  const folder = join(stateRoot, 'execution');
  const log = join(folder, OPERATOR_LOG);
  const outcome = await slots.operatorRelease(acquisition, {
    record(entry: OperatorReleaseEntry) {
      const line = {
        schemaVersion: 1,
        at: new Date().toISOString(),
        stateDir: setup.settings.slots.stateDir,
        ...entry,
        reason,
      };
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        appendFileSync(log, `${JSON.stringify(line)}\n`, { mode: 0o600, flush: true });
      } catch {
        throw new CliRefusal('log_unwritable', 'the operator log could not be written');
      }
    },
  });
  if (outcome.outcome === 'refused') {
    host.write(
      JSON.stringify({
        ...head,
        exit: EXIT.domainBlocked,
        acquisition,
        outcome: 'refused',
        reason: outcome.reason,
      }),
    );
    return EXIT.domainBlocked;
  }
  host.write(JSON.stringify({ ...head, exit: EXIT.passed, ...outcome, reason, log }));
  return EXIT.passed;
}
