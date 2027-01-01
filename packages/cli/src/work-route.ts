import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { ConfigRefusal, fromVersion7, loadConfig } from '@temrax/core/config';
import {
  ProfileRefusal,
  readPersonalHost,
  RouterRefusal,
  runWork,
  workGitExecutable,
  writeResultFile,
  STATE_FORMAT,
} from '@temrax/router';
import { ROUTED_WORKER } from '@temrax/telemetry';
import { commonDirectory, resolveCommit, VerifyRefusal } from '@temrax/verify';
import { personalHostPlace, type Host } from './host.ts';
import { jobRecordPath } from './job-record.ts';
import { PRICE_CATALOG } from './job-run.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, type ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { cliBaseEnvironment } from './providers.ts';
import { checkOutputFiles, keeperFor, resultExit, writeJobRecordOf } from './route-output.ts';
import { markJob } from './session-mark.ts';
import { gitExecutable, hostPath } from './settings.ts';

const WORK_OPTIONS = {
  '--operation': 'value',
  '--repository': 'value',
  '--base': 'value',
  '--worktree': 'value',
  '--role': 'value',
  '--delivery': 'value',
  '--conversation': 'value',
  '--git': 'value',
  '--codex': 'value',
  '--agy': 'value',
  '--codex-home': 'value',
  '--launcher': 'value',
  '--prompt-file': 'value',
  '--result': 'value',
  '--answer': 'value',
} as const;

function outside(tree: string, path: string) {
  const part = relative(tree, path);
  if (!isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep))
    throw new CliRefusal('invalid_option', 'private files must stay outside the worker tree');
  return path;
}

function readBrief(tree: string, file: string) {
  try {
    const path = outside(tree, realpathSync.native(file));
    return new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    throw new CliRefusal('prompt_unreadable', 'the prompt file is not readable UTF-8 text');
  }
}

function inputs(argv: readonly string[], host: Host) {
  const options = parseOptions(argv, WORK_OPTIONS);
  const path = (name: string) => hostPath(host, requiredValue(options, name), name);
  if ((options.value('--launcher') ?? 'native') !== 'native')
    throw new CliRefusal('route_unsupported', 'work requires a native launcher');
  const agy = options.value('--agy') !== undefined;
  if (
    agy &&
    (options.value('--codex') !== undefined || options.value('--codex-home') !== undefined)
  )
    throw new CliRefusal('invalid_option', 'choose one work client');
  const executable = path(agy ? '--agy' : '--codex');
  const codexHome =
    options.value('--codex-home') === undefined
      ? join(placesOf(host.home).root, 'codex-native')
      : path('--codex-home');
  const tree = path('--worktree');
  let worktree: string;
  try {
    worktree = realpathSync.native(tree);
  } catch {
    throw new CliRefusal('worktree_invalid', 'the worktree must exist');
  }
  const output = (name: string) => {
    if (options.value(name) === undefined) return null;
    const file = path(name);
    checkOutputFiles(host, [file]);
    return outside(worktree, join(realpathSync.native(dirname(file)), basename(file)));
  };
  const resultFile = output('--result');
  const answerFile = output('--answer');
  const files = [resultFile, answerFile, resultFile && jobRecordPath(resultFile, null)];
  checkOutputFiles(host, files);
  for (const file of files) {
    if (file && lstatSync(file, { throwIfNoEntry: false }))
      throw new CliRefusal('output_exists', 'work output files must be new');
  }
  return {
    repository: path('--repository'),
    git: workGitExecutable(worktree, gitExecutable(host, options)),
    base: requiredValue(options, '--base'),
    worktree,
    role: requiredValue(options, '--role'),
    delivery: requiredValue(options, '--delivery'),
    conversation: options.value('--conversation') ?? null,
    brief: `${readBrief(worktree, path('--prompt-file'))}\n\n${STATE_FORMAT}`,
    executable,
    agy,
    home: codexHome,
    resultFile,
    answerFile,
  };
}

async function baseProject(request: ReturnType<typeof inputs>) {
  const { repository, base, git } = request;
  try {
    return await loadConfig({
      source: { kind: 'base', repository, commit: base, gitExecutable: git },
    });
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    // The loader reports the same refusal for a missing commit and a missing file.
    if (
      error.code === 'source_unavailable' &&
      (await resolveCommit({ repository, git }, base)) !== base
    )
      throw new CliRefusal('base_unrelated', 'the base commit is missing');
    throw new CliRefusal(
      'config_refused',
      'the base must contain a readable project configuration',
      error.issue,
    );
  }
}

async function execute(
  argv: readonly string[],
  host: Host,
  signal: AbortSignal,
): Promise<ExitCode> {
  const input = inputs(argv, host);
  const project = await baseProject(input);
  const { resultFile, answerFile, agy, ...request } = input;
  if (!fromVersion7(project))
    throw new CliRefusal('role_unassigned', 'this project version has no eligible work roles');
  const { state } = placesOf(host.home);
  createPrivateFolder(state, host.platform, host.environment);
  const job = randomUUID();
  const { result, text, directory, profile, reason } = await runWork(
    {
      ...request,
      common: realpathSync.native(await commonDirectory(request)),
      project,
      state,
      signal,
      job,
      onStart: () => host.output('stderr', Buffer.from(job + '\n')),
      priceCatalog: PRICE_CATALOG,
      personalHost: readPersonalHost(personalHostPlace(host)),
      environment: {
        ...cliBaseEnvironment(host.platform, host.environment),
        [ROUTED_WORKER]: '1',
      },
    },
    agy ? 'agy-cli' : 'codex-cli',
  );
  const file = resultFile ?? join(directory, 'result.json');
  const written = writeResultFile(file, result);
  const record = writeJobRecordOf(
    await keeperFor(host, request),
    job,
    file,
    written,
    null,
    {
      probes: [],
      probeExceptions: [],
      deny: { leftOut: [], missing: [] },
      job: {
        attempts: [{ profile, channel: result.attempts[0].channel, billing: 'subscription' }],
        switches: [],
      },
    },
    'strict',
  );
  markJob(host, job, request.role);
  if (answerFile && text !== null) writeFileSync(answerFile, text, { flag: 'wx', mode: 0o600 });
  const exit = resultExit(result);
  host.write(
    JSON.stringify({
      command: 'route',
      exit,
      ...(record.warnings.length ? { warnings: record.warnings } : {}),
      job,
      status: result.status,
      reportState: result.reportState,
      ...(result.status === 'blocked' ? { cause: result.cause } : {}),
      reason,
      result: file,
      probeRecord: record.file,
      answer: text === null ? null : (answerFile ?? join(directory, 'answer')),
    }),
  );
  return exit;
}

export async function workRoute(argv: readonly string[], host: Host): Promise<ExitCode> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    return await execute(argv, host, controller.signal);
  } catch (error) {
    if (error instanceof RouterRefusal) throw new CliRefusal(error.code, error.message);
    if (error instanceof ProfileRefusal)
      throw new CliRefusal('route_unsupported', 'unsupported work read profile');
    if (error instanceof VerifyRefusal)
      throw new CliRefusal('worktree_invalid', 'the Git repository could not be identified');
    throw error;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
