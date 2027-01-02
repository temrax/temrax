import { randomUUID } from 'node:crypto';
import { verifyEnforcing } from './enforcing.ts';
import { factsBlock, identifier, reviewFacts } from './review-input.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import type { ConfigSource, ReadConfinement } from '@temrax/core/config';
import {
  readPersonalHost,
  ROUTES,
  routerLimits,
  STATE_FORMAT,
  writeResultFile,
} from '@temrax/router';
import type { ModelProfile, ProbeException, ResultHead, Route } from '@temrax/router';
import type { Result } from '@temrax/schema';
import type { JobRecordProbe } from '@temrax/schema/router-job-record';
import { personalHostPlace } from './host.ts';
import type { Host } from './host.ts';
import { bindJobRequest, codexJobSettings, readJobView, runBoundJob } from './job-run.ts';
import type { DenyEvidence, JobConfig } from './job-run.ts';
import { choice, parseOptions, requiredValue } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { checkOutputFiles, keeperFor, resultExit, writeJobRecordOf } from './route-output.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import {
  defaultProfiles,
  readConfinement,
  requireReadRole,
  routeJobConfig,
} from './route-release.ts';
import { clientsFor } from './clients.ts';
import { CLIENT_OPTIONS, clientSettings, gitExecutable, hostPath } from './settings.ts';
import { workControl } from './work-control.ts';
import { workRoute } from './work-route.ts';

// The job helpers moved to the shared job runner; their names stay importable from here.
export { checkOutputFiles, keeperFor, resultExit, writeJobRecordOf } from './route-output.ts';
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
  '--profile': 'value',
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
  readonly profile: string | null;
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

// Reads the request from the command line. Every refusal here happens before any job exists.
function routeRequest(host: Host, options: ParsedOptions): RouteRequest {
  const operation = choice(options, '--operation', ['review', 'role'] as const, 'review');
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
  const profile = options.value('--profile');
  const caller = options.value('--caller-provider');
  if (caller !== undefined && !PROVIDER.test(caller))
    throw new CliRefusal('invalid_option', 'option --caller-provider takes a provider name');
  return {
    operation,
    repository: hostPath(host, requiredValue(options, '--repository'), '--repository'),
    base: objectIdOption(options, '--base'),
    candidate: objectIdOption(options, '--candidate'),
    role: requiredValue(options, '--role'),
    profile: profile === undefined ? null : identifier(profile, '--profile'),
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

// With installation settings the base still restricts roles and supplies the release.
// A rejected document cannot authorize a send.
async function releaseSource(source: Extract<ConfigSource, { kind: 'base' }>) {
  try {
    return await loadConfig({ source });
  } catch (error) {
    if (error instanceof ConfigRefusal) return null;
    throw error;
  }
}

async function routeConfig(request: RouteRequest) {
  const base = {
    kind: 'base',
    repository: request.repository,
    commit: request.base,
    gitExecutable: request.git,
  } as const;
  // Never overwrite the base permission with the value being checked.
  const override = overrideText(
    request.configDir === null && request.confinementOverride === 'non-strict'
      ? { ...request, confinementOverride: null }
      : request,
  );
  try {
    if (request.configDir === null) {
      const project = await loadConfig({ source: base, override });
      readConfinement(project, null, request.confinementOverride);
      requireReadRole(project, request.role);
      return { config: project, project };
    }
    const installation = await loadConfig({
      source: { kind: 'installation', directory: request.configDir },
      override,
    });
    requireReadRole(installation, request.role);
    const project = await releaseSource(base);
    readConfinement(project, installation, request.confinementOverride);
    if (project) requireReadRole(project, request.role);
    return { config: routeJobConfig(installation, project), project };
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
      error.issue,
    );
  }
}

// The profiles of this job and the others of the role. `--profile` runs exactly one of the role.
function assignedProfiles(config: JobConfig, role: string, selected: string | null) {
  const assignment = config.router.assignments.find((entry) => entry.role === role);
  if (!assignment)
    throw new CliRefusal('role_unassigned', `the configuration assigns no profiles to ${role}`);
  const listed = assignment.profiles.map((id) => config.models.find((model) => model.id === id)!);
  const profiles =
    selected === null ? defaultProfiles(listed) : listed.filter(({ id }) => id === selected);
  if (selected !== null && profiles.length === 0)
    throw new CliRefusal(
      'profile_not_eligible',
      `role ${role} has no profile ${selected}; it lists ${assignment.profiles.join(', ')}`,
    );
  const others = assignment.profiles.filter((id) => !profiles.some((profile) => profile.id === id));
  return { profiles, others };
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
  otherProfiles: readonly string[],
) {
  return {
    command: 'route',
    exit: resultExit(result),
    job: result.job,
    status: result.status,
    ...(result.status === 'blocked' ? { cause: result.cause } : {}),
    // The router's message for a job it refused before any call, such as the missing key.
    ...(message === null ? {} : { message }),
    // What the role lists besides this job's profiles, for another call with --profile.
    ...(otherProfiles.length === 0 ? {} : { otherProfiles }),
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

// Runs one router job standalone and writes its `result.json`.
export async function route(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'status' || argv[0] === 'reap') return workControl(argv[0], argv.slice(1), host);
  const operation = argv.indexOf('--operation');
  if (operation >= 0 && argv[operation + 1] === 'work') return workRoute(argv, host);
  const options = parseOptions(argv, ROUTE_OPTIONS);
  const request = routeRequest(host, options);
  const settings = clientsFor(host, request.repository, clientSettings(host, options));
  const { config, project } = await routeConfig(request);
  const { profiles, others } = assignedProfiles(config, request.role, request.profile);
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
  // The installation can supply the job settings, but only the project defines its scope.
  const prompt =
    request.operation !== 'review'
      ? `${request.prompt}\n\n${STATE_FORMAT}`
      : project && 'view' in read
        ? request.prompt +
          '\n\n' +
          factsBlock(reviewFacts(read.view, project, await verifyEnforcing()))
        : request.prompt;
  const bound = bindJobRequest(head, read, {
    operation: request.operation,
    prompt,
  });
  const codexJob = codexJobSettings(config, host.home, places, settings);
  const { result, text, probes, probeExceptions, deny, job, message, timing } = await runBoundJob(
    host,
    places,
    settings,
    config,
    {
      head,
      operation: request.operation,
      commits,
      profiles,
      prompt,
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
    await keeperFor(host, request),
    result.job,
    request.resultFile,
    resultText,
    request.probeRecordFile,
    { probes, probeExceptions, deny, job, timing },
    codexJob.confinement.kind,
  );
  const warnings = [...(job?.warnings ?? []), ...written.warnings];
  host.write(
    JSON.stringify({
      ...(warnings.length ? { warnings } : {}),
      ...summary(
        result,
        request,
        answerWritten,
        written.file,
        written.record.probes,
        probeExceptions,
        deny,
        message,
        others,
      ),
    }),
  );
  return resultExit(result);
}
