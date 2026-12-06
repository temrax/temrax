// The `plan` job of `ci.yml`: decides which jobs a run owes, and writes the contract `ci-gate`
// holds the run to.
//
//   node scripts/ci/plan.ts
//
// Environment: GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_API_URL,
// GITHUB_OUTPUT (set by GitHub Actions), GITHUB_TOKEN (read access) and CI_MODE (the repository
// variable; empty when unset).
//
// Modes. Legacy mode (CI_MODE empty or `legacy`) runs everything as before the merge queue: the full
// set on every ready pull request and on every push to `main`. Queue mode (CI_MODE `queue`) holds
// only when the active rules of `main` prove it: a merge queue rule, and `ci-gate` as the only
// required check. Then a pull request run does admission only, a push to `main` runs nothing here
// (main-audit.yml audits it), and the merge group does the work. CI_MODE `queue` without that proof
// is a contradiction: the plan fails.
//
// Merge groups, in either mode, and pull requests in legacy mode owe the jobs their change set
// selects (scripts/ci/select.ts): the change from the merge group base, or from the pull request
// base, to the commit of the run. `static` and `secrets` always run; an unreadable or empty change
// set gives the full set.
//
// A failed plan writes no output. The jobs then run broad (they skip only on an explicit `false`)
// and `ci-gate` is red.
//
// Threat model: the external boundary is the event file, the rules and pull request answers of the
// GitHub API, the variable and the Git checkout of the commit under test; each is read exactly, and
// any doubt fails the plan or, for the change set, runs broad. The token only reads.
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

import {
  OBLIGATIONS,
  testFilesOutput,
  testMatrixOutput,
  windowsMatrixOutput,
  windowsPartsOutput,
  type Admission,
  type Contract,
  type Mode,
  type Obligation,
} from './gate.ts';
import { select, type RepositoryTree, type Selection } from './select.ts';
import { PACKAGE_TEST, readTimes, windowsParts } from './windows-parts.ts';

const WINDOWS_TIMES = 'scripts/ci/windows-times.json';

const MAIN_BRANCH = 'main';
const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
const GATE_CHECK = 'ci-gate';
const FULL_SHA = /^[0-9a-f]{40}$/;
const RULES_PAGE = 100;
const API_TIMEOUT_MS = 20_000;

/** A plan that cannot be made; the job fails and writes nothing. */
export class PlanRefused extends Error {
  override readonly name = 'PlanRefused';
}

/** Everything the plan reads from outside; tests replace it with invented answers. */
export interface PlanSources {
  /** The active rules that apply to `main` (`rules/branches/main`), raw. */
  rulesOfMain(): Promise<unknown>;
  /** The pull request as GitHub has it now (`pulls/{number}`), raw. */
  pullRequest(number: number): Promise<unknown>;
  /** The paths that differ between two commits; undefined when Git cannot tell. */
  changedPaths(base: string, head: string): Promise<readonly string[] | undefined>;
  /** The repository at the commit of the run. */
  tree(): RepositoryTree;
}

