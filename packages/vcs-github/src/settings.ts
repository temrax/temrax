// Read-only GitHub checks for doctor (REQ-VCS-005 and REQ-TEAM-003).
// A personal target uses the gate's branch protection fields. For a queue, read active rules
// and their rulesets through the repository, including inherited organization rules.
// See docs/design/vcs-github.md.
import { classifyGhResult } from '@temrax/core';
import { decodeJsonText } from '@temrax/schema/json-text';
import { ANSWER_LIMIT, isBranchName, personalTarget, PERSONAL_QUERY } from './answers.ts';
import { adapterOptions, graphqlCall, platformTarget, PlatformUnavailable } from './github.ts';
import type { GitHubRunner } from './github.ts';

export interface QueueSettingsOptions {
  /** The repository at the platform, `owner/name`. */
  readonly repository: string;
  /** The platform host; `github.com` when absent. */
  readonly host?: string;
  /** The branch pull requests merge into; the default branch GitHub reports when absent. */
  readonly target?: string;
  /** The gate's required workflow; `GATE_WORKFLOW` when absent. */
  readonly workflow?: string;
  readonly runner: GitHubRunner;
}

/** The path of the gate's required workflow, the file the rules must require from the target branch. */
export const GATE_WORKFLOW = '.github/workflows/queue-gate.yml';

/** Each problem is an error of the check; the configured settings have none. */
export const QUEUE_SETTINGS_PROBLEMS = [
  // A read failed or its answer is not what the API gives.
  'settings_unreadable',
  // No active merge queue rule on the target branch.
  'queue_missing',
  // The target branch can change outside the queue: a pull request, non-fast-forward or deletion
  // rule is missing.
  'direct_path',
  // A ruleset that applies to the target branch names a bypass actor, or the reader may bypass it.
  'bypass',
  // A ruleset that applies to the target branch does not show its bypass actors to the reader.
  'bypass_unreadable',
  // No active `workflows` rule requires the gate's workflow, bound to its source, on the target
  // branch.
  'required_workflow_missing',
  // A `workflows` rule exempts the creation of the target branch (`do_not_enforce_on_create`).
  'required_workflow_exempt',
  // A required workflow is not bound to its source: another repository, another ref than the
  // target branch, or a malformed commit pin.
  'required_workflow_unbound',
  // A required status check names no app, so any job or status that posts its name satisfies it.
  'check_unbound',
] as const;
export type QueueSettingsProblem = (typeof QUEUE_SETTINGS_PROBLEMS)[number];

/** One problem with what it concerns, in closed fields. */
export interface QueueSettingsFinding {
  readonly code: QueueSettingsProblem;
  /** The read that failed: `repository`, `rules` or `ruleset`. */
  readonly read?: 'repository' | 'rules' | 'ruleset';
  /** The missing rule type of a direct path. */
  readonly rule?: 'pull_request' | 'non_fast_forward' | 'deletion';
  /** The ruleset a finding concerns. */
  readonly ruleset?: number;
  /** Why a required workflow is not bound. */
  readonly binding?: 'other_repository' | 'other_ref' | 'commit_malformed';
  /** The path of the gate's workflow that no bound entry requires. */
  readonly path?: string;
  /** The context of an unbound required status check. */
  readonly context?: string;
}

/** The GitHub Actions app, the source of every workflow's checks, the candidate's own included. */
export const ACTIONS_APP = 15368;

/**
 * Information, never an error: a required status check bound to the GitHub Actions app, which the
 * candidate's own workflows can satisfy, since they run under the same app. It protects nothing;
 * the protection comes only from the required workflow.
 */
export interface QueueSettingsNote {
  readonly code: 'candidate_satisfiable';
  readonly context: string;
}

/** A required workflow as the rules of the target branch name it. */
export interface RequiredWorkflow {
  readonly path: string;
  readonly ref: string;
  /** `branch` without a commit (the file at the ref's tip), `commit` with one. */
  readonly pin: 'branch' | 'commit';
  readonly ruleset: number;
}

