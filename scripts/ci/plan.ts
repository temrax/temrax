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
// A ready pull request passes admission, the format and type checks and the tests near its change
// (scripts/ci/select.ts). The merge group verifies the content that lands: the
// required queue verifier runs Linux with the format and type checks, CI runs the secret scan and,
// where the change can alter their result, Windows and its proof. When the verifier does not run, CI
// runs its share too. scripts/ci/gate.ts holds each plan to that split.
//
// A failed plan writes no output. Every planned job starts only on a successful plan and an
// explicit `true`, so nothing runs, and `ci-gate` reports the failure red.
//
// Threat model: the external boundary is the event file, the rules and pull request answers of the
// GitHub API and the Git checkout of the commit under test; each is read exactly, and any doubt
// fails the plan or, for the change set of a merge group, leaves the full suite to CI. The token only
// reads.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

import {
  OBLIGATIONS,
  WINDOWS_JOBS,
  contractOutput,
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
  queueRunsStatic,
  queueProblem,
  readRepository,
  repositoryIdOf,
  requiredEnvironment,
  type QueueGateStage,
} from './queue-rules.ts';
import { RUNNER_OUTPUT, isForkPullRequest, linuxRunner } from './runner.ts';
import { recentFullRun } from './full-ci.ts';
import { modifiedPaths, previousTree, requiredWindows } from './windows-queue.ts';
import { versionOnly } from './version.ts';
import {
  affectsWindows,
  select,
  windowsPage,
  windowsTests,
  type RepositoryTree,
} from './select.ts';
import {
  MAX_MERGE_GROUP_WINDOWS_PARTS,
  PREVIOUS_WINDOWS_TIMES,
  TIMES_FILE,
  isSuiteFile,
  mergeGroupWindowsParts,
  readTimes,
  testParts,
  type Platform,
} from './test-parts.ts';

const MAIN_BRANCH = 'main';
const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
const FULL_SHA = /^[0-9a-f]{40}$/;
const MAPPED_WINDOWS_PARTS = 48;

/** A plan that cannot be made; the job fails and writes nothing. */
export class PlanRefused extends Error {
  override readonly name = 'PlanRefused';
}

/** Everything the plan reads from outside; tests replace it with invented answers. */
export interface PlanSources {
  previousTree?: typeof previousTree;
  allowMappedWindows?(base: string, head: string, paths: readonly string[]): Promise<boolean>;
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
  /** Explicit Windows part count for merge groups. Mapped groups honor only 48. */
  readonly fullWindowsParts?: number | string;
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

function measuredTimes(tree: RepositoryTree, file: string) {
  try {
    return readTimes(tree.read(file));
  } catch {
    // A timing table is optional. A missing sample cannot change the set of tests.
    return undefined;
  }
}

/** The parts of the given files, or of the whole suite. Missing times give uniform weights. */
function partsFor(
  platform: Platform,
  tree: RepositoryTree,
  files: readonly string[] = tree.files.filter((file) => isSuiteFile(platform, file)),
  exactParts?: number,
): string[][] {
  const current = measuredTimes(tree, TIMES_FILE[platform]) ?? {};
  const previous = platform === 'windows' ? measuredTimes(tree, PREVIOUS_WINDOWS_TIMES) : undefined;
  return testParts(platform, files, current, previous, exactParts);
}

function jobsFor(required: readonly Obligation[]): Record<Obligation, boolean> {
  return Object.fromEntries(OBLIGATIONS.map((name) => [name, required.includes(name)])) as Record<
    Obligation,
    boolean
  >;
}

function resolveFullWindowsParts(value: number | string | undefined) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 1 && value <= MAX_MERGE_GROUP_WINDOWS_PARTS
      ? { count: value }
      : { ignored: String(value) };
  }
  return mergeGroupWindowsParts(value);
}

