// The `plan` job of `ci.yml`: decides which jobs a run owes, and writes the contract `ci-gate`
// holds the run to.
//
//   node scripts/ci/plan.ts
//
// Environment: GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_SHA, GITHUB_REF, GITHUB_REPOSITORY,
// GITHUB_API_URL,
// GITHUB_OUTPUT (set by GitHub Actions), GITHUB_TOKEN (read access) and CI_RUNNER (the repository
// variable of the same name). The extra output `linux-runner` is the label of the Linux jobs that
// may use a larger runner (scripts/ci/runner.ts); a value outside the allowed labels fails the plan.
//
// Ready pull requests must pass admission and the Windows checks selected from
// the tested change. Groups keep static, secret and integration checks. The
// required verifier runs Linux for ordinary groups. Scheduled and manual runs exercise
// the full Linux matrix on both Node lines and all Windows jobs.
//
// A failed plan writes no output. Every planned job starts only on a successful plan and an
// explicit `true`, so nothing runs, and `ci-gate` reports the failure red.
//
// Threat model: the external boundary is the event file, the rules and pull request answers of the
// GitHub API and the Git checkout of the commit under test; each is read exactly, and any doubt
// fails the plan or, for the change set, runs broad. The token only reads.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

import {
  OBLIGATIONS,
  WINDOWS_JOBS,
  minimumOf,
  testFilesOutput,
  testGitleaksOutput,
  testMatrixOutput,
  windowsMatrixOutput,
  windowsPartsOutput,
  type Admission,
  type Contract,
  type Obligation,
} from './gate.ts';
import {
  CONFIG_FILE,
  RULES_OF_MAIN,
  queueGateStage,
  queueRunsLinux,
  queueProblem,
  readRepository,
  repositoryIdOf,
  requiredEnvironment,
  type QueueGateStage,
} from './queue-rules.ts';
import { RUNNER_OUTPUT, isForkPullRequest, linuxRunner } from './runner.ts';
import { versionOnly } from './version.ts';
import { select, type RepositoryTree } from './select.ts';
import { TIMES_FILE, isSuiteFile, readTimes, testParts, type Platform } from './test-parts.ts';

const MAIN_BRANCH = 'main';
const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
const FULL_SHA = /^[0-9a-f]{40}$/;

/** A plan that cannot be made; the job fails and writes nothing. */
export class PlanRefused extends Error {
  override readonly name = 'PlanRefused';
}

/** Everything the plan reads from outside; tests replace it with invented answers. */
export interface PlanSources {
  versionOnly?(base: string, head: string): Promise<boolean>;
  /** The active rules that apply to `main` (`rules/branches/main`), raw. */
  rulesOfMain(): Promise<unknown>;
  /** The pull request as GitHub has it now (`pulls/{number}`), raw. */
  pullRequest(number: number): Promise<unknown>;
  /** The paths that differ between two commits; undefined when Git cannot tell. */
  changedPaths(base: string, head: string): Promise<readonly string[] | undefined>;
  /** The protected base decides which controls are required. */
  baseConfiguration(base: string): string;
  /** The repository at the commit of the run. */
  tree(): RepositoryTree;
}

