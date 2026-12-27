// The runner label of V (`verify` in `queue-gate.yml`), chosen by `plan` from the repository
// variable `QUEUE_RUNNER`. `scope`, `plan` and `gate` stay on GitHub's runner.
//
// Threat model: the variable is external input, read exactly. V may never ask for a label outside
// RUNNER_LABELS: a value that is not listed (an empty or unset one included) fails P before any
// tool call or output, so V never starts and G blocks the group.

/** The GitHub-hosted label; the default when `QUEUE_RUNNER` is unset or empty in the workflow. */
export const GITHUB_RUNNER = 'ubuntu-latest';

/** Every label V may get: GitHub, or Ubicloud with 2, 4 or 8 cores. Matches `scripts/ci/runner.ts`. */
export const RUNNER_LABELS: readonly string[] = [
  GITHUB_RUNNER,
  'ubicloud-standard-2',
  'ubicloud-standard-4',
  'ubicloud-standard-8',
];

/** The name of P's output that carries the runner label for V. */
export const RUNNER_OUTPUT = 'runner';

/** A value of `QUEUE_RUNNER` that names no allowed runner. */
export class RunnerRefused extends Error {
  override readonly name = 'RunnerRefused';
}

/**
 * The label of V for one merge group run. The variable must be exactly one of RUNNER_LABELS.
 * No fork can enter `merge_group`; unknown, unset or empty values fail P.
 */
export function queueRunner(variable: string | undefined): string {
  const label = RUNNER_LABELS.find((allowed) => allowed === variable);
  if (label === undefined)
    throw new RunnerRefused(
      `QUEUE_RUNNER is ${variable === undefined || variable === '' ? 'empty' : JSON.stringify(variable)}, not one of ${RUNNER_LABELS.join(', ')}`,
    );
  return label;
}
