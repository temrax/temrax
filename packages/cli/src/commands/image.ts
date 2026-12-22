import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import {
  checkPictureCount,
  imagePrompt,
  providerDataOf,
  readImageAnswer,
  readPersonalHost,
  releaseFor,
  ROUTES,
  RouterRefusal,
  writeResultFile,
} from '@temrax/router';
import { resolveCommit } from '@temrax/verify';
import { personalHostPlace, type Host } from '../host.ts';
import { bindJobRequest, jobSecurity, readJobView, runBoundJob } from '../job-run.ts';
import { choice, parseOptions, requiredValue, type ParsedOptions } from '../options.ts';
import { CliRefusal } from '../outcome.ts';
import { createPrivateFolder, placesOf } from '../places.ts';
import { resultExit, writeJobRecordOf } from '../route-output.ts';
import { requireReadRole } from '../route-release.ts';
import { clientSettings, gitExecutable } from '../settings.ts';
import { imageFiles } from './image-input.ts';
import { batchInput } from './image-reports.ts';
import { imageStore } from './image-state.ts';

const role = 'image';

async function project(host: Host, options: ParsedOptions) {
  const repository = resolve(options.value('--repository') ?? '.');
  const git = gitExecutable(host, options);
  const target = { repository, git };
  const named = options.value('--base');
  if (named !== undefined && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(named))
    throw new CliRefusal('invalid_option', 'Use a full trusted base commit ID.');
  const base =
    named ??
    (await resolveCommit(target, 'refs/remotes/origin/HEAD')) ??
    (await resolveCommit(target, 'refs/remotes/origin/main'));
  if (!base)
    throw new CliRefusal(
      'base_missing',
      'Fetch the default branch or supply a trusted --base commit.',
    );
  const source = { kind: 'base' as const, repository, gitExecutable: git, commit: base };
  const override =
    options.value('--route') === undefined
      ? undefined
      : JSON.stringify({
          schemaVersion: 1,
          router: { route: choice(options, '--route', ROUTES, 'api-first') },
        });
  const config = await loadConfig({ source, override }).catch((error: unknown) => {
    if (!(error instanceof ConfigRefusal)) throw error;
    throw new CliRefusal(
      error.code === 'source_unavailable' ? 'provider_data_missing' : 'config_refused',
      'Cannot load the trusted base configuration.',
    );
  });
  requireReadRole(config, role);
  const assignment = config.router.assignments.find((entry) => entry.role === role);
  if (!assignment)
    throw new CliRefusal('role_unassigned', 'Assign the image role in the base configuration.');
  const releases = providerDataOf(config.security);
  if (!releases)
    throw new CliRefusal('provider_data_missing', 'The base has no project data release.');
  const profiles = assignment.profiles.map((id) => config.models.find((model) => model.id === id)!);
  for (const { provider } of profiles) {
    const release = releaseFor(releases, provider, 'review');
    if (!release.released)
      throw new CliRefusal(release.refusal, 'The base must allow the provider to review.');
    if (!release.release.attachments)
      throw new CliRefusal('attachments_unreleased', 'The base must allow attachments.');
    if (provider !== 'openai')
      throw new CliRefusal('route_unsupported', 'Image checks require OpenAI.');
  }
  return { commits: { ...target, base, candidate: base }, config, profiles };
}

function input(options: ParsedOptions, files: ReturnType<typeof imageFiles>) {
  const images = options.values('--image');
  const before = options.value('--before');
  if (!images.length) throw new CliRefusal('missing_option', 'Supply at least one --image.');
  const paths = before === undefined ? images : [before, ...images];
  try {
    checkPictureCount(paths.length);
  } catch (error) {
    if (!(error instanceof RouterRefusal)) throw error;
    throw new CliRefusal(error.code, error.message);
  }
  const expectations = files.expectations(requiredValue(options, '--expect'));
  return {
    pictures: paths.map(files.picture),
    expectations,
    prompt: imagePrompt(expectations, images.length, before !== undefined),
  };
}