/** What the check found: its problems (none when the settings pass) and the bindings it read. */
export interface QueueSettingsReport {
  readonly repository: string;
  /** `null` when the default branch could not be read. */
  readonly target: string | null;
  readonly problems: readonly QueueSettingsFinding[];
  readonly workflows: readonly RequiredWorkflow[];
  readonly checks: readonly { readonly context: string; readonly app: number | null }[];
  readonly notes: readonly QueueSettingsNote[];
  readonly actionsApp?: 'unknown';
  readonly rulesets: readonly number[];
}

/** The answers the check judges, as the API gave them; `null` for a read that failed. */
export interface QueueSettingsAnswers {
  readonly repository: unknown;
  readonly rules: unknown;
  readonly rulesets: ReadonlyMap<number, unknown>;
}

// At most this many rules are read; a full page could hide more, which is unreadable.
const RULES_PAGE = 100;
const COMMIT = /^[0-9a-f]{40}$/u;
// A check context as the check's report shows it: printable, without line breaks.
const CONTEXT = /^[\x20-\x7e]{1,255}$/u;
export const BLOCKING_RULES = ['pull_request', 'non_fast_forward', 'deletion'] as const;
// The rule types the check judges with their parameters, and those the API gives without any.
const WITH_PARAMETERS = ['merge_queue', 'pull_request', 'required_status_checks', 'workflows'];
const WITHOUT_PARAMETERS = ['non_fast_forward', 'deletion'];

export type Json = Record<string, unknown>;
export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isId = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) > 0;

class Unreadable extends Error {}

// The decoded answer of one GET, or `null` when the call failed or its answer is no JSON document
// the shared reader accepts (no duplicated or reserved keys, exact numbers).
export async function get(runner: GitHubRunner, host: string, path: string): Promise<unknown> {
  const answer = await runner.run(
    ['api', '--hostname', host, '-X', 'GET', '--include', path],
    null,
    ANSWER_LIMIT,
  );
  if (answer.exit === null) throw new PlatformUnavailable('the GitHub call did not complete');
  const classified = classifyGhResult(answer.exit, answer.stdout);
  const failure = answer.failure ?? classified.failure;
  const retryAfter = answer.retryAfter ?? classified.retryAfter;
  if (failure === 'rate_limit')
    throw new PlatformUnavailable(
      'GitHub rate limit stopped reading settings',
      'rate_limit',
      retryAfter,
    );
  if (answer.exit !== 0) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(answer.stdout);
    decodeJsonText(text, ANSWER_LIMIT, () => new Unreadable());
    return JSON.parse(text, (_key, value: unknown, context?: { readonly source?: string }) => {
      if (typeof value === 'number' && String(value) !== context?.source) throw new Unreadable();
      return value;
    });
  } catch {
    return null;
  }
}

