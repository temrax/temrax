// The merge queue as the only path into `main`, proven from the active rules of `main`.
//
//   node scripts/ci/queue-rules.ts
//
// Environment: GITHUB_REPOSITORY, GITHUB_REPOSITORY_ID, GITHUB_API_URL and GITHUB_TOKEN (read
// access), set by GitHub Actions. main-audit.yml runs it on every push to `main` as the tripwire of
// the queue: it is red when the rules no longer hold one of the accepted sets. The plan of ci.yml
// asks the same question before it admits a pull request (scripts/ci/plan.ts).
//
// The accepted sets (docs/design/queue-gate.md, "Switching the required set"): a merge queue rule
// and `ci-gate` bound to GitHub Actions as the only required check, and then either no `workflows`
// rule (S0) or one with exactly one entry, the queue gate's required workflow of this repository on
// `refs/heads/main` without a commit (S1). The stage plan record `queue-gate` chooses: absent or
// Observing accepts both sets. Required accepts only the workflow on main. A ruleset
// redirect would let another workflow judge a change without the protected base.
//
// Threat model: the external boundary is the rules answer of the GitHub API and the configuration
// file; each is read exactly, and anything unexpected is a problem. The token only reads.

import { execFileSync } from 'node:child_process';
import { supportedVersion } from '../queue-gate/v5/json.ts';
import { pinOf } from '../queue-gate/v5/would-run.ts';
import { queueEntry, repairOnly } from '../queue-gate/v5/repair.ts';
import { readFileSync } from 'node:fs';

import { parseExactJson } from './exact-json.ts';

const MAIN_BRANCH = 'main';
const MAIN_REF = `refs/heads/${MAIN_BRANCH}`;
const GATE_CHECK = 'ci-gate';
/** The GitHub Actions app, which reports `ci-gate`. */
export const GATE_INTEGRATION = 15368;
/** The queue gate's required workflow; `scripts/queue-gate/` holds its wrapper. */
export const REQUIRED_WORKFLOW = '.github/workflows/queue-gate.yml';
export const CONFIG_FILE = 'temrax.config.json';
export const RULES_PAGE = 100;
export const RULES_OF_MAIN = `/rules/branches/${MAIN_BRANCH}?per_page=${RULES_PAGE}`;
const API_TIMEOUT_MS = 20_000;
const ENTRY_KEYS = ['path', 'ref', 'repository_id', 'sha'];

/** The stage of the queue gate, from the stage plan record `queue-gate`. */
export type QueueGateStage = 'observing' | 'required';

/** Admission and audit apply the same rule to the configuration they read. */
export interface QueueContext {
  readonly repositoryId: number;
  readonly stage: QueueGateStage;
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

/** Which required-workflow set the `workflows` rules of `main` form, or why none. */
type WorkflowSet = 'S0' | 'S1' | { readonly problem: string };

function workflowSet(rules: readonly unknown[], repositoryId: number): WorkflowSet {
  const workflows = rules.filter((rule) => textAt(rule, 'type') === 'workflows');
  if (workflows.length === 0) return 'S0';
  if (workflows.length > 1) return { problem: 'main has more than one workflows rule' };
  const rule = workflows[0];
  const entries = isRecord(rule) && isRecord(rule.parameters) ? rule.parameters.workflows : null;
  if (!Array.isArray(entries) || entries.length !== 1)
    return { problem: 'the workflows rule of main does not hold exactly one entry' };
  const entry = entries[0];
  if (!isRecord(entry) || !Object.keys(entry).every((key) => ENTRY_KEYS.includes(key)))
    return { problem: 'the workflows entry of main is unreadable' };
  const sha = entry.sha ?? null;
  if (
    entry.repository_id !== repositoryId ||
    entry.path !== REQUIRED_WORKFLOW ||
    typeof entry.ref !== 'string'
  )
    return {
      problem: `the workflows entry of main is not ${REQUIRED_WORKFLOW} of this repository`,
    };
  if (sha !== null || entry.ref !== MAIN_REF)
    return { problem: `the required workflow must follow ${MAIN_REF}` };
  return 'S1';
}

/**
 * Whether the active rules of `main` make the merge queue the only path: a merge queue rule,
 * `ci-gate` bound to GitHub Actions as the only required check, and a required-workflow set the
 * stage accepts. Returns the reason when they do not.
 */
export function queueProblem(rules: unknown, context: QueueContext): string | undefined {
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
      const name = textAt(check, 'context');
      if (name === undefined) return 'a required status check of main has no readable name';
      if (name === GATE_CHECK && (!isRecord(check) || check.integration_id !== GATE_INTEGRATION))
        return `${GATE_CHECK} is not bound to GitHub Actions (integration ${GATE_INTEGRATION})`;
      contexts.add(name);
    }
  }
  if (contexts.size !== 1 || !contexts.has(GATE_CHECK))
    return `the required checks of main are not exactly ${GATE_CHECK}`;
  const set = workflowSet(rules, context.repositoryId);
  if (typeof set === 'object') return set.problem;
  if (set === 'S0' && context.stage === 'required')
    return `main requires no ${REQUIRED_WORKFLOW} although the queue gate is required`;
  return undefined;
}