export async function image(argv: readonly string[], host: Host) {
  if (argv[0] !== 'check') throw new CliRefusal('invalid_option', 'Use image check.');
  const options = parseOptions(argv.slice(1), {
    '--from-tests': 'flag',
    '--image': 'list',
    '--expect': 'value',
    '--before': 'value',
    '--repository': 'value',
    '--base': 'value',
    '--route': 'value',
    '--git': 'value',
    '--codex': 'value',
    '--codex-home': 'value',
    '--launcher': 'value',
  });
  if (options.value('--launcher') === 'wsl')
    throw new CliRefusal('route_unsupported', 'Use the native client for pictures.');
  const fromTests = options.flag('--from-tests');
  if (
    fromTests &&
    (options.values('--image').length ||
      options.value('--before') !== undefined ||
      options.value('--expect') !== undefined)
  )
    throw new CliRefusal('invalid_option', 'Use --from-tests on its own without picture inputs.');
  const settings = clientSettings(host, options);
  const { commits, config, profiles } = await project(host, options);
  const files = imageFiles(commits.repository, jobSecurity(config, 'openai'));
  const places = placesOf(host.home);
  const revision = fromTests ? await resolveCommit(commits, 'HEAD') : null;
  const store = revision ? imageStore(places.state, commits.repository, revision) : null;
  const batch = store?.current();
  if (fromTests && (!batch || batch.base !== commits.base || !batch.requests.length))
    throw new CliRefusal(
      'image_batch_missing',
      'Run verification on this checkout and base with image requests first.',
    );
  const collected = batch ? batchInput(batch) : null;
  const { pictures, expectations, prompt } = collected ?? input(options, files);
  const claims = collected?.claims;
  const saved = batch && collected && store?.answer(batch, collected);
  if (saved?.passed) {
    host.write(
      JSON.stringify({
        command: 'image',
        operation: 'check',
        role,
        exit: 0,
        job: saved.job,
        status: 'finished',
        reused: true,
        claims,
        decisions: saved.decisions,
        warnings: [],
      }),
    );
    return 0;
  }
  const head = { job: randomUUID(), operation: 'review' as const, route: config.router.route };
  createPrivateFolder(places.state, host.platform, host.environment);
  mkdirSync(places.checkouts, { recursive: true });
  const read = await readJobView(
    host,
    places,
    commits,
    config,
    Date.now() + config.router.timeoutMs,
    'openai',
  );
  const bound = bindJobRequest(head, read, {
    operation: 'review',
    prompt,
    imageCheck: { pictures, count: expectations.length },
  });
  if (bound.result?.status === 'blocked' && bound.result.cause === 'image_invalid')
    throw new CliRefusal('image_invalid', 'Supply a static PNG, JPEG or WebP picture.');
  const run = await runBoundJob(host, places, settings, config, {
    head,
    operation: 'review',
    commits,
    profiles,
    prompt,
    bound,
    callerProvider: null,
    configDir: null,
    personalHost: readPersonalHost(personalHostPlace(host)),
  });
  const { result } = run;
  const folder = join(places.state, 'router', 'results', head.job);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, 'result.json');
  const written = writeJobRecordOf(
    head.job,
    file,
    writeResultFile(file, result),
    null,
    run,
    run.readProfile,
  );
  const exit = resultExit(result);
  const decisions = readImageAnswer(run.text, expectations.length);
  if (batch)
    store?.remember(
      batch,
      head.job,
      result.status === 'finished' && written.file ? decisions : null,
    );
  host.write(
    JSON.stringify({
      command: 'image',
      operation: 'check',
      role,
      exit,
      job: head.job,
      claims,
      status: result.status,
      ...(result.status === 'blocked' ? { cause: result.cause } : { decisions }),
      warnings: [
        ...(run.job?.warnings ?? []),
        ...(written.file ? [] : [{ code: 'result_not_kept' }]),
      ],
    }),
  );
  return exit;
}
