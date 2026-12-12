import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import type { ConfigSource, ReadConfinement } from '@temrax/core/config';
import { readPersonalHost, ROUTES, routerLimits, writeResultFile } from '@temrax/router';
import type { JobResult, ModelProfile, ProbeException, ResultHead, Route } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { JobRecordProbe, RouterJobRecord } from '@temrax/schema/router-job-record';
import { personalHostPlace } from './host.ts';
import type { Host } from './host.ts';
import { bindJobRequest, codexJobSettings, readJobView, runBoundJob } from './job-run.ts';
import type { DenyEvidence, JobConfig } from './job-run.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { jobRecord, jobRecordPath, resultDigest, writeJobRecord } from './job-record.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import type { JobProbeEntry } from './qualification.ts';
import { routeJobConfig } from './route-release.ts';
import { CLIENT_OPTIONS, clientSettings, gitExecutable, hostPath } from './settings.ts';
import { workControl } from './work-control.ts';

// The job helpers moved to the shared job runner; their names stay importable from here.
export {
  codexJobSettings,
  credentialFiles,
  PRICE_CATALOG,
  recordedMessage,
  scrubHome,
} from './job-run.ts';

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
export function checkOutputFiles(host: Host, files: readonly (string | null)[]): void {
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

// With installation settings the base supplies only the release. A rejected document cannot
// authorize a send, even if it contains what looks like a release.
async function releaseSource(source: Extract<ConfigSource, { kind: 'base' }>) {
  try {
    return await loadConfig({ source });
  } catch (error) {
    if (error instanceof ConfigRefusal) return null;
    throw error;
  }
}

async function routeConfig(request: RouteRequest): Promise<JobConfig> {
  const base = {
    kind: 'base',
    repository: request.repository,
    commit: request.base,
    gitExecutable: request.git,
  } as const;
  const override = overrideText(request);
  try {
    if (request.configDir === null) return await loadConfig({ source: base, override });
    const installation = await loadConfig({
      source: { kind: 'installation', directory: request.configDir },
      override,
    });
    return routeJobConfig(installation, await releaseSource(base));
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    if (request.configDir === null && error.code === 'source_unavailable')
      throw new CliRefusal(
        'provider_data_missing',
        'the base configuration is unavailable and cannot release project data',
      );
    throw new CliRefusal(
      'config_refused',
      `the configuration was refused: ${error.code}${error.layer ? ` (${error.layer})` : ''}`,
    );
  }
}

function assignedProfiles(config: JobConfig, role: string): ModelProfile[] {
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
  jobRecordFile: string | null,
  probes: readonly JobRecordProbe[],
  probeExceptions: readonly ProbeException[],
  deny: DenyEvidence,
  message: string | null,
) {
  return {
    command: 'route',
    exit: resultExit(result),
    job: result.job,
    status: result.status,
    ...(result.status === 'blocked' ? { cause: result.cause } : {}),
    // The router's message for a job it refused before any call, such as the missing key.
    ...(message === null ? {} : { message }),
    ...(result.status === 'finished' && result.operation === 'review'
      ? { verdictLine: result.verdictLine, findings: result.findings }
      : {}),
    ...(result.status === 'finished' && result.operation !== 'review'
      ? { reportState: result.reportState }
      : {}),
    result: request.resultFile,
    answer: answerWritten ? request.answerFile : null,
    probeRecord: jobRecordFile,
    probes,
    probeExceptions,
    deny,
  };
}

// Writes the job record of a job that wrote its result: to `--probe-record` when given, else beside
// the result. `route` and `review run` share it, so both give one form. It answers the file, or null
// when the record could not be written; the job's result and exit stay as they are (claim 7).
export function writeJobRecordOf(
  jobId: string,
  resultFile: string,
  resultText: string,
  named: string | null,
  job: {
    readonly probes: readonly JobProbeEntry[];
    readonly probeExceptions: readonly ProbeException[];
    readonly deny: DenyEvidence;
    // The router's answer of a job that ran; null when it was refused before dispatch.
    readonly job: Pick<JobResult, 'attempts' | 'switches'> | null | undefined;
  },
  readConfinement: ReadConfinement,
): { readonly file: string | null; readonly record: RouterJobRecord } {
  // Each field by name: a caller may hand over its whole job run, whose own `result` is no digest.
  const record = jobRecord({
    job: jobId,
    result: resultDigest(resultText),
    readConfinement,
    probes: job.probes,
    probeExceptions: job.probeExceptions,
    deny: job.deny,
    attempts: job.job?.attempts ?? [],
    switches: job.job?.switches ?? [],
  });
  const file = jobRecordPath(resultFile, named);
  return { file: writeJobRecord(file, record) ? file : null, record };
}

// Runs one router job standalone and writes its `result.json`.
export async function route(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'status' || argv[0] === 'reap') return workControl(argv[0], argv.slice(1), host);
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
  const commits = {
    repository: request.repository,
    base: request.base,
    candidate: request.candidate,
    git: request.git,
  };
  // The view under the release of the job's provider: what that provider may receive.
  const read = await readJobView(
    host,
    places,
    commits,
    config,
    Date.now() + limits.limits.jobTimeoutMs,
    profiles[0]?.provider ?? null,
  );
  const bound = bindJobRequest(head, read, {
    operation: request.operation,
    prompt: request.prompt,
  });
  const codexJob = codexJobSettings(config, host.home, places, settings);
  const { result, text, probes, probeExceptions, deny, job, message } = await runBoundJob(
    host,
    places,
    settings,
    config,
    {
      head,
      operation: request.operation,
      commits,
      profiles,
      prompt: request.prompt,
      bound,
      callerProvider: request.callerProvider,
      configDir: request.configDir,
      personalHost: readPersonalHost(personalHostPlace(host)),
    },
  );
  const resultText = writeResultFile(request.resultFile, result);
  let answerWritten = false;
  if (request.answerFile !== null && text !== null) {
    writeFileSync(request.answerFile, text, { flag: 'wx' });
    answerWritten = true;
  }
  const written = writeJobRecordOf(
    result.job,
    request.resultFile,
    resultText,
    request.probeRecordFile,
    { probes, probeExceptions, deny, job },
    codexJob.confinement.kind,
  );
  host.write(
    JSON.stringify(
      summary(
        result,
        request,
        answerWritten,
        written.file,
        written.record.probes,
        probeExceptions,
        deny,
        message,
      ),
    ),
  );
  return resultExit(result);
}
