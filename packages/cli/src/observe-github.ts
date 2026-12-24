// A bounded, optional source for one landing. Reads depend only on the chosen repository and
// landing. Session files, reports, observation roots and journal contents are never inputs.
import { ghCommand, type GhRunner } from '@temrax/core';
import { githubVcs } from '@temrax/vcs-github';
import { groupTimes, timingGap } from './observe-timing.ts';
import type { CiChoice } from './ci.ts';
import {
  actionsApi,
  readPullRunTimes,
  readPullTimeline,
  type PullTarget,
} from '@temrax/ci-github-actions';
import { CiRefusal } from '@temrax/core/ci';
import type { TelemetryContext } from '@temrax/core/observation';
import { observerProgram, type DeliveryMerge } from '@temrax/observer';
import { githubPullSource, readTelemetryRecord } from '@temrax/telemetry';
import type { Host } from './host.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { hostPath } from './settings.ts';

export const GITHUB_OBSERVATION_OPTIONS = {
  '--github-repository': 'value',
  '--github-pull-request': 'value',
  '--gh': 'value',
} as const;

export function observationGit(host: Host, options: ParsedOptions, repository: string): string {
  const given = options.value('--git');
  if (given !== undefined) return hostPath(host, given, '--git');
  const git = observerProgram(repository, 'git');
  if (git === undefined)
    throw new CliRefusal('repository_unreadable', 'Git could not read the project folder.');
  return git;
}

export function githubProgram(
  host: Host,
  options: ParsedOptions,
  repository: string,
): string | undefined {
  const program = options.value('--gh');
  return program === undefined
    ? observerProgram(repository, 'gh')
    : hostPath(host, program, '--gh');
}

export function githubObservation(
  host: Host,
  options: ParsedOptions,
  prefix: string,
  local: string,
) {
  const repository =
    options.value('--github-repository') ?? host.environment[`${prefix}GITHUB_REPOSITORY`];
  const number = options.value('--github-pull-request');
  const program = options.value('--gh');
  if (repository === undefined) {
    if (number !== undefined || (program !== undefined && options.value('--vcs') !== 'github'))
      throw new CliRefusal('invalid_option', 'GitHub options need a GitHub repository');
    return null;
  }
  if (number !== undefined && !/^[1-9][0-9]{0,8}$/u.test(number))
    throw new CliRefusal(
      'invalid_option',
      'option --github-pull-request needs a pull request number',
    );
  return {
    repository,
    pullRequest: number === undefined ? null : Number(number),
    program: githubProgram(host, options, local),
    git: observationGit(host, options, local),
  };
}

export type GitHubObservation = ReturnType<typeof githubObservation>;
export type LandedPull = PullTarget & { readonly head: string };
const callTimeoutMs = 10_000;
/** What all questions of a background collection get together. */
export const BACKGROUND_LIMIT_MS = 15_000;

/** Answers nothing any more once the limit has passed. */
function limited(runnerFor: (timeout: number) => GhRunner, limitMs: number): GhRunner {
  const until = performance.now() + limitMs;
  return {
    async run(args, input, limit) {
      const left = Math.min(callTimeoutMs, Math.floor(until - performance.now()));
      if (left <= 0) return { exit: null, stdout: new Uint8Array() };
      return runnerFor(left).run(args, input, limit);
    },
  };
}

const invalidAnswer = (error: unknown) =>
  error instanceof CiRefusal &&
  (error.code === 'invalid_response' || error.code === 'too_many_entries');

const pullReader = (repository: string, runner: GhRunner, local: string, git: string) =>
  githubVcs({
    repository,
    runner,
    local: { repository: local, git },
    reports: {
      async add() {
        throw new Error('observation is read only');
      },
    },
  });