/** Makes the contract of one run; throws PlanRefused on any doubt. */
export async function plan(input: PlanInput, sources: PlanSources): Promise<Contract> {
  const sha = fullSha(input.sha, 'the commit of the run');
  const base = { version: 6 as const, sha };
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
      const nothing = {
        ...base,
        event: 'pull_request' as const,
        admission,
        jobs: jobsFor([]),
        linuxParts: null,
        windowsParts: null,
        typecheck: false,
        reasons: [admission.reason],
      };
      if (!admission.admitted) return nothing;
      // GitHub tests the PR merge commit. Compare that tree with the event base,
      // so an older branch does not inherit unrelated changes from main.
      const paths = await sources.changedPaths(pullRequest.baseSha, sha);
      if (paths === undefined) throw new PlanRefused('the change set is unreadable');
      if (
        paths.includes('packages/cli/package.json') &&
        (await sources.versionOnly?.(pullRequest.baseSha, sha))
      )
        return {
          ...nothing,
          versionOnly: true,
          reasons: [admission.reason, 'Version metadata only'],
        };
      const selection = select(paths, tree);
      const onWindows = windowsTests(selection);
      return {
        ...nothing,
        jobs: jobsFor([
          'static',
          ...(selection.tests.length > 0 ? ['test-part' as const] : []),
          ...(onWindows.length > 0 ? ['windows-test-part' as const] : []),
          ...(selection.windows ? ['windows-proof' as const] : []),
        ]),
        linuxParts: selection.tests.length > 0 ? partsFor('linux', tree, selection.tests) : null,
        windowsParts: onWindows.length > 0 ? partsFor('windows', tree, onWindows) : null,
        typecheck: selection.typecheck,
        reasons: [
          admission.reason,
          `${paths.length} changed path(s) select ${selection.tests.length} test file(s), ${onWindows.length} of them on Windows too`,
          ...(selection.typecheck ? [] : ['Only Markdown changed, so static skips the types']),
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
        jobs: jobsFor(['test-part', ...WINDOWS_JOBS]),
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
      const configuration = paths && sources.baseConfiguration(groupBase);
      const verified =
        paths !== undefined && configuration !== undefined && queueRunsLinux(configuration, paths);
      if (
        verified &&
        paths?.includes('packages/cli/package.json') &&
        (await sources.versionOnly?.(groupBase, head))
      ) {
        return {
          ...base,
          event: 'merge_group',
          admission: null,
          jobs: jobsFor(['static', 'secrets']),
          linuxParts: null,
          windowsParts: null,
          typecheck: false,
          versionOnly: true,
          reasons: [
            'Version metadata only. The queue verifier installs the frozen tree and checks internal references.',
          ],
        };
      }
      const onWindows =
        paths === undefined
          ? 'the change set is unreadable'
          : (affectsWindows(paths, tree) ?? windowsPage(paths, tree));
      const previous = sources.previousTree;
      const mapped =
        verified && onWindows !== undefined && paths && sources.allowMappedWindows
          ? requiredWindows(paths, tree, previous && (() => previous(groupBase, paths, tree)))
          : undefined;
      const selection =
        mapped && paths && (await sources.allowMappedWindows?.(groupBase, head, paths))
          ? mapped
          : undefined;
      const jobs = jobsFor(
        OBLIGATIONS.filter((name) =>
          WINDOWS_JOBS.includes(name)
            ? onWindows !== undefined
            : !verified ||
              name === 'secrets' ||
              (name === 'static' && !queueRunsStatic(configuration)),
        ),
      );
      const requested =
        onWindows === undefined ? {} : resolveFullWindowsParts(input.fullWindowsParts);
      const explicit =
        selection === undefined || requested.count === MAPPED_WINDOWS_PARTS ? requested : {};
      return {
        ...base,
        event: 'merge_group',
        admission: null,
        jobs,
        linuxParts: verified ? null : partsFor('linux', tree),
        windowsParts:
          onWindows === undefined ? null : partsFor('windows', tree, selection, explicit.count),
        typecheck: jobs.static,
        reasons: [
          verified
            ? 'The required queue verifier runs the full Linux suite; CI runs what it does not'
            : 'The queue verifier does not run for this group, so CI runs the full Linux suite',
          onWindows === undefined
            ? 'No Windows: no changed path can alter a Windows result'
            : selection
              ? `Windows regression set and mapped tests (${selection.length} files)`
              : `Full Windows suite: ${onWindows}`,
          ...(explicit.ignored === undefined
            ? []
            : [
                `CI_FULL_WINDOWS_PARTS=${formatIgnoredValue(explicit.ignored)} was not used (expected an integer from 1 to ${MAX_MERGE_GROUP_WINDOWS_PARTS}); using the ordinary plan`,
              ]),
        ],
      };
    }
    default:
      throw new PlanRefused(`the event ${input.eventName || '(none)'} is not planned`);
  }
}

const MAX_IGNORED_DISPLAY = 64;

function formatIgnoredValue(value: string): string {
  const shown =
    value.length > MAX_IGNORED_DISPLAY ? `${value.slice(0, MAX_IGNORED_DISPLAY)}...` : value;
  return JSON.stringify(shown);
}

/**
 * The job outputs: the contract, one flag per obligation, the Linux matrix, the Windows parts and
 * their matrix, and the type check and gitleaks steps. Every output is written; an empty one (no
 * Windows parts) GitHub leaves out of `needs`.
 */
export function outputLines(contract: Contract): string[] {
  return [
    `contract=${contractOutput(contract)}`,
    ...OBLIGATIONS.map((name) => `${name}=${contract.jobs[name]}`),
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
    previousTree,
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
 * both paths. Undefined when either commit is missing or Git fails.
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
    const fullWindowsParts = process.env.CI_FULL_WINDOWS_PARTS;
    const input: PlanInput = {
      eventName: requiredEnvironment('GITHUB_EVENT_NAME'),
      ref: process.env.GITHUB_REF ?? '',
      sha,
      event: JSON.parse(readFileSync(requiredEnvironment('GITHUB_EVENT_PATH'), 'utf8')),
      ...(process.env.GITHUB_REPOSITORY_ID === undefined
        ? {}
        : { repositoryId: repositoryIdOf(process.env.GITHUB_REPOSITORY_ID) }),
      ...(fullWindowsParts === undefined ? {} : { fullWindowsParts }),
    };
    // Before anything is written: a variable outside the allowed runners fails the plan.
    const runner = linuxRunner(
      process.env.CI_RUNNER,
      isForkPullRequest(input.eventName, input.event, requiredEnvironment('GITHUB_REPOSITORY')),
    );
    let windowsGroup = '';
    const contract = await plan(input, {
      ...liveSources(),
      async allowMappedWindows(base, head, paths) {
        try {
          const changed = modifiedPaths(base, head);
          if (
            !changed ||
            changed.length !== paths.length ||
            !changed.every((file, i) => file === paths[i]) ||
            !(await recentFullRun(readRepository, Date.now()))
          )
            return false;
          windowsGroup = head;
          return true;
        } catch {
          return false;
        }
      },
    });
    const lines = [
      ...outputLines(contract),
      `${RUNNER_OUTPUT}=${runner}`,
      `windows-group=${windowsGroup}`,
    ];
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