export interface PlanInput {
  readonly eventName: string;
  readonly sha: string;
  /** The parsed event file. */
  readonly event: unknown;
  /** The repository variable CI_MODE; empty when unset. */
  readonly modeSetting: string;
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

/**
 * Whether the active rules of `main` make the merge queue the only path: a merge queue rule, and
 * `ci-gate` as the only required check. Returns the reason when they do not.
 */
export function queueProblem(rules: unknown): string | undefined {
  if (!Array.isArray(rules)) return 'the rules of main are not a list';
  if (rules.length >= RULES_PAGE) return 'the rules of main fill a page and may be incomplete';
  if (!rules.every((rule) => textAt(rule, 'type') !== undefined))
    return 'a rule of main has no readable type';
  if (!rules.some((rule) => textAt(rule, 'type') === 'merge_queue'))
    return 'main has no active merge queue rule';
  const contexts = new Set<string>();
  for (const rule of rules) {
    if (textAt(rule, 'type') !== 'required_status_checks') continue;
    const checks =
      isRecord(rule) && isRecord(rule.parameters)
        ? rule.parameters.required_status_checks
        : undefined;
    if (!Array.isArray(checks)) return 'a required status check rule of main is unreadable';
    for (const check of checks) {
      const context = textAt(check, 'context');
      if (context === undefined) return 'a required status check of main has no readable name';
      contexts.add(context);
    }
  }
  if (contexts.size !== 1 || !contexts.has(GATE_CHECK))
    return `the required checks of main are not exactly ${GATE_CHECK}`;
  return undefined;
}

/** The mode of the run; queue mode only with proof from the active rules of `main`. */
export async function resolveMode(setting: string, sources: PlanSources): Promise<Mode> {
  if (setting === '' || setting === 'legacy') return 'legacy';
  if (setting !== 'queue') throw new PlanRefused('CI_MODE is neither empty, legacy nor queue');
  const problem = queueProblem(await sources.rulesOfMain());
  if (problem !== undefined)
    throw new PlanRefused(
      `CI_MODE is queue, but ${problem}: settings contradict, nothing is skipped`,
    );
  return 'queue';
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

function jobsWith(required: boolean): Record<Obligation, boolean> {
  return Object.fromEntries(OBLIGATIONS.map((name) => [name, required])) as Record<
    Obligation,
    boolean
  >;
}

/** The selection for the change from one commit to the commit of the run. */
/**
 * The parts of the Windows package tests when the run owes them: every package test file of the
 * tree, balanced by the measured times; unreadable times weigh every file the same.
 */
function windowsPartsFor(
  jobs: Readonly<Record<Obligation, boolean>>,
  sources: PlanSources,
): string[][] | null {
  if (!jobs['windows-test-part']) return null;
  const tree = sources.tree();
  let times: string | undefined;
  try {
    times = tree.read(WINDOWS_TIMES);
  } catch {
    times = undefined;
  }
  return windowsParts(
    tree.files.filter((file) => PACKAGE_TEST.test(file)),
    readTimes(times),
  );
}

async function selectionOf(from: string, to: string, sources: PlanSources): Promise<Selection> {
  return select(await sources.changedPaths(from, to), sources.tree());
}

/** Makes the contract of one run; throws PlanRefused on any doubt. */
export async function plan(input: PlanInput, sources: PlanSources): Promise<Contract> {
  const sha = fullSha(input.sha, 'the commit of the run');
  const base = { version: 3 as const, sha };
  switch (input.eventName) {
    case 'pull_request': {
      const pullRequest = readEventPullRequest(input.event);
      const mode = await resolveMode(input.modeSetting, sources);
      if (mode === 'queue') {
        const admission = admit(await sources.pullRequest(pullRequest.number), pullRequest);
        return {
          ...base,
          event: 'pull_request',
          mode,
          admission,
          jobs: jobsWith(false),
          linuxTests: null,
          windowsParts: null,
          treeCheck: false,
          reasons: [
            `queue mode: admission only (${admission.reason}); the merge group runs the suites`,
          ],
        };
      }
      // The commit of a pull request run is GitHub's merge of the head into the base: the change
      // from the base of the event to it is the pull request, plus any later change of the base.
      const selection = await selectionOf(pullRequest.baseSha, sha, sources);
      return {
        ...base,
        event: 'pull_request',
        mode,
        admission: null,
        jobs: selection.jobs,
        linuxTests: selection.linuxTests,
        windowsParts: windowsPartsFor(selection.jobs, sources),
        treeCheck: false,
        reasons: ['legacy mode: the jobs the change set owes', ...selection.reasons],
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
      const selection = await selectionOf(groupBase, head, sources);
      return {
        ...base,
        event: 'merge_group',
        mode: null,
        admission: null,
        jobs: selection.jobs,
        linuxTests: selection.linuxTests,
        windowsParts: windowsPartsFor(selection.jobs, sources),
        treeCheck: false,
        reasons: ['merge group: the jobs the change set owes', ...selection.reasons],
      };
    }
    case 'push': {
      if (textAt(input.event, 'ref') !== MAIN_REF)
        throw new PlanRefused(`the push is not to ${MAIN_BRANCH}`);
      if (textAt(input.event, 'after') !== sha)
        throw new PlanRefused('the commit of the run is not the pushed commit');
      const mode = await resolveMode(input.modeSetting, sources);
      const legacy = mode === 'legacy';
      return {
        ...base,
        event: 'push',
        mode,
        admission: null,
        jobs: jobsWith(legacy),
        linuxTests: null,
        windowsParts: windowsPartsFor(jobsWith(legacy), sources),
        treeCheck: legacy,
        reasons: [
          legacy
            ? 'legacy mode: the full set, unless tree-check verifies a repeat'
            : 'queue mode: nothing here; the merge group checked this tree and main-audit.yml audits the history',
        ],
      };
    }
    default:
      throw new PlanRefused(`the event ${input.eventName || '(none)'} is not planned`);
  }
}

/**
 * The job outputs: the contract, one flag per obligation, the Linux test files and their matrix,
 * the tree-check flag and the mode.
 */
export function outputLines(contract: Contract): string[] {
  return [
    `contract=${JSON.stringify(contract)}`,
    ...OBLIGATIONS.map((name) => `${name}=${contract.jobs[name]}`),
    `test-files=${testFilesOutput(contract)}`,
    `test-matrix=${testMatrixOutput(contract)}`,
    `windows-parts=${windowsPartsOutput(contract)}`,
    `windows-matrix=${windowsMatrixOutput(contract)}`,
    `tree-check=${contract.treeCheck}`,
    `mode=${contract.mode ?? 'none'}`,
  ];
}

// ---- The real sources: the GitHub API and the local Git --------------------------------------

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new PlanRefused(`${name} is not set`);
  return value;
}

function gitOutput(args: readonly string[]): string {
  return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function liveSources(): PlanSources {
  const repository = requiredEnvironment('GITHUB_REPOSITORY');
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  async function read(path: string): Promise<unknown> {
    const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${requiredEnvironment('GITHUB_TOKEN')}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!response.ok) throw new PlanRefused(`GitHub answered ${response.status} for ${path}`);
    return response.json();
  }
  return {
    rulesOfMain: () => read(`/rules/branches/${MAIN_BRANCH}?per_page=${RULES_PAGE}`),
    pullRequest: (number) => read(`/pulls/${number}`),
    changedPaths: async (base, head) => gitChangedPaths(base, head),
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
    const contract = await plan(
      {
        eventName: requiredEnvironment('GITHUB_EVENT_NAME'),
        sha,
        event: JSON.parse(readFileSync(requiredEnvironment('GITHUB_EVENT_PATH'), 'utf8')),
        modeSetting: process.env.CI_MODE ?? '',
      },
      liveSources(),
    );
    const lines = outputLines(contract);
    process.stdout.write(
      `plan:\n${[...contract.reasons, ...lines.slice(1)].map((line) => `  ${line}`).join('\n')}\n`,
    );
    appendFileSync(requiredEnvironment('GITHUB_OUTPUT'), `${lines.join('\n')}\n`);
  } catch (error) {
    process.stdout.write(
      `plan: failed (${error instanceof Error ? error.message : String(error)}); every job runs and ci-gate is red\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