export interface PlanInput {
  readonly eventName: string;
  readonly sha: string;
  /** GitHub's fully qualified run ref, required for a manual start. */
  readonly ref?: string;
  /** The parsed event file. */
  readonly event: unknown;
  /**
   * The repository's numeric ID (`GITHUB_REPOSITORY_ID`), which a required workflow names. Only a
   * pull request run needs it; without it that run admits nothing.
   */
  readonly repositoryId?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function textAt(record: unknown, ...path: string[]): string | undefined {
  let current: unknown = record;
  for (const key of path) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return typeof current === 'string' ? current : undefined;
}

function fullSha(value: string | undefined, what: string): string {
  if (value === undefined || !FULL_SHA.test(value))
    throw new PlanRefused(`${what} is not a full commit`);
  return value;
}

interface EventPullRequest {
  readonly number: number;
  readonly headSha: string;
  readonly baseSha: string;
}

function readEventPullRequest(event: unknown): EventPullRequest {
  const pullRequest = isRecord(event) ? event.pull_request : undefined;
  if (!isRecord(pullRequest)) throw new PlanRefused('the event names no pull request');
  const number = pullRequest.number;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
    throw new PlanRefused('the pull request of the event has no number');
  if (pullRequest.draft !== false)
    throw new PlanRefused('the pull request of the event is a draft');
  return {
    number,
    headSha: fullSha(textAt(pullRequest, 'head', 'sha'), 'the pull request head'),
    baseSha: fullSha(textAt(pullRequest, 'base', 'sha'), 'the pull request base'),
  };
}

/** Admission to the queue: GitHub's current answer for the pull request of the event. */
export function admit(answer: unknown, event: EventPullRequest): Admission {
  const refuse = (reason: string): Admission => ({ admitted: false, reason });
  if (!isRecord(answer)) return refuse('the pull request is unreadable');
  if (answer.number !== event.number) return refuse('GitHub answered for another pull request');
  if (textAt(answer, 'state') !== 'open') return refuse('the pull request is not open');
  if (answer.draft !== false) return refuse('the pull request is a draft');
  if (textAt(answer, 'base', 'ref') !== MAIN_BRANCH)
    return refuse(`the pull request does not target ${MAIN_BRANCH}`);
  if (textAt(answer, 'head', 'sha') !== event.headSha)
    return refuse('the run is not for the current head of the pull request');
  return { admitted: true, reason: `pull request #${event.number} is ready at its current head` };
}

/** Missing Windows times give uniform weights. Linux keeps Node's five shards in that case. */
function partsFor(
  platform: Platform,
  tree: RepositoryTree,
  selection: readonly string[] | null = null,
): string[][] | null {
  let text: string | undefined;
  try {
    text = tree.read(TIMES_FILE[platform]);
  } catch {
    text = undefined;
  }
  const times = readTimes(text);
  if (platform === 'linux' && times === undefined) return null;
  const files = selection ?? tree.files.filter((file) => isSuiteFile(platform, file));
  return testParts(platform, files, times ?? {});
}

function jobsFor(required: readonly Obligation[]): Record<Obligation, boolean> {
  return Object.fromEntries(OBLIGATIONS.map((name) => [name, required.includes(name)])) as Record<
    Obligation,
    boolean
  >;
}

/** Makes the contract of one run; throws PlanRefused on any doubt. */
export async function plan(input: PlanInput, sources: PlanSources): Promise<Contract> {
  const sha = fullSha(input.sha, 'the commit of the run');
  const base = { version: 5 as const, sha };
  switch (input.eventName) {
    case 'pull_request': {
      const pullRequest = readEventPullRequest(input.event);
      if (input.repositoryId === undefined)
        throw new PlanRefused('GITHUB_REPOSITORY_ID is not set, so no required workflow is known');
      // The stage that chooses the accepted rule sets is read at the commit under test.
      const tree = sources.tree();
      let stage: QueueGateStage;
      try {
        stage = queueGateStage(tree.read(CONFIG_FILE));
      } catch (error) {
        throw new PlanRefused(
          `the queue gate stage is unreadable (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      const problem = queueProblem(await sources.rulesOfMain(), {
        repositoryId: input.repositoryId,
        stage,
      });
      if (problem !== undefined)
        throw new PlanRefused(`${problem}. Admission requires an active merge queue`);
      const admission = admit(await sources.pullRequest(pullRequest.number), pullRequest);
      // GitHub tests the PR merge commit. Compare that tree with the event base,
      // so an older branch does not inherit unrelated changes from main.
      const paths = admission.admitted
        ? await sources.changedPaths(pullRequest.baseSha, sha)
        : undefined;
      const release =
        paths?.includes('packages/cli/package.json') &&
        (await sources.versionOnly?.(pullRequest.baseSha, sha));
      const selection = admission.admitted && !release ? select(paths, tree) : undefined;
      const jobs = jobsFor(WINDOWS_JOBS.filter((name) => selection?.jobs[name]));
      return {
        ...base,
        event: 'pull_request',
        admission,
        jobs,
        linuxTests: null,
        linuxParts: null,
        windowsParts: jobs['windows-test-part'] ? partsFor('windows', tree) : null,
        typecheck: false,
        reasons: [
          admission.reason,
          ...(release ? ['Version metadata only'] : (selection?.reasons ?? [])),
        ],
      };
    }
    case 'schedule':
    case 'workflow_dispatch': {
      // A green ci-gate on a PR branch could satisfy admission without checking the PR.
      if (input.eventName === 'workflow_dispatch' && input.ref !== MAIN_REF)
        throw new PlanRefused(`manual runs require ${MAIN_REF}`);
      const tree = sources.tree();
      return {
        ...base,
        event: input.eventName,
        admission: null,
        jobs: jobsFor(minimumOf(input.eventName)),
        linuxTests: null,
        linuxParts: partsFor('linux', tree),
        windowsParts: partsFor('windows', tree),
        typecheck: false,
        reasons: ['Full suites on Linux and Windows'],
      };
    }
    case 'merge_group': {
      const group = isRecord(input.event) ? input.event.merge_group : undefined;
      if (!isRecord(group)) throw new PlanRefused('the event names no merge group');
      if (textAt(group, 'base_ref') !== MAIN_REF)
        throw new PlanRefused(`the merge group is not for ${MAIN_BRANCH}`);
      const head = fullSha(textAt(group, 'head_sha'), 'the merge group head');
      if (head !== sha) throw new PlanRefused('the commit of the run is not the merge group head');
      const groupBase = fullSha(textAt(group, 'base_sha'), 'the merge group base');
      const tree = sources.tree();
      const paths = await sources.changedPaths(groupBase, head);
      const verified =
        paths !== undefined && queueRunsLinux(sources.baseConfiguration(groupBase), paths);
      if (
        verified &&
        paths?.includes('packages/cli/package.json') &&
        (await sources.versionOnly?.(groupBase, head))
      ) {
        return {
          ...base,
          event: 'merge_group',
          admission: null,
          jobs: jobsFor(minimumOf('merge_group')),
          linuxTests: null,
          linuxParts: null,
          windowsParts: null,
          typecheck: false,
          versionOnly: true,
          reasons: [
            'Version metadata only. The queue verifier installs the frozen tree and checks internal references.',
          ],
        };
      }
      const selection = select(paths, tree);
      const linux = selection.jobs['test-part'] && !verified;
      return {
        ...base,
        event: 'merge_group',
        admission: null,
        jobs: {
          ...selection.jobs,
          'test-part': linux,
          'windows-test-part': false,
          'windows-proof': false,
        },
        linuxTests: linux ? selection.linuxTests : null,
        linuxParts: linux ? partsFor('linux', tree, selection.linuxTests) : null,
        windowsParts: null,
        typecheck: selection.typecheck,
        reasons: [
          ...selection.reasons,
          verified
            ? 'The required queue verifier owns Linux execution'
            : 'CI retains Linux coverage for this group',
        ],
      };
    }
    default:
      throw new PlanRefused(`the event ${input.eventName || '(none)'} is not planned`);
  }
}

/**
 * The job outputs: the contract, one flag per obligation, the Linux test files and their matrix,
 * the Windows parts and their matrix, and the type check and gitleaks steps. Every output is
 * written; an empty one (no selected files, no Windows parts) GitHub leaves out of `needs`.
 */
export function outputLines(contract: Contract): string[] {
  return [
    `contract=${JSON.stringify(contract)}`,
    ...OBLIGATIONS.map((name) => `${name}=${contract.jobs[name]}`),
    `test-files=${testFilesOutput(contract)}`,
    `test-matrix=${testMatrixOutput(contract)}`,
    `test-gitleaks=${testGitleaksOutput(contract)}`,
    `windows-parts=${windowsPartsOutput(contract)}`,
    `windows-matrix=${windowsMatrixOutput(contract)}`,
    `typecheck=${contract.typecheck}`,
    ...(contract.versionOnly ? ['version-only=true'] : []),
  ];
}

// ---- The real sources: the GitHub API and the local Git --------------------------------------

function gitOutput(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function liveSources(): PlanSources {
  return {
    versionOnly,
    rulesOfMain: () => readRepository(RULES_OF_MAIN),
    pullRequest: (number) => readRepository(`/pulls/${number}`),
    changedPaths: async (base, head) => gitChangedPaths(base, head),
    baseConfiguration: (base) => gitOutput(['show', base + ':' + CONFIG_FILE]),
    tree: () => ({
      files: gitOutput(['ls-files', '-z']).split('\0').filter(Boolean),
      read: (path) => readFileSync(path, 'utf8'),
    }),
  };
}

/**
 * The paths that differ between two commits of the checkout (fetched in full); a rename counts as
 * both paths. Undefined when either commit is missing or Git fails: the selection then runs broad.
 */
function gitChangedPaths(base: string, head: string): readonly string[] | undefined {
  try {
    for (const commit of [base, head]) gitOutput(['cat-file', '-e', `${commit}^{commit}`]);
    return gitOutput(['diff', '--no-renames', '--name-only', '-z', base, head, '--'])
      .split('\0')
      .filter(Boolean);
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  try {
    const sha = requiredEnvironment('GITHUB_SHA');
    if (gitOutput(['rev-parse', 'HEAD']).trim() !== sha)
      throw new PlanRefused('the checked-out commit is not the commit of the run');
    const input: PlanInput = {
      eventName: requiredEnvironment('GITHUB_EVENT_NAME'),
      ref: process.env.GITHUB_REF ?? '',
      sha,
      event: JSON.parse(readFileSync(requiredEnvironment('GITHUB_EVENT_PATH'), 'utf8')),
      ...(process.env.GITHUB_REPOSITORY_ID === undefined
        ? {}
        : { repositoryId: repositoryIdOf(process.env.GITHUB_REPOSITORY_ID) }),
    };
    // Before anything is written: a variable outside the allowed runners fails the plan.
    const runner = linuxRunner(
      process.env.CI_RUNNER,
      isForkPullRequest(input.eventName, input.event, requiredEnvironment('GITHUB_REPOSITORY')),
    );
    const contract = await plan(input, liveSources());
    const lines = [...outputLines(contract), `${RUNNER_OUTPUT}=${runner}`];
    process.stdout.write(
      `plan:\n${[...contract.reasons, ...lines.slice(1)].map((line) => `  ${line}`).join('\n')}\n`,
    );
    appendFileSync(requiredEnvironment('GITHUB_OUTPUT'), `${lines.join('\n')}\n`);
  } catch (error) {
    process.stdout.write(
      `plan: failed (${error instanceof Error ? error.message : String(error)}); no job runs and ci-gate is red\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
