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
// (scripts/ci/select.ts). The merge group runs the full suite once, on the content that lands: the
// required queue verifier runs Linux with the format and type checks, CI runs the secret scan and,
// where the change can alter their result, Windows and its proof. A change of the test side of the
// packages alone runs the tests that read it there, and a change of the measured times none
// (windowsChoice in scripts/ci/select.ts). When the verifier does not run, CI runs its share too.
// scripts/ci/gate.ts holds each plan to that split.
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
import { versionOnly } from './version.ts';
import {
  select,
  windowsChoice,
  windowsTests,
  type RepositoryTree,
  type WindowsChoice,
} from './select.ts';
import {
  TIMES_FILE,
  UNKNOWN_MS,
  isSuiteFile,
  readTimes,
  testParts,
  type Platform,
} from './test-parts.ts';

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

/** The measured times of a platform; a missing or damaged table has none. */
function timesOf(platform: Platform, tree: RepositoryTree): Readonly<Record<string, number>> {
  let text: string | undefined;
  try {
    text = tree.read(TIMES_FILE[platform]);
  } catch {
    text = undefined;
  }
  return readTimes(text) ?? {};
}

/** The parts of the given files, or of the whole suite. Missing times give uniform weights. */
function partsFor(
  platform: Platform,
  tree: RepositoryTree,
  files: readonly string[] = tree.files.filter((file) => isSuiteFile(platform, file)),
): string[][] {
  return testParts(platform, files, timesOf(platform, tree));
}

/** What the plan says about Windows in a merge group, for the run summary. */
function windowsReason(choice: WindowsChoice, tree: RepositoryTree): string {
  if (choice.kind === 'none') return `No Windows: ${choice.why}`;
  if (choice.kind === 'tests')
    return `Windows runs ${choice.tests.length} test file(s) that read the change, without the proof: ${choice.why}`;
  if (choice.reach === null) return `Full Windows suite: ${choice.why}`;
  // A measurement for a later decision. Nothing is left out.
  const times = timesOf('windows', tree);
  const weight = (files: readonly string[]) =>
    files.reduce((sum, file) => sum + (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS), 0);
  const suite = tree.files.filter((file) => isSuiteFile('windows', file));
  const share = suite.length === 0 ? 100 : Math.round((100 * weight(choice.reach)) / weight(suite));
  return `Full Windows suite: ${choice.why}. The change reaches ${choice.reach.length} of ${suite.length} test files, ${share} % of the measured time`;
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
      const onWindows: WindowsChoice =
        paths === undefined
          ? { kind: 'full', why: 'the change set is unreadable', reach: null }
          : windowsChoice(paths, tree);
      const jobs = jobsFor(
        OBLIGATIONS.filter((name) =>
          WINDOWS_JOBS.includes(name)
            ? onWindows.kind === 'full' ||
              (onWindows.kind === 'tests' && name === 'windows-test-part')
            : !verified ||
              name === 'secrets' ||
              (name === 'static' && !queueRunsStatic(configuration)),
        ),
      );
      return {
        ...base,
        event: 'merge_group',
        admission: null,
        jobs,
        linuxParts: verified ? null : partsFor('linux', tree),
        windowsParts:
          onWindows.kind === 'none'
            ? null
            : partsFor('windows', tree, onWindows.kind === 'tests' ? onWindows.tests : undefined),
        ...(onWindows.kind === 'tests' ? { windowsSelected: true as const } : {}),
        typecheck: jobs.static,
        reasons: [
          verified
            ? 'The required queue verifier runs the full Linux suite; CI runs what it does not'
            : 'The queue verifier does not run for this group, so CI runs the full Linux suite',
          windowsReason(onWindows, tree),
        ],
      };
    }
    default:
      throw new PlanRefused(`the event ${input.eventName || '(none)'} is not planned`);
  }
}

/**
 * The job outputs: the contract, one flag per obligation, the Linux matrix, the Windows parts and
 * their matrix, and the type check and gitleaks steps. Every output is written; an empty one (no
 * Windows parts) GitHub leaves out of `needs`. `version-only` and `windows-selected` are written
 * only when they hold.
 */
export function outputLines(contract: Contract): string[] {
  return [
    `contract=${JSON.stringify(contract)}`,
    ...OBLIGATIONS.map((name) => `${name}=${contract.jobs[name]}`),
    `test-matrix=${testMatrixOutput(contract)}`,
    `test-gitleaks=${testGitleaksOutput(contract)}`,
    `windows-parts=${windowsPartsOutput(contract)}`,
    `windows-matrix=${windowsMatrixOutput(contract)}`,
    `typecheck=${contract.typecheck}`,
    ...(contract.versionOnly ? ['version-only=true'] : []),
    ...(contract.windowsSelected ? ['windows-selected=true'] : []),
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