/** Check the same default branch a personal gate can advance, before a PR exists. */
export async function readPersonalTarget(
  options: Pick<QueueSettingsOptions, 'repository' | 'runner' | 'host'>,
) {
  const { owner, name, host } = platformTarget(adapterOptions(options));
  const { exit, document, failure, retryAfter } = await graphqlCall(options.runner, host, [
    '-f',
    `query=${PERSONAL_QUERY}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `name=${name}`,
  ]);
  if (failure === 'rate_limit')
    throw new PlatformUnavailable('GitHub rate limit reached', 'rate_limit', retryAfter);
  if (exit !== 0 || !document) return { path: 'settings_unreadable', target: null } as const;
  return personalTarget(document);
}

/**
 * Reads what the rules of the target branch are, read only: of the named one, or else of the default
 * branch, which is `null` when it cannot be read. A call that did not complete throws.
 */
export async function readRuleAnswers(
  options: Pick<QueueSettingsOptions, 'repository' | 'host' | 'target' | 'runner'> & {
    host: string;
  },
): Promise<QueueSettingsAnswers & { readonly target: string | null }> {
  const { owner, name, host, target: named } = platformTarget(options);
  const base = `/repos/${owner}/${name}`;
  const repository = await get(options.runner, host, base);
  const target = named ?? defaultBranch(repository);
  const rules =
    target === null
      ? null
      : await get(
          options.runner,
          host,
          `${base}/rules/branches/${encodeURIComponent(target)}?per_page=${RULES_PAGE}`,
        );
  const rulesets = new Map<number, unknown>();
  for (const id of rulesetIds(rules))
    rulesets.set(id, await get(options.runner, host, `${base}/rulesets/${id}`));
  return { repository, rules, rulesets, target };
}

/** Reads the settings, read only, and judges them. A call that did not complete throws. */
export async function readQueueSettings(
  options: QueueSettingsOptions,
): Promise<QueueSettingsReport> {
  const { owner, name, host } = platformTarget(adapterOptions(options));
  const answers = await readRuleAnswers({ ...options, host });
  return judgeQueueSettings(answers, `${owner}/${name}`, answers.target, options.workflow, host);
}

function defaultBranch(repository: unknown): string | null {
  const name = isObject(repository) ? repository.default_branch : null;
  return typeof name === 'string' && isBranchName(name) ? name : null;
}

// The rulesets the rules of the target branch come from, in order of first mention.
function rulesetIds(rules: unknown): number[] {
  if (!Array.isArray(rules)) return [];
  const ids: number[] = [];
  for (const rule of rules)
    if (isObject(rule) && isId(rule.ruleset_id) && !ids.includes(rule.ruleset_id))
      ids.push(rule.ruleset_id);
  return ids;
}

export interface ActiveRules {
  readonly repositoryId: number;
  readonly rules: readonly Json[];
  /** The rulesets the rules come from, by ID in order of first mention. */
  readonly rulesets: ReadonlyMap<number, Json>;
}

export interface UnreadableAnswer {
  readonly read: 'repository' | 'rules' | 'ruleset';
  readonly ruleset?: number;
}

/**
 * The active rules of the target branch from the answers, or the answer that cannot be read. A rule of
 * a type the checks judge must have the shape the API gives it. A rule of another type only adds a
 * restriction and is passed over.
 */
export function activeRules(answers: QueueSettingsAnswers): ActiveRules | UnreadableAnswer {
  const { repository, rules } = answers;
  if (!isObject(repository) || !isId(repository.id)) return { read: 'repository' };
  if (!Array.isArray(rules) || rules.length >= RULES_PAGE) return { read: 'rules' };
  for (const rule of rules) {
    if (!isObject(rule) || typeof rule.type !== 'string' || !isId(rule.ruleset_id))
      return { read: 'rules' };
    if (WITH_PARAMETERS.includes(rule.type) && !isObject(rule.parameters)) return { read: 'rules' };
    if (WITHOUT_PARAMETERS.includes(rule.type) && Object.hasOwn(rule, 'parameters'))
      return { read: 'rules' };
  }
  const rulesets = new Map<number, Json>();
  for (const id of rulesetIds(rules)) {
    const ruleset = answers.rulesets.get(id);
    if (!isObject(ruleset) || ruleset.id !== id) return { read: 'ruleset', ruleset: id };
    rulesets.set(id, ruleset);
  }
  return { repositoryId: repository.id, rules: rules as readonly Json[], rulesets };
}

/** Whether a ruleset excepts somebody. */
export function bypassOf(ruleset: Json): 'bypass' | 'bypass_unreadable' | null {
  const actors = ruleset.bypass_actors;
  const reader = ruleset.current_user_can_bypass;
  if (!Array.isArray(actors) || typeof reader !== 'string') return 'bypass_unreadable';
  return actors.length > 0 || reader !== 'never' ? 'bypass' : null;
}

/** Judges the answers. With one that cannot be read, nothing else is judged. */
export function judgeQueueSettings(
  answers: QueueSettingsAnswers,
  repository: string,
  target: string | null,
  workflow: string = GATE_WORKFLOW,
  host = 'github.com',
): QueueSettingsReport {
  const unreadable = (read: 'repository' | 'rules' | 'ruleset', ruleset?: number) => ({
    repository,
    target,
    problems: [{ code: 'settings_unreadable' as const, read, ...(ruleset ? { ruleset } : {}) }],
    workflows: [],
    checks: [],
    notes: [],
    rulesets: [],
  });
  if (target === null) return unreadable('repository');
  const active = activeRules(answers);
  if ('read' in active) return unreadable(active.read, active.ruleset);
  const { repositoryId, rules, rulesets } = active;

  const problems: QueueSettingsFinding[] = [];
  const of = (type: string) => rules.filter((rule) => rule.type === type);
  if (of('merge_queue').length === 0) problems.push({ code: 'queue_missing' });
  for (const rule of BLOCKING_RULES)
    if (of(rule).length === 0) problems.push({ code: 'direct_path', rule });

  for (const [id, ruleset] of rulesets) {
    const code = bypassOf(ruleset);
    if (code !== null) problems.push({ code, ruleset: id });
  }

  const workflows: RequiredWorkflow[] = [];
  for (const rule of of('workflows')) {
    const parameters = rule.parameters as Json;
    const entries = parameters.workflows;
    if (!Array.isArray(entries) || entries.length === 0) return unreadable('rules');
    // An exemption on creation lets a newly created target branch take changes without the
    // required workflow.
    const exempt = parameters.do_not_enforce_on_create;
    if (typeof exempt !== 'boolean') return unreadable('rules');
    if (exempt)
      problems.push({ code: 'required_workflow_exempt', ruleset: rule.ruleset_id as number });
    for (const entry of entries) {
      if (
        !isObject(entry) ||
        !isId(entry.repository_id) ||
        typeof entry.path !== 'string' ||
        typeof entry.ref !== 'string'
      )
        return unreadable('rules');
      const sha = entry.sha ?? null;
      const ruleset = rule.ruleset_id as number;
      if (entry.repository_id !== repositoryId)
        problems.push({ code: 'required_workflow_unbound', binding: 'other_repository', ruleset });
      else if (entry.ref !== `refs/heads/${target}`)
        problems.push({ code: 'required_workflow_unbound', binding: 'other_ref', ruleset });
      else if (sha !== null && (typeof sha !== 'string' || !COMMIT.test(sha)))
        problems.push({ code: 'required_workflow_unbound', binding: 'commit_malformed', ruleset });
      else
        workflows.push({
          path: entry.path,
          ref: entry.ref,
          pin: sha === null ? 'branch' : 'commit',
          ruleset,
        });
    }
  }
  // The gate's own workflow must be among the bound entries; another required workflow does not
  // stand in for it.
  if (!workflows.some((entry) => entry.path === workflow))
    problems.push({ code: 'required_workflow_missing', path: workflow });

  const checks: { context: string; app: number | null }[] = [];
  const notes: QueueSettingsNote[] = [];
  for (const rule of of('required_status_checks')) {
    const required = (rule.parameters as Json).required_status_checks;
    if (!Array.isArray(required)) return unreadable('rules');
    for (const entry of required) {
      if (!isObject(entry) || typeof entry.context !== 'string' || !CONTEXT.test(entry.context))
        return unreadable('rules');
      const app = entry.integration_id ?? null;
      if (app !== null && !isId(app)) return unreadable('rules');
      checks.push({ context: entry.context, app });
      if (app === null) problems.push({ code: 'check_unbound', context: entry.context });
      else if (host === 'github.com' && app === ACTIONS_APP)
        notes.push({ code: 'candidate_satisfiable', context: entry.context });
    }
  }

  return {
    repository,
    target,
    problems,
    workflows,
    checks,
    notes,
    rulesets: [...rulesets.keys()],
    ...(host === 'github.com' ? {} : { actionsApp: 'unknown' as const }),
  };
}