// Only the two platform identifiers and the expected commit reach the runner side. If the
// pull request listing is malformed the group listing can still stand on its own.
async function* readFacts(
  target: PullTarget,
  runner: GhRunner,
  ci: CiChoice,
  local: string,
  git: string,
  merge: DeliveryMerge,
) {
  const { head, ...timeline } = await readPullTimeline(target, runner);
  const pull = await pullReader(target.repository, runner, local, git).read(target.pullRequest);
  if (pull.state !== 'merged' || pull.head !== head || (merge.base && pull.base !== merge.base))
    throw new CiRefusal('invalid_response');
  yield { kind: 'timeline' as const, head, ...timeline };
  if (ci === 'none') return;
  const subjects = [
    { kind: 'ci', event: 'pull_request', head, during: timeline },
    { kind: 'group', event: 'merge_group' },
  ] as const;
  for (const subject of subjects) {
    if (subject.kind === 'group' && timeline.queue.at(-1)?.removed !== null) continue;
    try {
      const runs = await readPullRunTimes(target, runner, subject);
      yield { kind: subject.kind, runs };
      const last = timeline.queue.at(-1);
      if (subject.kind === 'group' && last && last.removed === null && runs.length) {
        const identities = await actionsApi(target.repository, runner).queueRuns(target.commit);
        yield {
          kind: 'timing' as const,
          identities,
          runs,
          entered: last.entered,
          merged: timeline.merged,
        };
      }
    } catch (error) {
      if (!invalidAnswer(error)) throw error;
      yield { kind: 'gap' as const, part: subject.kind, reason: 'invalid_record' };
    }
  }
}

/** The head of the pull request the call names, while that one is open. */
async function openPull(
  { repository, pullRequest, git }: NonNullable<GitHubObservation>,
  runner: GhRunner,
  local: string,
) {
  if (pullRequest === null) return null;
  try {
    const { state, head } = await pullReader(repository, runner, local, git).read(pullRequest);
    return state === 'merged' ? null : { pullRequest, head };
  } catch {
    // Without an answer nothing is known of it.
    return null;
  }
}

// A failed call ends this source alone with one gap. Keep any earlier complete answers.
export async function collectGitHub(
  host: Pick<Host, 'github'>,
  source: NonNullable<GitHubObservation>,
  merges: readonly DeliveryMerge[],
  telemetry: Omit<TelemetryContext, 'context'>,
  ci: CiChoice,
  local: string,
  limitMs = Infinity,
) {
  const merge =
    source.pullRequest === null
      ? merges.at(-1)
      : merges.find((entry) => entry.pullRequest === source.pullRequest);
  const adapter = githubPullSource.adapter;
  const { program } = source;
  const runner = limited((timeout) => {
    if (host.github) return host.github(program ?? '');
    if (!program) throw new Error('GitHub CLI unavailable');
    return ghCommand({ program, timeout });
  }, limitMs);
  if (!merge) {
    // `temrax deliver` may have refused it. Then it is still open, and its head says what was refused.
    const open = await openPull(source, runner, local);
    const [read, refused] = open === null ? [0, 1] : [1, 0];
    return { adapter, lines: [], read, refused, pull: null, open };
  }
  const { pullRequest, commit, delivery } = merge;
  const target = { repository: source.repository, pullRequest, commit };
  const input = { ...telemetry, delivery };
  const lines: string[] =
    ci === 'none' ? [timingGap(input, 'ci-disabled', commit, 'missing_source')] : [];
  let read = 0;
  let refused = 0;
  let pull: LandedPull | null = null;
  const records: object[] = [];
  try {
    for await (const facts of readFacts(target, runner, ci, local, source.git, merge)) {
      if (facts.kind === 'timing') {
        lines.push(
          ...groupTimes(
            input,
            { repository: target.repository, commit, entered: facts.entered, merged: facts.merged },
            facts.identities,
            facts.runs,
          ),
        );
        continue;
      }
      if (facts.kind === 'timeline') {
        // The timeline reader checked repository, pull number and merge commit. Keep H
        // for the store join only. The original platform record and its ID stay identical.
        const { head, ...timeline } = facts;
        pull = { ...target, head };
        records.push(timeline);
      } else records.push(facts);
      if (facts.kind !== 'gap') read++;
    }
  } catch (error) {
    if (error instanceof CiRefusal && error.code === 'invalid_request') refused++;
    else
      records.push(
        invalidAnswer(error)
          ? { kind: 'gap', part: 'timeline', reason: 'invalid_record' }
          : { kind: 'gap', part: 'source', reason: 'missing_source' },
      );
  }
  for (const facts of records) {
    const record = { schemaVersion: 1, pull: String(pullRequest), commit, ...facts };
    try {
      lines.push(
        ...readTelemetryRecord(
          githubPullSource,
          { bytes: new TextEncoder().encode(JSON.stringify(record)) },
          { ...telemetry, context: { delivery } },
        ),
      );
    } catch (error) {
      // Even a delivery word that cannot form a safe event context is only a source refusal.
      if (!(error instanceof TypeError)) throw error;
      return { adapter, lines, read, refused: 1, pull, open: null };
    }
  }
  return { adapter, lines, read, refused, pull, open: null };
}
