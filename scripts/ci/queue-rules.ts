// The merge queue as the only path into `main`, proven from the active rules of `main`.
//
//   node scripts/ci/queue-rules.ts
//
// Environment: GITHUB_REPOSITORY, GITHUB_API_URL and GITHUB_TOKEN (read access), set by GitHub
// Actions. main-audit.yml runs it on every push to `main` as the tripwire of the queue: it is red
// when the rules no longer hold a merge queue rule and `ci-gate` as the only required check. The
// plan of ci.yml asks the same question before it admits a pull request (scripts/ci/plan.ts).
//
// Threat model: the external boundary is the rules answer of the GitHub API; it is read exactly,
// and anything unexpected is a problem. The token only reads.

const MAIN_BRANCH = 'main';
const GATE_CHECK = 'ci-gate';
export const RULES_PAGE = 100;
export const RULES_OF_MAIN = `/rules/branches/${MAIN_BRANCH}?per_page=${RULES_PAGE}`;
const API_TIMEOUT_MS = 20_000;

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

/** A required environment variable; a missing one is an error with its name. */
export function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

/** Reads one answer of the repository's REST API (`path` below `/repos/{repository}`). */
export async function readRepository(path: string): Promise<unknown> {
  const repository = requiredEnvironment('GITHUB_REPOSITORY');
  const apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com';
  const response = await fetch(`${apiUrl}/repos/${repository}${path}`, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${requiredEnvironment('GITHUB_TOKEN')}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}`);
  return response.json();
}

async function main(): Promise<void> {
  try {
    const problem = queueProblem(await readRepository(RULES_OF_MAIN));
    if (problem !== undefined) {
      process.stdout.write(`queue rules: ${problem}; the merge queue is not the only path\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `queue rules: main has a merge queue rule and ${GATE_CHECK} as its only required check\n`,
    );
  } catch (error) {
    process.stdout.write(
      `queue rules: unreadable (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
