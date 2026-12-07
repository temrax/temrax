// The runner label of the Linux jobs that may run on a larger runner (`static`, `secrets`,
// `synthetic-suite` and `test-part` of `ci.yml`), chosen by the `plan` job from the repository
// variable `CI_RUNNER`. `plan` and `ci-gate` need no compute and always run on GitHub.
//
// Threat model: the variable and the event file are external input, read exactly. No job may ever
// ask for a label outside RUNNER_LABELS: a value that is not listed (an empty one included) fails
// the plan, which starts nothing and leaves `ci-gate` red.

/** The GitHub-hosted label; the default of the repository settings. */
export const GITHUB_RUNNER = 'ubuntu-latest';

/** Every label a job may get: GitHub, or Ubicloud with 2, 4 or 8 cores. */
export const RUNNER_LABELS: readonly string[] = [
  GITHUB_RUNNER,
  'ubicloud-standard-2',
  'ubicloud-standard-4',
  'ubicloud-standard-8',
];

/** The name of the plan output that carries the label. */
export const RUNNER_OUTPUT = 'linux-runner';

/** A value of `CI_RUNNER` that names no allowed runner. */
export class RunnerRefused extends Error {
  override readonly name = 'RunnerRefused';
}

/**
 * The label of the Linux jobs of one run. A pull request from a fork always gets GitHub's runner,
 * whatever the variable says; otherwise the variable must be exactly one of RUNNER_LABELS.
 */
export function linuxRunner(variable: string | undefined, fromFork: boolean): string {
  if (fromFork) return GITHUB_RUNNER;
  const label = RUNNER_LABELS.find((allowed) => allowed === variable);
  if (label === undefined)
    throw new RunnerRefused(
      `CI_RUNNER is ${variable === undefined || variable === '' ? 'empty' : JSON.stringify(variable)}, not one of ${RUNNER_LABELS.join(', ')}`,
    );
  return label;
}

/**
 * Whether the event is a pull request whose head repository is not the repository of the run.
 * Anything unreadable on a pull request counts as a fork; a merge group never is one.
 */
export function isForkPullRequest(eventName: string, event: unknown, repository: string): boolean {
  if (eventName !== 'pull_request') return false;
  const pullRequest =
    typeof event === 'object' && event !== null
      ? (event as { pull_request?: unknown }).pull_request
      : undefined;
  const head =
    typeof pullRequest === 'object' && pullRequest !== null
      ? (pullRequest as { head?: unknown }).head
      : undefined;
  const repo =
    typeof head === 'object' && head !== null ? (head as { repo?: unknown }).repo : undefined;
  const name =
    typeof repo === 'object' && repo !== null
      ? (repo as { full_name?: unknown }).full_name
      : undefined;
  return name !== repository;
}
