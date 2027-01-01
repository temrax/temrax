import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigRefusal, loadConfig } from '@temrax/core/config';
import {
  checkPictureCount,
  credentialName,
  emptyView,
  imagePrompt,
  providerDataOf,
  readImageAnswer,
  readPersonalHost,
  releaseFor,
  resultText,
  ROUTES,
  RouterRefusal,
} from '@temrax/router';
import { mergeBase, resolveCommit } from '@temrax/verify';
import { personalHostPlace, type Host } from '../host.ts';
import { bindJobRequest, jobSecurity, runBoundJob } from '../job-run.ts';
import { choice, parseOptions, requiredValue, type ParsedOptions } from '../options.ts';
import { CliRefusal, EXIT } from '../outcome.ts';
import { createPrivateFolder, placesOf } from '../places.ts';
import { sha256 } from '../qa-order.ts';
import { keeperFor, resultExit, writeJobRecordOf } from '../route-output.ts';
import { requireReadRole } from '../route-release.ts';
import { clientSettings, gitExecutable } from '../settings.ts';
import { imageFiles } from './image-input.ts';
import { batchInput } from './image-reports.ts';
import { attemptSummary, imageStore } from './image-state.ts';

const role = 'image-checker';
const TALL_PICTURE_HEIGHT = 2048;
const EMPTY_DIFF_SHA256 = sha256('');
const RETRIES_EXHAUSTED_NEXT =
  'Change the picture or claim, run temrax verify run, then run temrax image check --from-tests.';

// An agent that wants to look at a picture must not end its work because no checker is set up.
const OWN_CHOICE =
  ' Nothing here requires this check. Look at the picture yourself, say so in the change and go on. Only the user turns a checker on: temrax agents set --image on, in a change of its own.';

function tallWarningsOf(pictures: readonly { readonly width: number; readonly height: number }[]) {
  return pictures
    .map((picture, index) =>
      picture.height > TALL_PICTURE_HEIGHT
        ? {
            code: 'tall_picture' as const,
            picture: index + 1,
            width: picture.width,
            height: picture.height,
            hint: `Picture ${index + 1} is ${picture.height} px tall; clients may shrink pictures taller than ${TALL_PICTURE_HEIGHT} px.`,
          }
        : null,
    )
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
}