/**
 * The stage of the queue gate in a configuration text: the last `queue-gate` record of its stage
 * plan, `observing` when it has none. A text that is no JSON object read exactly (a key given twice
 * included), a stage plan of another form or another stage throws.
 */
export function queueGateStage(configuration: string): QueueGateStage {
  let document: unknown;
  try {
    document = parseExactJson(configuration);
  } catch {
    throw new Error(`${CONFIG_FILE} is no JSON read exactly`);
  }
  return stageOf(document, 'queue-gate');
}

/** CI can leave Linux to V only while the protected base requires both controls.
 * A bounded repair does not start the tool, so CI must still test it. */
export function queueRunsLinux(configuration: string, paths: readonly string[]): boolean {
  const base = parseExactJson(configuration);
  if (stageOf(base, 'queue-gate') !== 'required' || stageOf(base, 'verify') !== 'required')
    return false;

  // A repair may replace the classifier itself. The base wrapper can skip V
  // even when its replacement would refuse the repair. Keep CI for the whole
  // wrapper folder so a newly named module cannot leave Linux untested.
  const possibleRepair =
    isRecord(base) &&
    isRecord(base.operation) &&
    base.operation.mode === 'single-user' &&
    paths.length > 0 &&
    paths.every(
      (path) =>
        path === 'temrax.pin.json' ||
        path === REQUIRED_WORKFLOW ||
        path.startsWith('scripts/queue-gate/'),
    );
  return !possibleRepair;
}

/** V repeats exactly the checks the protected base names. CI keeps `static` unless both are there. */
export function queueRunsStatic(configuration: string): boolean {
  const base = parseExactJson(configuration);
  const evidence = isRecord(base) ? base.evidence : undefined;
  const stack = isRecord(evidence) ? evidence.stack : undefined;
  const checks = isRecord(stack) ? stack.checks : undefined;
  return Array.isArray(checks) && ['format', 'typecheck'].every((check) => checks.includes(check));
}

function stageOf(document: unknown, component: 'queue-gate' | 'verify'): QueueGateStage {
  if (!isRecord(document)) throw new Error(`${CONFIG_FILE} is no JSON object`);
  if (!supportedVersion(document.schemaVersion))
    throw new Error('unsupported project configuration version');
  const delivery = document.delivery;
  if (delivery === undefined) return 'observing';
  const stages = isRecord(delivery) ? delivery.stages : null;
  if (stages === undefined) return 'observing';
  if (!Array.isArray(stages) || !stages.every(isRecord))
    throw new Error(`the stage plan of ${CONFIG_FILE} is unreadable`);
  const record = stages.filter((entry) => entry.component === component).at(-1);
  if (record === undefined) return 'observing';
  if (record.stage !== 'observing' && record.stage !== 'required')
    throw new Error(`the ${component} record of ${CONFIG_FILE} names no known stage`);
  return record.stage;
}

/** The repository's numeric ID from the run's environment. */
export function repositoryIdOf(value: string): number {
  if (!/^[1-9][0-9]{0,15}$/.test(value)) throw new Error('GITHUB_REPOSITORY_ID is not a number');
  return Number(value);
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
  // Read exactly: a key given twice is an unreadable answer, not its last value.
  return parseExactJson(await response.text());
}

/** Name a repair in the push audit even when the pinned tool could not start. */
export function auditRepair(git: (args: string[]) => string): boolean {
  const names = git([
    'diff-tree',
    '--no-commit-id',
    '--no-renames',
    '--name-only',
    '-r',
    '-z',
    'HEAD',
    '--',
  ]);
  if (!names.endsWith('\0')) return false;
  const previous = git(['show', 'HEAD^1:' + CONFIG_FILE]);
  if (!repairOnly(parseExactJson(previous), names.slice(0, -1).split('\0'))) return false;
  const pin = pinOf(parseExactJson(git(['show', 'HEAD^1:temrax.pin.json'])));
  if (!pin) throw new Error('unreadable preceding pin');
  if (!git(['rev-list', '--first-parent', 'HEAD^1']).split('\n').includes(pin.commit))
    throw new Error('preceding pin outside main');
  return git(queueEntry(pin.commit)) === '';
}

async function main(): Promise<void> {
  try {
    if (auditRepair((args) => execFileSync('git', args, { encoding: 'utf8' })))
      process.stdout.write(
        '::notice::Single-user repair. CI checked the replacement without running the pinned gate.\n',
      );
    const context: QueueContext = {
      repositoryId: repositoryIdOf(requiredEnvironment('GITHUB_REPOSITORY_ID')),
      stage: queueGateStage(readFileSync(CONFIG_FILE, 'utf8')),
    };
    const problem = queueProblem(await readRepository(RULES_OF_MAIN), context);
    if (problem !== undefined) {
      process.stdout.write(`queue rules: ${problem}; the merge queue is not the only path\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `queue rules: main has a merge queue rule, ${GATE_CHECK} as its only required check and a required-workflow set the queue gate stage ${context.stage} accepts\n`,
    );
  } catch (error) {
    process.stdout.write(
      `queue rules: unreadable (${error instanceof Error ? error.message : String(error)})\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