function blockedMessage(
  cause: string | null,
  config: Awaited<ReturnType<typeof project>>['config'],
  profiles: Awaited<ReturnType<typeof project>>['profiles'],
  routerMessage: string | null,
): string | null {
  if (cause === 'key_missing') {
    const keyName = profiles[0] ? credentialName(config, profiles[0]) : null;
    return keyName
      ? `No OpenAI API key is set (${keyName}): set it in your shell or in ~/.temrax/keys.env, or use --route subscription-only with Codex on a personal host.`
      : 'No OpenAI API key name is configured in temrax.config.json (credentials.names): add one for API checks, or use --route subscription-only with Codex on a personal host.';
  }
  if (cause === 'subscription_not_personal')
    return 'This computer is not marked for your OpenAI subscription: run temrax host mark-personal --subscription openai, or use --route api-first with an OpenAI API key.';
  if (cause === 'route_unsupported')
    return 'Image checks need the OpenAI Responses API (--route api-first with an OpenAI API key) or the native Codex client (--route subscription-only).';
  return routerMessage;
}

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
  // A request that a test recorded is part of the delivery. A picture named here is not.
  const optional = options.flag('--from-tests') ? '' : OWN_CHOICE;
  const config = await loadConfig({ source, override }).catch((error: unknown) => {
    if (!(error instanceof ConfigRefusal)) throw error;
    throw new CliRefusal(
      error.code === 'source_unavailable' ? 'provider_data_missing' : 'config_refused',
      `Cannot load the trusted base configuration.${optional}`,
      error.issue,
    );
  });
  requireReadRole(config, role);
  const assignment = config.router.assignments.find((entry) => entry.role === role);
  if (!assignment)
    throw new CliRefusal(
      'role_unassigned',
      `Assign the image-checker role in the base configuration.${optional}`,
    );
  const releases = providerDataOf(config.security);
  if (!releases)
    throw new CliRefusal(
      'provider_data_missing',
      `The base has no project data release.${optional}`,
    );
  const profiles = assignment.profiles.map((id) => config.models.find((model) => model.id === id)!);
  for (const { provider } of profiles) {
    const release = releaseFor(releases, provider, 'review');
    if (!release.released)
      throw new CliRefusal(
        release.refusal,
        `The base must allow the provider to review.${optional}`,
      );
    if (!release.release.attachments)
      throw new CliRefusal('attachments_unreleased', `The base must allow attachments.${optional}`);
    if (provider !== 'openai')
      throw new CliRefusal('route_unsupported', 'Image checks require OpenAI.');
  }
  const headCommit = await resolveCommit(target, 'HEAD');
  return { commits: { ...target, base, candidate: headCommit ?? base }, config, profiles };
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
  const { commits: rawCommits, config, profiles } = await project(host, options);
  const security = jobSecurity(config, 'openai');
  const files = imageFiles(rawCommits.repository, security);
  const places = placesOf(host.home);
  const revision = fromTests ? await resolveCommit(rawCommits, 'HEAD') : null;
  const store = revision ? imageStore(places.state, rawCommits.repository, revision) : null;
  const batch = store?.current();
  const batchBaseMatches =
    Boolean(batch && revision) &&
    (batch!.base === rawCommits.base ||
      batch!.base === (await mergeBase(rawCommits, rawCommits.base, revision!).catch(() => null)));
  if (fromTests && (!batchBaseMatches || !batch!.requests.length))
    throw new CliRefusal(
      'image_batch_missing',
      'Run verification on this checkout and base with image requests first.',
    );
  const commits =
    fromTests && batch && revision
      ? { ...rawCommits, base: batch.base, candidate: revision }
      : revision
        ? { ...rawCommits, candidate: revision }
        : rawCommits;
  const collected = batch ? batchInput(batch) : null;
  const { pictures, expectations, prompt } = collected ?? input(options, files);
  const claims = collected?.claims;
  const keeper = await keeperFor(host, commits);
  const saved = batch && collected && store?.answer(batch, collected, keeper);
  if (saved?.passed) {
    host.write(
      JSON.stringify({
        command: 'image',
        operation: 'check',
        role,
        exit: EXIT.passed,
        job: saved.job,
        status: 'finished',
        reused: true,
        answer: saved.answer,
        claims,
        decisions: saved.decisions,
        attempts: saved.attempts,
        warnings: tallWarningsOf(collected?.boundPictures ?? []),
      }),
    );
    return EXIT.passed;
  }
  if (saved?.exhausted) {
    host.write(
      JSON.stringify({
        command: 'image',
        operation: 'check',
        role,
        exit: EXIT.domainBlocked,
        job: saved.job,
        status: 'blocked',
        reason: 'image_retries_exhausted',
        reused: true,
        answer: saved.answer,
        claims,
        decisions: saved.decisions,
        attempts: saved.attempts,
        next: RETRIES_EXHAUSTED_NEXT,
        warnings: tallWarningsOf(collected?.boundPictures ?? []),
      }),
    );
    return EXIT.domainBlocked;
  }
  const head = { job: randomUUID(), operation: 'role' as const, route: config.router.route };
  createPrivateFolder(places.state, host.platform, host.environment);
  mkdirSync(places.checkouts, { recursive: true });
  const read = {
    view: emptyView(commits.base, commits.candidate, security),
    diffSha256: EMPTY_DIFF_SHA256,
  };
  const bound = bindJobRequest(head, read, {
    operation: 'review',
    prompt,
    imageCheck: { pictures, count: expectations.length },
  });
  if (bound.result?.status === 'blocked' && bound.result.cause === 'image_invalid')
    throw new CliRefusal('image_invalid', 'Supply a static PNG, JPEG or WebP picture.');
  const tallWarnings = tallWarningsOf(bound.bound?.imageCheck?.pictures ?? []);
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
  const written = writeJobRecordOf(
    keeper,
    head.job,
    null,
    resultText(result),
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
      result.status === 'finished' && written.warnings.length === 0 ? decisions : null,
    );
  const updated = batch && collected ? store?.answer(batch, collected, keeper) : null;
  const message =
    result.status === 'blocked'
      ? blockedMessage(result.cause, config, profiles, run.message)
      : null;
  host.write(
    JSON.stringify({
      command: 'image',
      operation: 'check',
      role,
      exit,
      job: head.job,
      answer: attemptSummary(result),
      claims,
      status: result.status,
      ...(result.status === 'blocked' ? { cause: result.cause } : { decisions }),
      ...(message === null ? {} : { message }),
      ...(updated ? { attempts: updated.attempts } : {}),
      warnings: [
        ...(run.job?.warnings ?? []),
        ...tallWarnings,
        ...written.warnings.map(({ code }) => ({ code })),
      ],
    }),
  );
  return exit;
}
